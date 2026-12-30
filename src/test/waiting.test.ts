import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bridge } from '../core/bridge.ts';
import { parseConfig } from '../config/load.ts';
import { SqliteStore } from '../core/store.ts';
import type { AgentAdapter } from '../adapters/agent/types.ts';
import { FakeIm, scripted, text } from './helpers.ts';

const CONFIG = `
server: { port: 0 }
people: { alice: { trust: owner, slack: U1 }, bob: { trust: member, slack: U2 } }
im: { slack: { app_token: env:A, bot_token: env:B } }
agents: { boss: { type: stdio, command: "true" } }
routes: [{ from: "slack:#dev", when: { sender: [alice, bob] }, to: boss }]
`;

async function setup(boss: AgentAdapter, config = CONFIG) {
  const im = new FakeIm();
  const store = new SqliteStore(':memory:');
  const bridge = new Bridge({ cfg: parseConfig(config), store, ims: [im], agents: new Map([['boss', boss]]), log: () => {} });
  await bridge.start();
  const ask = async (userId = 'U1') => {
    im.receive({ userId, text: 'go' });
    await bridge.idle();
    return im.transcript();
  };
  return { im, store, bridge, ask };
}

/** An agent whose MCP client gives up on a call after 60 ms. */
const impatient = (script: Parameters<typeof scripted>[1]): AgentAdapter => ({ ...scripted('boss', script), toolTimeoutMs: 60 });
const idIn = (answer: string) => /with id "(\w+)"/.exec(answer)?.[1];

test('wait: a call that outlasts the agent\'s MCP client is answered "not finished yet" and collected later', async () => {
  const seen: string[] = [];
  let callTimeoutMs = 0;
  const { im, bridge, store, ask } = await setup(
    impatient(async (mcp, turn) => {
      callTimeoutMs = turn.mcp.callTimeoutMs;
      assert.ok((await mcp.listTools()).tools.some((t) => t.name === 'wait'));
      const call = async (name: string, args: object) => {
        seen.push(text(await mcp.callTool({ name, arguments: { ...args } })));
        return seen.at(-1)!;
      };
      // Two at once: each has its own id.
      const [first, second] = await Promise.all([call('ask_human', { question: 'which env?' }), call('ask_human', { question: 'which day?' })]);
      const ids = [idIn(first)!, idIn(second)!];
      assert.equal(new Set(ids).size, 2);
      assert.equal(idIn(await call('wait', { id: ids[0] })), ids[0], 'nobody has answered yet');
      im.receive({ userId: 'U1', text: 'staging' });
      let answer = '';
      while (idIn((answer = await call('wait', { id: ids[0] })))) await bridge.pendingChoices();
      assert.equal(await call('wait', { id: ids[0] }), answer, 'asking again after a lost answer gives the same');
      const unknown = await mcp.callTool({ name: 'wait', arguments: { id: 'nope' } });
      assert.equal(unknown.isError, true);
      return `answer: ${answer}`;
    }),
  );
  try {
    assert.ok((await ask()).includes('answer: staging'), seen.join('\n'));
    assert.match(seen[0]!, /don't make it again/);
    assert.equal(callTimeoutMs, 60);
    const calls = store.readTrace().filter((t) => t.kind === 'tool_call').map((t) => JSON.parse(t.detail).name);
    assert.deepEqual(calls, ['ask_human', 'ask_human'], 'polling is not in the audit trail');
  } finally {
    await bridge.stop();
  }
});

test('wait: a call that fails while the agent isn\'t waiting for it gives its error later', async () => {
  const { im, bridge, ask } = await setup(
    impatient(async (mcp) => {
      const id = idIn(text(await mcp.callTool({ name: 'send_message', arguments: { text: 'slow' } })))!;
      let r = await mcp.callTool({ name: 'wait', arguments: { id } });
      while (idIn(text(r))) r = await mcp.callTool({ name: 'wait', arguments: { id } });
      return `${r.isError}: ${text(r)}`;
    }),
  );
  const send = im.send.bind(im);
  let waited: () => boolean = () => false;
  im.send = async (m) => {
    if (m.text !== 'slow') return send(m);
    // Fails only once the agent has been told that the call isn't finished.
    const start = Date.now();
    waited = () => Date.now() - start > 60;
    while (!waited()) await new Promise((r) => setImmediate(r));
    throw new Error('IM is down');
  };
  try {
    assert.ok((await ask()).includes('true: error: IM is down'));
  } finally {
    await bridge.stop();
  }
});

test('wait: an agent whose client waits as long as it takes isn\'t offered it', async () => {
  const { bridge, ask } = await setup(scripted('boss', async (mcp) => (await mcp.listTools()).tools.map((t) => t.name).join(',')));
  try {
    assert.ok((await ask()).includes('send_message,ask_human'));
  } finally {
    await bridge.stop();
  }
});
