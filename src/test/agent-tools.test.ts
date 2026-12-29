import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { configTools } from '../config/agent-tools.ts';
import { AppliedConfig, ConfigGate, type ConfigEvent } from '../config/gate.ts';
import type { BridgeConfig } from '../config/schema.ts';
import { Bridge } from '../core/bridge.ts';
import { SqliteStore } from '../core/store.ts';
import { FakeIm, scripted, text } from './helpers.ts';

const BASE = `server: { port: 0 }
people:
  alice: { trust: owner, slack: U1 }
  bob: { trust: trusted, slack: U2 }
im:
  slack: { app_token: secret:slack_app_token, bot_token: secret:slack_bot_token }
agents:
  coder: { type: stdio, command: "true" }
  helper: { type: stdio, command: "true" }
  remote: { type: webhook, url: "http://127.0.0.1:9/agent" }
routes:
  - { from: "slack:#dev", when: { sender: [alice, bob] }, to: coder }
  - { from: "slack:#far", to: remote }
  - { from: coder, to: [helper] }
defaults:
  dm_idle_reset: 2h # a comment to keep
`;
const WIDER = { old_text: 'to: [helper]', new_text: 'to: [helper, remote]' };

/** A bridge on a config file of its own, wired like the CLI, whose agents run `script`. */
async function setup(script: (mcp: Client, agent: string) => Promise<string>) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-chat-config-'));
  const path = join(dir, 'bridge.yaml');
  writeFileSync(path, BASE);
  const events: ConfigEvent[] = [];
  let bridge: Bridge | undefined;
  const gate = new ConfigGate({
    path,
    applied: new AppliedConfig(join(dir, 'state', 'applied.yaml')),
    apply: (c) => {
      running = c;
      bridge?.reload(c);
    },
    log: () => {},
  });
  let running: BridgeConfig = gate.initial();
  gate.onAudit((e) => events.push(e));
  events.length = 0; // the file applied at start
  const im = new FakeIm().withButtons();
  const store = new SqliteStore(':memory:');
  bridge = new Bridge({
    cfg: running,
    store,
    ims: [im],
    agents: new Map(['coder', 'helper', 'remote'].map((name) => [name, scripted(name, (mcp) => script(mcp, name))])),
    appTools: configTools(gate, () => running),
    log: () => {},
  });
  await bridge.start();
  const b = bridge;
  /** Send a message, wait for the turn to end, and give the agent's reply. */
  const say = async (userId = 'U1', channelName = 'dev') => {
    im.receive({ userId, text: 'go', channelName });
    await b.idle();
    return im.transcript().at(-1)!;
  };
  return { path, gate, im, store, events, say, file: () => readFileSync(path, 'utf8'), running: () => running, stop: () => b.stop() };
}

const edit = async (mcp: Client, ...edits: { old_text: string; new_text: string }[]) => {
  const r = await mcp.callTool({ name: 'edit_config', arguments: { edits } });
  return `${r.isError ? 'ERR ' : ''}${text(r)}`;
};

test('config in chat: an owner asks, sees the edit, approves it, and it applies at once', async () => {
  const f = await setup((mcp) => edit(mcp, { old_text: 'dm_idle_reset: 2h', new_text: 'dm_idle_reset: 3h' }, WIDER));
  let before: string | undefined;
  f.im.onChoice((id) => {
    before = f.file();
    f.im.click(id, 'Approve', 'U2'); // bob is trusted, but not an owner
    f.im.click(id, 'Approve', 'U1');
  });
  try {
    const reply = await f.say();
    const [asked] = [...f.im.choiceMessages.values()];
    assert.match(asked!.text, /^🔐 coder wants to change `bridge\.yaml`:/);
    assert.match(asked!.text, /\+ routes added: coder → helper, remote/);
    assert.match(asked!.text, /line 16:\n< {3}dm_idle_reset: 2h # a comment to keep\n> {3}dm_idle_reset: 3h # a comment to keep/);
    assert.match(asked!.text, /line 14:\n<.*to: \[helper\] }\n>.*to: \[helper, remote\] }/);
    assert.match(asked!.text, /\nalice can decide \(expires in 30m\)\.$/);
    assert.equal(asked!.outcome, '✅ Approved by alice.');
    assert.equal(f.im.notices.length, 1, 'bob is told he may not');

    assert.equal(before, BASE, 'nothing is written before the approval');
    assert.equal(f.file(), BASE.replace('2h #', '3h #').replace('[helper]', '[helper, remote]'));
    assert.equal(f.running().defaults.dm_idle_reset, '3h');
    assert.match(reply, /^Approved by alice and applied\.\n/);
    assert.doesNotMatch(reply, /restart/);
    assert.deepEqual(f.events.map((e) => [e.outcome, e.by]), [['applied', 'alice']]);
    // The file watcher that fires for this write has nothing left to do or ask.
    f.gate.offer();
    assert.equal(f.events.length, 1);
    assert.equal(f.gate.pending(), undefined);
  } finally {
    await f.stop();
  }
});

test('config in chat: an edit that only narrows is shown and approved too; a denied one leaves the file alone', async () => {
  const f = await setup((mcp) => edit(mcp, { old_text: '  - { from: coder, to: [helper] }\n', new_text: '' }));
  f.im.onChoice((id) => f.im.click(id, 'Deny', 'U1'));
  try {
    assert.equal(await f.say(), 'ERR nothing was changed: denied by alice');
    assert.match([...f.im.choiceMessages.values()][0]!.text, /- routes removed: coder → helper/);
    assert.equal(f.file(), BASE);
    assert.deepEqual(f.events, []);
  } finally {
    await f.stop();
  }
});

