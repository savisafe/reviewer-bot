// Комплект MR: несколько ссылок в одном сообщении от одного автора считаются связанными
// и ревьюятся вместе — в порядке стека и со знанием друг о друге.
import { withProject } from './config.ts';
import { fetchMrInfo, type MrInfo, type MrRef } from './gitlab.ts';

export interface BatchItem extends MrRef {
  info: MrInfo | null;
}

export interface BatchGroup {
  /** Автор комплекта; null — одиночный MR либо автор неизвестен (нет токена). */
  author: string | null;
  /** В порядке ревью: у стека — снизу вверх. */
  items: BatchItem[];
  /** Среди MR есть стоящие друг на друге. */
  stacked: boolean;
}

/** Чем MR other приходится MR self: нижний в стеке, верхний или просто сосед того же автора. */
export function relationOf(self: MrInfo, other: MrInfo): 'lower' | 'upper' | 'sibling' {
  if (self.targetBranch === other.sourceBranch) return 'lower';
  if (other.targetBranch === self.sourceBranch) return 'upper';
  return 'sibling';
}

/** Порядок ревью: сначала MR, на которых стоят другие. Порядок из сообщения сохраняется, где стек не диктует иного. */
export function orderStack<T extends { info: MrInfo | null }>(items: T[]): T[] {
  const left = [...items];
  const out: T[] = [];
  while (left.length) {
    // Готов тот, чья цель не является веткой ещё не отревьюенного MR из комплекта.
    const next = left.findIndex((x) =>
      !left.some((y) => y !== x && x.info && y.info && x.info.targetBranch === y.info.sourceBranch));
    out.push(...left.splice(next < 0 ? 0 : next, 1));
  }
  return out;
}

export function groupBatch(items: BatchItem[]): BatchGroup[] {
  const groups: BatchGroup[] = [];
  for (const item of items) {
    const author = item.info?.author || null;
    // Комплект — MR одного автора в одном проекте: стек между проектами невозможен.
    const group = author ? groups.find((g) => g.author === author && g.items[0].project === item.project) : undefined;
    if (group) group.items.push(item);
    else groups.push({ author, items: [item], stacked: false });
  }
  for (const g of groups) {
    if (g.items.length < 2) {
      g.author = null;
      continue;
    }
    g.items = orderStack(g.items);
    g.stacked = g.items.some((a) => g.items.some((b) => a !== b && a.info && b.info && relationOf(a.info, b.info) !== 'sibling'));
  }
  return groups;
}

/** Читает метаданные всех MR из сообщения и раскладывает их по комплектам. */
export async function planBatch(mrs: MrRef[]): Promise<BatchGroup[]> {
  const items = await Promise.all(
    mrs.map(async (mr): Promise<BatchItem> => ({ ...mr, info: await withProject(mr.project, () => fetchMrInfo(mr.iid)).catch(() => null) })),
  );
  return groupBatch(items);
}
