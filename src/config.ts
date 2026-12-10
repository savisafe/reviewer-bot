import path from 'node:path';

const env = (name: string, fallback = ''): string => (process.env[name] ?? fallback).trim();
const list = (name: string): string[] =>
  env(name)
    .split(',')
    .map((s) => s.trim().replace(/^@/, ''))
    .filter(Boolean);

const root = path.resolve(import.meta.dirname, '..');

export const config = {
  root,
  dataDir: path.join(root, 'data'),

  mattermostUrl: env('MATTERMOST_URL').replace(/\/+$/, ''),
  mattermostToken: env('MATTERMOST_BOT_TOKEN'),
  reviewerUsername: env('REVIEWER_USERNAME').replace(/^@/, ''),
  allowedUsers: list('ALLOWED_USERS'),

  gitlabHost: env('GITLAB_HOST'),
  gitlabProject: env('GITLAB_PROJECT'),
  gitlabToken: env('GITLAB_TOKEN'),
  targetBranch: env('TARGET_BRANCH', 'main'),

  repoReference: env('REPO_REFERENCE'),

  /** Файлы правил из target-ветки, которые целиком вшиваются в промпт. */
  rulesFiles: list('RULES_FILES').length
    ? list('RULES_FILES')
    : [
        '.ai/workflows/REVIEW.md',
        '.ai/core/CODE_STYLE.md',
        '.ai/core/MOCKS.md',
        '.ai/core/CALCULATIONS_BACKEND.md',
        '.ai/workflows/CHANGE.md',
      ],

  reviewModel: env('REVIEW_MODEL'),
  reviewEffort: env('REVIEW_EFFORT'),
  /** Модель для разбора реплик в чате; CHAT_MODEL=off — отвечать по простым правилам, без модели. */
  chatModel: env('CHAT_MODEL', 'claude-haiku-5-5'),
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
  inventoryDirs: list('INVENTORY_DIRS').map((d) => d.replace(/\/+$/, '')),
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
  /** Регулярное выражение ссылки на задачу в трекере; пусто — задачу не требовать. */
  taskLinkPattern: env('TASK_LINK_PATTERN'),
};

/** Каталоги верхнего уровня, в которых лежат файлы правил: они выгружаются из target-ветки целиком. */
export const rulesRoots = (): string[] => [...new Set(config.rulesFiles.map((f) => f.split('/')[0]).filter(Boolean))];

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
  for (const secret of [config.mattermostToken, config.gitlabToken]) {
    if (secret.length >= 8) out = out.split(secret).join('***');
  }
  return out;
}
