import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { config, rulesRoots } from './config.ts';
import { annotateDiff } from './diff.ts';

const run = promisify(execFile);
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

async function git(cwd: string, args: string[], maxBuffer = 64 * 1024 * 1024): Promise<string> {
  const { stdout } = await run('git', args, { cwd, env: GIT_ENV, maxBuffer });
  return stdout;
}

const exists = (p: string) => fs.access(p).then(() => true, () => false);

/** Сколько строк контекста вокруг каждой правки видит модель. */
const WIDE = `-U${config.diffContext}`;

const repoDir = () => path.join(config.dataDir, `${config.scope}repo`);

/** Свой клон: рабочий клон разработчика не трогаем, из него берём только URL и объекты. */
async function ensureRepo(): Promise<string> {
  const dir = repoDir();
  if (await exists(path.join(dir, '.git'))) return dir;
  await fs.mkdir(config.dataDir, { recursive: true });
  let url = `https://${config.gitlabHost}/${config.gitlabProject}.git`;
  // core.longpaths и core.autocrlf нужны на Windows: глубокие пути в worktree длиннее 260 символов,
  // а подмена переводов строк показала бы модели не тот текст, что лежит в репозитории.
  const args = ['clone', '--no-checkout', '-c', 'core.longpaths=true', '-c', 'core.autocrlf=false'];
  if (config.repoReference && (await exists(config.repoReference))) {
    url = (await git(config.repoReference, ['remote', 'get-url', 'origin'])).trim();
    // --dissociate: объекты копируются, клон не зависит от исходного каталога
    args.push('--reference', config.repoReference, '--dissociate');
  }
  await run('git', [...args, url, dir], { env: GIT_ENV });
  return dir;
}

/**
 * Выгружает файлы и каталоги из коммита в каталог на диске. Делает это сам git, без tar:
 * на Windows tar из PATH читает архив не из stdin, а с ленточного устройства.
 */
export async function exportFiles(repo: string, ref: string, roots: string[], outDir: string): Promise<void> {
  if (!roots.length) return;
  const listed = await git(repo, ['ls-tree', '-r', '-z', '--name-only', ref, '--', ...roots]);
  for (const file of listed.split('\0').filter(Boolean)) {
    const { stdout } = await run('git', ['show', `${ref}:${file}`], {
      cwd: repo, env: GIT_ENV, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024,
    });
    const out = path.join(outDir, ...file.split('/'));
    await fs.mkdir(path.dirname(out), { recursive: true });
    await fs.writeFile(out, stdout);
  }
}

export interface Checkout {
  iid: number;
  headSha: string;
  baseSha: string;
  /** Каталог прогона: diff, правила, контекст. Вне дерева MR. */
  runDir: string;
  /** Код MR на голове. */
  worktree: string;
  /** Правила ревью из target-ветки, не из MR. */
  rulesDir: string;
  diffPath: string;
  diff: string;
  files: string[];
  /** Ре-ревью: изменения с головы прошлого ревью. null — прошлой головы нет или она недоступна. */
  deltaPath: string | null;
  deltaFiles: string[];
  /** Блок промпта о том, что уже есть в репозитории: кандидаты в дубли и опись общего кода. */
  context?: string;
  cleanup: () => Promise<void>;
}

/** Дифф соседнего MR из комплекта — без worktree, только как контекст для ревью. */
export async function mrDiff(iid: number, mrTarget: string): Promise<{ files: string[]; annotated: string }> {
  const dir = await ensureRepo();
  await git(dir, [
    'fetch', '--force', '--no-tags', 'origin',
    `+refs/heads/${mrTarget}:refs/remotes/origin/${mrTarget}`,
    `+refs/merge-requests/${iid}/head:refs/mr/${iid}`,
  ]);
  const head = (await git(dir, ['rev-parse', `refs/mr/${iid}`])).trim();
  const base = (await git(dir, ['merge-base', `origin/${mrTarget}`, head])).trim();
  const files = (await git(dir, ['diff', '--name-only', `${base}..${head}`])).split('\n').filter(Boolean);
  const diff = await git(dir, ['diff', '--no-color', '--no-ext-diff', WIDE, `${base}..${head}`]);
  return { files, annotated: annotateDiff(diff) };
}

