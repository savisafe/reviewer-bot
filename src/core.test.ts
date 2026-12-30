import assert from 'node:assert/strict';
import test from 'node:test';
import { annotateDiff, diffLineCount, indexDiff } from './diff.ts';
import { parseMrUrl, parseMrUrls } from './gitlab.ts';
import { mergeReviews, normalize, renderSummary, verdictOf } from './verdict.ts';
import { parseDecision, threadLine } from './publish.ts';
import { parsePriorReview } from './gitlab.ts';
import { groupBatch, relationOf } from './batch.ts';

test('groupBatch: MR одного автора — комплект, стек идёт снизу вверх', () => {
  const mr = (iid: number, author: string, source: string, target: string) =>
    ({ iid, url: '', info: { author, sourceBranch: source, targetBranch: target } as any });
  const groups = groupBatch([
    mr(2257, 'dev1', 'feat/tab', 'feat/consent'),
    mr(2300, 'dev2', 'fix/x', 'dev'),
    mr(2256, 'dev1', 'feat/consent', 'dev'),
    { iid: 2400, url: '', info: null },
  ]);
  assert.deepEqual(groups.map((g) => [g.author, g.items.map((i) => i.iid), g.stacked]), [
    ['dev1', [2256, 2257], true],
    [null, [2300], false],
    [null, [2400], false],
  ]);
  const [low, up] = groups[0].items;
  assert.equal(relationOf(up.info!, low.info!), 'lower');
  assert.equal(relationOf(low.info!, up.info!), 'upper');
  const flat = groupBatch([mr(1, 'a', 'f1', 'dev'), mr(2, 'a', 'f2', 'dev')])[0];
  assert.deepEqual([flat.items.map((i) => i.iid), flat.stacked], [[1, 2], false]);
});
import { buildRecheck, verdictWith } from './verdict.ts';

test('parsePriorReview: свои находки, закрытые треды и голова прошлого резюме', () => {
  const note = (author: string, body: string, extra: object = {}) => ({ author: { username: author }, body, ...extra });
  const sha = 'b'.repeat(40);
  const prior = parsePriorReview('me', [
    { id: 'd1', notes: [note('me', '**MINOR**: сброс инструментов', { position: { new_path: 'a.ts', new_line: 36 } }), note('dev', 'поправил')] },
    { id: 'd2', notes: [note('me', '**NIT**: порядок классов'), note('me', '✅ Перепроверено на голове `aaaaaaaa` — ок')] },
    { id: 'd3', notes: [note('other', '**MAJOR**: чужая находка')] },
    { id: 'd4', notes: [note('me', `**Вердикт: Needs work** — x\n\n## Код-ревью !7 — голова \`${sha}\``, { created_at: '2026-12-01' })] },
    { id: 'd5', notes: [note('me', 'просто комментарий')] },
  ]);
  assert.equal(prior.prevHead, sha);
  assert.deepEqual(prior.summaries, [{ discussionId: 'd4', resolved: false }]);
  assert.deepEqual(prior.threads.map((t) => [t.discussionId, t.label, t.closed]), [['d1', 'MINOR', false], ['d2', 'NIT', true]]);
  assert.deepEqual(prior.threads[0].replies, [{ author: 'dev', body: 'поправил', own: false }]);
  assert.equal(prior.threads[0].line, 36);
});

test('buildRecheck: формулировки регламента, молчание не закрывает, BLOCKING доводом не снимается', () => {
  const t = (label: string, body: string) => ({ discussionId: label, label, path: 'a.ts', line: 1, body }) as any;
  const r = buildRecheck(
    [t('MINOR', '**MINOR**: сброс. Детали.'), t('MAJOR', '**MAJOR**: гонка'), t('BLOCKING', '**BLOCKING**: секрет'), t('NIT', '**NIT**: имя')],
    [
      { index: 1, status: 'fixed', text: 'сброс убран в useX' },
      { index: 3, status: 'argument_accepted', text: 'ключ тестовый' },
      { index: 4, status: 'argument_accepted', text: 'так принято в модуле' },
    ],
    'c'.repeat(40),
  );
  assert.equal(r[0].reply, '✅ Перепроверено на голове `cccccccc` — сброс убран в useX');
  assert.equal(r[0].short, 'сброс.');
  assert.match(r[1].reply, /^❌ Не закрыто на голове `cccccccc`: /);
  assert.match(r[2].reply, /^❌ Довод не принят: BLOCKING доводом не снимается/);
  assert.equal(r[3].reply, '✅ Довод принят: так принято в модуле');
  assert.deepEqual(r.map((x) => x.open), [false, true, true, false]);
  assert.equal(verdictWith([], r), 'Needs work');
  assert.equal(verdictWith([], [r[0], r[3]]), 'Approve');
  // NIT — тоже открытый тред: промежуточного вердикта нет.
  assert.equal(verdictWith([{ label: 'NIT' }], [r[0]]), 'Needs work');
  // Чужой открытый тред не даёт Approve даже без находок.
  assert.equal(verdictWith([], [r[0], r[3]], 1), 'Needs work');
});

