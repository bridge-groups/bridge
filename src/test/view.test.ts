import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfig } from '../config/load.ts';
import { Router } from '../core/router.ts';
import { configView } from '../web/view.ts';

const CONFIG = `
people:
  alice: { trust: owner, slack: U1, feishu: ou_1 }
  bob: { slack: U2 }
im:
  slack: { app_token: secret:slack_app, bot_token: env:SLACK_BOT }
  feishu: { app_id: cli_1, app_secret: secret:feishu }
agents:
  claude-code: { type: claude-code, cwd: ~/code/app, permission_mode: acceptEdits, worktree: true, allowed_tools: [Edit], git_token: secret:git }
  codex: { type: codex, sandbox: read-only }
  data-agent: { type: webhook, url: "https://data.example.com/agent", headers: { Authorization: secret:data } }
tools:
  github: { url: "https://api.example.com/mcp", headers: { Authorization: "Bearer \${secret:github}", X-Toolsets: repos } }
  files: { command: npx, args: [server-files] }
  spare: { command: spare }
routes:
  - { from: "slack:#dev", when: { sender: [alice, bob] }, to: claude-code }
  - { from: "slack:#dev", when: { sender: [alice], mention: codex }, to: codex }
  - { from: claude-code, to: ["github.*", data-agent, files] }
  - { from: "feishu:dm", when: { sender: [alice], mention: codex }, to: codex }
  - { from: "slack:*", to: data-agent }
  - { from: "slack:#help", when: { mention: false, sender: anyone }, to: data-agent }
  - { from: codex, to: "*.get*" }
policies:
  - { match: { tool: ["github.push*", "*.delete*"] }, approve_by: [initiator, alice], timeout: 5m }
  - { match: { writes: true, agent: codex }, approve_by: [alice] }
  - { match: { tool: "other.*" }, approve_by: [alice] }
  - { match: { agent: "*" }, budget_usd: 2 }
  - { match: { agent: codex }, budget_usd: 0.5, max_hops: 1 }
tests:
  - { from: "slack:#dev", sender: alice, mention: true, expect: claude-code }
`;

test('config view: IM routes in order, with who may write and how', () => {
  const cfg = parseConfig(CONFIG);
  const view = configView(cfg, cfg);
  assert.deepEqual(view.routes, [
    { platform: 'slack', chat: '#dev', how: 'must @mention the bot', senders: ['alice', 'bob'], to: 'claude-code' },
    { platform: 'slack', chat: '#dev', how: 'must @mention the bot and start with "codex"', senders: ['alice'], to: 'codex' },
    { platform: 'feishu', chat: 'direct messages', how: 'must start with "codex"', senders: ['alice'], to: 'codex' },
    { platform: 'slack', chat: 'any chat', how: 'must @mention the bot (no @mention in a DM)', senders: undefined, to: 'data-agent' },
    { platform: 'slack', chat: '#help', how: 'every message', senders: undefined, to: 'data-agent' },
  ]);
  assert.equal(view.tests, 1);
  assert.deepEqual(view.people[0], { id: 'alice', trust: 'owner', ims: ['slack', 'feishu'] });
});

test('config view: agents with the limits that apply to them', () => {
  const cfg = parseConfig(CONFIG);
  const [claude, codex, data] = configView(cfg, cfg).agents;
  assert.deepEqual(claude!.access, { label: 'acceptEdits', level: 'warn' });
  assert.deepEqual(claude!.tags, ['own worktree', '1 pre-approved tool', '$2 per conversation']);
  assert.deepEqual(codex!.tags, ['$0.5 per conversation', '1 delegation hop'], 'the strictest policy counts');
  assert.deepEqual([data!.local, data!.where, data!.credentials], [false, 'data.example.com', ['keychain: data']]);

  const reviewed = parseConfig(`agents:
  cc: { type: claude-code, permission_mode: auto }
  cx: { type: codex, sandbox: read-only, auto_review: true }
`);
  const [cc, cx] = configView(reviewed, reviewed).agents;
  assert.deepEqual(cc!.access, { label: 'auto', level: 'warn' });
  assert.deepEqual([cx!.access, cx!.tags], [{ label: 'read-only', level: 'warn' }, ['its own reviewer decides what may leave the sandbox']]);

  const acp = parseConfig(`agents:
  agy: { type: acp, preset: agy, mode: accept-edits, worktree: true, env: { KEY: secret:agy } }
  other: { type: acp, command: other, permissions: deny }
`);
  const [agy, other] = configView(acp, acp).agents;
  assert.deepEqual([agy!.local, agy!.access, agy!.credentials], [true, { label: 'accept-edits', level: 'warn' }, ['keychain: agy']]);
  assert.deepEqual(agy!.tags, ['agy', 'own worktree', 'owners approve what it asks for']);
  assert.deepEqual([other!.access!.label, other!.tags], ['its default mode', ['other', 'what it asks for is denied']]);
});

