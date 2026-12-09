// Журнал событий, повторные пинги ревьюеру до Approve и сводка по скорости реакции.
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.ts';
import { fetchApproval, type MergeInfo } from './gitlab.ts';

export type JournalEvent =
  | {
      type: 'review'; at: number; iid: number; title: string; author: string; requester: string;
      verdict: string; counts: string; headSha: string;
      /** Когда пришло сообщение с просьбой о ревью. */
      requestedAt: number;
      tokens: number; published: boolean;
    }
  | { type: 'ping'; at: number; iid: number; n: number }
  | {
      type: 'resolved'; at: number; iid: number; pingedAt: number; pings: number;
      /** approved — ревьюер поставил Approve; ack — ответил боту; остальное — MR ушёл сам. */
      how: 'approved' | 'merged' | 'closed' | 'new_head' | 'ack' | 'gave_up';
    };

/** MR, по которому ревьюеру отправлен пинг «готов к Approve» и ждётся реакция. */
export interface Watch {
  iid: number;
  url: string;
  title: string;
  author: string;
  requester: string;
  headSha: string;
  pingedAt: number;
  lastPingAt: number;
  pings: number;
}

const journalFile = () => path.join(config.dataDir, 'journal.jsonl');
const watchFile = () => path.join(config.dataDir, 'watch.json');

export async function record(event: JournalEvent): Promise<void> {
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.appendFile(journalFile(), JSON.stringify(event) + '\n');
}

export async function readJournal(): Promise<JournalEvent[]> {
  let raw = '';
  try { raw = await fs.readFile(journalFile(), 'utf8'); } catch { return []; }
  return raw.split('\n').flatMap((line) => {
    try { return line ? [JSON.parse(line) as JournalEvent] : []; } catch { return []; }
  });
}

export async function loadWatch(): Promise<Watch[]> {
  try { return JSON.parse(await fs.readFile(watchFile(), 'utf8')) as Watch[]; } catch { return []; }
}

export async function saveWatch(list: Watch[]): Promise<void> {
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(watchFile(), JSON.stringify(list, null, 2));
}

export function formatDuration(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 1) return 'меньше минуты';
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} ч ${min % 60} мин`;
  return `${Math.floor(h / 24)} д ${h % 24} ч`;
}

/** Можно ли сейчас слать напоминание: только в рабочие часы из PING_HOURS, в будни. */
export function withinPingHours(now: Date, hours = config.pingHours): boolean {
  const day = now.getDay();
  if (day === 0 || day === 6) return false;
  return now.getHours() >= hours[0] && now.getHours() < hours[1];
}

/**
 * Один обход ожидающих MR: закрывает те, где ревьюер отреагировал или MR ушёл, остальным шлёт напоминание.
 * Возвращает обновлённый список.
 */
export async function tick(list: Watch[], send: (text: string) => Promise<unknown>, now = Date.now()): Promise<Watch[]> {
  const keep: Watch[] = [];
  for (const w of list) {
    let how: 'approved' | 'merged' | 'closed' | 'new_head' | 'gave_up' | null = null;
    try {
      const s = await fetchApproval(w.iid, config.reviewerUsername);
      if (s.approved) how = 'approved';
      else if (s.state === 'merged') how = 'merged';
      else if (s.state !== 'opened') how = 'closed';
      else if (s.headSha !== w.headSha) how = 'new_head';
    } catch (e) {
      console.error(`!${w.iid}: проверка Approve: ${(e as Error).message}`);
      keep.push(w);
      continue;
    }
    if (!how && w.pings >= config.pingMax && now - w.lastPingAt >= config.pingRepeatMs) how = 'gave_up';
    if (how) {
      await record({ type: 'resolved', at: now, iid: w.iid, pingedAt: w.pingedAt, pings: w.pings, how });
      if (how === 'new_head') {
        await send(`!${w.iid}: автор запушил новые коммиты после ревью — Approve по старой голове больше не актуален, напоминания снял. Нужен новый запрос ревью.`);
      } else if (how === 'gave_up') {
        await send(`!${w.iid} так и ждёт Approve уже ${formatDuration(now - w.pingedAt)} — больше не напоминаю. [Открыть MR](${w.url})`);
      }
      continue;
    }
    if (now - w.lastPingAt >= config.pingRepeatMs && withinPingHours(new Date(now))) {
      w.pings += 1;
      w.lastPingAt = now;
      await record({ type: 'ping', at: now, iid: w.iid, n: w.pings });
      await send(
        `:bell: Напоминание ${w.pings - 1}: [!${w.iid}](${w.url}) «${w.title}» (автор @${w.author}) ждёт Approve уже ${formatDuration(now - w.pingedAt)}.\n` +
          `Поставить: \`glab mr approve ${w.iid} --sha ${w.headSha}\` · не напоминать: «стоп ${w.iid}»`,
      );
    }
    keep.push(w);
  }
  return keep;
}

