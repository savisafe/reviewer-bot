import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.ts';
import { repoContext } from './context.ts';
import { dedupe } from './dedupe.ts';
import { diffLineCount, indexDiff, splitAnnotated } from './diff.ts';
import { fetchMrInfo, fetchPriorReview, type MrInfo } from './gitlab.ts';
import { checkoutMr, mrDiff } from './repo.ts';
import { relationOf } from './batch.ts';
import { ReviewError, runReview, type Focus, type RelatedMr, type ReviewRun } from './review.ts';
import {
  applyReviewerCheck, buildRecheck, countLabels, isNoReviewer, mergeReviews, normalize, otherOpenNote, recheckReviewer, renderShadowReport, verdictWith,
  type ModelReview, type Recheck, type Verdict,
} from './verdict.ts';

export interface ReviewResult {
  iid: number;
  headSha: string;
  verdict: Verdict;
  counts: string;
  review: ModelReview;
  /** Ре-ревью: перепроверенные прошлые находки с готовыми ответами в треды. Пусто — обычное ревью. */
  recheck: Recheck[];
  /** Авторы открытых тредов MR, которые в этом ревью не перепроверялись: чужие и свои неразобранные. */
  otherOpen: string[];
  info: MrInfo | null;
  /** Резюме и тела тредов — то, что ушло бы в GitLab. */
  report: string;
  files: number;
  costUsd: number | null;
  /** Токены по всем проходам; total — сумма четырёх видов. */
  tokens: Tokens;
  durationMs: number;
  notes: string[];
  model: string;
  /** Каталог с подробностями прогона: prompt.md, trace.log, report.md, mr.diff, result.json. */
  archiveDir: string;
}

export interface Tokens {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  total: number;
}

const usageOf = (usage: any): Tokens => {
  const t = {
    input: usage?.input_tokens ?? 0,
    cacheWrite: usage?.cache_creation_input_tokens ?? 0,
    cacheRead: usage?.cache_read_input_tokens ?? 0,
    output: usage?.output_tokens ?? 0,
  };
  return { ...t, total: t.input + t.cacheWrite + t.cacheRead + t.output };
};

/**
 * Строка о покрытии. Изменённый файл с кодом модель видит одним из трёх способов: новый файл целиком
 * лежит в диффе; существующий она открыла с диска; иначе — только правки с контекстом вокруг.
 * Отдельно — работа вне диффа: сколько соседних файлов открыто и сколько было поисков.
 */
export function coverageNote(files: string[], diff: string, trace: string[], context = config.diffContext): string {
  const code = files.filter((f) => /\.(tsx?|jsx?|mjs|cjs|vue|svelte|scss|css)$/.test(f) && !/\.(test|spec|stories)\./.test(f));
  const added = new Set<string>();
  let current = '';
  for (const line of diff.split('\n')) {
    const head = line.match(/^diff --git a\/.+ b\/(.+)$/);
    if (head) current = head[1];
    else if (line.startsWith('new file mode') && current) added.add(current);
  }
  const read = new Set(trace.flatMap((l) => l.match(/Read\s+code\/(\S.*?)(?::\d+)?$/)?.[1] ?? []));
  const searches = trace.filter((l) => /\s(Grep|Glob)\s/.test(l)).length;
  const whole = code.filter((f) => added.has(f)).length;
  const opened = code.filter((f) => !added.has(f) && read.has(f)).length;
  const byDiff = code.length - whole - opened;
  const outside = [...read].filter((f) => !files.includes(f)).length;
  const parts = [
    whole ? `${whole} новых — целиком в диффе` : '',
    opened ? `${opened} открыто с диска` : '',
    byDiff ? `${byDiff} — только правки и ±${context} строк вокруг` : '',
  ].filter(Boolean);
  return `покрытие: изменённых файлов с кодом — ${code.length}${parts.length ? ` (${parts.join(', ')})` : ''}; ` +
    `вне диффа открыто файлов: ${outside}, поисков по репозиторию: ${searches}`;
}

