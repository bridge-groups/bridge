import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpAgent } from '../adapters/agent/acp.ts';
import type { AgentAction, AgentTurn } from '../adapters/agent/types.ts';
import { AgentConfig } from '../config/schema.ts';
import { newEnvelope } from '../core/envelope.ts';
import { envSecrets } from '../core/secrets.ts';
import { until } from './helpers.ts';

const FAKE = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const CAN = { mcpCapabilities: { http: true }, loadSession: true, sessionCapabilities: { resume: {}, additionalDirectories: {} } };

function turn(text: string, extra: Partial<AgentTurn> = {}): AgentTurn {
  const envelope = newEnvelope({
    sender: { kind: 'person', id: 'alice', platform: 'slack', platformUserId: 'U1' },
    sessionKey: 'slack:C1:T1', content: [{ type: 'text', text }], trust: 'owner', initiator: 'alice', hops: 0, tainted: false,
  });
  const mcp = { url: 'http://127.0.0.1:1/mcp/TOKEN', endpoint: 'http://127.0.0.1:1/mcp', token: 'TOKEN', callTimeoutMs: 60e3, offers: (tool: string) => tool === 'send_message' };
  return { envelope, text, mcp, approve: async () => false, ...extra };
}

/** An agent running the fake: `fake` is what it can do, `cfg` its settings in bridge.yaml. */
function acp(fake: object = {}, cfg: object = {}) {
  const cwd = tmp('ab-acp-');
  const log = join(cwd, 'in.jsonl');
  const env = { FAKE: JSON.stringify({ capabilities: CAN, ...fake }), FAKE_LOG: log };
  const agent = new AcpAgent('ag', AgentConfig.parse({ type: 'acp', command: process.execPath, args: [FAKE], cwd, env, ...cfg }) as never, envSecrets());
  const received = () => (existsSync(log) ? readFileSync(log, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const calls = (method: string) => received().filter((m) => m.method === method).map((m) => m.params);
  return { agent, cwd, received, calls };
}

test('acp: opens a session with the bridge as MCP server, replies with the last message and resumes the session', async () => {
  const { agent, cwd, calls } = acp();
  const steps: string[] = [];
  const ids: string[] = [];
  const first = await agent.run(
    turn(
      [
        'SAY Looking.',
        'STEP {"toolCallId":"1","kind":"execute","title":"git status"}',
        'STEP {"toolCallId":"2","kind":"edit","title":"a.ts","locations":[{"path":"src/a.ts"}]}',
        'STEP {"toolCallId":"3","name":"mcp_bridge_send_message","title":"Run mcp_bridge_send_message"}',
        'SAY All ',
        'SAY done.',
      ].join('\n'),
      { onProgress: (s) => steps.push(s), onSessionId: (id) => ids.push(id), files: [{ name: 'a.log', path: '/tmp/in/a.log' }] },
    ),
  );
  assert.equal(first.text, 'All done.');
  assert.equal(first.costUsd, undefined, 'this agent reports no cost');
  assert.deepEqual(steps, ['Run git status', 'Edit src/a.ts', 'send_message']);
  assert.deepEqual(ids, [first.agentSessionId], 'known before the turn ends, so a restart can resume it');

  const [opened] = calls('session/new');
  assert.equal(opened.cwd, cwd);
  assert.deepEqual(opened.mcpServers, [
    { type: 'http', name: 'bridge', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'Authorization', value: 'Bearer TOKEN' }] },
  ]);
  assert.deepEqual(opened.additionalDirectories, ['/tmp/in'], 'attachments live outside the working directory');
  const said = (n: number) => calls('session/prompt')[n].prompt[0].text as string;
  assert.match(said(0), /^You are being reached through bridge[\s\S]*SAY done\.\n\n\[Attached by the person.*\n- \/tmp\/in\/a\.log/);

  const again = await agent.run(turn('SAY hi', { agentSessionId: first.agentSessionId }));
  assert.equal(again.text, 'hi');
  assert.equal(calls('session/new').length, 1);
  assert.equal(calls('session/resume')[0].sessionId, 'S1');
  assert.equal(said(1), 'SAY hi', 'the instructions are only in the first message');
});

test('acp: the instructions go into the system prompt where the agent has one to add to, on every turn', async () => {
  const { agent, calls } = acp({ capabilities: { ...CAN, sessionCapabilities: { resume: {}, systemPrompt: {} } } });
  const { agentSessionId } = await agent.run(turn('SAY hi'));
  await agent.run(turn('SAY hi', { agentSessionId }));
  for (const method of ['session/new', 'session/resume']) {
    const { mode, content } = calls(method)[0].systemPrompt;
    assert.equal(mode, 'append');
    assert.match(content[0].text, /reached through bridge/);
  }
  assert.equal(calls('session/prompt')[0].prompt[0].text, 'SAY hi');
});

test('acp: a preset supplies the arguments, the mode, the call limit and the way into the system prompt', async () => {
  // Stands in for the `agy` executable: records its arguments, then speaks ACP like the fake.
  const bin = tmp('ab-acp-bin-');
  writeFileSync(join(bin, 'agy'), `#!/bin/sh\necho "$@" > "${bin}/args"\nexec "${process.execPath}" "${FAKE}"\n`);
  chmodSync(join(bin, 'agy'), 0o755);
  const modes = { currentModeId: 'accept-edits', availableModes: [{ id: 'default' }, { id: 'accept-edits' }] };
  const capabilities = { ...CAN, _meta: { antigravity: { systemPrompt: { append: true } } } };
  const { agent, calls } = acp({ capabilities, modes }, { preset: 'agy', command: join(bin, 'agy'), args: ['--verbose'] });
  await agent.run(turn('SAY hi'));
  assert.equal(readFileSync(join(bin, 'args'), 'utf8').trim(), 'acp --process-per-session --verbose');
  assert.match(calls('session/new')[0]._meta.antigravity.systemPrompt.append, /reached through bridge/);
  assert.equal(calls('session/prompt')[0].prompt[0].text, 'SAY hi');
  // A session keeps the mode it last had, so one that is no longer in the config must be undone.
  assert.deepEqual(calls('session/set_mode'), [{ sessionId: 'S1', modeId: 'default' }]);
  assert.equal(agent.toolTimeoutMs, 180e3);
  assert.equal(acp({}, { preset: 'agy', tool_timeout: '1h' }).agent.toolTimeoutMs, 3600e3, 'raised in its own mcp_config.json');
  assert.equal(acp().agent.toolTimeoutMs, 60e3);
});

test('acp: mode and model are chosen by the agent\'s own names; an unknown one fails the turn with the choices', async () => {
  const select = (id: string, currentValue: string, options: object[]) => ({ id, category: id, type: 'select', currentValue, options });
  const configOptions = [
    select('model', 'small', [{ group: 'g', name: 'G', options: [{ value: 'small' }, { value: 'large' }] }]),
    select('mode', 'build', [{ value: 'build' }, { value: 'plan' }]),
  ];
  const { agent, calls } = acp({ configOptions }, { model: 'large', mode: 'build' });
  await agent.run(turn('SAY hi'));
  assert.deepEqual(calls('session/set_config_option'), [{ sessionId: 'S1', configId: 'model', value: 'large' }], 'the mode is already right');

  await assert.rejects(acp({ configOptions }, { mode: 'yolo' }).agent.run(turn('SAY hi')), /has no mode "yolo" \(it has build, plan\)/);
  await assert.rejects(acp({}, { model: 'large' }).agent.run(turn('SAY hi')), /doesn't let the bridge choose its model/);
});

test('acp: the bridge\'s own tools run without asking, anything else is up to the conversation, once', async () => {
  const asked: AgentAction[] = [];
  const ask = async (call: object, cfg: object = {}, answer = true) => {
    const { agent } = acp({}, cfg);
    const approve = async (a: AgentAction) => (asked.push(a), answer);
    return (await agent.run(turn(`ASK ${JSON.stringify({ toolCallId: '1', ...call })}`, { approve }))).text;
  };
  assert.equal(await ask({ name: 'mcp_bridge_send_message' }), '[yes]');
  assert.equal(await ask({ name: 'mcp__bridge__send_message' }), '[yes]');
  assert.equal(await ask({ name: 'call_mcp_tool', rawInput: { ServerName: 'bridge', ToolName: 'send_message' } }), '[yes]');
  assert.deepEqual(asked, [], 'the bridge checks those itself');

  const command = { name: 'run_command', kind: 'execute', title: 'ls -la', rawInput: { command: 'ls -la' } };
  assert.equal(await ask(command), '[yes]', 'never "always"');
  assert.deepEqual(asked.splice(0), [{ action: 'run a command', detail: 'ls -la\n{\n  "command": "ls -la"\n}' }]);
  assert.equal(await ask(command, {}, false), '[no]');
  asked.length = 0;

  // Only the tool's own name counts, and only for a tool the bridge offers.
  const lookalikes = [
    { title: 'mcp_bridge_send_message', name: 'run_command', kind: 'execute' },
    { title: 'mcp_bridge_send_message' },
    { name: 'mcp_bridge_admin_wipe' }, // the user's own server "bridge_admin"
    { name: 'call_mcp_tool', rawInput: { ServerName: 'other', ToolName: 'send_message' } },
  ];
  for (const call of lookalikes) assert.equal(await ask(call, {}, false), '[no]', JSON.stringify(call));
  assert.equal(asked.length, lookalikes.length);

  asked.length = 0;
  assert.equal(await ask(command, { permissions: 'deny' }), '[no]');
  assert.equal(await ask({ name: 'mcp_bridge_send_message' }, { permissions: 'deny' }), '[yes]');
  assert.deepEqual(asked, []);
});

test('acp: an agent that stops at a refusal without a word: the reply says what was refused', async () => {
  const ask = 'ASK {"toolCallId":"1","kind":"execute","title":"git push"}';
  const run = async (text: string, fake: object = {}, cfg: object = {}) => (await acp({ stopsWhenRefused: true, ...fake }, cfg).agent.run(turn(text))).text;
  const note = '🚫 ag stopped there: "Run git push" was not allowed.';
  assert.equal(await run(ask), note);
  assert.equal(await run(ask, {}, { permissions: 'deny' }), note);
  assert.equal(await run(ask, { stopReason: 'cancelled' }), note, 'why it was cancelled, not just that it was');
  assert.equal(await run(`SAY Pushing.\n${ask}`), `Pushing.\n\n${note}`);
  assert.equal(await run(ask, { stopReason: 'max_tokens' }), '⚠️ ag stopped early: it reached the token limit.', 'another reason stays the reason');
  assert.equal(await run(`${ask}\nSAY Then not.`, { stopsWhenRefused: false }), '[no]Then not.', 'an agent that goes on speaks for itself');
});

test('acp: a question with several answers is not a permission: it is refused, and the conversation hears of it', async () => {
  const options = [
    { optionId: 'red', kind: 'allow_once', name: 'Red' },
    { optionId: 'blue', kind: 'allow_once', name: 'Blue' },
  ];
  const notices: string[] = [];
  const reply = await acp({ options }).agent.run(turn('ASK {"toolCallId":"1","title":"Red or blue?"}', { onNotice: (n) => notices.push(n), approve: async () => true }));
  assert.equal(reply.text, '[cancelled]');
  assert.match(notices.join('\n'), /can't pass on \(Red or blue\?\)/);
});

test('acp: a session\'s running cost is split into turns, and a turn that reaches its budget is stopped', async () => {
  const { agent } = acp();
  const first = await agent.run(turn('COST 0.2\nCOST 0.5\nSAY ok'));
  assert.equal(first.costUsd, 0.5);
  const second = await agent.run(turn('COST 0.75\nSAY ok', { agentSessionId: first.agentSessionId, budgetUsd: 0.5 }));
  assert.deepEqual([second.text, second.costUsd], ['ok', 0.25], 'only what this turn added counts');

  // Also when the agent doesn't react to the cancel.
  for (const deaf of [false, true]) {
    const capped = await acp({ deaf }).agent.run(turn('SAY hm\nCOST 0.6\nHANG', { budgetUsd: 0.5 }));
    assert.match(capped.text, /^💸 Stopped: this turn reached the conversation's remaining budget \(\$0\.50\)/);
    assert.equal(capped.costUsd, 0.6);
  }
});

test('acp: a stopped turn is cancelled in the agent, with what it was asking for, and its process ends', async () => {
  const { agent, received, calls } = acp();
  const ac = new AbortController();
  const pending = Promise.withResolvers<boolean>();
  const running = agent.run(turn('ASK {"toolCallId":"1","title":"rm"}\nHANG', { signal: ac.signal, approve: () => pending.promise }));
  const outcome = running.then(() => 'resolved', (e: Error) => e.message);
  await until(() => calls('session/prompt').length > 0, 'the prompt to arrive');
  ac.abort(new Error('enough'));
  assert.equal(await outcome, 'enough');
  assert.equal(calls('session/cancel')[0].sessionId, 'S1');
  // The approval may still be open in the chat; the agent isn't left waiting for it.
  assert.deepEqual(received().find((m) => m.id === 'ask-1').result.outcome, { outcome: 'cancelled' });
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
  pending.resolve(false);
});

test('acp: a session the agent no longer has starts anew, and the conversation is told; other failures are not hidden', async () => {
  const { agent, cwd } = acp();
  const { agentSessionId } = await agent.run(turn('SAY hi'));
  const resume = async (fake: object, extra: Partial<AgentTurn> = {}) => {
    const notices: string[] = [];
    const next = acp(fake, { cwd }); // a session belongs to its working directory
    const reply = await next.agent.run(turn('SAY ok', { agentSessionId, onNotice: (n) => notices.push(n), ...extra }));
    return { reply, notices, opened: next.calls('session/new').length };
  };
  // agy and opencode word it differently.
  for (const error of [{ code: -32002, message: 'Session not found: S1' }, { code: -32602, message: 'Invalid params: session not found: S1' }]) {
    const { reply, notices, opened } = await resume({ errors: { 'session/resume': error, 'session/load': error } });
    assert.equal(reply.text, 'ok');
    assert.equal(opened, 1);
    assert.match(notices.join(), /no longer has this conversation's session/);
  }
  // Only `load`: what it replays is not the reply.
  const loaded = await resume({ capabilities: { mcpCapabilities: { http: true }, loadSession: true } });
  assert.deepEqual([loaded.reply.text, loaded.notices, loaded.opened], ['ok', [], 0]);
  const forgetful = await resume({ capabilities: { mcpCapabilities: { http: true } } });
  assert.match(forgetful.notices.join(), /can't reopen its sessions/);
  const broken = { code: -32603, message: 'disk full' };
  await assert.rejects(resume({ errors: { 'session/resume': broken, 'session/load': broken } }), /disk full/);
  // Another type of agent used to have this name.
  const switched = await resume({}, { agentSessionId: agentSessionId!.replace(/^.*@/, 'T-1@') });
  assert.deepEqual([switched.reply.text, switched.notices, switched.opened], ['ok', [], 1]);
});

test('acp: what goes wrong is in the error, or in the reply when the agent stopped early', async () => {
  await assert.rejects(acp().agent.run(turn('FAIL')), /Internal error: model overloaded/);
  await assert.rejects(acp().agent.run(turn('CRASH')), /exited: out of memory/);
  await assert.rejects(acp({ capabilities: {} }).agent.run(turn('SAY hi')), /doesn't take MCP servers over HTTP/);
  await assert.rejects(acp({ errors: { 'session/new': { code: -32000, message: 'Authentication required' } } }).agent.run(turn('x')), /not signed in on the bridge's machine/);
  await assert.rejects(acp({}, { command: 'no-such-agent' }).agent.run(turn('x')), /ENOENT/);
  await assert.rejects(acp({}, { cwd: '/no/such/folder' }).agent.run(turn('x')), /working directory \/no\/such\/folder doesn't exist/);
  assert.equal((await acp({ stopReason: 'max_tokens' }).agent.run(turn('SAY half'))).text, 'half\n\n⚠️ ag stopped early: it reached the token limit.');
});

test('acp: doctor reads what the agent says about itself without opening a session', async () => {
  const { agent, calls } = acp();
  assert.equal(await agent.describe(), 'fake 1.2, ACP');
  assert.equal(calls('session/new').length, 0);
  assert.match(await acp({ capabilities: { mcpCapabilities: { http: true } } }).agent.describe(), /can't reopen sessions/);
});

test('acp: with worktree, each conversation works on its own branch', async () => {
  const repo = tmp('ab-acp-repo-');
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  const worktrees = tmp('ab-acp-wts-');
  const { agent, calls } = acp({}, { cwd: repo, worktree: true, worktree_dir: worktrees });
  await agent.run(turn('SAY hi'));
  assert.ok(calls('session/new')[0].cwd.startsWith(worktrees));
  assert.match((await agent.workspace!.status('slack:C1:T1'))!, /No commits beyond main yet/);
});
