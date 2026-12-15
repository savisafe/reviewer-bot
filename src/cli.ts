// Локальный прогон без Mattermost: npm run review -- <ссылка на MR | iid>
import { withProject } from './config.ts';
import { parseMrUrl, type MrRef } from './gitlab.ts';
import { formatTokens, reviewMr } from './pipeline.ts';

const arg = process.argv[2] ?? '';
const parsed: Pick<MrRef, 'iid' | 'project'> | { error: string } | null = /^\d+$/.test(arg) ? { iid: Number(arg) } : parseMrUrl(arg);
if (!parsed || 'error' in parsed) {
  console.error(parsed && 'error' in parsed ? parsed.error : 'Использование: npm run review -- <ссылка на MR | iid>');
  process.exit(2);
}

try {
  const r = await withProject(parsed.project, () => reviewMr(parsed.iid));
  console.log(r.report);
  console.log('\n---');
  console.log(`${r.verdict} · ${r.counts} · ${r.files} файлов · ${Math.round(r.durationMs / 1000)} с`);
  console.log(`Токены: ${formatTokens(r.tokens)}`);
  for (const n of r.notes) console.log(`! ${n}`);
  console.log(`Модель: ${r.model} · подробности прогона: ${r.archiveDir}`);
} catch (e) {
  console.error(`Ревью не выполнено: ${(e as Error).message}`);
  process.exit(1);
}
