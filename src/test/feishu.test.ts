import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FeishuAdapter, card, sdkLogger } from '../adapters/im/feishu.ts';
import { cardText, toFeishuMarkdown } from '../adapters/im/feishu-format.ts';

function adapter() {
  const a = new FeishuAdapter({ appId: 'cli_test', appSecret: 'x' }) as any;
  a.botOpenId = 'ou_bot';
  a.chatName = async () => 'dev';
  return a;
}
const event = (message: object, sender = 'ou_alice') => ({
  sender: { sender_type: 'user', sender_id: { open_id: sender } },
  message: { message_id: 'om_2', chat_id: 'oc_1', chat_type: 'group', ...message },
});

test('group text: bot mention detected and removed, other mentions spelled out, thread = root', async () => {
  const msg = await adapter().parse(
    event({
      message_type: 'text',
      root_id: 'om_1',
      content: JSON.stringify({ text: '@_user_1 ask @_user_2 about it' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'bridge' },
        { key: '@_user_2', id: { open_id: 'ou_bob' }, name: 'Bob' },
      ],
    }),
  );
  assert.deepEqual(
    { text: msg.text, mentioned: msg.mentioned, threadId: msg.threadId, isDM: msg.isDM, channelName: msg.channelName, userId: msg.userId },
    { text: 'ask @Bob about it', mentioned: true, threadId: 'om_1', isDM: false, channelName: 'dev', userId: 'ou_alice' },
  );
});

test('DM rich text with an image: text kept, image becomes a downloadable file', async () => {
  const msg = await adapter().parse(
    event({
      chat_type: 'p2p',
      message_type: 'post',
      content: JSON.stringify({
        title: 'Bug',
        content: [[{ tag: 'text', text: 'see ' }, { tag: 'a', text: 'log', href: 'https://x.dev/l' }], [{ tag: 'img', image_key: 'img_1' }]],
      }),
    }),
  );
  assert.equal(msg.isDM, true);
  assert.equal(msg.channelName, 'dm');
  assert.equal(msg.text, 'Bug\nsee [log](https://x.dev/l)');
  assert.deepEqual(msg.files.map((f: any) => f.name), ['img_1.png']);
  assert.equal(msg.threadId, 'om_2', 'a message without root starts its own thread');
});

test('file messages carry the file name; bots and join notices are ignored, stickers marked unreadable', async () => {
  const a = adapter();
  const f = await a.parse(event({ message_type: 'file', content: JSON.stringify({ file_key: 'fk', file_name: 'trace.log' }) }));
  assert.equal(f.files[0].name, 'trace.log');
  assert.equal(f.text, '');
  assert.equal(await a.parse({ ...event({ message_type: 'text', content: '{"text":"hi"}' }), sender: { sender_type: 'app' } }), undefined);
  assert.equal(await a.parse(event({ message_type: 'system', content: '{}' })), undefined);
  const sticker = await a.parse(event({ chat_type: 'p2p', message_type: 'sticker', content: '{}' }));
  assert.deepEqual([sticker.text, sticker.unreadable, sticker.isDM], ['', 'stickers', true]);
  assert.equal((await a.parse(event({ message_type: 'constructor', content: '{}' }))).unreadable, 'constructor messages');
});

test('cards: markdown body, buttons carry the choice value, outcome note replaces buttons', () => {
  const c = card('## Plan\n**go**', { choices: [{ label: 'Approve', value: 'abc|approve', style: 'primary' }, { label: 'Deny', value: 'abc|deny', style: 'danger' }] });
  assert.equal((c.elements[0] as any).content, '**Plan**\n**go**');
  assert.deepEqual((c.elements[1] as any).actions.map((b: any) => [b.text.content, b.type, b.value.v]), [
    ['Approve', 'primary', 'abc|approve'],
    ['Deny', 'danger', 'abc|deny'],
  ]);
  const done = card('## Plan', { note: '✅ Approved by alice.' });
  assert.equal(done.elements.length, 2);
  assert.equal((done.elements[1] as any).tag, 'note');
  assert.equal(c.config.update_multi, true, 'needed so the card can be edited for everyone');
});