const median = (values: number[]): number | null => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

const stat = (values: number[]): string => {
  const m = median(values);
  return m == null ? 'нет данных' : `медиана ${formatDuration(m)}, максимум ${formatDuration(Math.max(...values))} (${values.length})`;
};

/** Сводка за последние days дней: скорость бота, реакция ревьюера на пинг, реакция авторов на замечания. */
/** Расход за период по архиву прогонов: токены по типам и стоимость, которую вернул claude. */
export interface Spend {
  runs: number;
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  costUsd: number;
}

/** Собирает расход из data/reviews/<прогон>/result.json за последние days дней. */
export async function loadSpend(now: number, days: number): Promise<Spend> {
  const dir = path.join(config.dataDir, 'reviews');
  const spend: Spend = { runs: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, costUsd: 0 };
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    try {
      const r = JSON.parse(await fs.readFile(path.join(dir, name, 'result.json'), 'utf8'));
      if (!r.tokens || !(Date.parse(r.at) >= now - days * 86_400_000)) continue;
      spend.runs += 1;
      spend.input += r.tokens.input ?? 0;
      spend.cacheWrite += r.tokens.cacheWrite ?? 0;
      spend.cacheRead += r.tokens.cacheRead ?? 0;
      spend.output += r.tokens.output ?? 0;
      spend.costUsd += r.costUsd ?? 0;
    } catch { /* прогон без результата */ }
  }
  return spend;
}

/** Строки сводки о расходе: сколько токенов каждого типа и сколько каждый стоит. */
export function renderSpend(s: Spend, prices = config.tokenPrices): string[] {
  const n = (v: number) => Math.round(v).toLocaleString('ru-RU');
  const parts: [string, number, number][] = [
    ['чтение из кэша', s.cacheRead, prices.cacheRead],
    ['запись в кэш', s.cacheWrite, prices.cacheWrite],
    ['ответы модели', s.output, prices.output],
    ['обычный ввод', s.input, prices.input],
  ];
  // Сумма — та, что вернул claude; по типам она раскладывается по ценам за миллион токенов.
  const raw = parts.reduce((sum, [, tokens, price]) => sum + (tokens * price) / 1e6, 0);
  const k = s.costUsd > 0 && raw > 0 ? s.costUsd / raw : 1;
  const cost = s.costUsd || raw;
  const total = s.input + s.cacheWrite + s.cacheRead + s.output;
  return [
    `**Токены:** ${n(total)}, прогонов: ${s.runs} — $${cost.toFixed(2)} по ценам API` +
      (s.runs ? `, в среднем $${(cost / s.runs).toFixed(2)} за прогон` : ''),
    ...parts.map(([name, tokens, price]) => `- ${name}: ${n(tokens)} — $${((tokens * price * k) / 1e6).toFixed(2)}`),
  ];
}

