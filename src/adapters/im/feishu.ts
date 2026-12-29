import * as lark from '@larksuiteoapi/node-sdk';
import type { Readable } from 'node:stream';
import type { ChatMessage, InboundFile, InboundMessage } from '../../core/router.ts';
import { cardText, toFeishuMarkdown } from './feishu-format.ts';
import { channelNames } from './names.ts';
import type { Choice, HistoryPage, HistoryQuery, ImAdapter, InboundAction, OutboundMessage } from './types.ts';

/** Someone @-mentioned: `key` is what stands for them in the text ("@_user_1"). */
interface Mention {
  key: string;
  id?: string;
  name?: string;
}

/** A message as the API returns it. */
type ApiMessage = NonNullable<NonNullable<Awaited<ReturnType<lark.Client['im']['message']['get']>>['data']>['items']>[number];

/** Cards as they were sent: by default the API flattens them, which breaks code blocks and drops characters. */
const READ_BACK = { card_msg_content_type: 'user_card_content', with_sender_name: true };

/** Reading a message back gives up after this long, since a conversation waits for it; the SDK sets no limit. */
const READ_TIMEOUT_MS = 30_000;

/**
 * Feishu (飞书) or Lark over the long connection (outbound WebSocket, no public URL).
 * Replies are message cards, so progress can be edited in place and approvals get buttons.
 * The app it needs (scopes, events, callbacks) is described by `bridge feishu setup`.
 */
export class FeishuAdapter implements ImAdapter {
  readonly platform = 'feishu';
  readonly maxTextLength = 8000;
  private readonly client: lark.Client;
  private readonly ws: lark.WSClient;
  private readonly appId: string;
  private botOpenId = '';
  private readonly chatName = channelNames(async (id) => (await this.client.im.chat.get({ path: { chat_id: id } }))?.data?.name);

  constructor(opts: { appId: string; appSecret: string; domain?: 'feishu' | 'lark' }) {
    const domain = opts.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
    const base = { appId: opts.appId, appSecret: opts.appSecret, domain, loggerLevel: lark.LoggerLevel.warn, logger: sdkLogger };
    this.appId = opts.appId;
    this.client = new lark.Client(base);
    this.ws = new lark.WSClient(base);
  }

