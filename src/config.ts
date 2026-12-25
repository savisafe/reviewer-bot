import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';

const env = (name: string, fallback = ''): string => (process.env[name] ?? fallback).trim();
const list = (name: string): string[] =>
  env(name)
    .split(',')
    .map((s) => s.trim().replace(/^@/, ''))
    .filter(Boolean);

const root = path.resolve(import.meta.dirname, '..');

/** Проект GitLab, который бот ревьюит. Первый в GITLAB_PROJECT — основной: его настройки без суффикса. */
export interface Project {
  /** Путь в GitLab: group/project. */
  path: string;
  /** Короткое имя — последний сегмент пути: им бот называет чужие проекты («ozon!12»). */
  name: string;
  primary: boolean;
  /** Токен GitLab для проекта: свой (GITLAB_TOKEN__<ИМЯ>) либо общий. */
  token: string;
  targetBranch: string;
  rulesFiles: string[];
  /** Каталог с правилами на машине бота: кладётся поверх правил из target-ветки. Для проектов без своего регламента. */
  rulesLocal: string;
  inventoryDirs: string[];
  repoReference: string;
  taskLinkPattern: string;
}

const DEFAULT_RULES = [
  '.ai/workflows/REVIEW.md',
  '.ai/core/CODE_STYLE.md',
  '.ai/core/MOCKS.md',
  '.ai/core/CALCULATIONS_BACKEND.md',
  '.ai/workflows/CHANGE.md',
];

