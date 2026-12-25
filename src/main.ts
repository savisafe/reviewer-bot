// Пилот: ревью сразу публикуется в GitLab, итог — в треде под запросом, полный текст — автору MR в личку.
import fs from 'node:fs/promises';
import path from 'node:path';
import { config, mrKey, mrLabel, projectField, withProject } from './config.ts';
import { fetchMerged, hasTaskLink, mrRef, parseMrNumbers, parseMrUrls, pickMrs, projectOf, type MergeInfo } from './gitlab.ts';
import { decide } from './chat.ts';
import {
  formatDuration, loadSpend, loadWatch, offHoursReply, parseAck, parseDigest, readJournal, readyMessage, record, renderDigest, renderTimeline, saveWatch, tick,
  withinWorkHours, type JournalEvent, type Watch,
} from './followup.ts';
import { Mattermost, type IncomingPost } from './mattermost.ts';
import { loadMergeWatch, saveMergeWatch, seedMergeWatch, tickMerged, trackMerge, type MergeWatch } from './merged.ts';
import { planBatch, type BatchGroup } from './batch.ts';
import type { MrRef } from './gitlab.ts';
import { formatTokens, Refusal, reviewMr, type ReviewResult, type Sibling } from './pipeline.ts';
import { loadPending, parseDecision, publishReview, savePending, type Pending } from './publish.ts';

for (const [name, value] of Object.entries({
  GITLAB_HOST: config.gitlabHost,
  GITLAB_PROJECT: config.gitlabProject,
  MATTERMOST_URL: config.mattermostUrl,
  MATTERMOST_BOT_TOKEN: config.mattermostToken,
  REVIEWER_USERNAME: config.reviewerUsername,
})) {
  if (!value) {
    console.error(`Не задано ${name} — см. .env.example`);
    process.exit(2);
  }
}

const logError = (what: string) => (e: unknown) => console.error(`${what}: ${(e as Error).message}`);

const mm = new Mattermost();
await mm.init();
console.log(`Бот @${mm.botUsername}, ревьюер @${config.reviewerUsername}, публикация в GitLab: ${
  config.gitlabToken ? 'сразу, без подтверждения' : 'выключена, нет GITLAB_TOKEN'
}`);

// Пустой ALLOWED_USERS — ревью может запустить любой, кто дотянулся до бота; непустой — только список и ревьюер.
const allowed = new Set([config.reviewerUsername, ...config.allowedUsers]);
const mayRun = (username: string): boolean => !config.allowedUsers.length || allowed.has(username);
const inFlight = new Map<string, number>(); // ключ MR → когда взят
const labelOf = (mr: { iid: number; project?: string }): string => mrLabel(mr.iid, mr.project);
const busyList = (now: number, text: (name: string, min: number) => string): string[] =>
  [...inFlight].map(([key, at]) => {
    const [project, iid] = key.split('!');
    return text(mrLabel(Number(iid), project || undefined), Math.round((now - at) / 60_000));
  });
let queue: Promise<void> = Promise.resolve(); // по одному ревью за раз

let pending: Pending[] = await loadPending();
const publishing = new Set<number>();

// MR, по которым ревьюеру отправлен пинг «готов к Approve»: раз в минуту проверяем реакцию и напоминаем.
let watch: Watch[] = await loadWatch();
let ticking = false;
setInterval(() => {
  if (ticking || !watch.length || !config.gitlabToken) return;
  ticking = true;
  const before = watch;
  tick([...before], (text) => mm.dm(config.reviewerUsername, text).catch((e) => console.error('пинг:', e.message)))
    .then(async (kept) => {
      // За время обхода могли добавиться новые MR — их не теряем.
      const added = watch.filter((w) => !before.includes(w));
      watch = [...kept.filter((w) => watch.some((x) => mrKey(x) === mrKey(w) && x.pingedAt === w.pingedAt)), ...added];
      await saveWatch(watch);
    })
    .catch((e) => console.error('напоминания:', e.message))
    .finally(() => { ticking = false; });
}, 60_000);