export function renderDigest(
  events: JournalEvent[], watch: Watch[], now: number, days: number, merged: Map<number, MergeInfo> = new Map(),
  spend: Spend | null = null,
): string {
  const since = now - days * 86_400_000;
  const reviews = events.filter((e) => e.type === 'review') as Extract<JournalEvent, { type: 'review' }>[];
  const recent = reviews.filter((e) => e.at >= since);
  const resolved = (events.filter((e) => e.type === 'resolved') as Extract<JournalEvent, { type: 'resolved' }>[])
    .filter((e) => e.at >= since);
  if (!recent.length && !resolved.length && !watch.length) return `За последние ${days} дн. ревью не было.`;

  const byVerdict = new Map<string, number>();
  for (const r of recent) byVerdict.set(r.verdict, (byVerdict.get(r.verdict) ?? 0) + 1);

  // Реакция автора: от публикации замечаний до следующего запроса ревью по тому же MR.
  const authorGaps: { iid: number; author: string; ms: number }[] = [];
  for (const r of recent) {
    if (r.verdict === 'Approve') continue;
    // Повторный прогон по тем же коммитам — не правки автора.
    const next = reviews.find((n) => n.iid === r.iid && n.requestedAt > r.at);
    if (next && next.headSha !== r.headSha) authorGaps.push({ iid: r.iid, author: r.author, ms: next.requestedAt - r.at });
  }
  // Ждём автора, только если вердикт требует правок, а MR ещё открыт.
  const noReply = recent.filter(
    (r) => r.verdict === 'Needs work' && !reviews.some((n) => n.iid === r.iid && n.requestedAt > r.at) &&
      (merged.get(r.iid)?.state ?? 'opened') === 'opened',
  );

  const approved = resolved.filter((e) => e.how === 'approved');
  const lines = [
    `**Сводка за ${days} дн.**`,
    '',
    `**Ревью:** ${recent.length}` +
      (byVerdict.size ? ` — ${[...byVerdict].map(([v, n]) => `${v}: ${n}`).join(', ')}` : ''),
    `**Бот, от просьбы до публикации:** ${stat(recent.map((r) => r.at - r.requestedAt))}`,
    ...(spend?.runs ? renderSpend(spend) : [`**Токены:** ${recent.reduce((n, r) => n + (r.tokens || 0), 0).toLocaleString('ru-RU')}`]),
    '',
    `**Ты, от пинга «готов к Approve» до Approve:** ${stat(approved.map((e) => e.at - e.pingedAt))}`,
  ];
  if (approved.length) {
    const reminded = approved.filter((e) => e.pings > 1).length;
    lines.push(`С первого пинга: ${approved.length - reminded}, после напоминаний: ${reminded}.`);
  }
  const other = resolved.filter((e) => e.how !== 'approved');
  if (other.length) {
    const names: Record<string, string> = {
      merged: 'влит без твоего Approve', closed: 'закрыт', new_head: 'автор запушил новое', ack: 'ты ответил боту', gave_up: 'не дождался',
    };
    const counts = new Map<string, number>();
    for (const e of other) counts.set(e.how, (counts.get(e.how) ?? 0) + 1);
    lines.push(`Без Approve: ${[...counts].map(([h, n]) => `${names[h] ?? h} — ${n}`).join(', ')}.`);
  }
  lines.push('', `**Авторы, от замечаний до повторного запроса:** ${stat(authorGaps.map((g) => g.ms))}`);
  if (noReply.length) {
    lines.push(`Ждут правок автора: ${noReply.map((r) => `!${r.iid} @${r.author} (${formatDuration(now - r.at)})`).join(', ')}.`);
  }
  // Путь каждого MR: сколько работал бот, сколько ждали правок, сколько от последних правок до влития.
  const iids = [...new Set(recent.map((r) => r.iid))];
  if (iids.length) {
    const toMerge: number[] = [];
    const rows: string[] = [];
    for (const iid of iids) {
      const all = reviews.filter((r) => r.iid === iid);
      const bot = all.reduce((n, r) => n + (r.at - r.requestedAt), 0);
      let fixes = 0;
      let rounds = 0;
      all.forEach((r, i) => {
        const next = all[i + 1];
        if (next && r.verdict !== 'Approve' && next.headSha !== r.headSha) { fixes += Math.max(0, next.requestedAt - r.at); rounds += 1; }
      });
      const last = all[all.length - 1];
      const info = merged.get(iid);
      let tail = 'статус в GitLab неизвестен';
      if (info?.mergedAt) {
        const ms = Math.max(0, info.mergedAt - last.requestedAt);
        toMerge.push(ms);
        tail = `${rounds ? 'от последних правок' : 'от запроса'} до влития ${formatDuration(ms)}`;
      } else if (info) {
        tail = info.state === 'opened'
          ? `не влит, с ${rounds ? 'последних правок' : 'запроса'} прошло ${formatDuration(now - last.requestedAt)}`
          : 'закрыт без влития';
      }
      rows.push(
        `- !${iid} @${last.author} — этапов ревью: ${all.length}, бот работал ${formatDuration(bot)} · ` +
          `ждал правок: ${rounds ? `${formatDuration(fixes)} (кругов правок: ${rounds})` : 'правок не было'} · ${tail}`,
      );
    }
    lines.push('', '**По MR:**', ...rows.slice(-15));
    if (toMerge.length) lines.push(`От последнего запроса до влития: ${stat(toMerge)}`);
  }
  if (watch.length) {
    lines.push('', '**Ждут твоего Approve сейчас:**');
    for (const w of watch) lines.push(`- [!${w.iid}](${w.url}) «${w.title}» @${w.author} — ${formatDuration(now - w.pingedAt)}, пингов: ${w.pings}`);
  }
  if (recent.length) {
    lines.push('', '**Последние ревью:**');
    for (const r of recent.slice(-10).reverse()) {
      lines.push(`- !${r.iid} @${r.author} — ${r.verdict}, запросил @${r.requester}, бот ответил за ${formatDuration(r.at - r.requestedAt)}`);
    }
  }
  return lines.join('\n');
}

