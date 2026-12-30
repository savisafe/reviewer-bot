import { config, redact } from './config.ts';

export interface MrRef {
  iid: number;
  url: string;
  /** Проект MR; у основного проекта поля нет. */
  project?: string;
}

export interface MrInfo {
  title: string;
  description: string;
  author: string;
  draft: boolean;
  state: string;
  sourceBranch: string;
  targetBranch: string;
  headSha: string;
  reviewers: string[];
  /** Чужие и свои треды: чтобы модель не дублировала уже поднятое. */
  discussions: { author: string; path: string | null; line: number | null; body: string; resolved: boolean }[];
  /** MR, уже влитые в ветку этого MR (свёрнутый стек). */
  mergedChildren: { iid: number; title: string; description: string }[];
}

/** Все ссылки на MR в тексте: наши — в mrs, чужие проекты — в foreign. */
export function parseMrUrls(text: string): { mrs: MrRef[]; foreign: number } {
  // Mattermost присылает вставленную ссылку как [текст](url) с экранированием: merge\\_requests.
  const re = /https?:\/\/([\w.-]+(?::\d+)?)\/([\w.\/-]+?)\/-\/merge_requests\/(\d+)/g;
  const mrs = new Map<string, MrRef>();
  let foreign = 0;
  for (const [, host, project, iid] of text.replace(/\\/g, '').matchAll(re)) {
    const known = host === config.gitlabHost ? config.projects.find((p) => p.path === project) : undefined;
    if (!known) foreign++;
    else mrs.set(`${project}!${iid}`, mrRef(Number(iid), known.path));
  }
  return { mrs: [...mrs.values()], foreign };
}

/** MR по номеру. project — путь проекта; без него — основной. */
export function mrRef(iid: number, project?: string): MrRef {
  const p = config.projects.find((x) => x.path === project) ?? config.projects[0];
  return { iid, url: `https://${config.gitlabHost}/${p.path}/-/merge_requests/${iid}`, ...(p.primary ? {} : { project: p.path }) };
}

/** Проект для номера, названного без ссылки: если все MR треда из одного проекта — он, иначе основной. */
export function projectOf(inThread: MrRef[]): string | undefined {
  const all = [...new Set(inThread.map((m) => m.project))];
  return all.length === 1 ? all[0] : undefined;
}

