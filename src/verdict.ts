import type { DiffIndex } from './diff.ts';

export const LABELS = ['BLOCKING', 'MAJOR', 'MINOR', 'NIT'] as const;
export type Label = (typeof LABELS)[number];
export type Verdict = 'Approve' | 'Needs work';

export interface Finding {
  label: Label;
  needs_confirmation: boolean;
  path: string | null;
  line: number | null;
  line_side: 'new' | 'old';
  body: string;
  short: string;
  /** Проставляет код: есть ли строка в дельте, то есть можно ли привязать инлайн-тред. */
  anchored?: boolean;
  /** Проставляет код: в скольких проходах из passes находка встретилась. */
  foundIn?: number;
  passes?: number;
}

export const THREAD_STATUSES = ['fixed', 'not_fixed', 'argument_accepted', 'argument_rejected'] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];

/** Ре-ревью: результат перепроверки одной прошлой находки. index — номер из промпта, с 1. */
export interface ThreadCheck {
  index: number;
  status: ThreadStatus;
  text: string;
}

export interface ModelReview {
  overall: string;
  findings: Finding[];
  checked: string[];
  threads?: ThreadCheck[];
}

const isOpen = (status: ThreadStatus): boolean => status === 'not_fixed' || status === 'argument_rejected';

/** Схема ответа; при ре-ревью обязателен ещё и список threads. */
export const reviewSchema = (withThreads: boolean) => ({
  ...REVIEW_SCHEMA,
  ...(withThreads
    ? {
        required: [...REVIEW_SCHEMA.required, 'threads'],
        properties: {
          ...REVIEW_SCHEMA.properties,
          threads: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['index', 'status', 'text'],
              properties: {
                index: { type: 'integer' },
                status: { type: 'string', enum: [...THREAD_STATUSES] },
                text: { type: 'string' },
              },
            },
          },
        },
      }
    : {}),
});

/** Перепроверенная прошлая находка: что ответить в её тред и осталась ли она открытой. */
export interface Recheck {
  /** Уникален в пределах ревью: в одном треде резюме может быть несколько находок. */
  key: string;
  discussionId: string;
  label: Label;
  path: string | null;
  line: number | null;
  status: ThreadStatus;
  open: boolean;
  /** Готовый текст ответа в тред — формулировки из REVIEW.md, п. 3. */
  reply: string;
  short: string;
}

/**
 * Собирает ответы в прошлые треды. Находка без ответа модели считается незакрытой:
 * молчание не снимает замечание. BLOCKING доводом не снимается.
 */
export function buildRecheck(
  prior: { discussionId: string; label: Label; path: string | null; line: number | null; body: string; inSummary?: boolean }[],
  checks: ThreadCheck[],
  headSha: string,
): Recheck[] {
  const sha8 = headSha.slice(0, 8);
  return prior.map((t, i) => {
    const check = checks.find((c) => c.index === i + 1);
    let status: ThreadStatus = check?.status ?? 'not_fixed';
    let text = check?.text.trim() || 'перепроверить не удалось, находка остаётся открытой';
    if (t.label === 'BLOCKING' && status === 'argument_accepted') {
      status = 'argument_rejected';
      text = `BLOCKING доводом не снимается — только исправлением или доказательством, что дефекта нет. ${text}`;
    }
    const reply =
      status === 'fixed' ? `✅ Перепроверено на голове \`${sha8}\` — ${text}`
      : status === 'not_fixed' ? `❌ Не закрыто на голове \`${sha8}\`: ${text}`
      : status === 'argument_accepted' ? `✅ Довод принят: ${text}`
      : `❌ Довод не принят: ${text}`;
    const short = t.body.replace(/^\*\*[A-Z]+\*\*(?: \(стоит подтвердить\))?:?\s*/, '').split(/(?<=[.!?])\s/)[0].slice(0, 140);
    // Несколько находок из одного резюме отвечают в один тред — каждую подписываем местом в коде.
    const where = t.inSummary ? `**${t.label}** ${t.path ? `\`${t.path}${t.line != null ? `:${t.line}` : ''}\`` : ''} — ` : '';
    return {
      key: `${t.discussionId}#${i + 1}`,
      discussionId: t.discussionId, label: t.label, path: t.path, line: t.line,
      status, open: isOpen(status), reply: where + reply, short,
    };
  });
}

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['overall', 'findings', 'checked'],
  properties: {
    overall: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'needs_confirmation', 'path', 'line', 'line_side', 'body', 'short'],
        properties: {
          label: { type: 'string', enum: [...LABELS] },
          needs_confirmation: { type: 'boolean' },
          path: { type: ['string', 'null'] },
          line: { type: ['integer', 'null'] },
          line_side: { type: 'string', enum: ['new', 'old'] },
          body: { type: 'string' },
          short: { type: 'string' },
        },
      },
    },
    checked: { type: 'array', items: { type: 'string' } },
  },
} as const;

