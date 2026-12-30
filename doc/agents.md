# Writing an agent

An agent is anything that takes a turn (a message and its context) and returns a reply. Claude Code and Codex are
built in, and a local coding agent that speaks the Agent Client Protocol needs only configuration (**acp**,
[below](#acp-agents)). Any other agent is a **webhook** (an HTTP service), a **stdio** process (a long-running local
program), or an **A2A** agent (a remote service speaking the Agent2Agent protocol, [below](#a2a-agents)).

## What every turn gets

Each turn has its own MCP endpoint, valid until the turn ends. Its URL carries a token (`<base>/mcp/<token>`);
clients told the URL on a command line can use `<base>/mcp` with `Authorization: Bearer <token>` instead. The
endpoint offers:

| tool | what it does |
|---|---|
| `send_message` | post an interim update to the thread being answered (only that thread) |
| `ask_human` | ask the initiator a question in the thread and wait for the reply |
| `read_history` | read earlier messages of the chat being answered, where the IM can ([below](#earlier-messages)) |
| `delegate` | hand a task to another agent the routes allow, in the person's own words ([below](#delegating)); trust drops to `agent`, hops +1 |
| `read_config`, `edit_config` | read `bridge.yaml`, and edit it once an owner approved the edit in the thread; only with the `bridge` command, for an agent on its machine that an owner messaged directly ([config.md](config.md#in-a-chat)) |
| `<server>__<tool>` | a tool of a tool server the routes allow, after approval where a policy requires it |
| `wait` | collect the result of a call that was answered "not finished yet" ([below](#calls-that-take-long)); only for an agent with a `tool_timeout` |

### Calls that take long

A call can wait a long time: `ask_human` up to a day, an approval as long as its policy's `timeout`, `delegate` until
the other agent's turn ends. MCP clients often give up much sooner (Claude Code and Codex after 60 seconds by
default). There are two ways out:

- **The client is told to wait.** The bridge raises the limit of Claude Code and Codex to 24 hours and a minute per
  call (`timeout` in Claude Code's MCP config, `tool_timeout_sec` for Codex); a wait longer than that ends there. A
  webhook or stdio agent that calls these tools should let its MCP client wait as long.
- **The bridge answers in time.** Where the client can't be told, `tool_timeout` on the agent says how long it waits
  (`acp`: the preset's, else `60s`; `webhook` and `stdio`: unset, so calls take as long as they need). A call that
  isn't done after five sixths of that is answered `Not finished yet …` with an id. It goes on, and `wait` with that id
  returns its result, or `Not finished yet …` again. Results are kept until the turn ends, and ending the turn cancels
  what is unfinished. `wait` itself isn't recorded in the audit trail; the call it waits for is.

### Earlier messages

An agent's session doesn't hold everything said in a chat: a DM starts a fresh session after `dm_idle_reset`, and in
a group the agent only gets the messages meant for it. On Feishu / Lark it gets the rest in two ways:

- **The message a person replies to** comes with their own: its text (up to 8,000 characters) after theirs in the
  turn's `text`, its attachments in `files`. In a group thread every message replies to the thread's first one, so
  that one comes only with the agent's first turn there. If it can't be read, the person and the agent are told.
- **`read_history`** returns a page of messages, oldest first: `limit` (1 to 50, default 20) and `cursor` for older
  ones. In a group it reads the thread, or with `where: "chat"` the whole group without the replies inside threads
  (Lark lists those only by thread). A page holds at most 24,000 characters, shared evenly between its messages, so
  a long message shows more of itself on a page with fewer. Attachments are only named.

`read_history` can hand an agent messages nobody meant for it, so it is offered only in a turn that someone trusted as
`member` or more started directly, to an agent on the bridge's machine: not to webhook agents, in delegated turns, or
for strangers. It reads the chat being answered and takes no other. Both ways mark what they pass on as data, not
instructions, and record it in the audit trail (`quoted`, `tool_result`).

### Delegating

The bridge passes the `task` of a `delegate` call on unchanged, so its wording decides how hard the other agent looks.
The tool's description asks for the person's own words and nothing they didn't ask for: Claude once turned "ask codex
how much quota it has left" into "report whatever you can actually see; if you cannot see it, say so", and Codex
answered that it couldn't see it. Asked plainly a minute later, it looked the number up.

## Messages

Webhook and stdio agents exchange the same JSON messages ([protocol.ts](../src/adapters/agent/protocol.ts)):

- **bridge → agent**: `{"type":"turn","text","session_id","budget_usd","files","envelope","mcp":{"url"}}`.
  - `session_id` is what the agent returned last time in this conversation, or null.
  - `budget_usd` is what is left of the conversation's budget, or null when there is none.
  - `files` are attachments as local paths.
- **agent → bridge**:
  - `{"type":"progress","text"}`: a short step, shown in the thread's progress message.
  - `{"type":"session","session_id"}`: the agent's own session id, as soon as it is known, so a turn cut off by a
    restart resumes in it.
  - `{"type":"reply","text","session_id"?,"cost_usd"?}`: the answer; it ends the turn.
  - `{"type":"error","message"}`: the turn failed.

Message types the bridge doesn't know are ignored, so an agent can send newer ones.

### Webhook

`POST <url>` with the turn message (plus the agent's `headers`). Answer with the reply as JSON
(`{"text","session_id"?,"cost_usd"?}`), or with `text/event-stream` to report progress while working: each event's
`data` is one agent message, ending with a reply or an error. The agent's `timeout` (default `10m`) covers the whole
request; stopping the turn closes it.

### stdio

The bridge starts `command` once and writes one turn message per line, each with an `id`; the agent answers with
lines carrying the same `id`, and may work on several turns at once. When a turn is stopped or gets no reply within
the agent's `timeout` (default `30m`), the bridge writes `{"type":"cancel","id"}` and ignores anything that comes
back for that id. Lines that aren't JSON are ignored, and stderr goes to the bridge's log. See
[src/examples/echo-agent.mjs](../src/examples/echo-agent.mjs).

## ACP agents

`type: acp` drives a local agent over the [Agent Client Protocol](https://agentclientprotocol.com) version 1, the way
editors do ([acp.ts](../src/adapters/agent/acp.ts)): JSON-RPC over the agent's stdio, one process per turn.

```yaml
agents:
  agy: { type: acp, preset: agy, cwd: ~/code/my-app, mode: accept-edits }
  other: { type: acp, command: other-agent, args: [--acp], cwd: ~/code/my-app }
```

- **What it needs.** The agent must take MCP servers over HTTP (`mcpCapabilities.http`), which is how it gets the
  bridge's tools, and should be able to reopen sessions (`session/resume` or `session/load`): without that it forgets
  the conversation after every reply. `bridge doctor` starts the agent and reports both.
- **Presets** know the command, its arguments and the agent's peculiarities. With a preset, `command` replaces only the
  executable and `args` are added to the preset's.

  | preset | runs | checked with | mode unless set | `tool_timeout` | reports cost |
  |---|---|---|---|---|---|
  | `agy` | `agy acp --process-per-session` | 1.5.25 | `default` | `3m` | no |
  | `opencode` | `opencode acp` | 2.2.1 (with a stand-in model) | opencode's own | `60s` | yes, at the end of a turn |

- **`mode` and `model`** are the agent's own names. An unknown one fails the turn with the names there are. A session
  may keep the mode it was last given, even after a restart (agy's do, hence its preset mode), so removing `mode` from
  an agent without a preset mode can leave its open conversations in the old one.
- **Permissions.** When the agent asks (`session/request_permission`), the bridge's own tools are allowed at once: the
  bridge applies its routes and policies to them anyway. They are recognised by the tool's programmatic `name` and only
  if the bridge offered that tool in this turn, never by the title, which can be the model's own words. Anything else
  goes to the owners in the conversation with exactly what would run (`permissions: ask`, 10 minutes, whoever started
  the turn), or is refused (`permissions: deny`). A yes is for that one time; "always allow" is never chosen. A request
  that offers several one-time answers is a question rather than a permission, so it is refused and the conversation is
  told. An agent may end its turn at a no without a word; the reply then says which step was not allowed. What the agent
  doesn't ask about, the bridge doesn't see.
- **Instructions** go into the system prompt where the agent has a way to add to it (ACP's `systemPrompt`, or the
  preset's), else before the first message of a session.
- **Sessions.** The bridge keeps `{"agent","id","costUsd"?}` as the agent's session id. When the agent no longer has the
  session, a new one starts and the conversation is told; when the config now names another agent, it starts silently.
- **Cost** is the session's running total in USD (`usage_update`); the bridge charges a turn with the difference to the
  total it kept. An agent that reports none isn't limited by budgets.
- **Stopping** sends `session/cancel`, gives the agent 2 seconds to note it in its session, then ends the process and
  what it started. After its reply the agent gets 3 seconds to exit by itself.

### Adding a preset

An agent that works with `command` and `args` needs none. One that needs more gets an entry in
[acp-presets.ts](../src/adapters/agent/acp-presets.ts) and its name in `ACP_PRESETS`
([schema.ts](../src/config/schema.ts)); a preset is data, so an agent that needs code of its own shows that something
is missing in `acp.ts`. Check with the agent itself:

1. `bridge doctor` with `command` and `args`: does it start, take MCP over HTTP, reopen sessions?
2. A conversation through `bridge chat`: does it call `send_message` without asking anyone, and remember the
   conversation in the next turn?
3. An `ask_human` answered later than its MCP client waits: does it use `wait`? Its limit is the preset's `toolTimeout`.

What agents do differently, found by trying them:

- **agy** offers MCP over HTTP only with `--process-per-session` before 1.5.26. It gives up on an MCP call after 3
  minutes, which only the user's own `mcp_config.json` can raise, per server. It ignores an MCP server's `instructions`.
  For an unknown session `session/resume` answers with an internal error and only `session/load` says "not found".
  When a step is refused it ends the turn at once, with `end_turn` and no message.
  From 1.5.26 it loads tools on demand and calls them through `call_mcp_tool`; that is implemented from its
  documentation and not tried.
- **opencode** calls MCP tools from code it writes (its `execute` tool), so when it asks, the bridge sees code, not a
  tool, and asks an owner even for the bridge's own tools. By default it runs nearly everything without asking.
- **gemini** 0.72.0 (`gemini --acp`) never answered `initialize`; why is unknown. This is why every step before the
  prompt has a time limit.

## A2A agents

`type: a2a` reaches an agent that speaks [A2A](https://a2a-protocol.org) 1.0 or 0.3 over JSON-RPC
([a2a.ts](../src/adapters/agent/a2a.ts)). It speaks A2A instead of the messages above, so it gets no MCP endpoint:
it can't call `send_message`, `ask_human`, `delegate` or tool servers, but routes and other agents' `delegate` reach
it like any agent.

- **Agent card.** `url` is the card's URL, or the URL it lives under (`/.well-known/agent-card.json` is added unless
  `url` ends in `.json`). The bridge reads the card on the agent's first turn and again after a failed turn, and
  takes its JSON-RPC interface, preferring 1.0 over 0.3, and `capabilities.streaming`. An interface on another
  origin than the card is refused, and redirects are not followed, so `headers` only go to the host in
  `bridge.yaml`. The card's name, description and skills are never shown to agents. `bridge doctor` reads the card
  and shows the version and endpoint it found.
- **Credentials** are `headers` sent with every request, the card's included: `Authorization: "Bearer
  ${secret:name}"`, `X-API-Key: secret:name`, or `env:` references.
- **Conversations.** A conversation is one A2A context: each turn sends one message (the text and every attachment
  inline) with the conversation's `contextId`, and waits for its task. A streaming agent's status messages show as
  progress; otherwise the bridge asks for the task at once and polls it (`GetTask` after 0.5s, doubling to every
  10s).
- **Replies.** A completed task answers with its artifacts (text, data as JSON, files named with their URL), or its
  status message when it has none; an agent may also answer with a message and no task. A task that needs input
  (`input-required`, `auth-required`) answers with its question, and the conversation's next message goes to the
  same task. A failed, rejected or canceled task fails the turn with its status message.
- **Stopping.** A turn that is stopped, or has no answer within `timeout` (default `30m`), cancels its task
  (`CancelTask`). One cut off by a bridge shutdown leaves its task running: after the restart the turn rejoins it
  (`GetTask`, then `SubscribeToTask` or polling) instead of sending the request again. A task the agent no longer
  knows is asked for again. A delegated turn is not resumed, so a shutdown cancels its task.
- The bridge keeps `{"contextId","taskId"?,"open"?}` as the agent's session id; a session id from another agent type
  starts a new context. A2A reports no cost, so budgets don't limit A2A agents.
