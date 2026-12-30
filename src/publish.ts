// Публикация ревью в GitLab: треды по находкам и резюме с вердиктом (REVIEW.md, «Ревью MR в GitLab», п. 4–5).
import fs from 'node:fs/promises';
import path from 'node:path';
import { config, withProject } from './config.ts';
import { indexDiff, type DiffIndex } from './diff.ts';
import {
  createThread, fetchPriorReview, fetchPublishContext, replyToThread, requestChanges, resolveThread, reviewerState, type PriorReview, type ThreadLine,
} from './gitlab.ts';
import { renderSummary, verdictWith, type Finding, type ModelReview, type Recheck } from './verdict.ts';

/** Ревью, которое ждёт решения «публиковать или нет». */
export interface Pending {
  /** Пост с ревью в Mattermost: ответ в его треде относится к этому MR. */
  postId: string;
  channelId: string;
  iid: number;
  /** Проект MR; у основного проекта поля нет. */
  project?: string;
  headSha: string;
  archiveDir: string;
}

export interface Decision {
  publish: boolean;
  /** Номера тредов (как в ревью, с 1), которые публиковать не надо. */
  except: number[];
  iid: number | null;
  /** Решение относится ко всем ожидающим ревью. */
  all: boolean;
}

/** «да», «публикуй», «да, без 4 и 5», «да 2256», «нет» — остальное не команда. */
export function parseDecision(text: string): Decision | null {
  const t = text.trim().toLowerCase().replace(/ё/g, 'е');
  const yes = /^(да|ок|ok|yes|публикуй|опубликуй|публикуем|постить|запость)(?![a-zа-я])/.test(t);
  const no = /^(нет|не надо|не публикуй|no|отмена|отбой)(?![a-zа-я])/.test(t);
  if (!yes && !no) return null;
  // \b в JS не видит кириллицу, поэтому границы слова заданы пробелами и знаками.
  const [head, tail = ''] = t.split(/(?:^|[\s,.;])(?:без|кроме)(?=[\s,.;:]|$)/);
  const iid = head.match(/!?(\d{3,})/);
  return {
    publish: yes,
    except: yes ? [...tail.matchAll(/\d+/g)].map((m) => Number(m[0])) : [],
    iid: iid ? Number(iid[1]) : null,
    // «да все», «публикуй оба» — решение сразу по всем ожидающим ревью.
    all: /(?:^|[\s,])(все|всё|оба|обе|all)(?=[\s,.!]|$)/.test(head),
  };
}

const pendingFile = () => path.join(config.dataDir, 'pending.json');
const publishedFile = () => path.join(config.dataDir, 'published.json');

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Через временный файл: сбой посреди записи не должен оставить битый JSON — по нему решается, что уже опубликовано.
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2));
  await fs.rename(tmp, file);
}

/** Каталог прогона на этой машине: после переноса данных на другой компьютер сохранённый путь — чужой. */
export const localArchive = (dir: string, dataDir = config.dataDir): string =>
  path.join(dataDir, 'reviews', dir.split(/[\\/]/).filter(Boolean).pop() ?? '');

export const loadPending = async (): Promise<Pending[]> =>
  (await readJson<Pending[]>(pendingFile(), [])).map((p) => ({ ...p, archiveDir: localArchive(p.archiveDir) }));
export const savePending = (list: Pending[]): Promise<void> => writeJson(pendingFile(), list);

/** Что уже опубликовано по голове MR: защита от дублей и продолжение после сбоя. */
interface Published {
  /** Номера тредов (с 1), которые уже ушли в GitLab. */
  threads: number[];
  /** Ре-ревью: ключи прошлых находок, ответ на которые уже отправлен. */
  replies?: string[];
  summary: boolean;
  button: string | null;
  /** Каталог прогона, из которого опубликовано: другой прогон по той же голове — дополнение. */
  archive?: string;
}