/** Проверяет ответ модели и приводит находки к виду, пригодному для публикации. */
export function normalize(raw: unknown, index: DiffIndex): ModelReview {
  const r = raw as ModelReview;
  if (!r || typeof r.overall !== 'string' || !Array.isArray(r.findings) || !Array.isArray(r.checked)) {
    throw new Error('ответ модели не соответствует схеме');
  }
  const findings = r.findings.map((f, i): Finding => {
    if (!LABELS.includes(f.label)) throw new Error(`находка ${i + 1}: неизвестная метка «${f.label}»`);
    if (typeof f.body !== 'string' || !f.body.trim()) throw new Error(`находка ${i + 1}: пустой текст`);
    // У BLOCKING «стоит подтвердить» не бывает (REVIEW.md, «Метки»).
    const needsConfirmation = f.label === 'BLOCKING' || f.label === 'NIT' ? false : Boolean(f.needs_confirmation);
    let body = f.body.trim().replace(new RegExp(`^\\**(${LABELS.join('|')})\\**[\\s:—-]*`), '');
    body = body.replace(/^\(стоит подтвердить\)[\s:—-]*/i, '');
    body = `**${f.label}**${needsConfirmation ? ' (стоит подтвердить)' : ''}: ${body}`;

    const lines = f.path ? index.get(f.path) : undefined;
    const side = f.line_side === 'old' ? 'old' : 'new';
    const anchored = Boolean(
      lines && f.line != null && (side === 'old' ? lines.oldLines : lines.newLines).has(f.line),
    );
    return { ...f, needs_confirmation: needsConfirmation, line_side: side, body, anchored };
  });
  findings.sort((a, b) => LABELS.indexOf(a.label) - LABELS.indexOf(b.label));
  const threads = Array.isArray(r.threads)
    ? r.threads.filter((t) => Number.isInteger(t?.index) && THREAD_STATUSES.includes(t.status) && typeof t.text === 'string')
    : undefined;
  return { overall: r.overall.trim(), findings, checked: r.checked.filter(Boolean), ...(threads ? { threads } : {}) };
}

/** Находка «у MR нет ревьюера»: без строки, о назначении ревьюера. */
export const isNoReviewer = (f: { path: string | null; body: string }): boolean =>
  !f.path && /(?:нет|без|не назначен\S*|отсутствует)\s+(?:назначенн\S+\s+)?ревьюер|ревьюер\S*\s+(?:в MR\s+)?(?:не назначен|нет(?=[\s,.;:]|$)|отсутствует)/i.test(f.body.split('\n')[0]);

/** Что известно о ревьюерах из GitLab. */
export interface ReviewerState { draft: boolean; reviewers: string[] }

/**
 * Наличие ревьюера — поле GitLab, а не суждение: находку ставит код, версия модели отбрасывается.
 * raised — такой тред в MR уже открыт, второй не нужен.
 */
export function applyReviewerCheck(findings: Finding[], mr: ReviewerState, raised: boolean): Finding[] {
  const rest = findings.filter((f) => !isNoReviewer(f));
  if (mr.draft || mr.reviewers.length || raised) return rest;
  const finding: Finding = {
    label: 'MAJOR', needs_confirmation: false, path: null, line: null, line_side: 'new', anchored: false,
    body: '**MAJOR**: у MR нет ревьюера. По регламенту его назначает автор, когда MR готов, — без этого вердикт кнопкой не ставится и ревью не учитывается. Назначь ревьюера в GitLab или верни MR в Draft.',
    short: 'у MR нет ревьюера, хотя он не Draft',
  };
  return [...rest, finding].sort((a, b) => LABELS.indexOf(a.label) - LABELS.indexOf(b.label));
}