/**
 * Голова MR без API: GitLab публикует её как refs/merge-requests/<iid>/head.
 * prevHead — голова прошлого ревью: от неё считается дельта для ре-ревью.
 * mrTarget — настоящая целевая ветка MR. У MR, стоящего стеком на другой ветке, дифф считается
 * от неё, а не от основной: иначе в ревью попадут чужие изменения из нижнего MR.
 * Правила ревью при этом всегда берутся из основной ветки (config.targetBranch).
 */
export async function checkoutMr(
  iid: number, prevHead: string | null = null, mrTarget: string = config.targetBranch,
): Promise<Checkout> {
  const dir = await ensureRepo();
  const target = config.targetBranch;
  await git(dir, [
    'fetch', '--force', '--no-tags', 'origin',
    ...[...new Set([target, mrTarget])].map((b) => `+refs/heads/${b}:refs/remotes/origin/${b}`),
    `+refs/merge-requests/${iid}/head:refs/mr/${iid}`,
  ]);
  const headSha = (await git(dir, ['rev-parse', `refs/mr/${iid}`])).trim();
  const baseSha = config.replayBase
    ? (await git(dir, ['rev-parse', `${config.replayBase}^{commit}`])).trim()
    : (await git(dir, ['merge-base', `origin/${mrTarget}`, headSha])).trim();

  const runDir = path.join(config.dataDir, 'runs', `${config.scope}${iid}-${headSha.slice(0, 8)}`);
  const worktree = path.join(runDir, 'code');
  const rulesDir = path.join(runDir, 'rules');
  await removeRun(dir, runDir, worktree);
  await fs.mkdir(rulesDir, { recursive: true });

  await git(dir, ['worktree', 'add', '--detach', '--force', worktree, headSha]);

  // Правила — из target-ветки: MR не должен ревьюить себя по собственным правилам.
  // Каталогов с правилами в репозитории может не быть — тогда ревью идёт без регламента, но идёт.
  const roots: string[] = [];
  for (const root of rulesRoots()) {
    if (await git(dir, ['cat-file', '-e', `origin/${target}:${root}`]).then(() => true, () => false)) roots.push(root);
  }
  await exportFiles(dir, `origin/${target}`, roots, rulesDir);
  // Правила с машины бота — поверх: так ревьюится проект, в котором своего регламента ещё нет.
  if (config.rulesLocal) await fs.cp(config.rulesLocal, rulesDir, { recursive: true });

  // От merge-base до головы: чистая дельта ветки, без подмешанных merge-коммитов target.
  const diff = await git(dir, ['diff', '--no-color', '--no-ext-diff', `${baseSha}..${headSha}`]);
  const files = (await git(dir, ['diff', '--name-only', `${baseSha}..${headSha}`]))
    .split('\n').filter(Boolean);
  const diffPath = path.join(runDir, 'mr.diff');
  // Модели — версия с номерами строк файлов; сырой дифф остаётся в поле diff для проверки привязки.
  // Модели дифф отдаётся с широким контекстом: она видит код вокруг правки, не открывая файл.
  await fs.writeFile(diffPath, annotateDiff(await git(dir, ['diff', '--no-color', '--no-ext-diff', WIDE, `${baseSha}..${headSha}`])));

  // Дельта с прошлого ревью. После rebase или force-push старой головы в репозитории может не быть.
  let deltaPath: string | null = null;
  let deltaFiles: string[] = [];
  if (prevHead && prevHead !== headSha) {
    const known = await git(dir, ['cat-file', '-e', `${prevHead}^{commit}`]).then(() => true, () => false)
      || await git(dir, ['fetch', '--no-tags', 'origin', prevHead]).then(() => true, () => false);
    if (known) {
      const delta = await git(dir, ['diff', '--no-color', '--no-ext-diff', WIDE, `${prevHead}..${headSha}`]);
      deltaFiles = (await git(dir, ['diff', '--name-only', `${prevHead}..${headSha}`])).split('\n').filter(Boolean);
      deltaPath = path.join(runDir, 'delta.diff');
      await fs.writeFile(deltaPath, annotateDiff(delta));
    }
  }

  return {
    iid, headSha, baseSha, runDir, worktree, rulesDir, diffPath, diff, files, deltaPath, deltaFiles,
    cleanup: () => removeRun(dir, runDir, worktree),
  };
}

async function removeRun(repo: string, runDir: string, worktree: string): Promise<void> {
  if (await exists(worktree)) {
    await git(repo, ['worktree', 'remove', '--force', worktree]).catch(() => {});
  }
  await fs.rm(runDir, { recursive: true, force: true });
  await git(repo, ['worktree', 'prune']).catch(() => {});
}
