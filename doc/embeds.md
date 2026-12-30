# Using bridge as a library

`@bridge-groups/bridge` is the bridge without the CLI: routing, policies, sessions, the audit trail, per-turn MCP
endpoints, budgets, IM adapters and remote agents. An app or service embeds it and keeps users' configuration and
secrets itself. The `bridge` command is one such app, for your own machine.

| Entry point | What it holds |
| --- | --- |
| `@bridge-groups/bridge` | `Bridge`, config parsing and checks (`parseConfig`, `checkConfig`, `configChanges`), `SqliteStore` and the `BridgeStore` interface, `Redactor`, `envSecrets`, IM adapters (Slack, Feishu / Lark, Telegram), `WebhookAgent`, `ToolHub`, OAuth storage |
| `@bridge-groups/bridge/local` | `localAgents`: Claude Code, Codex and ACP agents (with git worktrees) and stdio agents, which run code on this machine; `LocalConsoleAdapter` |

Nothing in the main entry point reads a config file, the OS keychain or the CLI's dashboard; a test keeps it that
way. Agents the app runs itself speak the protocol in [agents.md](agents.md).

## Embedding

```ts
import { Bridge, parseConfig, SqliteStore, SlackAdapter, Redactor } from '@bridge-groups/bridge';

const redactor = new Redactor();
const secret = (ref: string) => vault.resolve(userId, ref); // your secret store: secret:x, env:X, or a literal
const appToken = secret('secret:slack_app'), botToken = secret('secret:slack_bot');
redactor.add(appToken);
redactor.add(botToken);

const bridge = new Bridge({
  cfg: parseConfig(userConfigYaml),              // or a BridgeConfig object; checkConfig() reports problems with lines
  secrets: secret,                               // resolves references in the config (headers, env, OAuth clients)
  redactor,                                      // secrets resolved outside the bridge, kept out of the trail
  store: new SqliteStore(`/data/${userId}.db`),  // or your own BridgeStore
  ims: [new SlackAdapter({ appToken, botToken })],
  mcpBaseUrl: `https://app.example.com/bridge/${userId}`,
});

