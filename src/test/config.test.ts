import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, parseConfig } from '../config/load.ts';
import { personIdOn } from '../config/schema.ts';

const base = `
people: { alice: { trust: owner, slack: U1 } }
im: { slack: { app_token: env:A, bot_token: env:B } }
agents:
  cc: { type: claude-code }
  remote: { type: webhook, url: "http://localhost:1/x" }
  peer: { type: a2a, url: "https://agents.example.com/peer" }
`;

test('valid config parses with defaults', () => {
  const cfg = parseConfig(base + `routes:\n  - { from: "slack:#dev", when: { sender: [alice] }, to: cc }\n`);
  assert.equal(cfg.defaults.max_hops, 4);
  assert.equal(cfg.server.port, 7377);
});

test('local agent route from IM must name senders', () => {
  assert.throws(
    () => parseConfig(base + `routes:\n  - { from: "slack:#dev", to: cc }\n`),
    (e: unknown) => e instanceof ConfigError && /needs when.sender/.test(e.message),
  );
  // remote agents may take anyone; "anyone" is an explicit opt-out for local ones
  parseConfig(base + `routes:\n  - { from: "slack:#dev", to: remote }\n`);
  parseConfig(base + `routes:\n  - { from: "slack:#dev", to: peer }\n`);
  assert.throws(() => parseConfig(base.replace('https://agents', 'ftp://agents')), ConfigError, 'an A2A agent is reached over HTTP(S)');
  parseConfig(base + `routes:\n  - { from: "slack:#dev", when: { sender: anyone }, to: cc }\n`);
});

test('an acp agent is a preset or a command, and runs on this machine', () => {
  const agent = (settings: string) => () => parseConfig(base.replace('cc: { type: claude-code }', `cc: { type: acp, ${settings} }`));
  const cc = agent('preset: agy')().agents.cc!;
  assert.ok(cc.type === 'acp' && cc.permissions === 'ask' && cc.worktree === false);
  agent('command: gemini, args: [--acp]')();
  assert.throws(agent('mode: plan'), (e: unknown) => e instanceof ConfigError && /agents\.cc\.command: needs a command, or a preset/.test(e.message));
  assert.throws(agent('preset: nope'), ConfigError);
  assert.throws(agent('preset: agy, env: { KEY: "ghp_0123456789abcdef0123456789abcdef0123" }'), ConfigError, 'a credential written out');
  assert.throws(
    () => parseConfig(base.replace('type: claude-code', 'type: acp, preset: agy') + `routes:\n  - { from: "slack:#dev", to: cc }\n`),
    (e: unknown) => e instanceof ConfigError && /needs when.sender/.test(e.message),
  );
});

test('unknown references are reported', () => {
  assert.throws(
    () => parseConfig(base + `routes:\n  - { from: "slack:#dev", when: { sender: [bob] }, to: nope }\n  - { from: cc, to: [ghost.*] }\n`),
    (e: unknown) => e instanceof ConfigError && e.issues.length >= 2,
  );
});

test('unknown fields are rejected', () => {
  assert.throws(() => parseConfig(base + `routes:\n  - { from: "slack:#dev", to: remote, wehn: {} }\n`), ConfigError);
});

test('names from Object.prototype are not agents or IMs', () => {
  assert.throws(
    () => parseConfig(base + `routes:\n  - { from: "slack:#dev", to: constructor }\n`),
    (e: unknown) => e instanceof ConfigError && /unknown agent "constructor"/.test(e.message),
  );
});

test('when.listen is refused with what to write instead', () => {
  assert.throws(
    () => parseConfig(base + `routes:\n  - { from: "slack:#dev", when: { listen: all }, to: remote }\n`),
    (e: unknown) => e instanceof ConfigError && /write mention: false/.test(e.message),
  );
});

test('policies: budgets and hop limits match by agent only; external people cannot approve', () => {
  assert.throws(
    () => parseConfig(base + `policies:\n  - { match: { tool: "github.*" }, budget_usd: 1 }\n`),
    (e: unknown) => e instanceof ConfigError && /apply per agent/.test(e.message),
  );
  assert.throws(
    () => parseConfig(base.replace('people: {', 'people: { eve: { trust: external, slack: U9 },') + `policies:\n  - { match: { tool: "*" }, approve_by: [eve] }\n`),
    (e: unknown) => e instanceof ConfigError && /trust external and can't approve/.test(e.message),
  );
});

test('durations are validated; retention defaults to 30d and can be off', () => {
  assert.equal(parseConfig(base).defaults.retention, '30d');
  assert.equal(parseConfig(base + `defaults: { retention: "off" }\n`).defaults.retention, 'off');
  assert.throws(() => parseConfig(base + `defaults: { retention: forever }\n`), ConfigError);
  assert.throws(() => parseConfig(base + `policies:\n  - { match: { tool: "*" }, approve_by: [alice], timeout: 30d }\n`), /too long for a timer/);
  assert.throws(() => parseConfig(base.replace('url: "http://localhost:1/x" }', 'url: "http://localhost:1/x", timeout: soon }')), ConfigError);
});

test('discord: people ids, and mention: false needs the Message Content intent', () => {
  const discord = (content: boolean) => `
people: { alice: { trust: owner, discord: "111" } }
im: { discord: { bot_token: env:D, message_content: ${content} } }
agents: { remote: { type: webhook, url: "http://localhost:1/x" } }
routes:
  - { from: "discord:#general", when: { mention: false }, to: remote }
`;
  assert.throws(
    () => parseConfig(discord(false)),
    (e: unknown) => e instanceof ConfigError && /message_content: true/.test(e.message),
  );
  const cfg = parseConfig(discord(true));
  assert.equal(personIdOn(cfg.people.alice!, 'discord'), '111');
  const mentioned = parseConfig(discord(false).replace(', message_content: false', '').replace('mention: false', 'sender: anyone'));
  assert.equal(mentioned.im.discord?.message_content, false, 'off unless asked for');
});