// MR, по которым было ревью: когда такой MR влит, просивший ревью получает сообщение в личку.
let mergeWatch: MergeWatch[] = (await loadMergeWatch()) ?? seedMergeWatch(await readJournal(), Date.now());
let merging = false;
const checkMerged = (): void => {
  if (merging || !mergeWatch.length || !config.gitlabToken) return;
  merging = true;
  tickMerged([...mergeWatch], (w, _info, text) => mm.dm(w.requester, text))
    .then(async (done) => {
      if (!done.length) return;
      mergeWatch = mergeWatch.filter((w) => !done.includes(w));
      await saveMergeWatch(mergeWatch);
    })
    .catch((e) => console.error('влитые MR:', e.message))
    .finally(() => { merging = false; });
};
if (config.mergeDm) {
  await saveMergeWatch(mergeWatch).catch(logError('список слежения за влитием'));
  setInterval(checkMerged, 5 * 60_000);
}

/** Просьбы о ревью, пришедшие в нерабочее время: ждут начала рабочего дня. */
interface Deferred { post: IncomingPost; mrs: MrRef[] }
const deferredFile = path.join(config.dataDir, 'deferred.json');
let deferred: Deferred[] = await fs.readFile(deferredFile, 'utf8').then((t) => JSON.parse(t) as Deferred[], () => []);
const saveDeferred = (): Promise<void> =>
  fs.mkdir(config.dataDir, { recursive: true }).then(() => fs.writeFile(deferredFile, JSON.stringify(deferred, null, 2)));

/** Рабочий день начался — отложенные просьбы уходят в очередь в том порядке, в каком пришли. */
function resumeDeferred(): void {
  if (!deferred.length || !withinWorkHours(new Date())) return;
  const batch = deferred;
  deferred = [];
  void saveDeferred().catch(logError('deferred'));
  for (const d of batch) {
    const reply = (text: string) => mm.post(d.post.channelId, text, d.post.rootId).catch((e) => console.error(e.message));
    const mrs = d.mrs.filter((mr) => !inFlight.has(mrKey(mr)));
    if (!mrs.length) continue;
    void mm.unreact(d.post.id, 'zzz').catch(() => undefined);
    void mm.react(d.post.id, 'eyes');
    void reply(`Рабочий день начался — взял ${mrs.map(labelOf).join(', ')} в работу${mrs.length > 1 ? ', пойдут по очереди' : ''}. Итог напишу здесь.`);
    for (const mr of mrs) inFlight.set(mrKey(mr), Date.now());
    // Время ожидания бота считается от начала рабочего дня, а не от ночного сообщения.
    const post = { ...d.post, createdAt: Date.now() };
    queue = queue.then(() => runBatch(post, mrs, reply)).catch((e) => console.error('комплект:', e.message));
  }
}
setInterval(resumeDeferred, 60_000);
resumeDeferred();

/** Команды ревьюера в личке с ботом: сводка и «стоп» для напоминаний. Больше никому и нигде. */
function handleOwnerCommand(post: IncomingPost, reply: (text: string) => Promise<unknown>): boolean {
  if (!post.direct || post.username !== config.reviewerUsername) return false;
  const days = parseDigest(post.message);
  if (days != null) {
    void readJournal()
      .then(async (events) => {
        const now = Date.now();
        const mrs = new Map(events.flatMap((e) => (e.type === 'review' && e.at >= now - days * 86_400_000 ? [[mrKey(e), e] as const] : [])));
        const merged = new Map<string, MergeInfo>();
        // По восемь запросов разом: за месяц MR набирается много.
        const todo = [...mrs];
        await Promise.all(Array.from({ length: 8 }, async () => {
          for (let next = todo.pop(); next; next = todo.pop()) {
            const [key, e] = next;
            await withProject(e.project, () => fetchMerged(e.iid)).then((m) => merged.set(key, m)).catch(() => undefined);
          }
        }));
        return reply(renderDigest(events, watch, now, days, merged, await loadSpend(now, days)));
      })
      .catch((e) => reply(`Сводку собрать не удалось: ${e.message}`));
    return true;
  }
  const ack = parseAck(post.message);
  if (ack != null && watch.length) {
    const stopped = watch.filter((w) => ack === 'all' || w.iid === ack);
    if (!stopped.length) return void reply(`!${ack} не жду. Сейчас жду: ${watch.map(labelOf).join(', ')}.`), true;
    watch = watch.filter((w) => !stopped.includes(w));
    void saveWatch(watch).catch(logError('watch'));
    const now = Date.now();
    for (const w of stopped) {
      void withProject(w.project, () => record({ type: 'resolved', at: now, iid: w.iid, pingedAt: w.pingedAt, pings: w.pings, how: 'ack' })).catch(logError('журнал'));
    }
    void reply(`Ок, больше не напоминаю: ${stopped.map(labelOf).join(', ')}.`);
    return true;
  }
  return false;
}

