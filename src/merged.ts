// Сообщение в личку тому, кто просил ревью, когда этот MR влит.
import fs from 'node:fs/promises';
import path from 'node:path';
import { config, mrKey, mrLabel, withProject } from './config.ts';
import { fetchMerged, mrRef, type MergeInfo } from './gitlab.ts';
import type { JournalEvent } from './followup.ts';

/** MR, за влитием которого бот следит. since — с какого момента: о влитом раньше бот не пишет. */
export interface MergeWatch {
  iid: number;
  project?: string;
  url: string;
  title: string;
  /** Кто просил ревью — имя в Mattermost. */
  requester: string;
  since: number;
}

/** Сколько ждать влития, прежде чем перестать следить за MR. */
const GIVE_UP_MS = 60 * 86_400_000;
const SEED_MS = 30 * 86_400_000;

const file = () => path.join(config.dataDir, 'merge-watch.json');

/** null — файла ещё нет: бот запущен с этой возможностью впервые. */
export async function loadMergeWatch(): Promise<MergeWatch[] | null> {
  try { return JSON.parse(await fs.readFile(file(), 'utf8')) as MergeWatch[]; } catch { return null; }
}

export async function saveMergeWatch(list: MergeWatch[]): Promise<void> {
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(file(), JSON.stringify(list, null, 2));
}

/** Добавляет MR в список; повторное ревью того же MR заменяет прежнюю запись. */
export function trackMerge(list: MergeWatch[], w: MergeWatch): MergeWatch[] {
  return [...list.filter((x) => mrKey(x) !== mrKey(w)), w];
}

/**
 * Первый запуск: список собирается из журнала ревью за последние 30 дней.
 * since = now, поэтому о MR, влитых до этого запуска, бот не пишет.
 */
export function seedMergeWatch(events: JournalEvent[], now: number): MergeWatch[] {
  let list: MergeWatch[] = [];
  for (const e of events) {
    if (e.type !== 'review' || !e.requester || now - e.at > SEED_MS) continue;
    try {
      list = trackMerge(list, { ...mrRef(e.iid, e.project), title: e.title, requester: e.requester, since: now });
    } catch { /* проект убрали из настроек */ }
  }
  return list;
}

/** Текст сообщения; null — писать не о чем: влит до начала слежения либо просивший влил сам. */
export function mergedMessage(w: MergeWatch, info: MergeInfo): string | null {
  if (info.state !== 'merged' || info.mergedAt == null || info.mergedAt < w.since) return null;
  // Логин GitLab и имя в Mattermost совпадают не у всех; где совпадают — человек влил сам и знает об этом.
  if (info.mergedBy && info.mergedBy.toLowerCase() === w.requester.toLowerCase()) return null;
  return `:tada: [${mrLabel(w.iid, w.project)}](${w.url})${w.title ? ` «${w.title}»` : ''} влит` +
    `${info.targetBranch ? ` в \`${info.targetBranch}\`` : ''}.` +
    (info.mergedByName || info.mergedBy ? ` Кто влил: ${info.mergedByName || info.mergedBy}.` : '');
}

/**
 * Один обход: по влитым MR зовёт notify, влитые, закрытые и давно ждущие возвращает списком «снять со слежения».
 * MR, состояние которого узнать не удалось, остаётся до следующего обхода.
 */
export async function tickMerged(
  list: MergeWatch[],
  notify: (w: MergeWatch, info: MergeInfo, text: string) => Promise<unknown>,
  now = Date.now(),
  fetch: (w: MergeWatch) => Promise<MergeInfo> = (w) => withProject(w.project, () => fetchMerged(w.iid)),
): Promise<MergeWatch[]> {
  const done: MergeWatch[] = [];
  for (const w of list) {
    let info: MergeInfo;
    try {
      info = await fetch(w);
    } catch (e) {
      console.error(`${mrLabel(w.iid, w.project)}: проверка влития: ${(e as Error).message}`);
      continue;
    }
    if (info.state === 'opened') {
      if (now - w.since > GIVE_UP_MS) done.push(w);
      continue;
    }
    done.push(w);
    const text = mergedMessage(w, info);
    if (text) await notify(w, info, text).catch((e) => console.error(`${mrLabel(w.iid, w.project)}: сообщение о влитии: ${(e as Error).message}`));
  }
  return done;
}