/** Настройка проекта: у основного — NAME, у остальных — NAME__<ИМЯ> (group/sl-front → NAME__SL_FRONT), иначе общая. */
function loadProjects(): Project[] {
  const paths = list('GITLAB_PROJECT').map((p) => p.replace(/^\/+|\/+$/g, ''));
  return (paths.length ? paths : ['']).map((p, i) => {
    const name = p.split('/').pop() ?? '';
    const suffix = `__${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
    const own = (key: string): string | undefined => (i === 0 ? process.env[key] : process.env[key + suffix])?.trim();
    const ownList = (key: string): string[] | undefined => own(key)?.split(',').map((s) => s.trim()).filter(Boolean);
    return {
      path: p,
      name,
      primary: i === 0,
      token: own('GITLAB_TOKEN') || env('GITLAB_TOKEN'),
      targetBranch: own('TARGET_BRANCH') || env('TARGET_BRANCH', 'main'),
      rulesFiles: ownList('RULES_FILES') ?? (list('RULES_FILES').length ? list('RULES_FILES') : DEFAULT_RULES),
      rulesLocal: own('RULES_DIR') ? path.resolve(root, own('RULES_DIR')!) : '',
      inventoryDirs: (ownList('INVENTORY_DIRS') ?? []).map((d) => d.replace(/\/+$/, '')),
      repoReference: own('REPO_REFERENCE') ?? '',
      taskLinkPattern: own('TASK_LINK_PATTERN') ?? env('TASK_LINK_PATTERN'),
    };
  });
}

const projects = loadProjects();
const scope = new AsyncLocalStorage<Project>();
const current = (): Project => scope.getStore() ?? projects[0];

/** Выполняет fn в контексте проекта: все обращения к GitLab, git и настройкам внутри относятся к нему. */
export function withProject<T>(project: string | undefined, fn: () => T): T {
  return scope.run(projects.find((p) => p.path === project) ?? projects[0], fn);
}

/** Поле project в сохраняемых записях: у основного проекта его нет — старые записи читаются как есть. */
export const projectField = (): { project?: string } => (current().primary ? {} : { project: current().path });

/** Как назвать MR в тексте: «!12» для основного проекта, «ozon!12» для остальных. */
export function mrLabel(iid: number, project?: string): string {
  const p = projects.find((x) => x.path === project);
  return p && !p.primary ? `${p.name}!${iid}` : `!${iid}`;
}

/** Ключ MR во внутренних таблицах: номера в разных проектах совпадают. */
export const mrKey = (mr: { iid: number; project?: string }): string => `${mr.project ?? ''}!${mr.iid}`;

export const config = {
  root,
  dataDir: path.join(root, 'data'),

  mattermostUrl: env('MATTERMOST_URL').replace(/\/+$/, ''),
  mattermostToken: env('MATTERMOST_BOT_TOKEN'),
  reviewerUsername: env('REVIEWER_USERNAME').replace(/^@/, ''),
  allowedUsers: list('ALLOWED_USERS'),

  gitlabHost: env('GITLAB_HOST'),
  projects,
  /** Текущий проект — тот, в чьём контексте идёт работа (withProject), по умолчанию основной. */
  get gitlabProject(): string { return current().path; },
  get targetBranch(): string { return current().targetBranch; },
  get repoReference(): string { return current().repoReference; },
  /** Файлы правил из target-ветки, которые целиком вшиваются в промпт. */
  get rulesFiles(): string[] { return current().rulesFiles; },
  get rulesLocal(): string { return current().rulesLocal; },
  /** Приставка к именам каталогов проекта в data/: у основного пусто, у остальных — «ozon-». */
  get scope(): string { return current().primary ? '' : `${current().name}-`; },
  /** Через запятую — все проекты, которые бот умеет ревьюить. */
  projectNames: projects.map((p) => p.path).join(', '),
  get gitlabToken(): string { return current().token; },

  reviewModel: env('REVIEW_MODEL'),
  reviewEffort: env('REVIEW_EFFORT'),
  /** Модель для разбора реплик в чате; CHAT_MODEL=off — отвечать по простым правилам, без модели. */
  chatModel: env('CHAT_MODEL', 'claude-haiku-5-5'),
  /** Как запускать Claude Code: имя в PATH либо полный путь (на Windows — к claude.exe). */
  claudeBin: env('CLAUDE_BIN') || 'claude',
  /** Сколько независимых проходов делать по одному MR; находки объединяются. */
  reviewPasses: Math.max(1, Number(env('REVIEW_PASSES', '2')) || 1),
  reviewTimeoutMs: Math.max(1, Number(env('REVIEW_TIMEOUT_MIN', '20')) || 20) * 60_000,
  /** Пауза перед каждым следующим проходом, чтобы он читал промпт из кэша. */
  passStaggerMs: Math.max(0, Number(env('PASS_STAGGER_SEC', '12')) || 0) * 1000,
  /** Сколько строк размеченного диффа отдавать одному проходу; больше — дифф делится на части по файлам. */
  chunkLines: Math.max(200, Number(env('CHUNK_LINES', '1500')) || 1500),
  /** Эксперимент из консоли: ревью MR от этого коммита как первое — без учёта статуса, прошлых ревью и чужих тредов. */
  replayBase: env('REPLAY_BASE'),
  /** Отдельный проход-аудит: поиск дублей и сверка диффа с каждым пунктом регламента. AUDIT_PASS=off — выключить. */
  auditPass: env('AUDIT_PASS', 'on').toLowerCase() !== 'off',
  /** Каталоги общего кода: их экспорты вшиваются в промпт описью, чтобы модель видела готовые аналоги. */
  get inventoryDirs(): string[] { return current().inventoryDirs; },
  /** Строк неизменённого кода вокруг каждой правки в диффе для модели (git по умолчанию даёт 3). */
  diffContext: Math.min(200, Math.max(3, Number(env('DIFF_CONTEXT', '30')) || 30)),
  maxDiffLines: Math.max(1, Number(env('MAX_DIFF_LINES', '15000')) || 15000),
  /** Цена за миллион токенов в долларах — только чтобы разложить стоимость по типам в сводке. */
  tokenPrices: ((): { input: number; cacheWrite: number; cacheRead: number; output: number } => {
    const [input, cacheWrite, cacheRead, output] = env('TOKEN_PRICES', '1.25,2.5,0.1,10').split(',').map(Number);
    return { input: input || 0, cacheWrite: cacheWrite || 0, cacheRead: cacheRead || 0, output: output || 0 };
  })(),
  noPublishAuthors: list('NO_PUBLISH_AUTHORS'),

  /** Через сколько повторять пинг ревьюеру «готов к Approve», если он не отреагировал. */
  pingRepeatMs: Math.max(1, Number(env('PING_REPEAT_MIN', '15')) || 15) * 60_000,
  /** Сколько всего пингов по одному MR, включая первый. */
  pingMax: Math.max(1, Number(env('PING_MAX', '5')) || 5),
  /** Часы, в которые можно напоминать (будни): «9-20» — с 9:00 до 20:00. */
  pingHours: ((): [number, number] => {
    const m = env('PING_HOURS', '9-20').match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
    return m ? [Number(m[1]), Number(m[2])] : [9, 20];
  })(),
  /** Писать в личку тому, кто просил ревью, когда MR влит. MERGE_DM=off — выключить. */
  mergeDm: env('MERGE_DM', 'on').toLowerCase() !== 'off',
  /** Регулярное выражение ссылки на задачу в трекере; пусто — задачу не требовать. */
  get taskLinkPattern(): string { return current().taskLinkPattern; },
  /** Часовой пояс рабочих часов и напоминаний («Europe/Moscow»); пусто — пояс машины бота. */
  workTz: ((): string => {
    const tz = env('WORK_TZ');
    if (tz) new Intl.DateTimeFormat('ru-RU', { timeZone: tz }); // опечатка в поясе — ошибка при старте, а не ночью
    return tz;
  })(),
  /** Рабочие часы в будни («9-20»): вне их ревью откладывается до начала рабочего дня. off — не откладывать. */
  workHours: ((): [number, number] | null => {
    const raw = env('WORK_HOURS', env('PING_HOURS', '9-20'));
    const m = raw.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
    return /^off$/i.test(raw) ? null : m ? [Number(m[1]), Number(m[2])] : [9, 20];
  })(),
};

/**
 * Запись RULES_FILES: путь к файлу и, после «@», области через «|» — правило вшивается, только когда MR
 * затрагивает одну из них («docs/backend-review.md@apps/api|packages»). Без «@» область выводится из пути:
 * правило из вложенного проекта («apps/front/.ai/REVIEW.md», «apps/front/AGENTS.md») действует на «apps/front».
 */
export function ruleEntry(entry: string): { file: string; scopes: string[] } {
  const [file, explicit] = entry.split('@');
  if (explicit) return { file, scopes: explicit.split('|').map((s) => s.replace(/\/+$/, '')).filter(Boolean) };
  const parts = file.split('/');
  const dot = parts.findIndex((p, i) => i > 0 && i < parts.length - 1 && p.startsWith('.'));
  const nested = dot > 0 ? parts.slice(0, dot) : /^(AGENTS|CLAUDE)\.md$/.test(parts[parts.length - 1]) ? parts.slice(0, -1) : [];
  return { file, scopes: nested.length ? [nested.join('/')] : [] };
}

/** Что выгружать из target-ветки: каталог правил целиком (до первой «скрытой» папки включительно) либо сам файл. */
export const rulesRoots = (): string[] => [...new Set(config.rulesFiles.map((entry) => {
  const parts = ruleEntry(entry).file.split('/');
  const dot = parts.findIndex((p, i) => i < parts.length - 1 && p.startsWith('.'));
  return dot >= 0 ? parts.slice(0, dot + 1).join('/') : parts.join('/');
}).filter(Boolean))];

/**
 * Каталог в записи правила доступа Claude Code: «//абсолютный/путь» — путь от корня диска. Windows-путь
 * Claude Code сначала приводит к POSIX-виду, поэтому «C:\\bot\\data» записывается как «//c/bot/data».
 */
export function permissionPath(dir: string, platform: string = process.platform): string {
  if (platform !== 'win32') return `/${dir}`;
  const drive = dir.match(/^([A-Za-z]):[\\/]*(.*)$/);
  const rest = (drive ? drive[2] : dir).replace(/\\/g, '/').replace(/^\/+/, '');
  return drive ? `//${drive[1].toLowerCase()}/${rest}` : `//${rest}`;
}

/** Окружение для дочернего claude: без токенов бота — модели они не нужны, а прочитать их она не должна. */
export function childEnv(): NodeJS.ProcessEnv {
  const out = { ...process.env };
  for (const name of Object.keys(out)) {
    if (/^(MATTERMOST_|GITLAB_)|TOKEN|SECRET|PASSWORD/i.test(name) && !/^(ANTHROPIC|CLAUDE)_/i.test(name)) delete out[name];
  }
  return out;
}

/** Убирает из текста, уходящего в чат или GitLab, значения токенов и пароли из URL. */
export function redact(text: string): string {
  let out = text.replace(/(\w+:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1***@');
  for (const secret of [config.mattermostToken, ...projects.map((p) => p.token)]) {
    if (secret.length >= 8) out = out.split(secret).join('***');
  }
  return out;
}