test('parseDecision: да / нет / исключения / номер MR', () => {
  assert.deepEqual(parseDecision('да'), { publish: true, except: [], iid: null, all: false });
  assert.deepEqual(parseDecision('Да, без 2 и 5'), { publish: true, except: [2, 5], iid: null, all: false });
  assert.deepEqual(parseDecision('публикуй 2256 кроме 4'), { publish: true, except: [4], iid: 2256, all: false });
  assert.deepEqual(parseDecision('нет'), { publish: false, except: [], iid: null, all: false });
  assert.deepEqual(parseDecision('не публикуй !2257'), { publish: false, except: [], iid: 2257, all: false });
  assert.deepEqual(parseDecision('да все'), { publish: true, except: [], iid: null, all: true });
  assert.deepEqual(parseDecision('Публикуй оба.'), { publish: true, except: [], iid: null, all: true });
  assert.equal(parseDecision('да, всего два')?.all, false);
  assert.equal(parseDecision('готово?'), null);
  assert.equal(parseDecision('данные устарели'), null);
  assert.equal(parseDecision('привет'), null);
});

test('threadLine: добавленная, контекстная, удалённая строка и строка вне дельты', () => {
  const idx = indexDiff(DIFF);
  const f = (over: object) => finding(over) as any;
  assert.deepEqual(threadLine(f({ line: 11 }), idx), { path: 'src/a.ts', newLine: 11 });
  assert.deepEqual(threadLine(f({ line: 10 }), idx), { path: 'src/a.ts', newLine: 10, oldLine: 10 });
  assert.deepEqual(threadLine(f({ line: 13 }), idx), { path: 'src/a.ts', newLine: 13, oldLine: 12 });
  assert.deepEqual(threadLine(f({ line: 11, line_side: 'old' }), idx), { path: 'src/a.ts', oldLine: 11 });
  assert.equal(threadLine(f({ line: 99 }), idx), null);
  assert.equal(threadLine(f({ path: null, line: null }), idx), null);
});

