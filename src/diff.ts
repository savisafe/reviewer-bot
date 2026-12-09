/** Строки файла, к которым GitLab может привязать инлайн-тред. */
export interface FileLines {
  /** Номера в новой версии: добавленные и контекстные строки ханков. */
  newLines: Set<number>;
  /** Номера в старой версии: удалённые строки. */
  oldLines: Set<number>;
  /** Контекстные строки: номер в новой версии → номер в старой. GitLab требует для них оба. */
  contextOld: Map<number, number>;
}

export type DiffIndex = Map<string, FileLines>;

export function indexDiff(diff: string): DiffIndex {
  const index: DiffIndex = new Map();
  let current: FileLines | null = null;
  let oldPath = '';
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;

  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      current = null;
      inHunk = false;
      continue;
    }
    if (!inHunk && line.startsWith('--- ')) {
      oldPath = line.slice(4).replace(/^a\//, '');
      continue;
    }
    if (!inHunk && line.startsWith('+++ ')) {
      const p = line.slice(4).replace(/^b\//, '');
      const key = p === '/dev/null' ? oldPath : p;
      current = { newLines: new Set(), oldLines: new Set(), contextOld: new Map() };
      index.set(key, current);
      continue;
    }
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk || !current) continue;
    if (line.startsWith('+')) current.newLines.add(newNo++);
    else if (line.startsWith('-')) current.oldLines.add(oldNo++);
    else if (line.startsWith(' ')) {
      current.contextOld.set(newNo, oldNo++);
      current.newLines.add(newNo++);
    } else if (!line.startsWith('\\')) inHunk = false;
  }
  return index;
}

export const diffLineCount = (diff: string): number =>
  diff.split('\n').filter((l) => /^[+-](?![+-]{2} )/.test(l)).length;

/**
 * Дифф с номерами строк файла вместо номеров строк самого диффа: модель читает его через Read
 * и иначе называет в находках строку диффа, к которой тред не привязать.
 * Формат: «  123 + код» — добавленная, «  123   код» — контекст (номер в новой версии),
 * «(o122) - код» — удалённая (номер в старой версии).
 */
export function annotateDiff(diff: string): string {
  const out: string[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      out.push('', `=== ${line.replace(/^diff --git a\/(.+) b\/(.+)$/, (_, a, b) => (a === b ? b : `${a} → ${b}`))}`);
      continue;
    }
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)/);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      out.push(`@@${hunk[3]}`);
      continue;
    }
    if (!inHunk) {
      if (/^(new file|deleted file|rename |Binary )/.test(line)) out.push(line);
      continue;
    }
    if (line.startsWith('+')) out.push(`${String(newNo++).padStart(5)} + ${line.slice(1)}`);
    else if (line.startsWith('-')) out.push(`${`(o${oldNo++})`.padStart(7)} - ${line.slice(1)}`);
    else if (line.startsWith(' ')) { out.push(`${String(newNo++).padStart(5)}   ${line.slice(1)}`); oldNo++; }
    else if (!line.startsWith('\\')) inHunk = false;
  }
  return out.join('\n').trimStart() + '\n';
}

/** Часть размеченного диффа, за которую отвечает один проход ревью. */
export interface DiffPart {
  text: string;
  files: string[];
}

/**
 * Режет размеченный дифф на части по границам файлов, не больше maxLines строк в части
 * (один файл длиннее лимита идёт отдельной частью целиком).
 */
export function splitAnnotated(annotated: string, maxLines: number): DiffPart[] {
  const sections: { file: string; lines: string[] }[] = [];
  for (const line of annotated.split('\n')) {
    if (line.startsWith('=== ')) sections.push({ file: line.slice(4).split(' → ').pop()!.trim(), lines: [line] });
    else if (sections.length) sections.at(-1)!.lines.push(line);
  }
  const parts: { lines: string[]; files: string[] }[] = [];
  for (const s of sections) {
    const last = parts.at(-1);
    if (last && last.lines.length + s.lines.length <= maxLines) {
      last.lines.push(...s.lines);
      last.files.push(s.file);
    } else parts.push({ lines: [...s.lines], files: [s.file] });
  }
  return parts.map((p) => ({ text: p.lines.join('\n').trimEnd(), files: p.files }));
}