/** Ответ ревьюера на вопрос «публиковать?»: true — сообщение было решением и обработано. */
function handleDecision(post: IncomingPost, reply: (text: string) => Promise<unknown>): boolean {
  const decision = parseDecision(post.message);
  if (!decision || !pending.length) return false;
  if (post.username !== config.reviewerUsername) {
    void reply(`Публикацию подтверждает только @${config.reviewerUsername}.`);
    return true;
  }
  // «да все» / «нет все» — комплект целиком, по очереди.
  if (decision.all && decision.iid == null) {
    const targets = [...pending];
    if (!decision.publish) {
      pending = [];
      void savePending(pending).catch(logError('pending'));
      void reply(`Ок, в GitLab не публикую: ${targets.map((p) => labelOf(p)).join(', ')}.`);
      return true;
    }
    void (async () => {
      for (const target of targets) {
        if (publishing.has(target.iid)) continue;
        publishing.add(target.iid);
        try {
          const report = await publishReview(target, []);
          if (!report.some((line) => line.startsWith(':x:') || line.includes('остановился'))) {
            pending = pending.filter((p) => p !== target);
            await savePending(pending);
          }
          await reply(`${labelOf(target)}: ${report.join('\n')}`);
        } catch (e) {
          await reply(`${labelOf(target)} не опубликован: ${(e as Error).message}`);
        } finally {
          publishing.delete(target.iid);
        }
      }
    })();
    return true;
  }
  // Какое ревью имеется в виду: номер MR в ответе, тред под ревью, либо единственное ожидающее.
  const target =
    (decision.iid != null && pending.find((p) => p.iid === decision.iid)) ||
    pending.find((p) => p.postId === post.rootId) ||
    (pending.length === 1 ? pending[0] : null);
  if (!target) {
    void reply(`Ждут решения: ${pending.map((p) => labelOf(p)).join(', ')}. Ответь в треде под нужным ревью или укажи номер: «да 2256».`);
    return true;
  }
  if (!decision.publish) {
    pending = pending.filter((p) => p !== target);
    void savePending(pending).catch(logError('pending'));
    void reply(`Ок, ${labelOf(target)} в GitLab не публикую.`);
    return true;
  }
  if (publishing.has(target.iid)) {
    void reply(`${labelOf(target)} уже публикую.`);
    return true;
  }
  publishing.add(target.iid);
  void (async () => {
    try {
      const report = await publishReview(target, decision.except);
      // Ревью остаётся в ожидании, если публикация прервалась: повторное «да» продолжит с того же места.
      if (!report.some((line) => line.startsWith(':x:') || line.includes('остановился'))) {
        pending = pending.filter((p) => p !== target);
        await savePending(pending);
      }
      await reply(`${labelOf(target)}: ${report.join('\n')}`);
    } catch (e) {
      await reply(`${labelOf(target)} не опубликован: ${(e as Error).message}`);
    } finally {
      publishing.delete(target.iid);
    }
  })();
  return true;
}

/** Факты для ответа в чате: что в работе и чем закончились последние ревью названных MR. Без аналитики. */
async function chatState(iids: number[], owner = false): Promise<string[]> {
  const now = Date.now();
  const out = busyList(now, (name, min) => `${name} — ревью идёт сейчас, ${min} мин`);
  for (const d of deferred) out.push(`${d.mrs.map(labelOf).join(', ')} — просьба @${d.post.username} пришла в нерабочее время, ревью начнётся с началом рабочего дня`);
  if (!inFlight.size) out.push('Сейчас в работе ничего нет.');
  const reviews = (await readJournal().catch(() => [])).filter((e) => e.type === 'review') as Extract<JournalEvent, { type: 'review' }>[];
  for (const iid of iids) {
    const mine = reviews.filter((r) => r.iid === iid).slice(-3);
    if (!mine.length) { out.push(`!${iid} — ревью ещё не проводил.`); continue; }
    for (const r of mine) {
      out.push(
        `${labelOf(r)} «${r.title}» (автор @${r.author}) — ревью ${formatDuration(now - r.at)} назад по коммиту ${r.headSha.slice(0, 8)}: ` +
          `вердикт ${r.verdict}, ${r.counts}; ${r.published ? 'опубликовано в GitLab тредами и резюме' : 'в GitLab НЕ опубликовано'}; запросил @${r.requester}.`,
      );
    }
  }
  // Хронология — та же аналитика: только ревьюеру и только в личке.
  if (owner) {
    const timeline = renderTimeline(await readJournal().catch(() => []), now);
    if (timeline.length) {
      out.push(
        '', 'Журнал бота за 7 дней (все события, что бот видел; между записями бот ничего не делал — ждал людей;',
        'коммиты, обсуждения и работу автора бот не видит, они есть только в GitLab):', ...timeline,
      );
    }
  }
  return out;
}