  async start(onMessage: (msg: InboundMessage) => void, onAction?: (action: InboundAction) => void) {
    const info = (await this.client.request({ method: 'GET', url: '/open-apis/bot/v3/info' })) as {
      bot?: { open_id?: string };
    };
    this.botOpenId = info.bot?.open_id ?? '';
    if (!this.botOpenId) throw new Error('could not read the bot identity — is the Bot feature enabled for this app?');

    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: any) => {
        // Thrown here, the SDK would only log it at debug level: the message would vanish without a trace.
        const msg = await this.parse(data).catch((err) => console.error(`feishu: message not read: ${(err as Error).message}`));
        if (msg) onMessage(msg);
      },
      'card.action.trigger': async (data: any) => {
        const value = data?.action?.value?.v;
        const messageId = data?.context?.open_message_id;
        const userId = data?.operator?.open_id;
        if (typeof value === 'string' && messageId && userId && onAction) {
          onAction({ platform: 'feishu', channelId: data?.context?.open_chat_id ?? '', userId, messageId, value });
        }
        return {};
      },
    } as any);
    await this.ws.start({ eventDispatcher: dispatcher });
  }

  async stop() {
    this.ws.close();
  }

  async send(msg: OutboundMessage): Promise<string> {
    return this.post(msg, card(msg.text));
  }

  async edit(_channelId: string, messageId: string, text: string) {
    await this.client.im.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card(text)) } });
  }

  async sendChoice(msg: OutboundMessage, choices: Choice[]): Promise<string> {
    return this.post(msg, card(msg.text, { choices }));
  }

  async resolveChoice(_channelId: string, messageId: string, text: string, outcome: string) {
    await this.client.im.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card(text, { note: outcome })) },
    });
  }

  /** Only the clicker sees it (Feishu's ephemeral cards work in group chats). */
  async notifyUser(channelId: string, userId: string, text: string) {
    await this.client.request({
      method: 'POST',
      url: '/open-apis/ephemeral/v1/send',
      data: { chat_id: channelId, open_id: userId, msg_type: 'interactive', card: card(text) },
    });
  }

  /** Groups: reply inside the thread of the root message. DMs: plain message in the chat. */
  private async post(msg: OutboundMessage, content: object): Promise<string> {
    const body = { content: JSON.stringify(content), msg_type: 'interactive' };
    const res = msg.isDM
      ? await this.client.im.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: msg.channelId, ...body } })
      : await this.client.im.message.reply({ path: { message_id: msg.threadId }, data: { ...body, reply_in_thread: true } });
    const id = res?.data?.message_id;
    if (!id) throw new Error(`feishu send failed: ${res?.msg ?? 'no message id'}`);
    return id;
  }

  private async parse(data: any): Promise<InboundMessage | undefined> {
    const m = data?.message;
    const sender = data?.sender;
    if (!m || sender?.sender_type !== 'user') return undefined;
    const userId: string | undefined = sender?.sender_id?.open_id;
    if (!userId) return undefined;

    const mentions: Mention[] = (m.mentions ?? []).map((x: any) => ({ key: x?.key, id: x?.id?.open_id, name: x?.name }));
    const mentioned = mentions.some((x) => x.id === this.botOpenId);
    if (m.message_type === 'system') return undefined; // join and leave notices
    const quoted: string | undefined = m.parent_id || undefined;

    const isDM = m.chat_type === 'p2p';
    return {
      platform: 'feishu',
      channelId: m.chat_id,
      channelName: isDM ? 'dm' : await this.chatName(m.chat_id),
      isDM,
      userId,
      mentioned,
      threadId: m.root_id || m.message_id,
      messageId: m.message_id,
      ...this.content(m.message_id, m.message_type, m.content, mentions),
      ...(quoted ? { quoted: { messageId: quoted, load: () => this.message(quoted) } } : {}),
    };
  }

  /** What a message holds: its text with mentions spelled out, its files, or what the adapter can't read. */
  private content(messageId: string, type: string, raw: string | undefined, mentions: Mention[]): Pick<InboundMessage, 'text' | 'unreadable'> & { files: InboundFile[] } {
    // "@_user_1" placeholders: drop the bot's, spell out everyone else's. One pass with the longest keys
    // first, so @_user_1 never eats the start of @_user_12.
    const byKey = new Map(mentions.filter((x) => typeof x.key === 'string' && x.key).map((x) => [x.key, x]));
    const keys = [...byKey.keys()].sort((a, b) => b.length - a.length).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const keyPattern = keys.length ? new RegExp(keys.join('|'), 'g') : undefined;
    const spell = (x: Mention) => (x.id === this.botOpenId ? '' : `@${x.name ?? ''}`);
    const unmention = (s: string) => (keyPattern ? s.replace(keyPattern, (k) => spell(byKey.get(k)!)) : s).trim();

    let content: any = {};
    try {
      content = JSON.parse(raw ?? '{}');
    } catch {
      /* keep empty */
    }
    const files: InboundFile[] = [];
    switch (type) {
      case 'text':
        return { text: unmention(String(content.text ?? '')), files };
      case 'post': {
        // Rich text: paragraphs of text / link / at / img / code elements.
        const parts: string[] = content.title ? [content.title] : [];
        for (const para of content.content ?? []) {
          parts.push(
            (para as any[])
              .map((el) => {
                if (el.tag === 'text' || el.tag === 'code_block') return el.text ?? '';
                if (el.tag === 'a') return el.href ? `[${el.text ?? el.href}](${el.href})` : el.text ?? '';
                // In received posts user_id is the "@_user_N" key of `mentions`; an open_id also occurs.
                if (el.tag === 'at') {
                  const m = byKey.get(el.user_id);
                  if (m) return spell(m);
                  return el.user_id === this.botOpenId ? '' : `@${el.user_name ?? ''}`;
                }
                if (el.tag === 'img' && el.image_key) files.push(this.file(messageId, el.image_key, 'image', `${el.image_key}.png`));
                return '';
              })
              .join(''),
          );
        }
        return { text: unmention(parts.join('\n')), files };
      }
      case 'image':
        return { text: '', files: [this.file(messageId, content.image_key, 'image', `${content.image_key}.png`, 'image/png')] };
      case 'file':
      case 'audio':
      case 'media':
        return { text: '', files: [this.file(messageId, content.file_key, 'file', content.file_name ?? content.file_key)] };
      default:
        // Stickers, cards, shared chats…: the bridge tells the sender when it was meant for the bot.
        return { text: '', files, unreadable: Object.hasOwn(UNREADABLE, type) ? UNREADABLE[type] : `${String(type)} messages` };
    }
  }

  /**
   * A thread is listed by its own id (omt_…), which only its messages know, and the list may leave out the message
   * the thread hangs from. A chat's list leaves out replies inside threads.
   */
  async history({ channelId, threadId, limit, cursor }: HistoryQuery): Promise<HistoryPage> {
    const root = threadId ? await this.fetch(threadId) : undefined;
    const items: ApiMessage[] = [];
    let next: string | undefined;
    if (!root || root.thread_id) {
      const container = root ? { container_id_type: 'thread', container_id: root.thread_id! } : { container_id_type: 'chat', container_id: channelId };
      const page = await answer(
        this.client.im.message.list({ params: { ...container, ...READ_BACK, sort_type: 'ByCreateTimeDesc', page_size: limit, page_token: cursor } }),
      );
      items.push(...(page.items ?? []));
      next = page.has_more ? page.page_token : undefined;
    }
    if (root && !next && !items.some((m) => m.message_id === root.message_id)) items.push(root);
    return { messages: items.map((m) => this.readBack(m)).filter((m) => m !== undefined), cursor: next };
  }

  private async message(id: string): Promise<ChatMessage> {
    const m = this.readBack(await this.fetch(id));
    if (!m) throw new Error('it was recalled');
    return m;
  }

  private async fetch(id: string): Promise<ApiMessage> {
    const { items } = await answer(this.client.im.message.get({ path: { message_id: id }, params: READ_BACK }));
    // Forwarded chat records come with the messages they hold.
    const m = items?.find((x) => x.message_id === id);
    if (!m) throw new Error(`message ${id} was not found`);
    return m;
  }

  /** A message from the API, whose shape differs from an event's; undefined when it was recalled or is a notice. */
  private readBack(m: ApiMessage): ChatMessage | undefined {
    if (m.deleted || !m.message_id || !m.msg_type || m.msg_type === 'system') return undefined;
    const common = {
      id: m.message_id,
      userId: m.sender?.id ?? '',
      userName: m.sender?.sender_name || undefined,
      own: m.sender?.id === this.appId,
      sentAt: Number(m.create_time),
      replyTo: m.parent_id || undefined,
    };
    const content = this.content(m.message_id, m.msg_type, m.body?.content, m.mentions ?? []);
    // Cards are what the bot itself sends.
    const text = m.msg_type === 'interactive' ? cardText(parseJson(m.body?.content)) : '';
    return text ? { ...common, text } : { ...common, ...content };
  }

  private file(messageId: string, key: string, type: 'image' | 'file', name: string, mime?: string): InboundFile {
    return {
      name,
      mime,
      download: async () => {
        const res = await this.client.im.messageResource.get({ path: { message_id: messageId, file_key: key }, params: { type } });
        return streamToBuffer(res.getReadableStream());
      },
    };
  }

}