test('mergeReviews: объединение, дубли, менее строгая метка', () => {
  const idx = indexDiff(DIFF);
  const a = normalize({ overall: 'a', checked: ['a'], findings: [
    finding({ label: 'MAJOR', line: 11, short: 'сброс выбранных инструментов при смене ведущего' }),
  ] }, idx);
  const b = normalize({ overall: 'b', checked: ['b'], findings: [
    finding({ label: 'MINOR', line: 13, short: 'смена ведущего молча сбрасывает выбранные инструменты' }),
    finding({ label: 'NIT', path: 'src/new.ts', line: 1, short: 'лишний экспорт константы' }),
  ] }, idx);
  const m = mergeReviews([a, b]);
  assert.deepEqual(m.findings.map((f) => [f.label, f.path, f.foundIn]), [['MINOR', 'src/a.ts', 2], ['NIT', 'src/new.ts', 1]]);
  assert.equal(m.overall, 'b');
  assert.equal(verdictOf(m.findings), 'Needs work');
});

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,4 +10,5 @@ export function a() {
 const x = 1;
-const y = 2;
+const y = 3;
+const z = 4;
 return x;
 }
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const n = 1;
+--- not a header
`;

test('indexDiff: новые, контекстные и удалённые строки', () => {
  const idx = indexDiff(DIFF);
  assert.deepEqual([...idx.get('src/a.ts')!.newLines], [10, 11, 12, 13, 14]);
  assert.deepEqual([...idx.get('src/a.ts')!.oldLines], [11]);
  assert.deepEqual([...idx.get('src/new.ts')!.newLines], [1, 2]);
  assert.equal(diffLineCount(DIFF), 5);
});

const finding = (over: object) => ({
  label: 'MINOR', needs_confirmation: false, path: 'src/a.ts', line: 11, line_side: 'new',
  body: 'текст', short: 'суть', ...over,
});

test('verdictOf: Approve только без открытых тредов', () => {
  assert.equal(verdictOf([]), 'Approve');
  assert.equal(verdictOf([{ label: 'NIT' }]), 'Needs work');
  assert.equal(verdictOf([], 2), 'Needs work');
  assert.equal(verdictOf([{ label: 'NIT' }, { label: 'MINOR' }]), 'Needs work');
  assert.equal(verdictOf([{ label: 'BLOCKING' }]), 'Needs work');
});

test('normalize: метка в теле, привязка, сортировка', () => {
  const r = normalize({
    overall: 'ок',
    checked: [],
    findings: [
      finding({ label: 'NIT', line: 99 }),
      finding({ label: 'BLOCKING', needs_confirmation: true, body: 'BLOCKING: секрет' }),
      finding({ label: 'MAJOR', needs_confirmation: true, line: 11, line_side: 'old' }),
      finding({ path: null, line: null }),
    ],
  }, indexDiff(DIFF));
  assert.deepEqual(r.findings.map((f) => f.label), ['BLOCKING', 'MAJOR', 'MINOR', 'NIT']);
  assert.equal(r.findings[0].body, '**BLOCKING**: секрет');
  assert.equal(r.findings[1].body, '**MAJOR** (стоит подтвердить): текст');
  assert.deepEqual(r.findings.map((f) => f.anchored), [true, true, false, false]);
  assert.throws(() => normalize({ overall: '', checked: [], findings: [finding({ label: 'CRIT' })] }, new Map()));
});

test('renderSummary: вердикт первой строкой', () => {
  const review = normalize({ overall: 'Хорошо.', checked: ['типы'], findings: [finding({ label: 'NIT' })] }, indexDiff(DIFF));
  const s = renderSummary({ iid: 7, headSha: 'a'.repeat(40), review, draft: true, reviewer: 'lead' });
  assert.match(s.split('\n')[0], /^\*\*Вердикт: Needs work\*\* — \(Draft\) ревью бота/);
  assert.doesNotMatch(s, /Открытые треды/);
  const clean = { ...review, findings: [] };
  const blocked = renderSummary({ iid: 7, headSha: 'a'.repeat(40), review: clean, draft: false, reviewer: 'lead', otherOpen: ['bob', 'bob', 'eve'] });
  assert.match(blocked.split('\n')[0], /^\*\*Вердикт: Needs work\*\*/);
  assert.match(blocked, /в MR открыто тредов: 3 \(@bob, @eve\)/);
  assert.match(renderSummary({ iid: 7, headSha: 'a'.repeat(40), review: clean, draft: false, reviewer: 'lead' }).split('\n')[0], /^\*\*Вердикт: Approve\*\*/);
  assert.match(s, /## Код-ревью !7 — голова `a{40}`/);
});

test('parseMrUrl', () => {
  assert.deepEqual(parseMrUrl('глянь https://gitlab.example.com/group/project/-/merge_requests/2242/diffs пж'),
    { iid: 2242, url: 'https://gitlab.example.com/group/project/-/merge_requests/2242' });
  assert.ok('error' in (parseMrUrl('https://gitlab.example.com/group/other/-/merge_requests/5') as object));
  assert.deepEqual(
    parseMrUrl('[https://gitlab.example.com/group/project/-/merge\\_requests/2188](https://gitlab.example.com/group/project/-/merge_requests/2188)'),
    { iid: 2188, url: 'https://gitlab.example.com/group/project/-/merge_requests/2188' });
  assert.equal(parseMrUrl('привет'), null);
  const many = parseMrUrls('https://gitlab.example.com/group/project/-/merge_requests/2256 и https://gitlab.example.com/group/project/-/merge_requests/2257, ещё раз https://gitlab.example.com/group/project/-/merge_requests/2256 и https://gitlab.example.com/group/other/-/merge_requests/1');
  assert.deepEqual(many.mrs.map((m) => m.iid), [2256, 2257]);
  assert.equal(many.foreign, 1);
});

test('annotateDiff: номера строк файла, а не диффа', () => {
  const a = annotateDiff(DIFF).split('\n');
  assert.equal(a[0], '=== src/a.ts');
  assert.ok(a.includes('   10   const x = 1;'));
  assert.ok(a.includes('  (o11) - const y = 2;'));
  assert.ok(a.includes('   11 + const y = 3;'));
  assert.ok(a.includes('    2 + --- not a header'));
});

import { mentionsUser } from './mattermost.ts';

test('mentionsUser: ревьюер отмечен, а бот с похожим именем — нет', () => {
  assert.equal(mentionsUser('@alice глянь https://x/-/merge_requests/1', 'alice'), true);
  assert.equal(mentionsUser('Посмотри, @Alice.', 'alice'), true);
  assert.equal(mentionsUser('@alice-reviewer проведи ревью', 'alice'), false);
  assert.equal(mentionsUser('@alice2 привет', 'alice'), false);
  assert.equal(mentionsUser('@alice-reviewer и @alice', 'alice'), true);
  assert.equal(mentionsUser('без упоминаний', 'alice'), false);
});

import { formatDuration, parseAck, parseDigest, renderDigest, withinPingHours, type JournalEvent } from './followup.ts';
import { hasTaskLink } from './gitlab.ts';

test('сводка: команды, длительности и расчёт реакции', () => {
  assert.equal(parseDigest('сводка'), 7);
  assert.equal(parseDigest('/Сводка за 30'), 30);
  assert.equal(parseDigest('сводка по проекту'), 7);
  assert.equal(parseDigest('глянь ревью'), null);
  assert.equal(parseAck('стоп 2259'), 2259);
  assert.equal(parseAck('принял'), 'all');
  assert.equal(parseAck('стопка бумаг'), null);
  assert.equal(formatDuration(30_000), 'меньше минуты');
  assert.equal(formatDuration(95 * 60_000), '1 ч 35 мин');
  assert.equal(withinPingHours(new Date(2026, 11, 8, 10, 0), [9, 20]), true); // вторник
  assert.equal(withinPingHours(new Date(2026, 11, 8, 21, 0), [9, 20]), false);
  assert.equal(withinPingHours(new Date(2026, 11, 12, 10, 0), [9, 20]), false); // суббота

  const h = 3_600_000;
  const base = { title: 't', author: 'dev', requester: 'dev', counts: '', headSha: 'a', tokens: 1000, published: true };
  const events: JournalEvent[] = [
    { type: 'review', at: 1 * h, requestedAt: 1 * h - 600_000, iid: 10, verdict: 'Needs work', ...base },
    { type: 'review', at: 4 * h, requestedAt: 3 * h, iid: 10, verdict: 'Approve', ...base, headSha: 'b' },
    { type: 'resolved', at: 5 * h, iid: 10, pingedAt: 4 * h, pings: 2, how: 'approved' },
    { type: 'review', at: 6 * h, requestedAt: 6 * h - 300_000, iid: 11, verdict: 'Needs work', ...base },
  ];
  const text = renderDigest(events, [], 7 * h, 7);
  assert.match(text, /\*\*Ревью:\*\* 3 — Needs work: 2, Approve: 1/);
  assert.match(text, /до Approve:\*\* медиана 1 ч 0 мин/);
  assert.match(text, /после напоминаний: 1/);
  assert.match(text, /повторного запроса:\*\* медиана 2 ч 0 мин/);
  assert.match(text, /!10 @dev — этапов ревью: 2.*ждал правок: 2 ч 0 мин \(кругов правок: 1\)/);
  // влитый MR правок автора уже не ждёт
  assert.doesNotMatch(renderDigest(events, [], 7 * h, 7, new Map([["!11", { state: 'merged', mergedAt: 6.5 * h }]])), /Ждут правок автора/);
  assert.match(text, /Ждут правок автора: !11 @dev \(1 ч 0 мин\)/);
  assert.equal(renderDigest([], [], 7 * h, 7), 'За последние 7 дн. ревью не было.');
});

test('hasTaskLink: ссылка на Kaiten, в том числе экранированная Mattermost', () => {
  assert.equal(hasTaskLink('задача https://tracker.example.com/12345', 'tracker\\.example\\.com/'), true);
  assert.equal(hasTaskLink('[x](https://tracker\\.example\\.com/space/1/card/2)', 'tracker\\.example\\.com/'), true);
  assert.equal(hasTaskLink('https://gitlab.example.com/group/project/-/merge_requests/1', 'tracker\\.example\\.com/'), false);
});

import { parseMrNumbers, pickMrs } from './gitlab.ts';

test('MR без ссылки: номер и тред', () => {
  const url = (n: number) => `https://gitlab.example.com/group/project/-/merge_requests/${n}`;
  const thread = `@alice ревью ${url(2202)} и ${url(2204)} задача https://tracker.example.com/61234567`;
  assert.deepEqual(parseMrNumbers('поправил 2202, см. !2204 и https://tracker.example.com/61234'), { bang: [2204], plain: [2202] });
  assert.deepEqual(parseMrNumbers('созвон в 15:00, версия 1.2.345'), { bang: [], plain: [] });
  // Случай из чата: ответ в треде с номером.
  assert.deepEqual(pickMrs('@alice-reviewer @alice поправил 2202', thread, true).map((m) => m.iid), [2202]);
  // Без номера, но с просьбой — все MR треда; просто реплика — ничего.
  assert.deepEqual(pickMrs('@alice поправил', thread, false).map((m) => m.iid), [2202, 2204]);
  assert.deepEqual(pickMrs('@alice спасибо', thread, false), []);
  // Вне треда: голый номер — только при обращении к боту, «!номер» — всегда.
  assert.deepEqual(pickMrs('@alice-reviewer поправил 2202', '', true), [{ iid: 2202, url: url(2202) }]);
  assert.deepEqual(pickMrs('@alice поправил 2202', '', false), []);
  assert.deepEqual(pickMrs('@alice поправил !2202', '', false).map((m) => m.iid), [2202]);
});