test('feishu markdown: tables become records, code untouched', () => {
  assert.equal(
    toFeishuMarkdown('| 文件 | 作用 |\n|---|---|\n| `a.ts` | 路由<br>匹配 |\n\n```\n| not | a table |\n```'),
    '**a.ts**\n- 作用: \n    - 路由\n    - 匹配\n\n```\n| not | a table |\n```',
  );
});

test('mentions: @_user_1 never corrupts @_user_10…; post `at` elements carry the placeholder key', async () => {
  const mentions = [
    { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'bridge' },
    ...Array.from({ length: 11 }, (_, i) => ({ key: `@_user_${i + 2}`, id: { open_id: `ou_${i + 2}` }, name: `P${i + 2}` })),
  ];
  const msg = await adapter().parse(event({ message_type: 'text', content: JSON.stringify({ text: '@_user_1 cc @_user_12 and @_user_2' }), mentions }));
  assert.equal(msg.text, 'cc @P12 and @P2');
  assert.equal(msg.mentioned, true);

  const post = await adapter().parse(
    event({
      message_type: 'post',
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'bridge' },
        { key: '@_user_2', id: { open_id: 'ou_bob' }, name: 'Bob' },
      ],
      content: JSON.stringify({
        content: [[{ tag: 'at', user_id: '@_user_1', user_name: 'bridge' }, { tag: 'text', text: ' ask ' }, { tag: 'at', user_id: '@_user_2', user_name: 'Bob' }]],
      }),
    }),
  );
  assert.equal(post.text, 'ask @Bob');
  assert.equal(post.mentioned, true);
});

test('the SDK\'s log of a failed token request carries the message, never the request body with the app secret', (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'error', (l: string) => lines.push(l));
  const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), {
    config: { data: '{"app_id":"cli_test","app_secret":"the-app-secret"}' },
  });
  sdkLogger.error([err, { config: { data: 'the-app-secret' } }, 'token', 3]);
  assert.deepEqual(lines, ['feishu: connect ECONNREFUSED 127.0.0.1:9 [object] token 3']);
});

// ───────────────────────── reading messages back ─────────────────────────

/** An adapter whose API answers `get` from `messages` and `list` with `pages`, and the list calls it got. */
function reading(messages: any[], page: object = {}) {
  const a = adapter();
  const lists: any[] = [];
  a.client = {
    im: {
      message: {
        get: async ({ path }: any) => ({ code: 0, data: { items: messages.filter((m) => m.message_id === path.message_id) } }),
        list: async ({ params }: any) => (lists.push(params), { code: 0, data: page }),
      },
    },
  };
  return { a, lists };
}
const item = (id: string, msg_type: string, content: object, extra: object = {}) => ({
  message_id: id,
  msg_type,
  create_time: '1798508276775',
  sender: { id: 'ou_bob', id_type: 'open_id', sender_type: 'user', sender_name: 'Bob' },
  body: { content: JSON.stringify(content) },
  ...extra,
});
const BOT = { sender: { id: 'cli_test', id_type: 'app_id', sender_type: 'app' } };

test('a reply names the message it replies to, which reads back as it was sent, the bot\'s own cards included', async () => {
  const { a } = reading([item('om_1', 'interactive', card('Shall I?\n```yaml\n- to: ["github.*"]\n```'), BOT)]);
  const msg = await a.parse(event({ chat_type: 'p2p', message_type: 'text', content: '{"text":"yes"}', root_id: 'om_1', parent_id: 'om_1' }));
  assert.equal(msg.quoted.messageId, 'om_1');
  const { id, own, sentAt, text } = await msg.quoted.load();
  assert.deepEqual({ id, own, sentAt, text }, { id: 'om_1', own: true, sentAt: 1798508276775, text: 'Shall I?\n```yaml\n- to: ["github.*"]\n```' });
  assert.equal((await a.parse(event({ message_type: 'text', content: '{"text":"hi"}' }))).quoted, undefined);
});