const num = (x: number) => x.toLocaleString('ru-RU');

/** «612 345 токенов (вход 30 · запись в кэш 95 000 · чтение из кэша 510 000 · выход 7 315)». */
export const formatTokens = (t: Tokens): string =>
  `${num(t.total)} (вход ${num(t.input)} · запись в кэш ${num(t.cacheWrite)} · чтение из кэша ${num(t.cacheRead)} · выход ${num(t.output)})`;

export class Refusal extends Error {}

/** Соседний MR из комплекта; result есть, если он уже отревьюен в этом же комплекте. */
export interface Sibling {
  iid: number;
  info: MrInfo;
  result?: ReviewResult;
}

/** Шаги 1–4 плана: контекст, ревью, проверка, вердикт. В GitLab ничего не пишет. */
export async function reviewMr(iid: number, siblings: Sibling[] = []): Promise<ReviewResult> {
  const info = await fetchMrInfo(iid);
  const notes: string[] = [];
  if (siblings.length) {
    notes.push(`комплект: ревью с учётом ${siblings.map((s) => `!${s.iid}`).join(', ')} того же автора — проверены стыки между MR`);
  }
  if (!info) notes.push('GITLAB_TOKEN не задан: Draft, ревьюеры и существующие треды не учтены');
  if (info) {
    if (config.replayBase) {
      info.discussions = [];
      notes.push(`эксперимент: ревью от коммита ${config.replayBase.slice(0, 8)} как первое, прошлые ревью и треды не учтены`);
    } else if (info.state !== 'opened') throw new Refusal(`MR в состоянии «${info.state}», ревьюить нечего`);
    if (info.targetBranch !== config.targetBranch) {
      notes.push(
        `MR стоит стеком: цель — \`${info.targetBranch}\`, а не \`${config.targetBranch}\`. Ревью только его собственных изменений поверх этой ветки; ` +
          `после ретаргета на \`${config.targetBranch}\` дифф может измениться`,
      );
    }
    if (config.noPublishAuthors.includes(info.author)) notes.push(`автор @${info.author} в списке «не публиковать»`);
  }

  // Ре-ревью (REVIEW.md, п. 3): в MR уже есть треды этого аккаунта, а голова с тех пор изменилась.
  const priorReview = config.replayBase ? null : await fetchPriorReview(iid);
  const co = await checkoutMr(iid, priorReview?.prevHead ?? null, info?.targetBranch ?? config.targetBranch);
  const sameHead = Boolean(priorReview?.prevHead && priorReview.prevHead === co.headSha);
  const prior = priorReview && !sameHead ? priorReview.threads.filter((t) => !t.closed) : [];
  if (sameHead) notes.push('по этой голове ревью уже опубликовано — это повторный прогон, а не ре-ревью');
  if (prior.length) {
    notes.push(
      `ре-ревью: прошлых открытых находок — ${prior.length}` +
        (co.deltaPath
          ? `, изменено файлов с головы \`${priorReview!.prevHead!.slice(0, 8)}\` — ${co.deltaFiles.length}`
          : ', голова прошлого ревью недоступна (rebase или force-push) — новые находки ищу по всему диффу'),
    );
  }
  try {
    if (info && info.headSha !== co.headSha) notes.push('голова в git и в API расходится — автор пушит прямо сейчас');
    if (!co.files.length) throw new Refusal('в MR нет изменений относительно target');
    const size = diffLineCount(co.diff);
    if (size > config.maxDiffLines) {
      throw new Refusal(`MR слишком большой: ${size} изменённых строк при лимите ${config.maxDiffLines}. Разбей его или позови человека`);
    }

    const index = indexDiff(co.diff);

    // Комплект: диффы соседних MR кладутся рядом, модель сверяет по ним стыки.
    const related: RelatedMr[] = [];
    for (const s of siblings) {
      if (!info) break;
      const d = await mrDiff(s.iid, s.info.targetBranch);
      const small = d.annotated.split('\n').length <= 4000;
      const diffPath = small ? path.join(co.runDir, `related-${s.iid}.diff`) : null;
      if (diffPath) await fs.writeFile(diffPath, d.annotated);
      related.push({
        iid: s.iid, title: s.info.title, description: s.info.description,
        relation: relationOf(info, s.info), files: d.files, diffPath,
        verdict: s.result?.verdict,
        findings: s.result?.review.findings.map((f) => `${f.label} ${f.path ?? ''}${f.line != null ? `:${f.line}` : ''} — ${f.short}`),
      });
    }

    co.context = await repoContext(co).catch((e) => (notes.push(`контекст репозитория не собран: ${(e as Error).message}`), ''));

    // Один проход: ревью и проверка ответа, с одним повтором на негодный ответ.
    const onePass = async (focus?: Focus): Promise<{ run: ReviewRun; review: ModelReview }> => {
      let run = await runReview(co, info, prior, related, focus);
      try {
        return { run, review: normalize(run.output, index) };
      } catch {
        run = await runReview(co, info, prior, related, focus);
        try {
          return { run, review: normalize(run.output, index) };
        } catch (e2) {
          throw new ReviewError(`модель дважды вернула негодный ответ: ${(e2 as Error).message}`);
        }
      }
    };

    // Дифф вшивается в промпт: оставленный на диске, модель его не читает, а ищет по нему выборочно.
    // Большой дифф режется на части по файлам, каждую часть смотрит отдельный проход.
    const cut = (file: string, kind: Focus['kind']): Promise<Focus[]> =>
      fs.readFile(file, 'utf8').then((text) => {
        const parts = splitAnnotated(text, config.chunkLines);
        return parts.map((p, i) => ({ ...p, part: i + 1, of: parts.length, kind }));
      });
    let jobs: (Focus | undefined)[];
    if (prior.length) {
      // Ре-ревью: один проход, изменения с прошлого ревью вшиты целиком (одной частью — прошлые находки
      // должен оценивать тот, кто видит всю дельту). Дельты нет (rebase, force-push) — вшивается весь дифф.
      const parts = await cut(co.deltaPath ?? co.diffPath, co.deltaPath ? 'delta' : 'full');
      const whole: Focus = {
        text: parts.map((p) => p.text).join('\n\n'), files: parts.flatMap((p) => p.files),
        part: 1, of: 1, kind: co.deltaPath ? 'delta' : 'full',
      };
      const fits = whole.text.split('\n').length <= config.chunkLines * 4;
      if (!fits) notes.push('изменений с прошлого ревью слишком много, чтобы вшить их в промпт, — модель читала их с диска, покрытие может быть неполным');
      jobs = [parts.length && fits ? whole : undefined];
    } else {
      const parts = await cut(co.diffPath, 'full');
      // Аудит — отдельный проход по тому же диффу: дубли и сверка с каждым пунктом регламента.
      const audits: Focus[] = config.auditPass ? parts.map((p) => ({ ...p, mode: 'audit' as const })) : [];
      jobs = parts.length > 1
        ? [...parts, ...audits]
        : [...Array.from({ length: Math.max(1, config.reviewPasses - audits.length) }, () => parts[0]), ...audits];
    }
    const chunked = jobs.length > 1 && jobs[0]?.of !== 1;
    const audited = jobs.some((j) => j?.mode === 'audit');
    const planned = jobs.length;

    // Не больше четырёх проходов разом. Первый стартует сразу, остальные — с задержкой:
    // общий префикс промпта (правила, метаданные) к этому моменту уже в кэше и читается оттуда.
    const started = Date.now();
    const settled: PromiseSettledResult<{ run: ReviewRun; review: ModelReview }>[] = new Array(planned);
    let next = 0;
    const worker = async (w: number): Promise<void> => {
      if (w) await new Promise((r) => setTimeout(r, config.passStaggerMs));
      while (next < planned) {
        const i = next++;
        settled[i] = await onePass(jobs[i]).then(
          (value) => ({ status: 'fulfilled' as const, value }),
          (reason) => ({ status: 'rejected' as const, reason }),
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, planned) }, (_, w) => worker(w)));
    const passes = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
    const failures = settled.flatMap((s) => (s.status === 'rejected' ? [(s.reason as Error).message] : []));
    if (!passes.length) throw new ReviewError(failures[0]);
    if (failures.length) {
      notes.push(chunked
        ? `дифф разделён на ${planned} частей, ${failures.length} из них НЕ проверены: ${failures[0]} — ревью неполное`
        : `${failures.length} из ${planned} проходов не удались: ${failures[0]}`);
    }

    const review = mergeReviews(passes.map((p) => p.review));
    // Части и проходы независимы: один дефект, общий для MR, они называют каждый по-своему.
    if (passes.length > 1) {
      const d = await dedupe(review.findings);
      review.findings = d.findings;
      if (d.removed) notes.push(`склеено повторов одной находки между проходами: ${d.removed}`);
      if (d.error) notes.push(`повторы между проходами не проверены: ${d.error}`);
    }
    if (chunked || audited) {
      // Части не пересекаются: «найдено в 1 из N проходов» тут ничего не значит, а «Проверено» складывается.
      for (const f of review.findings) { delete f.foundIn; delete f.passes; }
      review.checked = passes.flatMap((p) => p.review.checked);
    }
    const run = passes[0].run;
    const costUsd = passes.some((p) => p.run.costUsd != null)
      ? passes.reduce((sum, p) => sum + (p.run.costUsd ?? 0), 0)
      : null;
    const durationMs = Date.now() - started;
    const perPass = passes.map((p) => usageOf(p.run.usage));
    const tokens = perPass.reduce(
      (a, t) => ({
        input: a.input + t.input, cacheWrite: a.cacheWrite + t.cacheWrite,
        cacheRead: a.cacheRead + t.cacheRead, output: a.output + t.output, total: a.total + t.total,
      }),
      usageOf(null),
    );
    if (chunked) {
      notes.push(`дифф большой — проверен ${audited ? planned / 2 : planned} частями по файлам${audited ? ', каждая — ревью и аудит дублей и регламента' : ''}, находок по проходам: ${passes.map((p) => p.review.findings.length).join(' + ')}`);
    } else if (audited) {
      notes.push(`проходов: ${passes.length} (ревью и аудит дублей и регламента), находок по проходам: ${passes.map((p) => p.review.findings.length).join(' + ')} → ${review.findings.length} после объединения`);
    } else if (passes.length > 1) {
      const once = review.findings.filter((f) => f.foundIn === 1).length;
      notes.push(
        `проходов: ${passes.length}, находок по проходам: ${passes.map((p) => p.review.findings.length).join(' + ')}` +
          ` → ${review.findings.length} после объединения, из них ${once} только в одном проходе`,
      );
    }
    // Честность покрытия: что модель видела целиком, что только по диффу и сколько искала вокруг.
    notes.push(coverageNote(co.files, co.diff, passes.flatMap((p) => p.run.trace)));

    const floating = review.findings.filter((f) => f.path && !f.anchored).length;
    if (floating) notes.push(`${floating} находок со строкой вне дельты — уйдут отдельными тредами`);
    if (run.rulesMissing.length) {
      notes.push(`в ветке ${config.targetBranch} нет файлов правил: ${run.rulesMissing.join(', ')} — ревью без них, результату не доверять`);
    }

    // Ревьюер MR — факт из GitLab: модель его не видит, поэтому и находку, и её закрытие решает код.
    if (info) {
      const raised =
        Boolean(priorReview?.threads.some((t) => !t.closed && isNoReviewer(t))) ||
        info.discussions.some((d) => d.author !== priorReview?.me && !d.resolved && isNoReviewer(d));
      review.findings = applyReviewerCheck(review.findings, info, raised);
      review.threads = recheckReviewer(prior, review.threads ?? [], info);
    }
    const recheck = buildRecheck(prior, review.threads ?? [], co.headSha);
    const stillOpen = recheck.filter((r) => r.open);
    // Открытые треды, которых перепроверка не коснулась: чужие, а при повторном прогоне по той же
    // голове — и свои прошлые находки. Пока они открыты, Approve не даётся.
    const otherOpen = [
      ...(priorReview?.otherOpen ?? []),
      ...(sameHead ? priorReview!.threads.filter((t) => !t.closed).map(() => priorReview!.me) : []),
    ];

    const archiveDir = path.join(config.dataDir, 'reviews', `${config.scope}${iid}-${co.headSha.slice(0, 8)}-${Date.now().toString(36)}`);
    const result: ReviewResult = {
      iid,
      headSha: co.headSha,
      verdict: verdictWith(review.findings, recheck, otherOpen.length),
      counts: countLabels([...review.findings, ...stillOpen]) +
        (recheck.length ? ` · перепроверено ${recheck.length}: закрыто ${recheck.length - stillOpen.length}, открыто ${stillOpen.length}` : '') +
        (otherOpen.length ? ` · других открытых тредов: ${otherOpenNote(otherOpen)}` : ''),
      review,
      recheck,
      otherOpen,
      info,
      report: renderShadowReport({
        iid, headSha: co.headSha, review, draft: Boolean(info?.draft), reviewer: config.reviewerUsername, recheck, otherOpen,
      }),
      files: co.files.length,
      costUsd,
      tokens,
      durationMs,
      notes,
      model: run.model,
      archiveDir,
    };

    // Архив прогона: всё, по чему видно, как бот пришёл к вердикту,
    // и заготовка проверочного набора (этап 1 плана).
    await fs.mkdir(archiveDir, { recursive: true });
    const header = [
      `MR !${iid} · голова ${co.headSha} · база ${co.baseSha}`,
      `Модель: ${run.model || '?'} · проходов: ${passes.length} · ${Math.round(durationMs / 1000)} с`,
      `Токены: ${formatTokens(tokens)}`,
      `Правила в промпте: ${run.rulesIncluded.join(', ') || 'НЕТ'}` +
        (run.rulesMissing.length ? ` · НЕ НАЙДЕНЫ: ${run.rulesMissing.join(', ')}` : ''),
      '',
    ];
    const traceLines = passes.flatMap((p, i) => [
      `--- проход ${i + 1}: ходов ${p.run.turns ?? '?'}, ${Math.round(p.run.durationMs / 1000)} с` +
        `, ${num(perPass[i].total)} токенов` +
        `, находок ${p.review.findings.length} (${p.review.findings.map((f) => f.label).join(', ') || 'нет'})`,
      ...p.run.trace,
      '',
    ]);
    await Promise.all([
      fs.writeFile(path.join(archiveDir, 'prompt.md'), run.prompt),
      fs.writeFile(path.join(archiveDir, 'trace.log'), [...header, ...traceLines].join('\n')),
      fs.writeFile(path.join(archiveDir, 'report.md'), result.report + '\n'),
      fs.writeFile(path.join(archiveDir, 'mr.diff'), co.diff),
      fs.writeFile(
        path.join(archiveDir, 'result.json'),
        JSON.stringify({
          ...result, baseSha: co.baseSha, at: new Date().toISOString(),
          passes: passes.map((p) => ({ review: p.review, usage: p.run.usage, costUsd: p.run.costUsd, turns: p.run.turns })),
        }, null, 2),
      ),
    ]);
    return result;
  } finally {
    await co.cleanup();
  }
}