/** Строка диффа для инлайн-треда или null, если находку можно опубликовать только без привязки. */
export function threadLine(f: Finding, index: DiffIndex): ThreadLine | null {
  if (!f.path || f.line == null) return null;
  const lines = index.get(f.path);
  if (!lines) return null;
  if (f.line_side === 'old') return lines.oldLines.has(f.line) ? { path: f.path, oldLine: f.line } : null;
  if (!lines.newLines.has(f.line)) return null;
  const old = lines.contextOld.get(f.line);
  return old != null ? { path: f.path, newLine: f.line, oldLine: old } : { path: f.path, newLine: f.line };
}

/** Та же находка, что уже лежит своим тредом: тот же файл и строка рядом. */
export const sameSpot = (t: { path: string | null; line: number | null }, f: { path: string | null; line: number | null }): boolean =>
  t.path != null && t.path === f.path && t.line != null && f.line != null && Math.abs(t.line - f.line) <= 3;

const shortOf = (body: string): string => {
  const text = body.replace(/\*\*[A-Z]+\*\*(?:\s*\([^)]*\))?:?/, '').replace(/\s+/g, ' ').trim();
  const first = text.split(/(?<=[.!?])\s/)[0];
  return first.length > 110 ? `${first.slice(0, 107)}…` : first.replace(/[.]$/, '');
};

const located = (f: Finding): string =>
  f.path ? `\`${f.path}${f.line != null ? `:${f.line}` : ''}\`\n\n${f.body}` : f.body;

/**
 * Какие треды GitLab закрыть (true) или открыть заново (false), чтобы их состояние совпало с итогами
 * ревью. Возвращает только те, чьё состояние нужно менять.
 */
export function threadSync(prior: PriorReview | null, recheck: Pick<Recheck, 'discussionId' | 'open'>[]): Map<string, boolean> {
  const now = new Map<string, boolean>();
  const want = new Map<string, boolean>();
  for (const t of prior?.threads ?? []) {
    now.set(t.discussionId, t.resolved);
    // Находка уже снята ответом «✅», но тред в GitLab остался открытым.
    if (t.closed && !t.inSummary) want.set(t.discussionId, true);
  }
  for (const s of prior?.summaries ?? []) {
    now.set(s.discussionId, s.resolved);
    // В резюме могут жить находки без своего треда: пока хоть одна открыта, резюме не закрывается.
    if (!prior!.threads.some((t) => t.inSummary && t.discussionId === s.discussionId && !t.closed)) want.set(s.discussionId, true);
  }
  for (const id of new Set(recheck.map((r) => r.discussionId))) {
    want.set(id, recheck.filter((r) => r.discussionId === id).every((r) => !r.open));
  }
  return new Map([...want].filter(([id, resolved]) => now.get(id) !== resolved));
}

/**
 * Публикует ревью: треды по порядку меток, потом резюме, потом кнопка.
 * Возвращает строки отчёта для Mattermost. Бросает ошибку только до первой записи в GitLab.
 */
/** Публикации идут строго по одной: они читают и переписывают общий published.json. */
let publishChain: Promise<unknown> = Promise.resolve();

export function publishReview(p: Pending, except: number[]): Promise<string[]> {
  const run = publishChain.then(() => withProject(p.project, () => publishOne(p, except)));
  publishChain = run.catch(() => undefined);
  return run;
}