test('config view: what agents may reach is what the router allows', () => {
  const cfg = parseConfig(CONFIG);
  const targets = new Map(configView(cfg, cfg).targets.map((t) => [t.name, t]));
  assert.deepEqual(targets.get('github')!.allow, [{ agent: 'claude-code', what: ['github.*'] }, { agent: 'codex', what: ['*.get*'] }]);
  assert.deepEqual(targets.get('files')!.allow, [{ agent: 'codex', what: ['*.get*'] }], 'a server without ".tool" allows none of its tools');
  assert.deepEqual(targets.get('data-agent')!.allow, [{ agent: 'claude-code', what: ['delegate'] }]);

  const router = new Router(cfg);
  for (const server of Object.keys(cfg.tools)) {
    for (const agent of Object.keys(cfg.agents)) {
      const allowed = ['get_x', 'push_x'].some((tool) => router.allowsOutbound(agent, `${server}.${tool}`));
      assert.equal(targets.get(server)!.allow.some((a) => a.agent === agent), allowed, `${agent} → ${server}`);
    }
  }
});

test('config view: policies in words, on the tool servers they apply to', () => {
  const cfg = parseConfig(CONFIG);
  const view = configView(cfg, cfg);
  const asks = Object.fromEntries(view.targets.map((t) => [t.name, t.asks]));
  assert.deepEqual(asks.github, ['github.push*, *.delete*', 'every write by codex']);
  assert.deepEqual(asks.files, ['*.delete*', 'every write by codex']);
  assert.deepEqual(asks['data-agent'], []);
  assert.deepEqual(view.limits, [
    ['github.push*, *.delete*', 'approved by whoever asked or alice within 5m'],
    ['every write by codex', 'approved by alice within 10m'],
    ['other.*', 'approved by alice within 10m'],
    ['every agent', 'at most $2 per conversation'],
    ['codex', 'at most $0.5 per conversation, at most 1 delegation hop'],
    ['Delegation', 'at most 4 hops'],
    ['Each sender outside people:', 'at most $2 per 24h'],
  ]);
});

test('config view: credentials appear as references, never as values', () => {
  const cfg = parseConfig(CONFIG);
  const view = configView(cfg, cfg);
  assert.deepEqual(view.ims, [
    { platform: 'slack', credentials: ['keychain: slack_app', 'env: SLACK_BOT'] },
    { platform: 'feishu', note: 'feishu.cn', credentials: ['keychain: feishu'] },
  ]);
  assert.deepEqual(view.targets[0]!.credentials, ['keychain: github']);

  // Written out in a shape the config check doesn't know, so it loads.
  const literal = parseConfig(`
im:
  slack: { app_token: PLAINVALUE, bot_token: PLAINVALUE }
  feishu: { app_id: cli_1, app_secret: PLAINVALUE }
  telegram: { bot_token: PLAINVALUE }
  discord: { bot_token: PLAINVALUE }
agents:
  a: { type: claude-code, git_token: PLAINVALUE }
  b: { type: webhook, url: "https://user:PLAINVALUE@h.example/PLAINVALUE?key=PLAINVALUE", headers: { X-Key: PLAINVALUE } }
  c: { type: a2a, url: "https://h.example/PLAINVALUE?key=PLAINVALUE", headers: { X-Key: PLAINVALUE } }
  d: { type: stdio, command: agent, args: [--key, PLAINVALUE], env: { KEY: PLAINVALUE } }
  g: { type: acp, command: agent, args: [--key, PLAINVALUE], env: { KEY: PLAINVALUE } }
tools:
  e: { command: npx, args: [--key, PLAINVALUE], env: { KEY: PLAINVALUE } }
  f: { url: "https://user:PLAINVALUE@h.example/PLAINVALUE?key=PLAINVALUE", headers: { X-Key: PLAINVALUE }, oauth: { client_id: PLAINVALUE, client_secret: PLAINVALUE } }
`);
  const drawn = configView(literal, literal);
  assert.doesNotMatch(JSON.stringify(drawn), /PLAINVALUE/i);
  assert.deepEqual(drawn.ims[0]!.credentials, ['written in bridge.yaml']);
});

test('config view: names the sections only a restart puts into use', () => {
  const started = parseConfig(CONFIG);
  assert.deepEqual(configView(started, started).restart, []);
  const running = parseConfig(CONFIG.replace('env:SLACK_BOT', 'env:OTHER_BOT'));
  assert.deepEqual(configView(running, started).restart, ['im']);
  assert.deepEqual(configView(parseConfig(`server: { port: 1 }\n${CONFIG}`), started).restart, ['server']);
});