/** Ре-ревью: прошлую находку «нет ревьюера» закрывает или оставляет открытой тоже код — по полям GitLab. */
export function recheckReviewer(
  prior: { path: string | null; body: string }[], checks: ThreadCheck[], mr: ReviewerState,
): ThreadCheck[] {
  const out = checks.filter((c) => !prior[c.index - 1] || !isNoReviewer(prior[c.index - 1]));
  prior.forEach((t, i) => {
    if (!isNoReviewer(t)) return;
    out.push(
      mr.reviewers.length ? { index: i + 1, status: 'fixed', text: `в GitLab назначен ревьюер: ${mr.reviewers.map((r) => `\`${r}\``).join(', ')}.` }
      : mr.draft ? { index: i + 1, status: 'fixed', text: 'MR в Draft, ревьюер пока не требуется.' }
      : { index: i + 1, status: 'not_fixed', text: 'в поле Reviewers в GitLab по-прежнему никого нет; упоминания в описании недостаточно.' },
    );
  });
  return out;
}

/**
 * Вердикт выводится механически: Approve — только когда открытых тредов нет вовсе. Любая находка,
 * включая NIT, — это открытый тред, поэтому промежуточного «Approve with comments» нет.
 * otherOpen — открытые треды MR, которые не находки бота: чужие и написанные ревьюером вручную.
 */
export function verdictOf(findings: Pick<Finding, 'label'>[], otherOpen = 0): Verdict {
  return findings.length || otherOpen > 0 ? 'Needs work' : 'Approve';
}

export function countLabels(findings: Pick<Finding, 'label'>[]): string {
  return LABELS.map((l) => `${findings.filter((f) => f.label === l).length} ${l}`).join(' · ');
}

const where = (f: Finding): string => {
  if (!f.path) return 'без строки — отдельный тред';
  const loc = f.line != null ? `${f.path}:${f.line}` : f.path;
  return f.anchored ? `\`${loc}\`, инлайн-тред` : `\`${loc}\`, вне дельты — отдельный тред`;
};

export interface SummaryInput {
  iid: number;
  headSha: string;
  review: ModelReview;
  draft: boolean;
  reviewer: string;
  /** Ре-ревью: перепроверенные прошлые находки. */
  recheck?: Recheck[];
  /** Авторы открытых тредов MR, которые не находки бота. */
  otherOpen?: string[];
}

/** При ре-ревью вердикт считается по ВСЕМ открытым тредам: новые находки, незакрытые прошлые и чужие. */
export const verdictWith = (findings: Pick<Finding, 'label'>[], recheck: Recheck[] = [], otherOpen = 0): Verdict =>
  verdictOf([...findings, ...recheck.filter((r) => r.open)], otherOpen);

/** Строка об открытых тредах, которые не находки бота: «2 (@alice, @bob)». */
export function otherOpenNote(authors: string[]): string {
  const names = [...new Set(authors.filter(Boolean))].map((a) => `@${a}`);
  return `${authors.length}${names.length ? ` (${names.join(', ')})` : ''}`;
}

/** Резюме по шаблону из REVIEW.md: вердикт — первой строкой. */
export function renderSummary({ iid, headSha, review, draft, reviewer, recheck = [], otherOpen = [] }: SummaryInput): string {
  const verdict = verdictWith(review.findings, recheck, otherOpen.length);
  const tail = [draft ? '(Draft)' : '', `ревью бота, финальное решение за @${reviewer || 'ревьюер'}`]
    .filter(Boolean).join(' ');
  const out = [
    `**Вердикт: ${verdict}** — ${recheck.length ? 'ре-ревью, ' : ''}${tail}`,
    '',
    `## Код-ревью !${iid} — голова \`${headSha}\``,
    '',
    review.overall,
    '',
    ...(recheck.length
      ? [
          '### Перепроверка прошлых находок',
          ...recheck.map((r) => {
            const loc = r.path ? `\`${r.path}${r.line != null ? `:${r.line}` : ''}\`` : 'без строки';
            return `- ${r.open ? '❌' : '✅'} **${r.label}** (${loc}): ${r.short}`;
          }),
          '',
        ]
      : []),
    recheck.length ? '### Новые находки' : '### Находки',
    ...(review.findings.length
      ? review.findings.map((f) => `- **${f.label}** (${where(f)}): ${f.short}`)
      : ['- нет']),
    '',
    ...(otherOpen.length
      ? [
          '### Открытые треды',
          `- Кроме находок этого ревью в MR открыто тредов: ${otherOpenNote(otherOpen)}. Approve — когда открытых тредов не останется.`,
          '',
        ]
      : []),
    '### Проверено',
    ...(review.checked.length ? review.checked.map((c) => `- ${c}`) : ['- —']),
  ];
  return out.join('\n');
}

/** Полный текст для теневого режима: резюме и тела будущих тредов. */
export function renderShadowReport(input: SummaryInput): string {
  const threads = input.review.findings.map((f, i) => {
    const loc = f.path ? `${f.path}${f.line != null ? `:${f.line}` : ''}` : 'без строки';
    const seen = f.passes && f.passes > 1 ? ` · найдено в ${f.foundIn} из ${f.passes} проходов` : '';
    return `**Тред ${i + 1}** — \`${loc}\`${f.anchored ? '' : ' (не инлайн)'}${seen}\n${f.body}`;
  });
  const replies = (input.recheck ?? []).map((r) => {
    const loc = r.path ? `${r.path}${r.line != null ? `:${r.line}` : ''}` : 'без строки';
    return `**Ответ в тред** — \`${loc}\` · ${r.label}\n${r.reply}`;
  });
  return [
    renderSummary(input),
    ...(replies.length ? ['', '---', '', replies.join('\n\n')] : []),
    ...(threads.length ? ['', '---', '', threads.join('\n\n')] : []),
  ].join('\n');
}

const words = (s: string): Set<string> =>
  new Set(s.toLowerCase().match(/[a-zа-яё0-9_]{4,}/gi) ?? []);

/** Одна и та же находка в двух проходах: тот же файл и близкая строка, либо похожая суть. */
function sameFinding(a: Finding, b: Finding): boolean {
  // Склеиваем осторожно: лишний дубль треда безобиднее, чем находка, потерянная в чужой.
  if (a.path !== b.path) return false;
  if (a.path && a.line != null && b.line != null && Math.abs(a.line - b.line) <= 10) return true;
  const wa = words(`${a.short} ${a.body}`);
  const wb = words(`${b.short} ${b.body}`);
  let common = 0;
  for (const w of wa) if (wb.has(w)) common++;
  return common / Math.max(1, Math.min(wa.size, wb.size)) >= 0.5;
}

/**
 * Объединяет несколько проходов ревью: находки складываются, дубли склеиваются.
 * При разных метках у одной находки берётся менее строгая — так велит REVIEW.md
 * («сомневаешься между MAJOR и MINOR → MINOR»). foundIn — в скольких проходах она встретилась.
 */
export function mergeReviews(reviews: ModelReview[]): ModelReview {
  const passes = reviews.length;
  const merged: Finding[] = [];
  for (const review of reviews) {
    for (const f of review.findings) {
      const twin = merged.find((m) => sameFinding(m, f));
      if (!twin) {
        merged.push({ ...f, foundIn: 1, passes });
        continue;
      }
      const foundIn = (twin.foundIn ?? 1) + 1;
      // Менее строгая метка; при равных — версия, привязанная к строке диффа.
      const softer = LABELS.indexOf(f.label) > LABELS.indexOf(twin.label);
      const better = softer || (f.label === twin.label && f.anchored && !twin.anchored);
      Object.assign(twin, better ? f : {}, { foundIn, passes });
    }
  }
  merged.sort((a, b) => LABELS.indexOf(a.label) - LABELS.indexOf(b.label));
  // Общая оценка и «Проверено» — от прохода, который нашёл больше: он смотрел глубже.
  const lead = [...reviews].sort((a, b) => b.findings.length - a.findings.length)[0];

  // Перепроверка прошлых находок: если проходы разошлись, находка остаётся открытой.
  const byIndex = new Map<number, ThreadCheck>();
  for (const review of reviews) {
    for (const t of review.threads ?? []) {
      const seen = byIndex.get(t.index);
      if (!seen || (isOpen(t.status) && !isOpen(seen.status))) byIndex.set(t.index, t);
    }
  }
  const threads = [...byIndex.values()].sort((a, b) => a.index - b.index);
  return { overall: lead.overall, findings: merged, checked: lead.checked, ...(threads.length ? { threads } : {}) };
}