async function publishOne(p: Pending, except: number[]): Promise<string[]> {
  if (!config.gitlabToken) throw new Error('не задан GITLAB_TOKEN — публиковать нечем. Впиши токен в .env и перезапусти бота');

  const saved = JSON.parse(await fs.readFile(path.join(p.archiveDir, 'result.json'), 'utf8'));
  const review = saved.review as ModelReview;
  const index = indexDiff(await fs.readFile(path.join(p.archiveDir, 'mr.diff'), 'utf8'));

  const ctx = await fetchPublishContext(p.iid);
  if (ctx.state !== 'opened') throw new Error(`MR в состоянии «${ctx.state}»`);
  if (ctx.refs?.head_sha !== p.headSha) {
    throw new Error(`голова MR изменилась (${String(ctx.refs?.head_sha).slice(0, 8)} вместо ${p.headSha.slice(0, 8)}) — треды легли бы мимо строк. Пришли ссылку ещё раз, проведу ревью заново`);
  }

  const all = await readJson<Record<string, Published>>(publishedFile(), {});
  const head = `${p.iid}:${p.headSha}`;
  const run = path.basename(p.archiveDir);
  // По этой голове уже опубликован другой прогон: новый публикуется как дополнение — только находки,
  // которых ещё нет в своих тредах, и свежее резюме по всем открытым находкам.
  const supplement = Boolean(all[head]?.summary) && all[head].archive !== run;
  const key = supplement ? `${head}:${run}` : head;
  const done = (all[key] ??= { threads: [], summary: false, button: null, archive: run });
  if (done.summary) throw new Error('это ревью уже опубликовано по этой голове, повторно не публикую');
  const save = () => writeJson(publishedFile(), all);

  // Треды MR как они есть сейчас: по ним видно, что закрыть, что открыть заново и что открыто помимо находок.
  const prior = await fetchPriorReview(p.iid);
  const otherOpen = prior?.otherOpen ?? [];

  const already: Finding[] = [];
  const duplicates = new Set<number>();
  if (supplement) {
    const own = prior?.threads.filter((t) => !t.closed) ?? [];
    review.findings.forEach((f, i) => {
      if (own.some((t) => sameSpot(t, f))) duplicates.add(i + 1);
    });
    for (const t of own) {
      already.push({
        label: t.label, needs_confirmation: false, path: t.path, line: t.line, line_side: 'new',
        body: t.body, short: shortOf(t.body),
      });
    }
    if (duplicates.size === review.findings.length && !done.threads.length) {
      throw new Error(review.findings.length
        ? 'по этой голове ревью уже опубликовано, все находки этого прогона там уже есть'
        : 'по этой голове ревью уже опубликовано, новых находок нет');
    }
  }

  const report: string[] = [];
  const recheck = (saved.recheck ?? []) as Recheck[];

  // Ре-ревью: сначала ответы в прошлые треды, потом новые находки и резюме.
  done.replies ??= [];
  for (const r of recheck) {
    if (done.replies.includes(r.key)) continue;
    try {
      await replyToThread(p.iid, r.discussionId, r.reply);
      done.replies.push(r.key);
      await save();
    } catch (e) {
      report.push(`:x: остановился на ответе в прошлый тред (${r.path ?? 'без строки'}): ${(e as Error).message}. Отправлено ответов: ${done.replies.length}. Напиши «да» ещё раз — продолжу с этого места.`);
      return report;
    }
  }
  if (recheck.length) {
    const open = recheck.filter((r) => r.open).length;
    report.push(`Ответил в ${recheck.length} прошлых тредов: закрыто ${recheck.length - open}, осталось открыто ${open}.`);
  }

  // Состояние тредов в GitLab приводится к итогам ревью: снятая находка закрывается, а закрытая
  // кем-то без исправления — открывается заново. Прошлые резюме закрываются: их сменит новое.
  const sync = threadSync(prior, recheck);
  let closedNow = 0;
  let reopened = 0;
  for (const [id, resolved] of sync) {
    try {
      await resolveThread(p.iid, id, resolved);
      resolved ? closedNow++ : reopened++;
    } catch (e) {
      report.push(`:warning: не удалось ${resolved ? 'закрыть' : 'открыть заново'} тред в GitLab: ${(e as Error).message}`);
    }
  }
  if (closedNow || reopened) {
    report.push(`Треды в GitLab: закрыто ${closedNow}` + (reopened ? `, открыто заново ${reopened}` : '') + '.');
  }

  const skipped = new Set([...except, ...duplicates]);
  const kept = review.findings.filter((_, i) => !skipped.has(i + 1));
  let inline = 0;
  let plain = 0;
  let probed = done.threads.length > 0;

  for (const [i, f] of review.findings.entries()) {
    const no = i + 1;
    if (skipped.has(no) || done.threads.includes(no)) continue;
    const line = threadLine(f, index);
    try {
      let anchored = false;
      if (line) {
        try {
          anchored = (await createThread(p.iid, f.body, ctx.refs, line)).anchored;
        } catch (e) {
          // GitLab отверг позицию — тред уходит без привязки, с местом в тексте.
          if (!/GitLab 400/.test((e as Error).message)) throw e;
          await createThread(p.iid, located(f));
        }
        // Первый инлайн — проба: привязка не легла, значит так же уплывут и остальные.
        if (!probed && !anchored && line) {
          done.threads.push(no);
          await save();
          report.push(`:warning: тред ${no} лёг без привязки к строке — остановился, остальные не публиковал. Напиши «да» ещё раз, чтобы продолжить без привязки, или разберёмся, что с позицией.`);
          return report;
        }
        probed = true;
      } else {
        await createThread(p.iid, located(f));
      }
      anchored ? inline++ : plain++;
      done.threads.push(no);
      await save();
    } catch (e) {
      report.push(`:x: остановился на треде ${no}: ${(e as Error).message}. Опубликовано тредов: ${inline + plain}. Напиши «да» ещё раз — продолжу с этого места.`);
      return report;
    }
  }

  const summary = renderSummary({
    iid: p.iid, headSha: p.headSha, review: { ...review, findings: [...already, ...kept] },
    draft: Boolean(saved.info?.draft), reviewer: config.reviewerUsername, recheck, otherOpen,
  });
  const verdict = verdictWith([...already, ...kept], recheck, otherOpen.length);
  try {
    const created = await createThread(p.iid, summary);
    done.summary = true;
    await save();
    // Резюме — тоже тред. При Approve открытых тредов быть не должно, поэтому оно сразу закрывается;
    // при Needs work остаётся открытым, пока его не сменит резюме следующего ревью.
    if (verdict === 'Approve' && created.id) {
      await resolveThread(p.iid, created.id, true).catch((e) => report.push(`:warning: не удалось закрыть тред резюме: ${(e as Error).message}`));
    }
  } catch (e) {
    report.push(`:x: треды опубликованы, резюме — нет: ${(e as Error).message}. Напиши «да» ещё раз.`);
    return report;
  }

  report.push(
    `Опубликовано в GitLab: ${inline} инлайн-тредов` + (plain ? `, ${plain} без привязки к строке` : '') +
      `, резюме с вердиктом **${verdict}**.` + (except.length ? ` Пропущены треды: ${except.join(', ')}.` : '') +
      (supplement ? ` Это дополнение к уже опубликованному ревью по той же голове${duplicates.size ? `; ${duplicates.size} находок там уже были` : ''}.` : ''),
  );

  // Кнопка — только назначенному ревьюеру чужого MR (REVIEW.md, п. 2). Approve — всегда человек.
  if (verdict === 'Approve') {
    report.push('Кнопку не ставлю: Approve — решение человека.');
  } else if (ctx.me === ctx.author) {
    report.push(`Кнопку не ставлю: @${ctx.me} — автор MR.`);
  } else if (!ctx.reviewers.includes(ctx.me)) {
    report.push(`Кнопку не ставлю: @${ctx.me} нет в ревьюерах MR, а добавлять себя регламент запрещает.`);
  } else {
    try {
      await requestChanges(p.iid);
      const state = await reviewerState(p.iid, ctx.me);
      done.button = state;
      await save();
      report.push(`Кнопка: Request changes (состояние @${ctx.me}: ${state}).`);
    } catch (e) {
      report.push(`:warning: кнопка не поставлена: ${(e as Error).message}`);
    }
  }
  return report;
}