mm.listen((post) => void onPost(post).catch((e) => console.error('сообщение:', e.message)));

async function onPost(post: IncomingPost): Promise<void> {
  let { mrs, foreign } = parseMrUrls(post.message);
  if (!post.addressed && !post.mentionsReviewer) return;
  // Бот всегда отвечает в треде под сообщением со ссылкой.
  const reply = (text: string) => mm.post(post.channelId, text, post.rootId).catch((e) => console.error(e.message));
  if (!mrs.length && !foreign && post.addressed && handleOwnerCommand(post, reply)) return;
  if (!mrs.length && !foreign && post.addressed && handleDecision(post, reply)) return;
  // Вне рабочих часов модель для коллег не вызывается вовсе: номер MR разбирают простые правила.
  const offHours = post.username !== config.reviewerUsername && !withinWorkHours(new Date());
  // Ссылки нет: человек либо просит ревью по номеру или «поправил», либо просто разговаривает.
  const command = parseDigest(post.message) != null || parseAck(post.message) != null || parseDecision(post.message) != null;
  let answer = '';
  if (!mrs.length && !foreign && !command) {
    const lines = post.rootId !== post.id
      ? await mm.thread(post.rootId).catch((e) => (console.error('тред:', e.message), []))
      : [];
    const thread = lines.map((l) => l.text).join('\n');
    const inThread = parseMrUrls(thread).mrs;
    const { bang, plain } = parseMrNumbers(post.message);
    // К ревьюеру-человеку обращаются по сотне поводов: бот вникает, только если рядом есть MR.
    const relevant = post.addressed || inThread.length > 0 || bang.length > 0;
    if (relevant && !offHours && config.chatModel !== 'off' && (post.addressed ? mayRun(post.username) : true)) {
      try {
        const decision = await decide({
          author: post.username, message: post.message, addressed: post.addressed, botUsername: mm.botUsername,
          thread: lines.filter((l) => l.id !== post.id).map((l) => ({ author: l.author, text: l.text })),
          state: await chatState(
            [...new Set([...inThread.map((m) => m.iid), ...bang, ...plain])],
            post.direct && post.username === config.reviewerUsername,
          ),
        });
        // Модель называет только те номера, что есть в сообщении или в треде.
        const known = new Set([...inThread.map((m) => m.iid), ...bang, ...plain]);
        mrs = decision.review.filter((n) => known.has(n)).map((n) => inThread.find((m) => m.iid === n) ?? mrRef(n, projectOf(inThread)));
        answer = decision.reply;
      } catch (e) {
        console.error('разбор реплики:', (e as Error).message);
        mrs = pickMrs(post.message, thread, post.addressed);
      }
    } else if (relevant) {
      mrs = pickMrs(post.message, thread, post.addressed);
    }
    // Задача могла быть приложена в исходном сообщении треда.
    if (mrs.length && thread) post = { ...post, message: `${post.message}\n${thread}` };
  }
  // Коллеги отмечают ревьюера, а не бота: ссылка на MR рядом с @ревьюером — тоже запрос ревью.
  const viaReviewer = !post.addressed && post.mentionsReviewer && mrs.length > 0;
  if (!post.addressed && !viaReviewer) return;
  if (!mrs.length && !foreign) {
    if (!mayRun(post.username)) return;
    if (offHours) return void reply(offHoursReply('', new Date()));
    if (answer) return void reply(answer);
    // Модель промолчала или выключена — бот всё равно не должен молчать, когда обращаются к нему.
    const now = Date.now();
    const busy = busyList(now, (name, min) => `${name} — ${min} мин`);
    return void reply(busy.length
      ? `В работе: ${busy.join(', ')}. Ревью идут по одному, большой MR занимает несколько минут.`
      : `Свободен. Пришли ссылку на MR (${config.projectNames}) или номер («поправил 2202») — проведу ревью.`);
  }

  // Отметить ревьюера со ссылкой может любой участник канала; обращаться к боту напрямую — только список.
  if (!viaReviewer && !mayRun(post.username)) return void reply('Тебя нет в списке тех, кто может запускать ревью. Напиши @' + config.reviewerUsername);
  if (!mrs.length) return void reply(`Пока умею только ${config.projectNames}.`);

  const fresh = mrs.filter((mr) => !inFlight.has(mrKey(mr)));
  const skipped = mrs.filter((mr) => inFlight.has(mrKey(mr))).map(labelOf);
  if (!fresh.length) return void reply(`${skipped.join(', ')} уже в работе.`);
  const names = fresh.map(labelOf).join(', ');

  // Нерабочее время: просьба записывается и выполняется с началом рабочего дня. Ревьюеру бот отвечает всегда.
  if (offHours) {
    const queued = new Set(deferred.flatMap((d) => d.mrs.map(mrKey)));
    const add = fresh.filter((mr) => !queued.has(mrKey(mr)));
    if (add.length) {
      deferred = [...deferred, { post, mrs: add }];
      await saveDeferred();
    }
    void mm.react(post.id, 'zzz');
    return void reply(
      offHoursReply(names, new Date()) +
        (add.length < fresh.length ? ' Часть из них уже была в очереди.' : '') +
        (foreign ? ` Ссылки на другие проекты пропустил: умею только ${config.projectNames}.` : ''),
    );
  }

  void mm.react(post.id, 'eyes');
  void reply(
    `Взял ${names} в работу${fresh.length > 1 ? ' — пойдут по очереди' : ''}. ` +
      (config.gitlabToken
        ? 'Ревью опубликую в GitLab и пришлю тебе в личку, итог напишу здесь.'
        : `Публиковать в GitLab нечем (нет токена) — ревью пришлю @${config.reviewerUsername} в личку.`) +
      (skipped.length ? ` ${skipped.join(', ')} уже в работе.` : '') +
      (foreign ? ` Ссылки на другие проекты пропустил: умею только ${config.projectNames}.` : ''),
  );

  for (const mr of fresh) inFlight.set(mrKey(mr), Date.now());
  queue = queue.then(() => runBatch(post, fresh, reply)).catch((e) => console.error('комплект:', e.message));
}