import { pickRules } from './review.ts';

test('pickRules: тематические правила — только когда дифф затрагивает тему', () => {
  const all = ['.ai/workflows/REVIEW.md', '.ai/core/CODE_STYLE.md', '.ai/core/MOCKS.md', '.ai/core/CALCULATIONS_BACKEND.md', '.ai/workflows/CHANGE.md'];
  const plain = pickRules(all, ['src/ui/Title.tsx'], '+++ b/src/ui/Title.tsx\n+export const Title = () => <h1>Привет</h1>;');
  assert.deepEqual(plain.skip, ['.ai/core/MOCKS.md', '.ai/core/CALCULATIONS_BACKEND.md']);
  assert.deepEqual(plain.embed, ['.ai/workflows/REVIEW.md', '.ai/core/CODE_STYLE.md', '.ai/workflows/CHANGE.md']);
  const calc = pickRules(all, ['src/model/metrics.ts'], '+++ b/src/model/metrics.ts\n+const share = orders / views * 100;');
  assert.deepEqual(calc.skip, ['.ai/core/MOCKS.md']);
  const mock = pickRules(all, ['src/mocks/jam.ts'], '+++ b/src/mocks/jam.ts\n+export const jam = { id: 1 };');
  assert.deepEqual(mock.skip, ['.ai/core/CALCULATIONS_BACKEND.md']);
  // Арифметика только в тесте расчётом не считается.
  const t = pickRules(all, ['src/a.test.ts'], '+++ b/src/a.test.ts\n+expect(a * 2).toBe(4);');
  assert.ok(t.skip.includes('.ai/core/CALCULATIONS_BACKEND.md'));
});

import { splitAnnotated } from './diff.ts';

test('splitAnnotated: части по границам файлов', () => {
  const file = (name: string, n: number) => [`=== ${name}`, ...Array.from({ length: n }, (_, i) => `  ${i + 1} + x`)].join('\n');
  const text = ['', file('a.ts', 3), '', file('old.ts → b.ts', 3), '', file('big.ts', 20), '', file('c.ts', 2)].join('\n');
  const parts = splitAnnotated(text, 10);
  assert.deepEqual(parts.map((p) => p.files), [['a.ts', 'b.ts'], ['big.ts'], ['c.ts']]);
  assert.ok(parts[0].text.startsWith('=== a.ts'));
  assert.equal(splitAnnotated(text, 1000).length, 1);
});

import { sameSpot } from './publish.ts';

test('номера вне треда и дубли находок', () => {
  const url = (n: number) => `https://gitlab.example.com/group/project/-/merge_requests/${n}`;
  const thread = `ревью ${url(2202)} и ${url(2204)}`;
  // Случай из чата: один номер из треда, второй — новый.
  assert.deepEqual(pickMrs('@alice-reviewer 2202 уже смержили. я просил посмотреть 2203', thread, true).map((m) => m.iid), [2202, 2203]);
  assert.deepEqual(pickMrs('@alice 2202 смержили, гляньте 2203', thread, false).map((m) => m.iid), [2202]);
  assert.ok(sameSpot({ path: 'a.ts', line: 10 }, { path: 'a.ts', line: 12 }));
  assert.ok(!sameSpot({ path: 'a.ts', line: 10 }, { path: 'a.ts', line: 40 }));
  assert.ok(!sameSpot({ path: null, line: null }, { path: null, line: null }));
});

