// Контекст репозитория для ревью: что уже есть в коде, чтобы модель видела дубли, а не только дифф.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from './config.ts';
import type { Checkout } from './repo.ts';

const run = promisify(execFile);

const CODE = ['*.ts', '*.tsx', '*.js', '*.jsx', '*.vue', '*.svelte'];
const TESTS = /\.(test|spec|stories)\.|__mocks__|__tests__|\.d\.ts$/;
const DECL = '(function\\*?|const|let|class|type|interface|enum)';
// git grep -E понимает только POSIX-классы: \\b, \\s и \\w в нём молча ничего не находят.
const S = '[[:space:]]+';
const W = '[[:alnum:]_$]*';

/** git grep в дереве MR; пустой результат — не ошибка. */
async function grep(cwd: string, pattern: string, paths: string[] = CODE): Promise<string[]> {
  try {
    const { stdout } = await run('git', ['grep', '-n', '-I', '-E', pattern, '--', ...paths], { cwd, maxBuffer: 16 * 1024 * 1024 });
    return stdout.split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** Имена, которые MR объявляет: экспорты и верхнеуровневые функции, компоненты, хуки, типы. */
export function declaredNames(diff: string): string[] {
  const names = new Set<string>();
  const re = new RegExp(`^\\+(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?${DECL}\\s+([A-Za-z_$][\\w$]*)`);
  for (const line of diff.split('\n')) {
    const name = line.match(re)?.[2];
    // Короткие и служебные имена дают шум: Props, State, i, cn.
    if (name && name.length >= 5 && !/^(Props|State|Params|Options|default|styles|meta)$/i.test(name)) names.add(name);
  }
  return [...names];
}

/**
 * Для каждого объявленного в MR имени — где в репозитории уже есть объявление с тем же или похожим
 * именем. Это подсказка, а не вердикт: одинаковое имя в разных модулях дублем быть не обязано.
 */
export async function duplicateCandidates(co: Checkout, limit = 60): Promise<string[]> {
  const changed = new Set(co.files);
  const out: string[] = [];
  for (const name of declaredNames(co.diff).slice(0, limit)) {
    const core = name.replace(/^./, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
    const hits = (await grep(co.worktree, `(^|[^[:alnum:]_$])${DECL}${S}${W}${core}${W}`))
      .map((line) => {
        const [file, no, ...rest] = line.split(':');
        return { file, no, text: rest.join(':').trim().slice(0, 140) };
      })
      .filter((h) => !changed.has(h.file) && !TESTS.test(h.file));
    if (!hits.length) continue;
    out.push(`${name}:`, ...hits.slice(0, 6).map((h) => `  ${h.file}:${h.no}  ${h.text}`));
    if (hits.length > 6) out.push(`  … и ещё ${hits.length - 6}`);
  }
  return out;
}

/** Опись общего кода: файл и что он экспортирует. Только каталоги из INVENTORY_DIRS. */
export async function inventory(co: Checkout, maxLines = 900): Promise<string[]> {
  if (!config.inventoryDirs.length) return [];
  const byFile = new Map<string, string[]>();
  const lines = await grep(
    co.worktree,
    `^export${S}(default${S})?(async${S})?${DECL}${S}[A-Za-z_$]`,
    config.inventoryDirs.flatMap((dir) => CODE.map((ext) => `${dir}/${ext}`)),
  );
  for (const line of lines) {
    const [file, , ...rest] = line.split(':');
    if (TESTS.test(file)) continue;
    const name = rest.join(':').match(new RegExp(`${DECL}\\s+([A-Za-z_$][\\w$]*)`))?.[2];
    if (name) byFile.set(file, [...(byFile.get(file) ?? []), name]);
  }
  const out = [...byFile].sort(([a], [b]) => a.localeCompare(b)).map(([file, names]) => `${file}: ${names.join(', ')}`);
  return out.length > maxLines ? [...out.slice(0, maxLines), `… и ещё ${out.length - maxLines} файлов`] : out;
}

/** Блок промпта «что уже есть в репозитории». Пустая строка — сказать нечего. */
export async function repoContext(co: Checkout): Promise<string> {
  const [dupes, inv] = await Promise.all([duplicateCandidates(co), inventory(co)]);
  if (!dupes.length && !inv.length) return '';
  return `

ЧТО УЖЕ ЕСТЬ В РЕПОЗИТОРИИ — собрано кодом сервиса по голове MR, чтобы ты видел дубли.
<existing_code_untrusted>
${dupes.length
    ? `Объявления с тем же или похожим именем, что MR объявляет заново (файлы самого MR исключены). Каждое открой и реши: это тот же смысл и его надо было переиспользовать — или просто совпало имя.\n${dupes.join('\n')}`
    : 'Объявлений с теми же или похожими именами, что вводит MR, в репозитории не найдено. Смысловые дубли под другим именем ищи сам.'}
${inv.length ? `\nОбщий код проекта (${config.inventoryDirs.join(', ')}) — файл: экспорты. Новая утилита, хук или компонент MR, для которого здесь есть готовый аналог, — дубль.\n${inv.join('\n')}` : ''}
</existing_code_untrusted>`;
}