test('config in chat: an edit that cannot apply is refused with the reason, and nobody is asked', async () => {
  const cases: [Parameters<typeof edit>[1][], RegExp][] = [
    [[{ old_text: 'no such line', new_text: 'x' }], /old_text of edit 1 is not in bridge\.yaml/],
    [[WIDER, { old_text: 'trust:', new_text: 'x' }], /old_text of edit 2 occurs more than once/],
    [[{ old_text: 'to: coder', new_text: 'to: nobody' }], /would be invalid:\n- line 12: routes\[0\]\.to: /],
    [[{ old_text: 'secret:slack_bot_token', new_text: 'xoxb-1234567890-abcdefghijkl' }], /would be invalid:[^]*bridge secret set/],
    [[{ old_text: 'alice:', new_text: 'alice:' }], /change nothing/],
    [[], /edits/],
  ];
  const replies: string[] = [];
  const f = await setup(async (mcp) => {
    for (const [edits] of cases) replies.push(await edit(mcp, ...edits));
    return 'done';
  });
  try {
    await f.say();
    for (const [i, [, why]] of cases.entries()) {
      assert.match(replies[i]!, /^ERR /);
      assert.match(replies[i]!, why);
    }
    assert.equal(f.im.choiceMessages.size, 0);
    assert.equal(f.file(), BASE);
  } finally {
    await f.stop();
  }
});

test('config in chat: only a message straight from an owner to an agent on this machine gets the tools', async () => {
  const seen: Record<string, boolean> = {};
  let who = '';
  const f = await setup(async (mcp, agent) => {
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    seen[`${who}>${agent}`] = names.includes('read_config') && names.includes('edit_config');
    if (!names.includes('edit_config')) {
      assert.equal(await edit(mcp, WIDER), 'ERR unknown tool edit_config', 'not listed, not callable either');
      assert.match(text(await mcp.callTool({ name: 'read_config', arguments: {} })), /unknown tool/);
    }
    if (who === 'alice' && agent === 'coder') await mcp.callTool({ name: 'delegate', arguments: { agent: 'helper', task: 'x' } });
    return 'done';
  });
  try {
    who = 'alice';
    await f.say('U1', 'dev');
    await f.say('U1', 'far');
    who = 'bob';
    await f.say('U2', 'dev');
    assert.deepEqual(seen, { 'alice>coder': true, 'alice>helper': false, 'alice>remote': false, 'bob>coder': false });
    assert.equal(f.im.choiceMessages.size, 0);
  } finally {
    await f.stop();
  }
});

test('config in chat: an edit by hand while the owner decides is not overwritten', async () => {
  const f = await setup((mcp) => edit(mcp, WIDER));
  const byHand = `${BASE}# mine\n`;
  f.im.onChoice((id) => {
    writeFileSync(f.path, byHand);
    f.im.click(id, 'Approve', 'U1');
  });
  try {
    assert.match(await f.say(), /^ERR .*has changed since/);
    assert.equal(f.file(), byHand);
    assert.deepEqual(f.events, []);
  } finally {
    await f.stop();
  }
});

test('config in chat: reading says whether the file is in effect; the guide and schema come along', async () => {
  let args: Record<string, unknown> = {};
  const f = await setup(async (mcp) => text(await mcp.callTool({ name: 'read_config', arguments: args })));
  // Replies longer than a message are split: read what the tool gave from all of them.
  const read = async (a: Record<string, unknown> = {}) => {
    args = a;
    const from = f.im.sent.length;
    await f.say();
    return [...f.im.sent.slice(from).map((m) => m.text), ...f.im.edits.slice(-1).map((e) => e.text)].join('\n');
  };
  try {
    assert.match(await read(), /bridge\.yaml, in effect:[^]*a comment to keep/);
    writeFileSync(f.path, BASE.replace('to: [helper]', 'to: [helper, remote]'));
    assert.match(await read(), /not in effect yet:\n\+ routes added: coder → helper, remote/);
    writeFileSync(f.path, BASE.replace('to: coder', 'to: nobody'));
    assert.match(await read(), /is invalid, so the bridge keeps running[^]*- line 12: /);
    assert.match(await read({ part: 'guide' }), /# Editing bridge\.yaml/);
    assert.match(await read({ part: 'schema' }), /"title": "bridge\.yaml"/);
  } finally {
    await f.stop();
  }
});

test('config in chat: a change that is only read at start says so', async () => {
  const f = await setup((mcp) => edit(mcp, { old_text: 'secret:slack_bot_token', new_text: 'secret:other_bot_token' }));
  f.im.onChoice((id) => f.im.click(id, 'Approve', 'U1'));
  try {
    assert.match(await f.say(), /\nim: read only at start, so ask the person to restart the bridge/);
  } finally {
    await f.stop();
  }
});

test('gate: replacing the file keeps a linked file linked, and its permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-link-'));
  const target = join(dir, 'dotfiles.yaml');
  const path = join(dir, 'bridge.yaml');
  writeFileSync(target, BASE, { mode: 0o600 });
  symlinkSync(target, path);
  const gate = new ConfigGate({ path, applied: new AppliedConfig(join(dir, 'state', 'applied.yaml')), apply: () => {}, log: () => {} });
  gate.initial();
  const next = `${BASE}# more\n`;
  assert.deepEqual(gate.replace(BASE, next, 'alice'), []);
  assert.ok(lstatSync(path).isSymbolicLink());
  assert.equal(readFileSync(target, 'utf8'), next);
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.throws(() => gate.replace(BASE, next, 'alice'), /changed since/);
  assert.throws(() => gate.replace(next, 'people: [', 'alice'), /would be invalid/);
  assert.equal(readFileSync(target, 'utf8'), next);
});