/** Ревью всех MR из одного сообщения: MR одного автора идут комплектом, в порядке стека. */
async function runBatch(post: IncomingPost, mrs: MrRef[], reply: (t: string) => Promise<unknown>): Promise<void> {
  let failed = false;
  try {
    const groups = await planBatch(mrs);
    // К MR должна быть приложена задача: ссылка в сообщении либо в описании MR. Ревью это не останавливает.
    if (config.taskLinkPattern && !hasTaskLink(post.message, config.taskLinkPattern)) {
      const without = groups.flatMap((g) => g.items)
        .filter((i) => i.info && !hasTaskLink(`${i.info.title}\n${i.info.description}`, config.taskLinkPattern));
      if (without.length) {
        await reply(
          `@${post.username}, где задача? Не вижу ссылки на задачу ни в сообщении, ни в описании ${without.map(labelOf).join(', ')}. ` +
            'Пришли её сюда в тред и добавь в описание MR. Ревью пока делаю.',
        );
      }
    }
    for (const group of groups) await withProject(group.items[0].project, async () => {
      const done = new Map<number, ReviewResult>();
      const set = group.items.length > 1;
      if (set) {
        await reply(
          `${group.items.map(labelOf).join(', ')} — от одного автора (@${group.author}), ревьюю комплектом` +
            (group.stacked ? `, по стеку снизу вверх: ${group.items.map(labelOf).join(' → ')}` : '') + '.',
        );
      }
      for (const item of group.items) {
        inFlight.set(mrKey(item), Date.now());
        const siblings: Sibling[] = set
          ? group.items.filter((o) => o !== item && o.info).map((o) => ({ iid: o.iid, info: o.info!, result: done.get(o.iid) }))
          : [];
        const result = await handle(post, item.iid, item.url, reply, siblings);
        if (result) done.set(item.iid, result);
        else failed = true;
        inFlight.delete(mrKey(item));
      }
      if (set && done.size > 1) await reply(digest(group, done));
    });
  } finally {
    for (const mr of mrs) inFlight.delete(mrKey(mr));
    await mm.unreact(post.id, 'eyes');
    await mm.react(post.id, failed ? 'x' : 'white_check_mark');
  }
}