const stamp = (at: number): string =>
  new Date(at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/** Хронология по журналу за days дней, по порядку: просьбы, ревью, пинги, чем закончилось. Только для ревьюера. */
export function renderTimeline(events: JournalEvent[], now: number, days = 7, max = 120): string[] {
  const since = now - days * 86_400_000;
  const how: Record<string, string> = {
    approved: 'ревьюер поставил Approve', merged: 'MR влит без Approve ревьюера', closed: 'MR закрыт',
    new_head: 'автор запушил новые коммиты, пинги сняты', ack: 'ревьюер ответил боту, пинги сняты', gave_up: 'бот перестал напоминать',
  };
  const rows: { at: number; text: string }[] = [];
  for (const e of events) {
    if (e.at < since) continue;
    if (e.type === 'review') {
      rows.push({ at: e.requestedAt, text: `!${e.iid} — @${e.requester} попросил ревью (автор MR @${e.author})` });
      rows.push({
        at: e.at,
        text: `!${e.iid} — бот закончил ревью по коммиту ${e.headSha.slice(0, 8)}: ${e.verdict}, ${e.counts}; ` +
          (e.published ? 'опубликовано в GitLab' : 'в GitLab не опубликовано'),
      });
    } else if (e.type === 'ping') {
      rows.push({ at: e.at, text: `!${e.iid} — ${e.n === 1 ? 'пинг ревьюеру «готов к Approve»' : `напоминание ревьюеру №${e.n - 1}`}` });
    } else {
      rows.push({ at: e.at, text: `!${e.iid} — ${how[e.how] ?? e.how}` });
    }
  }
  return rows.sort((a, b) => a.at - b.at).slice(-max).map((r) => `${stamp(r.at)} ${r.text}`);
}

/** «сводка», «сводка 30», «/сводка» → число дней; не команда → null. */
export function parseDigest(text: string): number | null {
  const m = text.trim().toLowerCase().match(/^\/?(?:сводка|статистика|аналитика)(?:\s+(?:за\s+)?(\d{1,3}))?(?![a-zа-яё0-9])/);
  return m ? Math.max(1, Number(m[1] ?? 7)) : null;
}

/** «стоп», «стоп 2259», «принял», «видел», «позже» → iid или 'all'; не команда → null. */
export function parseAck(text: string): number | 'all' | null {
  const t = text.trim().toLowerCase();
  if (!/^(стоп|принял|видел|позже|хватит|не напоминай)(?![a-zа-яё])/.test(t)) return null;
  const m = t.match(/!?(\d{3,})/);
  return m ? Number(m[1]) : 'all';
}
