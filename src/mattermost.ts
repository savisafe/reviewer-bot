import { config, redact } from './config.ts';

export interface IncomingPost {
  id: string;
  rootId: string;
  channelId: string;
  userId: string;
  username: string;
  message: string;
  /** Личка с ботом или явное упоминание бота. */
  addressed: boolean;
  /** Личный канал с ботом. */
  direct: boolean;
  /** Когда сообщение написано, мс. */
  createdAt: number;
  /** В сообщении упомянут ревьюер (@REVIEWER_USERNAME), а не бот. */
  mentionsReviewer: boolean;
}

/** Упомянут ли пользователь в тексте: @name, после которого имя не продолжается. */
export function mentionsUser(message: string, username: string): boolean {
  if (!username) return false;
  const name = username.toLowerCase();
  const text = message.toLowerCase();
  for (let at = text.indexOf(`@${name}`); at !== -1; at = text.indexOf(`@${name}`, at + 1)) {
    const next = text[at + name.length + 1] ?? '';
    // Точка или дефис в конце — пунктуация, а не продолжение имени.
    if (!/[a-z0-9_]/.test(next) && !/^[.-][a-z0-9_]/.test(text.slice(at + name.length + 1))) return true;
  }
  return false;
}

export class Mattermost {
  botId = '';
  botUsername = '';
  private seq = 1;
  private usernames = new Map<string, string>();

  async api<T = any>(method: string, pathname: string, body?: unknown): Promise<T> {
    const res = await fetch(`${config.mattermostUrl}/api/v4${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.mattermostToken}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`Mattermost ${res.status} на ${method} ${pathname}`);
    return (await res.json()) as T;
  }

  async init(): Promise<void> {
    const me = await this.api('GET', '/users/me');
    this.botId = me.id;
    this.botUsername = me.username;
  }

  async usernameOf(userId: string): Promise<string> {
    let name = this.usernames.get(userId);
    if (!name) {
      name = (await this.api('GET', `/users/${userId}`)).username as string;
      this.usernames.set(userId, name);
    }
    return name;
  }

  /** Mattermost режет посты длиннее ~16 тыс. символов — длинное ревью уходит частями. */
  async post(channelId: string, message: string, rootId = ''): Promise<string> {
    const limit = 15_000;
    // Заголовок MR или текст ошибки не должны ни отметить весь канал, ни вынести в чат токен.
    message = redact(message).replace(/@(channel|all|here|everyone)\b/gi, '@\u200B$1');
    let firstId = '';
    for (let rest = message; rest; ) {
      let cut = rest.length <= limit ? rest.length : rest.lastIndexOf('\n', limit);
      if (cut <= 0) cut = limit;
      const post = await this.api('POST', '/posts', { channel_id: channelId, message: rest.slice(0, cut), root_id: rootId });
      firstId ||= post.id;
      rest = rest.slice(cut).replace(/^\n/, '');
    }
    return firstId;
  }

  /** Пишет в личку; возвращает канал и id первого поста — по ним ловится ответ в треде. */
  async dm(username: string, message: string): Promise<{ channelId: string; postId: string }> {
    const user = await this.api('GET', `/users/username/${encodeURIComponent(username)}`);
    const channel = await this.api('POST', '/channels/direct', [this.botId, user.id]);
    return { channelId: channel.id, postId: await this.post(channel.id, message) };
  }

  /** Сообщения треда по порядку, с авторами. */
  async thread(rootId: string): Promise<{ id: string; author: string; text: string }[]> {
    const thread = await this.api('GET', `/posts/${rootId}/thread`);
    const posts = (Object.values(thread.posts ?? {}) as any[]).filter((p) => !p.type).sort((a, b) => a.create_at - b.create_at);
    const out: { id: string; author: string; text: string }[] = [];
    for (const p of posts) out.push({ id: p.id, author: await this.usernameOf(p.user_id), text: p.message ?? '' });
    return out;
  }

  async react(postId: string, emoji: string): Promise<void> {
    await this.api('POST', '/reactions', { user_id: this.botId, post_id: postId, emoji_name: emoji }).catch(() => {});
  }

  async unreact(postId: string, emoji: string): Promise<void> {
    await this.api('DELETE', `/users/${this.botId}/posts/${postId}/reactions/${emoji}`).catch(() => {});
  }

  /** Слушает новые посты; при обрыве переподключается. */
  listen(onPost: (post: IncomingPost) => void): void {
    const connect = () => {
      const ws = new WebSocket(`${config.mattermostUrl.replace(/^http/, 'ws')}/api/v4/websocket`);
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({
          seq: this.seq++, action: 'authentication_challenge', data: { token: config.mattermostToken },
        }));
        console.log('Mattermost: подключён');
      });
      ws.addEventListener('message', (ev) => {
        void this.handle(String(ev.data), onPost).catch((e) => console.error('Mattermost: событие не обработано:', e.message));
      });
      ws.addEventListener('close', () => {
        console.log('Mattermost: соединение закрыто, переподключение через 5 с');
        setTimeout(connect, 5000);
      });
      ws.addEventListener('error', () => ws.close());
    };
    connect();
  }

  private async handle(raw: string, onPost: (post: IncomingPost) => void): Promise<void> {
    const msg = JSON.parse(raw);
    if (msg.event !== 'posted') return;
    const post = JSON.parse(msg.data.post);
    if (post.user_id === this.botId || post.type) return; // свои и системные посты
    let mentions: string[] = [];
    try { mentions = JSON.parse(msg.data.mentions ?? '[]'); } catch { /* нет упоминаний */ }
    onPost({
      id: post.id,
      rootId: post.root_id || post.id,
      channelId: post.channel_id,
      userId: post.user_id,
      username: await this.usernameOf(post.user_id),
      message: post.message ?? '',
      addressed: msg.data.channel_type === 'D' || mentions.includes(this.botId),
      direct: msg.data.channel_type === 'D',
      createdAt: Number(post.create_at) || Date.now(),
      mentionsReviewer: mentionsUser(post.message ?? '', config.reviewerUsername),
    });
  }
}