/** Сводка по комплекту: вердикты, общий итог по самому строгому и порядок вливания. */
function digest(group: BatchGroup, done: Map<number, ReviewResult>): string {
  const rank = ['Approve', 'Approve with comments', 'Needs work'];
  const results = group.items.flatMap((i) => (done.has(i.iid) ? [done.get(i.iid)!] : []));
  const overall = results.reduce((worst, r) => (rank.indexOf(r.verdict) > rank.indexOf(worst) ? r.verdict : worst), 'Approve' as string);
  const lines = [
    `**Комплект из ${group.items.length} MR от @${group.author}** — общий вердикт: **${overall}** (по самому строгому).`,
    ...group.items.map((i) => {
      const r = done.get(i.iid);
      return `- ${labelOf(i)}${i.info ? ` «${i.info.title}»` : ''} — ${r ? `**${r.verdict}** (${r.counts})` : 'ревью не выполнено'}`;
    }),
  ];
  if (group.stacked) {
    const order = group.items.map(labelOf);
    lines.push(
      `Порядок вливания: ${order.join(' → ')}. Верхний MR вливается после нижнего; после мержа нижнего верхний нужно ретаргетнуть на \`${config.targetBranch}\`` +
        (overall === 'Needs work' ? '. Пока в комплекте есть Needs work, вливать его целиком рано.' : '.'),
    );
  }
  return lines.join('\n');
}