/** A card with one markdown block, plus optional buttons or an outcome note. */
/**
 * The SDK logs a failed request as the whole error, request body included, and the token request's body holds the
 * app secret. Only messages reach the log: an error's message, plain values as they are, anything else by its type.
 */
export const sdkLogger = (() => {
  const line = (msg: unknown[]) =>
    `feishu: ${msg.flat().map((m) => (m instanceof Error ? m.message : m === null || typeof m !== 'object' ? String(m) : `[${typeof m}]`)).join(' ')}`;
  const quiet = () => {};
  return {
    error: (...msg: unknown[]) => console.error(line(msg)),
    warn: (...msg: unknown[]) => console.error(line(msg)),
    info: (...msg: unknown[]) => console.log(line(msg)),
    debug: quiet,
    trace: quiet,
  };
})();

export function card(text: string, opts: { choices?: Choice[]; note?: string } = {}) {
  const elements: object[] = [{ tag: 'markdown', content: toFeishuMarkdown(text) }];
  if (opts.choices?.length) {
    elements.push({
      tag: 'action',
      actions: opts.choices.map((c) => ({
        tag: 'button',
        text: { tag: 'plain_text', content: c.label },
        type: c.style === 'danger' ? 'danger' : c.style === 'primary' ? 'primary' : 'default',
        value: { v: c.value },
      })),
    });
  }
  if (opts.note) elements.push({ tag: 'note', elements: [{ tag: 'lark_md', content: toFeishuMarkdown(opts.note) }] });
  return { config: { wide_screen_mode: true, update_multi: true }, elements };
}

/** What an API call returned, or an error with the platform's own reason (a missing scope, say) and not just an HTTP status. */
async function answer<T>(call: Promise<{ code?: number; msg?: string; data?: T }>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${READ_TIMEOUT_MS / 1000}s`)), READ_TIMEOUT_MS);
  });
  try {
    const res = await Promise.race([call, late]).catch((err) => {
      if (err?.response?.data?.code) return err.response.data as { code: number; msg?: string; data?: T };
      throw err;
    });
    if (res.code || !res.data) throw new Error(`${res.msg || 'no data'} (code ${res.code})`);
    return res.data;
  } finally {
    clearTimeout(timer);
  }
}

function parseJson(s: string | undefined): unknown {
  try {
    return JSON.parse(s ?? '');
  } catch {
    return undefined;
  }
}

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}

/** How the sender is told about a message type the adapter does not read. */
const UNREADABLE: Record<string, string> = {
  sticker: 'stickers',
  interactive: 'cards',
  share_chat: 'shared groups',
  share_user: 'shared contacts',
  merge_forward: 'forwarded chat records',
  location: 'locations',
  todo: 'tasks',
  vote: 'polls',
};