import { buildChatPrompt, cleanReply } from './chat.ts';
import { asksReview } from './gitlab.ts';

test('чат: упоминание бота не просьба о ревью, ответ без массовых упоминаний', () => {
  assert.ok(!asksReview('@alice-reviewer ты ничего не опубликовал. так и должно быть?'));
  assert.ok(asksReview('@alice-reviewer глянь ещё раз'));
  assert.equal(cleanReply(' Привет, @channel и @all '), 'Привет, channel и all');
  const prompt = buildChatPrompt({ author: 'bob', message: 'что с ним?', thread: [], addressed: false, botUsername: 'bot', state: [] });
  assert.match(prompt, /адресовано НЕ тебе/);
});

test('текст модели не становится быстрым действием GitLab и не выносит пароль из URL', async () => {
  const { safeNote } = await import('./gitlab.ts');
  const { redact } = await import('./config.ts');
  assert.equal(safeNote('ок\n/approve\n  /merge').includes('\n/approve'), false);
  assert.match(safeNote('путь src/a.ts и a/b'), /src\/a\.ts и a\/b/);
  assert.equal(redact('fatal: https://user:hunter2@gitlab.example.com/x.git'), 'fatal: https://***@gitlab.example.com/x.git');
});

test('объявления из диффа — кандидаты для поиска дублей', async () => {
  const { declaredNames } = await import('./context.ts');
  const diff = [
    '+export const formatPercent = (v: number) => v;',
    '+function buildColumns() {}',
    '+export default async function UserTable() {}',
    '+  const inner = 1;',
    '+type Props = {};',
    '-export const removedThing = 1;',
    ' export const untouched = 1;',
  ].join('\n');
  assert.deepEqual(declaredNames(diff), ['formatPercent', 'buildColumns', 'UserTable']);
});

test('строка покрытия различает новые файлы, открытые с диска и виденные только по диффу', async () => {
  const { coverageNote } = await import('./pipeline.ts');
  const diff = [
    'diff --git a/src/New.tsx b/src/New.tsx', 'new file mode 100644', '+export const New = 1;',
    'diff --git a/src/Old.tsx b/src/Old.tsx', '+x',
    'diff --git a/src/Seen.ts b/src/Seen.ts', '+y',
    'diff --git a/src/Old.test.tsx b/src/Old.test.tsx', '+z',
  ].join('\n');
  const trace = ['+ 3с  Read  code/src/Seen.ts:40', '+ 4с  Read  code/src/shared/util.ts', '+ 5с  Grep  «x» в code/src', '+ 6с  Glob  **/*.ts в code'];
  assert.equal(
    coverageNote(['src/New.tsx', 'src/Old.tsx', 'src/Seen.ts', 'src/Old.test.tsx'], diff, trace, 30),
    'покрытие: изменённых файлов с кодом — 3 (1 новых — целиком в диффе, 1 открыто с диска, 1 — только правки и ±30 строк вокруг); вне диффа открыто файлов: 1, поисков по репозиторию: 2',
  );
});

test('повторы одной находки склеиваются: остаётся привязанная к строке, метка — менее строгая', async () => {
  const { collapse } = await import('./dedupe.ts');
  const f = (label: string, path: string | null, line: number | null, anchored = false) =>
    ({ label, needs_confirmation: false, path, line, line_side: 'new', body: `тело ${label}`, short: 's', anchored }) as any;
  const out = collapse(
    [f('MAJOR', null, null), f('MINOR', 'a.ts', 5, true), f('MAJOR', 'b.ts', 9, true), f('NIT', 'c.ts', 1, true)],
    [[1, 2, 3], [4], [9, 4]],
  );
  assert.equal(out.length, 2);
  assert.deepEqual([out[0].label, out[0].path, out[0].line], ['MINOR', 'a.ts', 5]);
  assert.match(out[0].body, /То же замечание относится к: `b\.ts:9`\./);
  assert.equal(out[1].path, 'c.ts');
});

import { config, mrLabel, withProject } from './config.ts';
import { nextWorkStart, offHoursReply, withinWorkHours } from './followup.ts';

test('несколько проектов: ссылки, имена и настройки по проекту', () => {
  const { mrs, foreign } = parseMrUrls(
    'https://gitlab.example.com/group/project/-/merge_requests/7 https://gitlab.example.com/group/second-app/-/merge_requests/7 https://gitlab.example.com/group/other/-/merge_requests/7',
  );
  assert.equal(foreign, 1);
  assert.deepEqual(mrs.map((m) => m.project), [undefined, 'group/second-app']);
  assert.equal(mrLabel(7), '!7');
  assert.equal(mrLabel(7, 'group/second-app'), 'second-app!7');
  // Номер без ссылки в треде чужого проекта относится к этому проекту.
  const thread = 'https://gitlab.example.com/group/second-app/-/merge_requests/41';
  assert.equal(pickMrs('@alice-reviewer поправил 41', thread, true)[0].project, 'group/second-app');
  assert.equal(pickMrs('@alice-reviewer поправил 142', thread, true)[0].url, 'https://gitlab.example.com/group/second-app/-/merge_requests/142');
  assert.equal(config.targetBranch, 'main');
  withProject('group/second-app', () => {
    assert.equal(config.gitlabProject, 'group/second-app');
    assert.equal(config.targetBranch, 'trunk');
    assert.deepEqual(config.rulesFiles, ['REVIEW.md']);
    assert.equal(config.scope, 'second-app-');
  });
});