async function handle(
  post: IncomingPost, iid: number, url: string, reply: (t: string) => Promise<unknown>, siblings: Sibling[] = [],
): Promise<ReviewResult | null> {
  // handle вызывается в контексте проекта MR: имя и команды — с учётом проекта.
  const project = projectField().project;
  const name = mrLabel(iid, project);
  const approve = (sha: string): string => `glab mr approve ${iid} --sha ${sha}${project ? ` -R ${project}` : ''}`;
  try {
    const r = await reviewMr(iid, siblings);
    const head = [
      `Ревью [${name}](${url})${r.info ? ` «${r.info.title}» (автор @${r.info.author})` : ''}, запросил @${post.username}`,
      `Вердикт: **${r.verdict}** — ${r.counts}`,
      `Голова: \`${r.headSha}\` · ${r.files} файлов · ${Math.round(r.durationMs / 1000)} с`,
      `Токены: ${formatTokens(r.tokens)}`,
      ...r.notes.map((n) => `:warning: ${n}`),
      `Модель: ${r.model}`,
      `Если ок: \`${approve(r.headSha)}\``,
    ].join('\n');
    const summary = `Вердикт: **${r.verdict}** — ${r.counts}`;
    const author = r.info?.author ?? '';

    // Публикация сразу, без вопроса. Исключения — нет токена или автор в списке «не публиковать».
    const blocked = !config.gitlabToken
      ? 'нет GITLAB_TOKEN'
      : author && config.noPublishAuthors.includes(author) ? `автор @${author} в списке «не публиковать»` : '';
    let published: string[] = [];
    let failure = blocked;
    if (!blocked) {
      try {
        published = await publishReview({ postId: '', channelId: '', iid, project, headSha: r.headSha, archiveDir: r.archiveDir }, []);
        if (published.some((line) => line.startsWith(':x:') || line.includes('остановился'))) failure = published.join('\n');
      } catch (e) {
        failure = (e as Error).message;
      }
    }

    const now = Date.now();
    await record({
      type: 'review', at: now, iid, title: r.info?.title ?? '', author, requester: post.username,
      verdict: r.verdict, counts: r.counts, headSha: r.headSha, requestedAt: post.createdAt,
      tokens: r.tokens?.total ?? 0, published: !failure,
    }).catch((e) => console.error('журнал:', e.message));
    if (config.mergeDm) {
      mergeWatch = trackMerge(mergeWatch, { iid, project, url, title: r.info?.title ?? '', requester: post.username, since: now });
      await saveMergeWatch(mergeWatch).catch(logError('список слежения за влитием'));
    }
    // Новое ревью по MR отменяет прежнее ожидание Approve: голова или вердикт могли смениться.
    const key = mrKey({ iid, project });
    if (watch.some((w) => mrKey(w) === key)) {
      watch = watch.filter((w) => mrKey(w) !== key);
      await saveWatch(watch);
    }

    if (failure) {
      // Не опубликовано или опубликовано не до конца: ревью уходит ревьюеру, «да» в треде под ним повторит публикацию.
      const sent = await mm.dm(
        config.reviewerUsername,
        `${head}\n\n:warning: В GitLab не опубликовано: ${failure}\n\n---\n\n${r.report}` +
          (blocked ? '' : '\n\n---\n\nОтветь «да» в треде под этим сообщением — попробую опубликовать ещё раз.'),
      );
      if (!blocked) {
        pending = [
          ...pending.filter((p) => mrKey(p) !== key),
          { postId: sent.postId, channelId: sent.channelId, iid, project, headSha: r.headSha, archiveDir: r.archiveDir },
        ];
        await savePending(pending);
      }
      await reply(`Ревью [${name}](${url}) готово, но в GitLab не опубликовано: ${failure.split('\n')[0]}\n${summary}\nПолное ревью — у @${config.reviewerUsername} в личке.`);
      return r;
    }

    // В личку тому, кто попросил, — сухой итог: что за MR, вердикт, счётчики, токены и по строке на находку.
    // Подробности лежат в тредах GitLab, сюда они не дублируются.
    let dmNote = 'Короткий итог — у тебя в личке.';
    const todo = r.review.findings.map((f) => {
      const where = f.path ? ` — \`${f.path}${f.line != null ? `:${f.line}` : ''}\`` : '';
      return `- **${f.label}** ${f.short.trim().replace(/\s+/g, ' ').slice(0, 160)}${where}`;
    });
    const brief = [
      `[${name}](${url})${r.info ? ` «${r.info.title}» · автор @${r.info.author}` : ''}`,
      summary,
      `Токены: ${(r.tokens?.total ?? 0).toLocaleString('ru-RU')}`,
      ...(todo.length ? ['Что поправить:', ...todo, 'Подробности — в тредах GitLab.'] : []),
    ].join('\n');
    try {
      await mm.dm(post.username, brief);
    } catch (e) {
      console.error(`${name}: личка @${post.username}: ${(e as Error).message}`);
      dmNote = 'В личку отправить не удалось — смотри ревью в GitLab.';
    }
    // MR чистый или в нём остались только NIT — пинг ревьюеру в личку: кнопку ставит только человек,
    // и при NIT он же решает, править их или нет. Без этого пинга MR с NIT висел бы незамеченным.
    if (r.verdict !== 'Needs work') {
      const nits = [...r.review.findings, ...r.recheck.filter((x) => x.open)].map((f) => {
        const where = f.path ? ` — \`${f.path}${f.line != null ? `:${f.line}` : ''}\`` : '';
        return `- ${f.short.trim().replace(/\s+/g, ' ').slice(0, 160)}${where}`;
      });
      await mm.dm(
        config.reviewerUsername,
        readyMessage({
          name, iid, url, title: r.info?.title, author: r.info?.author, requester: post.username,
          headSha: r.headSha, approve: approve(r.headSha), nits, repeatMin: Math.round(config.pingRepeatMs / 60_000),
        }),
      ).catch((e) => console.error(`${name}: пинг ревьюеру: ${e.message}`));
      watch = [...watch, {
        iid, project, url, title: r.info?.title ?? '', author, requester: post.username, headSha: r.headSha,
        pingedAt: now, lastPingAt: now, pings: 1, ...(nits.length ? { nits: nits.length } : {}),
      }];
      await saveWatch(watch);
      await record({ type: 'ping', at: now, iid, n: 1 }).catch(() => {});
    }
    await reply([`@${post.username}, отправил ревью [${name}](${url}) в GitLab.`, summary, ...published, dmNote].join('\n'));
    return r;
  } catch (e) {
    const message = (e as Error).message;
    console.error(`${name}: ${message}`);
    await reply(e instanceof Refusal ? `Не беру ${name}: ${message}` : `Ревью ${name} не выполнено: ${message}`);
    return null;
  }
}
