// A fake ACP agent. $FAKE (JSON) says what it can do, $FAKE_LOG gets every message it receives, and the prompt's
// lines say what it does: SAY <text>, STEP <tool call JSON>, ASK <tool call JSON>, COST <usd>, FAIL, CRASH, HANG.
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';

const fake = JSON.parse(process.env.FAKE ?? '{}');
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
const answers = new Map();
let asked = 0;
let onCancel;

const ONCE = [
  { optionId: 'yes', kind: 'allow_once', name: 'Allow' },
  { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
  { optionId: 'no', kind: 'reject_once', name: 'Reject' },
];

async function prompt(id, { sessionId, prompt: [{ text }] }) {
  const cancelled = new Promise((r) => (onCancel = () => r('cancelled')));
  let stopReason = fake.stopReason ?? 'end_turn';
  for (const line of text.split('\n')) {
    const [, verb, arg] = /^([A-Z]+)(?: (.*))?$/.exec(line) ?? [];
    if (verb === 'SAY') update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: arg } });
    else if (verb === 'STEP') {
      update(sessionId, { sessionUpdate: 'tool_call', status: 'pending', title: 'starting', ...JSON.parse(arg) });
      update(sessionId, { sessionUpdate: 'tool_call_update', status: 'in_progress', ...JSON.parse(arg) });
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: JSON.parse(arg).toolCallId, status: 'completed' });
    } else if (verb === 'ASK') {
      const ask = `ask-${++asked}`;
      const answer = new Promise((r) => answers.set(ask, r));
      send({ id: ask, method: 'session/request_permission', params: { sessionId, toolCall: JSON.parse(arg), options: fake.options ?? ONCE } });
      const { outcome } = await answer;
      if (fake.stopsWhenRefused && outcome.optionId === 'no') break;
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `[${outcome.optionId ?? outcome.outcome}]` } });
    } else if (verb === 'COST') update(sessionId, { sessionUpdate: 'usage_update', used: 1, size: 2, cost: { amount: Number(arg), currency: 'USD' } });
    else if (verb === 'FAIL') return send({ id, error: { code: -32603, message: 'Internal error', data: { details: 'model overloaded' } } });
    else if (verb === 'CRASH') {
      process.stderr.write('out of memory\n');
      process.exit(1);
    } else if (verb === 'HANG') stopReason = await cancelled;
  }
  send({ id, result: { stopReason } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, line + '\n');
  const { id, method, params, result } = JSON.parse(line);
  if (!method) return answers.get(id)?.(result);
  const error = fake.errors?.[method];
  if (error) return send({ id, error });
  const session = { configOptions: fake.configOptions, modes: fake.modes };
  if (method === 'initialize') {
    if (fake.silent) return;
    send({ id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.2' }, agentCapabilities: fake.capabilities } });
  } else if (method === 'session/new') send({ id, result: { sessionId: 'S1', ...session } });
  else if (method === 'session/resume' || method === 'session/load') {
    // `load` replays what was said before.
    if (method === 'session/load') update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD ' } });
    send({ id, result: session });
  } else if (method === 'session/prompt') void prompt(id, params);
  else if (method === 'session/cancel') {
    if (!fake.deaf) onCancel?.();
  } else send({ id, result: {} });
});