test('нерабочее время: когда бот возьмёт MR', () => {
  const at = (s: string) => new Date(s);
  const hours: [number, number] = [9, 20];
  assert.equal(withinWorkHours(at('2026-12-15T12:00:00'), hours), true); // вторник
  assert.equal(withinWorkHours(at('2026-12-15T21:00:00'), hours), false);
  assert.equal(withinWorkHours(at('2026-12-19T12:00:00'), hours), false); // суббота
  assert.equal(withinWorkHours(at('2026-12-19T12:00:00'), null), true);
  assert.equal(nextWorkStart(at('2026-12-18T21:00:00'), hours).getDate(), 21); // пятница вечер → понедельник
  assert.match(offHoursReply('!5', at('2026-12-15T21:00:00'), hours), /^Рабочий день закончен, ревью сейчас остановлены\. Возьму !5 завтра в 9:00/);
  assert.match(offHoursReply('!5', at('2026-12-15T07:00:00'), hours), /^Рабочий день ещё не начался, ревью сейчас остановлены\. Возьму !5 сегодня в 9:00/);
  assert.match(offHoursReply('!5', at('2026-12-18T21:00:00'), hours), /^Рабочий день закончен, ревью сейчас остановлены\. Возьму !5 в понедельник в 9:00/);
  assert.match(offHoursReply('!5', at('2026-12-19T12:00:00'), hours), /^Сегодня выходной, ревью сейчас остановлены\. Возьму !5 в понедельник/);
  assert.equal(parseDigest('сводка за месяц'), 30);
  assert.equal(parseDigest('сводка за 30 дней'), 30);
  assert.equal(parseDigest('сводка за неделю'), 7);
});

import { applyReviewerCheck, isNoReviewer, recheckReviewer, type Finding } from './verdict.ts';

test('ревьюер MR: находку ставит и закрывает код по полям GitLab', () => {
  const f = (path: string | null, body: string, label: Finding['label'] = 'MINOR'): Finding =>
    ({ label, needs_confirmation: false, path, line: null, line_side: 'new', body, short: '' });
  assert.equal(isNoReviewer(f(null, '**MAJOR**: у MR нет ревьюера; по регламенту его назначает автор')), true);
  assert.equal(isNoReviewer(f(null, '**MAJOR**: MR не в Draft, но ревьюер не назначен')), true);
  assert.equal(isNoReviewer(f('src/a.ts', '**MAJOR**: у MR нет ревьюера')), false);
  assert.equal(isNoReviewer(f(null, '**MINOR**: ветка смешивает две задачи, ревьюеру сложно')), false);

  const model = [f(null, '**MAJOR**: у MR нет ревьюера', 'MAJOR'), f('src/a.ts', '**MINOR**: x')];
  const none = { draft: false, reviewers: [] };
  assert.equal(applyReviewerCheck(model, { draft: false, reviewers: ['bob'] }, false).length, 1);
  assert.equal(applyReviewerCheck(model, { draft: true, reviewers: [] }, false).length, 1);
  assert.equal(applyReviewerCheck(model, none, true).length, 1);
  assert.deepEqual(applyReviewerCheck([model[1]], none, false).map((x) => x.label), ['MAJOR', 'MINOR']);

  // Модель поверила описанию — код решает по полю Reviewers; чужой индекс не трогается.
  const prior = [model[0], model[1]];
  const said = [{ index: 1, status: 'argument_accepted' as const, text: 'в описании указан' }, { index: 2, status: 'fixed' as const, text: 'ок' }];
  const status = (mr: { draft: boolean; reviewers: string[] }) =>
    recheckReviewer(prior, said, mr).sort((a, b) => a.index - b.index).map((c) => c.status);
  assert.deepEqual(status(none), ['not_fixed', 'fixed']);
  assert.deepEqual(status({ draft: false, reviewers: ['bob'] }), ['fixed', 'fixed']);
});

test('рабочие часы считаются в своём поясе, а не по часам машины', () => {
  const hours: [number, number] = [9, 18];
  const msk = 'Europe/Moscow';
  const at = (s: string) => new Date(`${s}+03:00`);
  assert.equal(withinWorkHours(at('2026-12-16T08:59:00'), hours, msk), false);
  assert.equal(withinWorkHours(at('2026-12-16T09:00:00'), hours, msk), true);
  assert.equal(withinWorkHours(at('2026-12-16T17:59:00'), hours, msk), true);
  assert.equal(withinWorkHours(at('2026-12-16T18:00:00'), hours, msk), false);
  // В Москве ещё воскресенье, восточнее уже понедельник.
  assert.equal(withinWorkHours(at('2026-12-20T23:30:00'), hours, msk), false);
  assert.match(offHoursReply('!5', at('2026-12-16T18:30:00'), hours, msk), /Возьму !5 завтра в 9:00 по Москве/);
  assert.match(offHoursReply('!5', at('2026-12-17T00:30:00'), hours, msk), /^Рабочий день ещё не начался.*сегодня в 9:00 по Москве/);
  assert.match(offHoursReply('!5', at('2026-12-18T18:30:00'), hours, msk), /в понедельник в 9:00 по Москве/);
  assert.match(offHoursReply('', at('2026-12-16T18:30:00'), hours, msk), /Вернусь завтра в 9:00 по Москве/);
});