test('a quoted message that was recalled or that the app may not read is an error that says why', async () => {
  const { a } = reading([item('om_1', 'text', { text: 'gone' }, { deleted: true })]);
  const quoted = async () => (await a.parse(event({ message_type: 'text', content: '{"text":"hi"}', parent_id: 'om_1' }))).quoted.load();
  await assert.rejects(quoted, /it was recalled/);
  a.client.im.message.get = async () => {
    throw Object.assign(new Error('Request failed with status code 400'), { response: { data: { code: 230027, msg: 'Lack of necessary permissions' } } });
  };
  await assert.rejects(quoted, /Lack of necessary permissions \(code 230027\)/);
});

test('chat history: newest first, with names, mentions and files; notices and recalled messages left out', async () => {
  const { a, lists } = reading([], {
    has_more: true,
    page_token: 'next',
    items: [
      item('om_5', 'text', { text: '@_user_1 ask @_user_2' }, { parent_id: 'om_1', mentions: [{ key: '@_user_1', id: 'ou_bot', name: 'bridge' }, { key: '@_user_2', id: 'ou_eve', name: 'Eve' }] }),
      item('om_4', 'image', { image_key: 'img_1' }),
      item('om_3', 'text', { text: 'gone' }, { deleted: true }),
      item('om_2', 'system', { template: '{from_user} joined' }),
      item('om_1', 'interactive', { elements: [] }),
    ],
  });
  const { messages, cursor } = await a.history({ channelId: 'oc_1', limit: 5, cursor: 'here' });
  assert.equal(cursor, 'next');
  assert.deepEqual(messages.map((m: any) => [m.id, m.text, m.files?.map((f: any) => f.name), m.unreadable, m.replyTo, m.userName]), [
    ['om_5', 'ask @Eve', [], undefined, 'om_1', 'Bob'],
    ['om_4', '', ['img_1.png'], undefined, undefined, 'Bob'],
    ['om_1', '', [], 'cards', undefined, 'Bob'],
  ]);
  assert.deepEqual(lists, [
    { container_id_type: 'chat', container_id: 'oc_1', card_msg_content_type: 'user_card_content', with_sender_name: true, sort_type: 'ByCreateTimeDesc', page_size: 5, page_token: 'here' },
  ]);
});

test('thread history: listed by the thread\'s own id, ending with the message the thread hangs from', async () => {
  const root = item('om_1', 'text', { text: 'root' }, { thread_id: 'omt_1' });
  const ids = async (page: object) => (await reading([root], page).a.history({ channelId: 'oc_1', threadId: 'om_1', limit: 5 })).messages.map((m: any) => m.id);
  const reply = item('om_2', 'text', { text: 'reply' });
  assert.deepEqual(await ids({ items: [reply] }), ['om_2', 'om_1']);
  assert.deepEqual(await ids({ items: [reply, root] }), ['om_2', 'om_1'], 'not twice when the list has it');
  assert.deepEqual(await ids({ items: [reply], has_more: true, page_token: 'x' }), ['om_2'], 'only on the last page');

  const listed = reading([root], { items: [] });
  await listed.a.history({ channelId: 'oc_1', threadId: 'om_1', limit: 5 });
  assert.deepEqual([listed.lists[0].container_id_type, listed.lists[0].container_id], ['thread', 'omt_1']);

  const alone = reading([item('om_1', 'text', { text: 'root' })]);
  assert.deepEqual((await alone.a.history({ channelId: 'oc_1', threadId: 'om_1', limit: 5 })).messages.map((m: any) => m.text), ['root']);
  assert.equal(alone.lists.length, 0, 'nobody replied yet: there is no thread to list');
});

test('card text: title, then body, in any layout; no buttons, no translations twice', () => {
  assert.equal(cardText(card('Go?', { choices: [{ label: 'Approve', value: 'x' }], note: 'done' })), 'Go?\ndone');
  assert.equal(
    cardText({
      body: { elements: [{ tag: 'column_set', columns: [{ elements: [{ tag: 'div', text: { tag: 'lark_md', content: 'left' } }] }] }, { tag: 'markdown', content: 'right', i18n_content: { zh_cn: '右' } }] },
      header: { title: { tag: 'plain_text', content: 'Alert' } },
    }),
    'Alert\nleft\nright',
  );
  assert.equal(cardText(undefined), '');
});