// On your HTTP server: the bridge answers its own paths under mcpBaseUrl and resolves false for anything else.
server.on('request', async (req, res) => {
  if (await bridge.handle(req, res)) return;
  // …your routes
});
await bridge.start();
```

- **Paths.** Under `mcpBaseUrl` the bridge serves `/mcp/<token>` (or `/mcp` with the token as a bearer), one
  endpoint per agent turn, and `/oauth/callback`. Starting an OAuth sign-in is not an HTTP route: call
  `bridge.oauth.start(server)` behind your own authentication and send the user to the URL it returns. Without
  `mcpBaseUrl` the bridge listens on `cfg.server.host:port` itself; `extraRoutes` adds routes there.
- **Secrets.** `secrets` resolves every `secret:` / `env:` reference the bridge meets (default: `envSecrets()`,
  the environment only). Every value it returns is redacted from that bridge's audit trail.
- **Agents.** By default only remote agents (`webhook`, `a2a`) are built from the config. Pass
  `agentFactory: localAgents` from `/local` to run Claude Code, Codex, ACP and stdio agents on the host. A service
  running other people's bridges should not, or should run each bridge in its own sandbox. `agents` takes adapters you
  build yourself (any `AgentAdapter`).
- **Store.** `BridgeStore` holds conversations, the inbound queue (turns resume after a restart) and the audit
  trail. Its methods may return promises, so it can live in your database; `SqliteStore` is the default. A
  conversation records the agent holding it; each agent's own session id in it is kept apart (`agentSession`, and
  `updateSession` with `agentSession`), so switching agents and back resumes each one's session. `deleteSession` and
  `prune` remove those ids with their conversation. `addSpending`, `spendingSince` and `spendersSince` keep what
  turns begun by senders outside `people` cost, for `defaults.external_budget`; `prune` drops entries older than its
  window (`spendingBefore`). `takePending` also returns the entries it has just expired
  (status `expired`), so their threads hear the message was dropped. The audit trail's newest entry tells the next
  start how long the bridge was away (`kind: bridge` with `state: stopped` after a clean stop).
- **Temporary files.** Attachments and agents' scratch files go under `tempDir` (default: `bridge` in the OS temp
  folder), which the bridge keeps readable by this user only.
- **OAuth.** Tokens for tool servers that sign in with OAuth go to `oauthStorage` (default: memory, lost on
  restart).
- **Config changes.** `bridge.reload(cfg)` applies a new config without dropping IM connections. To hold back
  changes that widen access, as the CLI does, compare with `configChanges(running, next)`: entries with `widens`
  need someone's confirmation. `bridge.askInDms` asks people in their DMs with the bot, with buttons.
- **Tools of your own.** `appTools` adds tools to agents' MCP endpoints, next to `send_message`. `offered(turn)` decides
  which turns get each one, by agent and by who started the turn (`initiator`, `trust`); routes and policies don't apply
  to them. In a call, `turn.approval(…)` asks people in the conversation first. The CLI's `read_config` and
  `edit_config` are built this way; the library has no config tools, since it knows no config file.
- **IMs that fail.** `start()` resolves even when an IM's `start` rejects: that IM is reported as `down` in
  `status().connections` (with the reason, secrets redacted), the config's owners get a DM on an IM that works, and
  it is tried again with backoff (`imRetry`, default 1 min doubling to 30 min) by calling `start` again. Its
  conversations wait until it connects. An `ImAdapter` whose `start` rejects must hold no connection and accept
  another `start` with the same callbacks.
- **IMs that drop.** An adapter that sees its inbound connection drop after `start` reports it through `start`'s
  third callback (`LinkChange`): the IM is `reconnecting` (sending still works, nothing is queued), the owners are
  told once it has lasted `imQuietMs` (default 5 min) and when it is back, and whenever the adapter says messages
  since some time may be lost (`missedSince`).
- **IM adapters.** An adapter passes on a person's message it can't read (a sticker) with `unreadable` set and no
  text, so the bridge can tell the sender; it never reaches an agent. `quoted` on a message that replies to an earlier
  one lets the bridge read that one when the turn runs, and `history` reads a chat back: with it, agents get
  `read_history` ([agents.md](agents.md#earlier-messages)). Of the built-in adapters only Feishu / Lark has them; it
  asks for cards as they were sent (`card_msg_content_type: user_card_content`), because the flattened form the API
  returns by default breaks code blocks and drops characters. An adapter whose platform delivers messages sent
  while the bridge was not running sets `replaysMissed`; for the others, the owners are told after a restart.
- **Log.** `log(line, level)` receives what the bridge reports; `error` marks failures someone should look at
  (default: the console).

## Showing a bridge in your app

These methods are what the CLI's dashboard is built on:

| Method | Gives |
| --- | --- |
| `status()` | IMs and the state of each connection (`connections`: connecting, connected, reconnecting or down, with why), agents, tools, running turns |
| `sessions()` | conversations with agent, cost, activity, and branch status where the agent keeps branches |
| `auditTrail({ sessionKey?, limit })` | the audit trail, newest first, secrets redacted |
| `pendingChoices()` / `decide(id, value, person, via)` | approvals and confirmations waiting, and deciding one as a person from `people` |
| `branchAction(key, 'merge' \| 'discard', { preview?, person, via })` | merge or discard a conversation's branch, or say what that would do |
| `toolServers()` | each tool server, whether it answers, its tool count and OAuth state |

`person` (an id from `people`) is who acts, and `via` (for example `"web"`) where; both go into the audit trail.
`decide` refuses a person the choice doesn't allow; `branchAction` trusts the app to have checked who may act.

## Several users

Give each user their own `Bridge`: instances share nothing (store, secrets, redaction, MCP grants). Mount them under
different `mcpBaseUrl` paths of one server. When one bot serves many users, implement an `ImAdapter` that receives
the platform's events once and hands each message to the right user's bridge.