import { mergedMessage, seedMergeWatch, tickMerged, trackMerge, type MergeWatch } from './merged.ts';

test('влитый MR: сообщение тому, кто просил ревью', async () => {
  const w: MergeWatch = { iid: 7, url: 'https://gitlab.example.com/group/project/-/merge_requests/7', title: 'fix', requester: 'alice', since: 1000 };
  const merged = { state: 'merged', mergedAt: 2000, mergedBy: 'bob', mergedByName: 'Боб', targetBranch: 'dev' };
  assert.match(mergedMessage(w, merged)!, /\[!7\]\(https:.*\) «fix» влит в `dev`\. Кто влил: Боб\./);
  // Влит до начала слежения, просивший влил сам, MR не влит — писать не о чем.
  assert.equal(mergedMessage(w, { ...merged, mergedAt: 500 }), null);
  assert.equal(mergedMessage(w, { ...merged, mergedBy: 'Alice' }), null);
  assert.equal(mergedMessage(w, { state: 'closed', mergedAt: null }), null);

  const list = trackMerge([w, { ...w, iid: 8 }, { ...w, iid: 9 }, { ...w, iid: 10 }], { ...w, since: 1500 });
  assert.equal(list.length, 4);
  const states: Record<number, { state: string; mergedAt: number | null }> = {
    7: merged, 8: { state: 'opened', mergedAt: null }, 9: { state: 'closed', mergedAt: null },
  };
  const sent: string[] = [];
  const done = await tickMerged(
    list, async (x, _i, text) => void sent.push(`${x.requester}: ${text}`), 3000,
    async (x) => states[x.iid] ?? Promise.reject(new Error('GitLab недоступен')),
  );
  // Влитый и закрытый сняты, открытый и непроверенный остаются; сообщение одно.
  assert.deepEqual(done.map((x) => x.iid).sort(), [7, 9]);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^alice: :tada:/);

  const seeded = seedMergeWatch([
    { type: 'review', at: 900, iid: 5, title: 't', author: 'a', requester: 'alice', verdict: 'Approve', counts: '', headSha: 'x', requestedAt: 1, tokens: 0, published: true },
    { type: 'ping', at: 900, iid: 5, n: 1 },
  ], 1000);
  assert.deepEqual(seeded.map((x) => [x.iid, x.requester, x.since]), [[5, 'alice', 1000]]);
});

import { readyMessage } from './followup.ts';

test('пинг ревьюеру: MR без открытых тредов', () => {
  const text = readyMessage({
    name: '!7', iid: 7, url: 'https://gitlab.example/mr/7', title: 'Фикс', author: 'bob', requester: 'alice',
    headSha: '0123456789abcdef', approve: 'glab mr approve 7 --sha 0123456789abcdef', repeatMin: 15,
  }).split('\n');
  assert.match(text[0], /^:white_check_mark: \[!7\]\(.+\) «Фикс» \(автор @bob\) готов к Approve — открытых тредов нет\.$/);
  assert.equal(text[1], 'Запросил @alice · голова `01234567`');
  assert.equal(text[2], 'Поставить: `glab mr approve 7 --sha 0123456789abcdef`');
  assert.match(text.at(-1)!, /«стоп 7»\.$/);
});

import path from 'node:path';
import { permissionPath } from './config.ts';
import { localArchive } from './publish.ts';

test('Windows: путь в правиле доступа и каталог прогона после переноса данных', () => {
  assert.equal(permissionPath('/Users/bot/data/runs/7', 'darwin'), '//Users/bot/data/runs/7');
  assert.equal(permissionPath('C:\\bot\\data\\runs\\7', 'win32'), '//c/bot/data/runs/7');
  assert.equal(permissionPath('d:/bot/data', 'win32'), '//d/bot/data');

  // Путь, сохранённый на другой машине, привязывается к здешнему каталогу данных по имени прогона.
  const here = path.join('data', 'reviews', '7-0123abcd-x1');
  assert.equal(localArchive('/Users/bot/review-agent/data/reviews/7-0123abcd-x1', 'data'), here);
  assert.equal(localArchive('C:\\bot\\data\\reviews\\7-0123abcd-x1', 'data'), here);
});

import { Mattermost, answeredAfter, type IncomingPost } from './mattermost.ts';