/** Номера MR, названные без ссылки: «!2202» — bang, голое «2202» (3–5 цифр) — plain. Ссылки не считаются. */
export function parseMrNumbers(text: string): { bang: number[]; plain: number[] } {
  const clean = text.replace(/\\/g, '').replace(/https?:\/\/\S+/g, ' ');
  const bang = [...clean.matchAll(/!(\d{1,6})(?!\d)/g)].map((m) => Number(m[1]));
  const plain = [...clean.matchAll(/(?<![\w!#.,:/-])(\d{3,5})(?![\w.,:/-]*\d)(?!\w)/g)].map((m) => Number(m[1]));
  return { bang: [...new Set(bang)], plain: [...new Set(plain)].filter((n) => !bang.includes(n)) };
}

/** Похоже ли сообщение на просьбу посмотреть MR ещё раз: «поправил», «глянь», «ревью». */
export function asksReview(text: string): boolean {
  // Упоминания вырезаются: в имени бота вроде «@team-reviewer» есть слово review.
  return /поправ|исправ|пофикс|фикс|обнов|запуш|залил|готов|передел|посмотри|глян|ревью|review|recheck|fix/i.test(text.replace(/@[\w.-]+/g, ' '));
}

/**
 * Какие MR имеет в виду сообщение без ссылки. thread — текст треда, в котором оно написано (пусто — не в треде).
 * Номер из треда берётся всегда; номер, которого в треде нет, — только с «!» или при прямом обращении к боту;
 * без номера — все MR треда, если сообщение просит посмотреть.
 */
export function pickMrs(message: string, thread: string, addressed: boolean): MrRef[] {
  const inThread = parseMrUrls(thread).mrs;
  const { bang, plain } = parseMrNumbers(message);
  const named = [...bang, ...plain];
  if (named.length) {
    // Номер из треда берётся со своей ссылкой; остальные названные — по номеру.
    const allowed = addressed ? named : named.filter((n) => bang.includes(n) || inThread.some((mr) => mr.iid === n));
    return allowed.map((n) => inThread.find((mr) => mr.iid === n) ?? mrRef(n, projectOf(inThread)));
  }
  return inThread.length && asksReview(message) ? inThread : [];
}

/** Первая ссылка на MR нашего проекта из произвольного текста. */
export function parseMrUrl(text: string): MrRef | { error: string } | null {
  const { mrs, foreign } = parseMrUrls(text);
  if (mrs.length) return mrs[0];
  return foreign ? { error: `пока умею только ${config.projectNames}` } : null;
}

/**
 * Текст заметки перед отправкой в GitLab. Его пишет модель, а публикуется он от имени ревьюера:
 * строка, начинающаяся с «/», сработала бы как быстрое действие (/approve, /merge), поэтому перед
 * слэшем ставится невидимый символ. Значения токенов вырезаются.
 */
export function safeNote(text: string): string {
  return redact(text).replace(/^([ \t]*)\//gm, '$1\u200B/');
}

async function request<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const note = body as { body?: unknown } | undefined;
  if (note && typeof note.body === 'string') body = { ...note, body: safeNote(note.body) };
  const res = await fetch(url, {
    method,
    headers: {
      'PRIVATE-TOKEN': config.gitlabToken,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    throw new Error(`GitLab ${res.status} на ${method} ${new URL(url).pathname.replace(/^.*\/merge_requests/, '…')}: ${text}`);
  }
  return (await res.json()) as T;
}

const api = <T>(pathname: string, method = 'GET', body?: unknown): Promise<T> =>
  request<T>(
    `https://${config.gitlabHost}/api/v4/projects/${encodeURIComponent(config.gitlabProject)}${pathname}`,
    method,
    body,
  );

/** Тред с находкой из прошлого ревью этого же аккаунта. */
export interface OwnThread {
  discussionId: string;
  label: 'BLOCKING' | 'MAJOR' | 'MINOR' | 'NIT';
  path: string | null;
  line: number | null;
  body: string;
  /** Тред закрыт (resolved) в GitLab — кем угодно. */
  resolved: boolean;
  /** Ответы в треде после находки: и автора MR, и свои прошлые «✅ / ❌». */
  replies: { author: string; body: string; own: boolean }[];
  /**
   * Находка снята, перепроверять не нужно: тред закрыл этот же аккаунт (бот или сам ревьюер) либо
   * последний свой ответ — «✅» и после него никто не возразил. Тред, закрытый кем-то другим без
   * такого ответа, снятым не считается — его закрытие перепроверяется.
   */
  closed: boolean;
  /** Находка без своего треда — строка в резюме; discussionId указывает на тред резюме. */
  inSummary?: boolean;
}

export interface PriorReview {
  me: string;
  /** Голова из заголовка последнего своего резюме. */
  prevHead: string | null;
  threads: OwnThread[];
  /** Свои резюме прошлых ревью: тоже треды GitLab, их закрывает бот. */
  summaries: { discussionId: string; resolved: boolean }[];
  /** Авторы открытых тредов, которые не находки и не резюме бота: чужие и написанные ревьюером вручную. */
  otherOpen: string[];
}

/** Разбирает треды MR: свои находки и голову прошлого резюме (REVIEW.md, п. 3 «Ре-ревью»). */
export function parsePriorReview(me: string, discussions: any[]): PriorReview {
  const threads: OwnThread[] = [];
  const summaries: PriorReview['summaries'] = [];
  const otherOpen: string[] = [];
  let prevHead: string | null = null;
  let prevAt = '';
  let summary: any = null;
  const byMe = (note: any): boolean => Boolean(note.resolved) && note.resolved_by?.username === me;
  for (const d of discussions) {
    const first = d.notes?.[0];
    if (!first || first.system) continue;
    const body = String(first.body ?? '');
    const own = first.author?.username === me;
    const isFinding = own && /^\*\*(BLOCKING|MAJOR|MINOR|NIT)\*\*/.test(body);
    const isSummary = own && body.startsWith('**Вердикт:');
    if (!isFinding && !isSummary) {
      if (first.resolvable && !first.resolved) otherOpen.push(first.author?.username ?? '');
      continue;
    }
    if (isSummary) summaries.push({ discussionId: d.id, resolved: Boolean(first.resolved) });
    const label = body.match(/^\*\*(BLOCKING|MAJOR|MINOR|NIT)\*\*/)?.[1] as OwnThread['label'] | undefined;
    if (label) {
      const replies = d.notes.slice(1).filter((n: any) => !n.system).map((n: any) => ({
        author: n.author?.username ?? '',
        body: String(n.body ?? '').slice(0, 1500),
        own: n.author?.username === me,
      }));
      const lastOwnAt = replies.findLastIndex((r: { own: boolean; body: string }) => r.own && /^(✅|❌)/.test(r.body));
      const accepted = lastOwnAt >= 0 && replies[lastOwnAt].body.startsWith('✅') &&
        !replies.slice(lastOwnAt + 1).some((r: { own: boolean }) => !r.own);
      threads.push({
        discussionId: d.id,
        label,
        path: first.position?.new_path ?? null,
        line: first.position?.new_line ?? first.position?.old_line ?? null,
        body: body.slice(0, 2000),
        resolved: Boolean(first.resolved),
        replies,
        closed: byMe(first) || accepted,
      });
      continue;
    }
    const head = body.startsWith('**Вердикт:') ? body.match(/голова `([0-9a-f]{40})`/)?.[1] : undefined;
    if (head && String(first.created_at) > prevAt) {
      prevHead = head;
      prevAt = String(first.created_at);
      summary = d;
    }
  }

  // Находки, которые живут только строкой в резюме: ревью опубликовали одним комментарием
  // либо прошлое ре-ревью оставило их открытыми («❌»). Ответ на них уходит в тред резюме.
  if (summary) {
    const first = summary.notes[0];
    const replies = summary.notes.slice(1).filter((n: any) => !n.system).map((n: any) => ({
      author: n.author?.username ?? '',
      body: String(n.body ?? '').slice(0, 4000),
      own: n.author?.username === me,
    }));
    for (const line of String(first.body ?? '').split('\n')) {
      const m = line.match(/^- (?:❌ )?\*\*(BLOCKING|MAJOR|MINOR|NIT)\*\* \(([^)]*)\):\s*(.+)$/);
      if (!m) continue;
      const loc = m[2].match(/`([^`:]+)(?::(\d+))?`/);
      const file = loc?.[1] ?? null;
      const lineNo = loc?.[2] ? Number(loc[2]) : null;
      // У той же находки есть свой тред: строка в резюме и в треде может расходиться на пару строк.
      const covered = threads.some((t) =>
        !t.inSummary && t.label === m[1] && t.path && file && t.path.endsWith(file) &&
        (t.line == null || lineNo == null || Math.abs(t.line - lineNo) <= 5));
      if (covered) continue;
      threads.push({
        discussionId: summary.id,
        label: m[1] as OwnThread['label'],
        path: file,
        line: lineNo,
        body: `**${m[1]}**: ${m[3]}`,
        resolved: Boolean(first.resolved),
        replies,
        // Резюме закрыл сам ревьюер — его находки без своих тредов сняты вместе с ним.
        closed: byMe(first),
        inSummary: true,
      });
    }
  }
  return { me, prevHead, threads, summaries, otherOpen };
}

/** Прошлое ревью этого аккаунта в MR. Без токена — null. */
export async function fetchPriorReview(iid: number): Promise<PriorReview | null> {
  if (!config.gitlabToken) return null;
  const me = await request<any>(`https://${config.gitlabHost}/api/v4/user`);
  const discussions: any[] = [];
  for (let page = 1; page <= 10; page++) {
    const chunk = await api<any[]>(`/merge_requests/${iid}/discussions?per_page=100&page=${page}`);
    discussions.push(...chunk);
    if (chunk.length < 100) break;
  }
  return parsePriorReview(me.username, discussions);
}

/** Закрывает (resolved) или заново открывает тред. */
export async function resolveThread(iid: number, discussionId: string, resolved: boolean): Promise<void> {
  await api(`/merge_requests/${iid}/discussions/${discussionId}`, 'PUT', { resolved });
}

/** Ответ в существующий тред. */
export async function replyToThread(iid: number, discussionId: string, body: string): Promise<void> {
  await api(`/merge_requests/${iid}/discussions/${discussionId}/notes`, 'POST', { body });
}

export interface DiffRefs {
  base_sha: string;
  start_sha: string;
  head_sha: string;
}

/** Строка диффа для инлайн-треда. Контекстной строке GitLab нужны оба номера. */
export interface ThreadLine {
  path: string;
  newLine?: number;
  oldLine?: number;
}

/** Состояние MR на момент публикации: рефы, автор, ревьюеры и логин владельца токена. */
export async function fetchPublishContext(iid: number): Promise<{
  refs: DiffRefs; state: string; author: string; reviewers: string[]; me: string;
}> {
  const [mr, me] = await Promise.all([
    api<any>(`/merge_requests/${iid}`),
    request<any>(`https://${config.gitlabHost}/api/v4/user`),
  ]);
  return {
    refs: mr.diff_refs,
    state: mr.state,
    author: mr.author?.username ?? '',
    reviewers: (mr.reviewers ?? []).map((r: any) => r.username),
    me: me.username,
  };
}

/**
 * Создаёт тред. С line — инлайн с вложенным position; возвращает, легла ли привязка:
 * GitLab при неверной позиции может молча создать обычный комментарий.
 */
export async function createThread(
  iid: number, body: string, refs?: DiffRefs, line?: ThreadLine,
): Promise<{ anchored: boolean; id: string }> {
  const payload: any = { body };
  if (refs && line) {
    payload.position = {
      position_type: 'text',
      base_sha: refs.base_sha,
      start_sha: refs.start_sha,
      head_sha: refs.head_sha,
      new_path: line.path,
      old_path: line.path,
      ...(line.newLine != null ? { new_line: line.newLine } : {}),
      ...(line.oldLine != null ? { old_line: line.oldLine } : {}),
    };
  }
  const d = await api<any>(`/merge_requests/${iid}/discussions`, 'POST', payload);
  const note = d.notes?.[0];
  return { anchored: note?.type === 'DiffNote' && Boolean(note.position), id: String(d.id ?? '') };
}

/** Кнопка Request changes. REST-эндпоинта нет — только GraphQL. */
export async function requestChanges(iid: number): Promise<void> {
  const res = await request<any>(`https://${config.gitlabHost}/api/graphql`, 'POST', {
    query: `mutation($path: ID!, $iid: String!) {
      mergeRequestRequestChanges(input: { projectPath: $path, iid: $iid }) { errors }
    }`,
    variables: { path: config.gitlabProject, iid: String(iid) },
  });
  const errors = [
    ...(res.errors ?? []).map((e: any) => e.message),
    ...(res.data?.mergeRequestRequestChanges?.errors ?? []),
  ];
  if (errors.length) throw new Error(errors.join('; '));
}

/** Состояние ревьюера после кнопки: requested_changes / reviewed / approved / unreviewed. */
export async function reviewerState(iid: number, username: string): Promise<string | null> {
  const list = await api<any[]>(`/merge_requests/${iid}/reviewers`);
  return list.find((r) => r.user?.username === username)?.state ?? null;
}

/** Метаданные MR. Без токена возвращает null — теневой режим работает на одном git. */
export async function fetchMrInfo(iid: number): Promise<MrInfo | null> {
  if (!config.gitlabToken) return null;
  const mr = await api<any>(`/merge_requests/${iid}`);
  const discussions = await api<any[]>(`/merge_requests/${iid}/discussions?per_page=100`);
  // Дочерние MR, уже влитые в ветку этого MR: их код — законная часть диффа.
  const children = await api<any[]>(
    `/merge_requests?state=merged&target_branch=${encodeURIComponent(mr.source_branch)}&per_page=50`,
  ).catch(() => []);
  return {
    mergedChildren: children.map((c) => ({ iid: c.iid, title: c.title, description: String(c.description ?? '').slice(0, 1500) })),
    title: mr.title,
    description: mr.description ?? '',
    author: mr.author?.username ?? '',
    draft: Boolean(mr.draft),
    state: mr.state,
    sourceBranch: mr.source_branch,
    targetBranch: mr.target_branch,
    headSha: mr.diff_refs?.head_sha ?? mr.sha,
    reviewers: (mr.reviewers ?? []).map((r: any) => r.username),
    discussions: discussions
      .filter((d) => d.notes?.[0] && !d.notes[0].system)
      .map((d) => {
        const n = d.notes[0];
        return {
          author: n.author?.username ?? '',
          path: n.position?.new_path ?? null,
          line: n.position?.new_line ?? n.position?.old_line ?? null,
          body: String(n.body ?? '').slice(0, 600),
          resolved: Boolean(n.resolved),
        };
      }),
  };
}

/** Состояние MR для напоминаний: открыт ли, какая голова и поставил ли пользователь Approve. */
export async function fetchApproval(iid: number, username: string): Promise<{ state: string; headSha: string; approved: boolean }> {
  const [mr, approvals] = await Promise.all([
    api<any>(`/merge_requests/${iid}`),
    api<any>(`/merge_requests/${iid}/approvals`).catch(() => null),
  ]);
  const approved = Boolean(approvals?.approved_by?.some((a: any) => a.user?.username === username));
  return { state: mr.state, headSha: mr.sha, approved };
}

/** Состояние MR, момент влития (мс) и кто влил — для сводки и сообщения тому, кто просил ревью. */
export async function fetchMerged(iid: number): Promise<MergeInfo> {
  const mr = await api<any>(`/merge_requests/${iid}`);
  return {
    state: mr.state, mergedAt: mr.merged_at ? Date.parse(mr.merged_at) : null,
    mergedBy: mr.merged_by?.username ?? mr.merge_user?.username ?? '',
    mergedByName: mr.merged_by?.name ?? mr.merge_user?.name ?? '',
    targetBranch: mr.target_branch ?? '',
  };
}

export interface MergeInfo {
  state: string;
  mergedAt: number | null;
  /** Логин GitLab того, кто влил; пусто — неизвестно. */
  mergedBy?: string;
  mergedByName?: string;
  targetBranch?: string;
}

/** Есть ли в тексте ссылка на задачу в трекере (по умолчанию Kaiten). */
export function hasTaskLink(text: string, pattern: string): boolean {
  try {
    return new RegExp(pattern, 'i').test(text.replace(/\\/g, ''));
  } catch {
    return false;
  }
}