test('правка сообщения: упоминание, добавленное правкой, запускает обработку один раз', async () => {
  const thread = [{ id: 'p1', author: 'alice' }, { id: 'b1', author: 'bot' }, { id: 'p2', author: 'alice' }];
  assert.equal(answeredAfter(thread, 'p1', 'bot'), true);
  assert.equal(answeredAfter(thread, 'p2', 'bot'), false);
  assert.equal(answeredAfter(thread, 'нет такого', 'bot'), true);

  const mm = new Mattermost();
  mm.botId = 'bot-id';
  mm.botUsername = 'bot';
  let threadNow: { id: string; author: string; text: string }[] = [];
  mm.usernameOf = async () => 'alice';
  mm.thread = async () => threadNow;
  mm.api = (async (_m: string, pathname: string) => (pathname.startsWith('/channels/') ? { type: 'O' } : {})) as typeof mm.api;
  const got: IncomingPost[] = [];
  const feed = (event: string, post: Record<string, unknown>, data: Record<string, unknown> = {}) =>
    (mm as any).handle(JSON.stringify({ event, data: { post: JSON.stringify({ user_id: 'u1', channel_id: 'c1', create_at: 1000, ...post }), ...data } }), (p: IncomingPost) => got.push(p));

  // Написал без упоминания, потом дописал его правкой.
  await feed('posted', { id: 'p1', message: 'гляньте https://x/-/merge_requests/1' }, { channel_type: 'O', mentions: '[]' });
  assert.equal(got.at(-1)!.addressed, false);
  threadNow = [{ id: 'p1', author: 'alice', text: '' }];
  await feed('post_edited', { id: 'p1', message: '@bot гляньте https://x/-/merge_requests/1', edit_at: 5000 });
  assert.equal(got.length, 2);
  assert.deepEqual([got[1].addressed, got[1].direct, got[1].createdAt, got[1].rootId], [true, false, 5000, 'p1']);
  // Вторая правка того же сообщения уже ничего не запускает.
  await feed('post_edited', { id: 'p1', message: '@bot гляньте, пожалуйста https://x/-/merge_requests/1', edit_at: 6000 });
  assert.equal(got.length, 2);

  // Сообщение с упоминанием уже обработано как новое — его правка не повторяет ревью.
  await feed('posted', { id: 'p2', message: '@bot !2' }, { channel_type: 'O', mentions: '["bot-id"]' });
  await feed('post_edited', { id: 'p2', message: '@bot !2 срочно', edit_at: 7000 });
  assert.equal(got.length, 3);

  // После перезапуска памяти нет: спасает ответ бота в треде.
  threadNow = [{ id: 'p3', author: 'alice', text: '' }, { id: 'b3', author: 'bot', text: '' }];
  await feed('post_edited', { id: 'p3', message: '@bot !3', edit_at: 8000 });
  assert.equal(got.length, 3);

  // Без упоминания, без edit_at (закрепление), удалённое и собственное — мимо.
  threadNow = [];
  await feed('post_edited', { id: 'p4', message: 'просто текст', edit_at: 9000 });
  await feed('post_edited', { id: 'p5', message: '@bot !5' });
  await feed('post_edited', { id: 'p6', message: '@bot !6', edit_at: 9000, delete_at: 9500 });
  await feed('post_edited', { id: 'p7', message: '@bot !7', edit_at: 9000, user_id: 'bot-id' });
  assert.equal(got.length, 3);
});

import { threadSync } from './publish.ts';

test('треды GitLab: кто закрыл, что считать снятым и что бот закрывает или открывает заново', () => {
  const note = (author: string, body: string, extra: object = {}) => ({ author: { username: author }, body, resolvable: true, ...extra });
  const closedBy = (who: string) => ({ resolved: true, resolved_by: { username: who } });
  const prior = parsePriorReview('me', [
    // Бот ответил «✅», но тред в GitLab остался открытым — снят, нужно закрыть.
    { id: 'legacy', notes: [note('me', '**MINOR**: раз'), note('me', '✅ Перепроверено')] },
    // После «✅» автор возразил — снова на перепроверку.
    { id: 'argued', notes: [note('me', '**MINOR**: два'), note('me', '✅ Перепроверено'), note('dev', 'а вот и нет')] },
    // Автор закрыл сам, без ответа бота — закрытие перепроверяется.
    { id: 'byAuthor', notes: [note('me', '**NIT**: три', closedBy('dev')), note('dev', 'сделал')] },
    // Закрыл ревьюер (тот же аккаунт) — окончательно, даже после «❌».
    { id: 'byMe', notes: [note('me', '**MAJOR**: четыре', closedBy('me')), note('me', '❌ Не закрыто')] },
    { id: 'open', notes: [note('me', '**NIT**: пять')] },
    { id: 'oldSummary', notes: [note('me', `**Вердикт: Needs work** — x\n\n## Код-ревью !7 — голова \`${'a'.repeat(40)}\``, { created_at: '2026-12-01' })] },
    // Чужие и ручные треды ревьюера: открытые считаются, закрытые и неразрешаемые — нет.
    { id: 'f1', notes: [note('eve', 'вопрос по архитектуре')] },
    { id: 'f2', notes: [note('eve', 'уже решили', closedBy('eve'))] },
    { id: 'f3', notes: [note('me', 'мой ручной комментарий')] },
    { id: 'f4', notes: [note('bob', 'просто заметка', { resolvable: false })] },
    { id: 'sys', notes: [{ system: true, author: { username: 'eve' }, body: 'changed title', resolvable: false }] },
  ]);
  assert.deepEqual(
    prior.threads.map((t) => [t.discussionId, t.closed, t.resolved]),
    [['legacy', true, false], ['argued', false, false], ['byAuthor', false, true], ['byMe', true, true], ['open', false, false]],
  );
  assert.deepEqual(prior.otherOpen, ['eve', 'me']);
  assert.deepEqual(prior.summaries, [{ discussionId: 'oldSummary', resolved: false }]);

  // Перепроверка: возражение принято не было, закрытое автором не исправлено, «open» исправлен.
  const sync = threadSync(prior, [
    { discussionId: 'argued', open: true },
    { discussionId: 'byAuthor', open: true },
    { discussionId: 'open', open: false },
  ]);
  assert.deepEqual([...sync].sort(), [['byAuthor', false], ['legacy', true], ['oldSummary', true], ['open', true]]);
  // Без токена прошлого ревью нет — менять нечего.
  assert.equal(threadSync(null, []).size, 0);
});
