#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, join, dirname, basename } from 'node:path';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { homedir } from 'node:os';
import { checkConfig, ConfigError, formatIssue, loadConfigFile } from './config/load.ts';
import { configTools } from './config/agent-tools.ts';
import { configChanges, describeChanges, type ConfigChange } from './config/changes.ts';
import { AppliedConfig, askOwners, ConfigGate, configSha, UNREADABLE_RECORD } from './config/gate.ts';
import { configJsonSchema } from './config/json-schema.ts';
import type { BridgeConfig } from './config/schema.ts';
import { Bridge, type ImConnection } from './core/bridge.ts';
import { Router } from './core/router.ts';
import { SqliteStore } from './core/store.ts';
import { Redactor } from './core/redact.ts';
import { envRefs, type SecretResolver } from './core/secrets.ts';
import { localAgents } from './adapters/agent/local.ts';
import { A2aAgent } from './adapters/agent/a2a.ts';
import { AcpAgent } from './adapters/agent/acp.ts';
import { keychainStorage } from './keychain-oauth.ts';
import { FailedIm } from './adapters/im/failed.ts';
import { LocalConsoleAdapter } from './adapters/im/local.ts';
import { SlackAdapter } from './adapters/im/slack.ts';
import { TelegramAdapter } from './adapters/im/telegram.ts';
import { FeishuAdapter } from './adapters/im/feishu.ts';
import { DISCORD_PERMISSIONS, DiscordAdapter } from './adapters/im/discord.ts';
import type { ImAdapter } from './adapters/im/types.ts';
import { ToolHub } from './mcp/tools.ts';
import { OAuthFlows } from './mcp/oauth.ts';
import { handleWeb } from './web/api.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { keychainRead, keychainSecrets, setSecret } from './secrets.ts';
import { TEMPLATE } from './template.ts';
import { slackManifest } from './slack-manifest.ts';
import { branchSlug, expandHome, listWorktrees, pruneIdle, statusAt } from './adapters/agent/worktree.ts';
import { localBaseUrl, parseDuration, sessionSlug } from './core/address.ts';
import { CONFIG_FILE, DATA_DIR, TEMP_DIR } from './paths.ts';
import { installService, restartService, serviceStatus, uninstallService } from './service.ts';
import { stampLines } from './stamps.ts';
import { VERSION } from './core/version.ts';

const HELP = `bridge — connect agents to IM, to each other, and to tools

Usage: bridge <command> [options]

  init [--force]           write a starter bridge.yaml (--force overwrites one)
  up                       connect IMs and start routing
  chat --as <person>       talk to your routes from this terminal (routes from local:*)
  check [--json] [--apply]  check bridge.yaml and show what it changes against the running config;
                             --apply confirms changes that widen access (you are the owner here)
  schema                   print the JSON Schema of bridge.yaml
  doctor                   check config, secrets, agents and tool servers
  routes explain           show which route a message would take
                             --from slack:#dev --sender alice [--text "..."] [--mention] [--dm]
  slack manifest [name]    print a Slack app manifest (Socket Mode, DMs, channels)
  feishu setup             how to create the Feishu / Lark app, with the scopes to import
  discord setup [app-id]   how to create the Discord bot; with its application id, the invite link
  secret set <name>        store a secret in the OS keychain (value read from stdin)
  service install|uninstall|restart|status
                           run the bridge in the background via launchd (macOS)
  worktrees                list conversation branches (agents with worktree: true)
  worktrees prune          remove worktrees idle for --older-than (default 7d) with nothing unmerged;
                             --force removes them with unmerged work too
  auth [<server>]          sign in to an OAuth tool server in the browser (no name: list them)
                             [--sign-out]
  dashboard                open the local web dashboard (http://127.0.0.1:7377)
  status                   show the running bridge
  sessions [-n 50]         list recent conversations
  trace [--session <key>] [-n 50]
                           show the audit trail
  version                  print the version (also -v, --version)
  help                     print this help (also -h, --help)

Options: -c, --config <path>   (default ${CONFIG_FILE})

Files: config ${CONFIG_FILE}; data ${DATA_DIR}; temporary files ${TEMP_DIR}
`;

/** The command line, or a one-line error naming the bad option instead of Node's stack trace. */
function parseCli() {
  try {
    return parseArgs({ allowPositionals: true, options: OPTIONS });
  } catch (err) {
    // Node's message adds advice about positionals that start with '-'; the first sentence names the problem.
    const message = String((err as Error).message).split('. ')[0];
    return fail(`${message}. Run "bridge --help" for the commands and options.`);
  }
}

const OPTIONS = {
  config: { type: 'string', short: 'c', default: CONFIG_FILE },
  as: { type: 'string' },
  from: { type: 'string' },
  sender: { type: 'string' },
  text: { type: 'string', default: '' },
  mention: { type: 'boolean', default: false },
  dm: { type: 'boolean', default: false },
  session: { type: 'string' },
  limit: { type: 'string', short: 'n', default: '50' },
  force: { type: 'boolean', default: false },
  'sign-out': { type: 'boolean', default: false },
  'older-than': { type: 'string', default: '7d' },
  json: { type: 'boolean', default: false },
  apply: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

async function main() {
  const { values, positionals } = parseCli();
  const [cmd, sub, arg] = positionals;
  const configPath = resolve(values.config);

  if (values.version || cmd === 'version') return void console.log(VERSION);
  if (!cmd || values.help || cmd === 'help') return void process.stdout.write(HELP);

  switch (cmd) {
    case 'init': {
      if (existsSync(configPath) && !values.force) fail(`${configPath} exists (use --force to overwrite)`);
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, TEMPLATE);
      console.log(`wrote ${configPath}\nnext: edit it, then run "bridge doctor" and "bridge chat --as me"`);
      return;
    }
    case 'up':
      // Logs read later (the service's log file) get a time on every line.
      stampLines(process.stdout);
      stampLines(process.stderr);
      return run(configPath, (cfg, secrets) => buildIms(cfg, dataDir(cfg, configPath), secrets));
    case 'chat': {
      if (!values.as) fail('chat needs --as <person id from people:>');
      return run(configPath, () => [new LocalConsoleAdapter({ as: values.as! })], { quiet: true });
    }
    case 'doctor':
      return doctor(configPath);
    case 'check':
      return check(configPath, { json: values.json!, apply: values.apply! });
    case 'schema':
      return void process.stdout.write(configJsonSchema());
    case 'routes': {
      if (sub !== 'explain') fail('usage: bridge routes explain --from <im:channel> --sender <person>');
      const cfg = load(configPath);
      const from = values.from ?? fail('--from is required, e.g. --from slack:#dev');
      const i = from.indexOf(':');
      const platform = from.slice(0, i);
      const channel = from.slice(i + 1).replace(/^#/, '');
      const sender = values.sender;
      const userId = sender ? ((cfg.people[sender] as Record<string, string> | undefined)?.[platform] ?? sender) : 'unknown';
      const { trace } = new Router(cfg).explainInbound(
        {
          platform,
          channelId: channel,
          channelName: channel,
          isDM: values.dm || channel === 'dm',
          userId,
          text: values.text!,
          mentioned: values.mention!,
          threadId: '1',
          messageId: '1',
        },
        { personId: sender && cfg.people[sender] ? sender : undefined },
      );
      for (const line of trace) console.log(line);
      return;
    }
    case 'service': {
      // launchd opens the log itself, and it can't write into TCC-protected folders like ~/Documents.
      const logFile = join(homedir(), 'Library', 'Logs', 'bridge', 'bridge.log');
      if (sub === 'install') {
        checkServiceSecrets(load(configPath)); // refuse a config the service couldn't start with
        const plist = installService({ configPath, logFile });
        console.log(`installed ${plist}\nlogs: ${logFile}`);
      } else if (sub === 'uninstall') {
        uninstallService();
        console.log('service removed');
      } else if (sub === 'restart') {
        restartService();
        console.log('restarted');
      } else if (sub === 'status') {
        console.log(JSON.stringify(serviceStatus(), null, 2));
      } else fail('usage: bridge service install|uninstall|restart|status');
      return;
    }
    case 'worktrees': {
      const cfg = load(configPath);
      const store = openStore(cfg, configPath);
      const sessions = new Map(store.listSessions(10_000).map((s) => [sessionSlug(s.key), s]));
      const prune = sub === 'prune';
      if (sub && !prune) fail('usage: bridge worktrees [prune [--older-than 7d] [--force]]');
      const cutoff = Date.now() - parseDuration(values['older-than']!);
      let count = 0;
      for (const [name, agent] of Object.entries(cfg.agents)) {
        if (!('worktree' in agent) || !agent.worktree) continue;
        const baseCwd = expandHome(agent.cwd ?? process.cwd());
        if (prune) {
          const isIdle = (slug: string) => (sessions.get(slug)?.last_active ?? 0) <= cutoff;
          const opts = { baseCwd, dir: agent.worktree_dir, links: agent.worktree_links };
          const { removed, kept, errors } = await pruneIdle(opts, isIdle, { force: values.force });
          for (const branch of removed) {
            const session = sessions.get(branchSlug(branch));
            if (session) store.deleteSession(session.key);
            console.log(`removed ${branch}`);
          }
          for (const k of kept) console.log(`kept    ${k}; --force to remove`);
          for (const e of errors) console.log(`error   ${e}`);
          count += removed.length + kept.length + errors.length;
          continue;
        }
        for (const wt of await listWorktrees(baseCwd)) {
          const session = sessions.get(branchSlug(wt.branch));
          const last = session?.last_active;
          try {
            const st = await statusAt(wt.root, wt.path, wt.branch, agent.worktree_links);
            // Unknown (base branch gone, git failing) counts as unmerged.
            const commits = st ? (st.commits ? String(st.commits.length) : 'unknown') : '0';
            count++;
            console.log(
              `${wt.branch}  [${name}]  base ${st?.base ?? '?'}  ${commits} commits  ${st?.dirty.length ?? 0} uncommitted  ` +
                `last active ${last ? new Date(last).toISOString() : 'unknown'}\n  ${wt.path}${session ? `\n  session ${session.key}` : ''}` +
                (st?.note ? `\n  note: ${st.note}` : ''),
            );
          } catch (err) {
            console.log(`error   ${wt.branch}  ${(err as Error).message}`);
          }
        }
      }
      if (!count) console.log(prune ? 'nothing to prune' : 'no conversation worktrees');
      return;
    }
    case 'feishu': {
      if (sub !== 'setup') fail('usage: bridge feishu setup');
      process.stdout.write(FEISHU_SETUP);
      return;
    }
    case 'discord': {
      if (sub !== 'setup') fail('usage: bridge discord setup [application id]');
      if (arg !== undefined && !/^\d{15,25}$/.test(arg)) fail('the application id is a number, e.g. 123456789012345678');
      process.stdout.write(discordSetup(arg));
      return;
    }
    case 'slack': {
      if (sub !== 'manifest') fail('usage: bridge slack manifest [app name]');
      process.stdout.write(slackManifest(arg));
      return;
    }
    case 'secret': {
      if (sub !== 'set' || !arg) fail('usage: bridge secret set <name>');
      const value = await readSecretValue(`value for ${arg}: `);
      setSecret(arg, value);
      console.log(`stored secret:${arg}`);
      return;
    }
    case 'auth': {
      await auth(load(configPath), sub, values['sign-out']!);
      return;
    }
    case 'dashboard': {
      const base = localBaseUrl(load(configPath).server);
      if (!(await reachable(base))) fail('bridge is not running (start it with "bridge up" or "bridge service install")');
      openBrowser(`${base}/`);
      console.log(`${base}/`);
      return;
    }
    case 'status': {
      const cfg = load(configPath);
      try {
        const res = await fetch(`${localBaseUrl(cfg.server)}/api/status`);
        console.log(JSON.stringify(await res.json(), null, 2));
      } catch {
        fail('bridge is not running (start it with "bridge up")');
      }
      return;
    }
    case 'sessions': {
      const store = openStore(load(configPath), configPath);
      for (const s of store.listSessions(Number(values.limit))) {
        console.log(`${new Date(s.last_active).toISOString()}  ${s.agent.padEnd(16)} $${s.spent_usd.toFixed(3)}  ${s.key}`);
      }
      return;
    }
    case 'trace': {
      const store = openStore(load(configPath), configPath);
      for (const t of store.readTrace({ sessionKey: values.session, limit: Number(values.limit) })) {
        console.log(`${new Date(t.ts).toISOString()}  ${t.kind.padEnd(11)} ${t.actor.padEnd(16)} ${t.session_key}  ${t.detail}`);
      }
      return;
    }
    default:
      fail(`unknown command "${cmd}"\n\n${HELP}`);
  }
}

async function run(configPath: string, ims: (cfg: BridgeConfig, secrets: SecretResolver) => ImAdapter[], opts: { quiet?: boolean } = {}) {
  load(configPath); // exits with the file's problems listed
  // `bridge chat` keeps the console for the conversation: only failures are shown.
  const log = (line: string, level: 'info' | 'error') => (level === 'error' ? console.error(line) : opts.quiet || console.log(line));
  let bridge: Bridge | undefined;
  // A change that widens access waits for an owner, also across restarts: the bridge starts with the config
  // applied last until then.
  const gate: ConfigGate = new ConfigGate({
    path: configPath,
    applied: AppliedConfig.for(configPath),
    apply: (next) => {
      running = next;
      bridge?.reload(next);
    },
    log: (l) => log(l, 'info'),
    onPending: (pending, signal) => {
      if (!bridge) return;
      askOwners(bridge, running, gate, pending, signal).then(
        (asked) => asked || log('no owner has a direct message with the bot yet: confirm with "bridge check --apply" or the dashboard', 'info'),
        (err) => log(`config confirmation not sent: ${(err as Error).message}`, 'error'),
      );
    },
  });
  let running: BridgeConfig;
  try {
    running = gate.initial();
  } catch (err) {
    fail((err as Error).message);
  }
  const cfg = running;
  const store = openStore(cfg, configPath);
  gate.onAudit((event) => store.trace('config', 'config', event.by ?? 'file', JSON.stringify(event)));
  // Credentials come from the keychain; the IM tokens resolved here are kept out of the audit trail too.
  const redactor = new Redactor();
  const secrets: SecretResolver = (ref) => {
    const value = keychainSecrets(ref);
    if (value !== ref) redactor.add(value);
    return value;
  };
  // The dashboard decides as this machine's owner: the first person with trust owner.
  const owner = () => {
    const id = Object.entries(running.people).find(([, p]) => p.trust === 'owner')?.[0];
    if (!id) throw new Error('no person with trust: owner in bridge.yaml — the dashboard acts as that person');
    return id;
  };
  const web = (req: IncomingMessage, res: ServerResponse, url: URL) => handleWeb({ bridge: bridge!, gate, config: () => ({ running, started: cfg }), owner }, req, res, url);
  bridge = new Bridge({
    cfg,
    store,
    ims: ims(cfg, secrets),
    secrets,
    redactor,
    agentFactory: localAgents,
    oauthStorage: keychainStorage(),
    extraRoutes: web,
    appTools: configTools(gate, () => running),
    tempDir: TEMP_DIR,
    log,
  });
  const { mcpUrl } = await bridge.start();
  log(`bridge up — MCP hub ${mcpUrl}, ${Object.keys(cfg.agents).length} agents, ${cfg.routes.length} routes`, 'info');
  log(`dashboard: ${localBaseUrl(cfg.server)}/`, 'info');
  gate.offer(); // a widening change made while the bridge was down asks now

  let timer: NodeJS.Timeout | undefined;
  // Watch the directory: editors that replace the file would orphan a file watcher.
  watch(dirname(configPath), (_event, file) => {
    if (file && file !== basename(configPath)) return;
    clearTimeout(timer);
    timer = setTimeout(() => gate.offer(), 300);
  });

  const shutdown = async () => {
    await bridge.stop();
    store.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

function buildIms(cfg: BridgeConfig, dataDir: string, resolveSecret: SecretResolver): ImAdapter[] {
  const ims: ImAdapter[] = [];
  // An IM whose credentials can't be read is reported as down, like one whose credentials are refused.
  const add = (platform: string, build: () => ImAdapter) => {
    try {
      ims.push(build());
    } catch (err) {
      ims.push(new FailedIm(platform, (err as Error).message));
    }
  };
  const { slack, telegram, feishu, discord } = cfg.im;
  if (slack) add('slack', () => new SlackAdapter({ appToken: resolveSecret(slack.app_token), botToken: resolveSecret(slack.bot_token) }));
  if (telegram) {
    add('telegram', () => new TelegramAdapter({ botToken: resolveSecret(telegram.bot_token), stateFile: join(dataDir, 'telegram.json') }));
  }
  if (feishu) {
    add('feishu', () => new FeishuAdapter({ appId: feishu.app_id, appSecret: resolveSecret(feishu.app_secret), domain: feishu.domain }));
  }
  if (discord) add('discord', () => new DiscordAdapter({ botToken: resolveSecret(discord.bot_token), messageContent: discord.message_content }));
  if (!ims.length) fail('no IM configured under im: — add one, or try "bridge chat --as <person>"');
  return ims;
}

async function doctor(configPath: string) {
  let ok = true;
  const check = async (label: string, fn: () => unknown | Promise<unknown>) => {
    try {
      const detail = await fn();
      console.log(`✓ ${label}${typeof detail === 'string' && detail ? ` — ${detail}` : ''}`);
    } catch (err) {
      ok = false;
      console.log(`✗ ${label} — ${(err as Error).message}`);
    }
  };
  let cfg: BridgeConfig | undefined;
  await check(`config ${configPath}`, () => {
    cfg = load(configPath, false);
    return `${Object.keys(cfg.agents).length} agents, ${Object.keys(cfg.tools).length} tool servers, ${cfg.routes.length} routes`;
  });
  if (!cfg) process.exit(1);
  const c = cfg;
  for (const [im, conf] of Object.entries(c.im)) {
    for (const [field, ref] of Object.entries(conf as Record<string, unknown>)) {
      if (typeof ref !== 'string') continue; // switches such as discord.message_content
      await check(`${im}.${field}`, () => void keychainSecrets(ref));
    }
  }
  // Whether each IM's credentials actually work shows in the running bridge's connections.
  const live = await fetch(`${localBaseUrl(c.server)}/api/status`, { signal: AbortSignal.timeout(1500) })
    .then(async (res) => (res.ok ? ((await res.json()) as { connections?: ImConnection[] }).connections : undefined))
    .catch(() => undefined);
  if (!live) console.log('· IM connections not checked: the bridge is not running');
  for (const conn of live ?? []) {
    await check(`${conn.platform} connection`, () => {
      const since = new Date(conn.since).toLocaleString();
      if (conn.state === 'connected') return `connected since ${since}`;
      if (conn.state === 'connecting') throw new Error(`still connecting (since ${since})`);
      if (conn.state === 'reconnecting') throw new Error(`not receiving since ${since}: ${conn.error ?? 'no reason given'} (reconnecting; replies still go out)`);
      const next = conn.retryAt ? `; next try ${new Date(conn.retryAt).toLocaleTimeString()}` : '';
      throw new Error(`down since ${since}: ${conn.error ?? 'no reason given'}${next} (after fixing a credential: bridge service restart)`);
    });
  }
  for (const [name, a] of Object.entries(c.agents)) {
    if (a.type === 'claude-code' || a.type === 'codex') {
      await check(`agent ${name}`, () => execFileSync(a.command, ['--version'], { encoding: 'utf8' }).trim());
    } else if (a.type === 'acp') {
      await check(`agent ${name}`, () => new AcpAgent(name, a, keychainSecrets).describe());
    } else if (a.type === 'stdio') {
      await check(`agent ${name}`, () => execFileSync('which', [a.command], { encoding: 'utf8' }).trim());
    } else if (a.type === 'a2a') {
      await check(`agent ${name}`, async () => {
        const ep = await new A2aAgent(name, a, keychainSecrets).endpoint(AbortSignal.timeout(5000));
        return `A2A ${ep.version} at ${ep.url}${ep.streaming ? ', streaming' : ''}`;
      });
    } else {
      await check(`agent ${name}`, async () => {
        const res = await fetch(a.url, { method: 'OPTIONS', signal: AbortSignal.timeout(3000) }).catch((e) => {
          throw new Error(`unreachable (${e.cause?.code ?? e.message})`);
        });
        return `HTTP ${res.status}`;
      });
    }
  }
  const hub = new ToolHub(c.tools, { secrets: keychainSecrets, oauth: { storage: keychainStorage(), redirectUrl: `${localBaseUrl(c.server)}/oauth/callback` } });
  for (const name of Object.keys(c.tools)) {
    await check(`tool server ${name}`, async () => `${(await hub.listTools(name)).length} tools`);
  }
  await hub.stop();
  process.exit(ok ? 0 : 1);
}

/**
 * `bridge check`: every problem in the file with its line, then what it changes against the config the bridge
 * applied last. With --apply, confirm the widening changes (in the running bridge, or for its next start).
 */
async function check(configPath: string, opts: { json: boolean; apply: boolean }) {
  if (!existsSync(configPath)) fail(`no config at ${configPath} — run "bridge init"`);
  const text = readFileSync(configPath, 'utf8');
  const sha = configSha(text);
  const { config, issues } = checkConfig(text);
  const applied = AppliedConfig.for(configPath);
  const appliedText = applied.read();
  const running = appliedText === undefined ? undefined : checkConfig(appliedText).config;
  const unreadable = appliedText !== undefined && !running;
  const changes: ConfigChange[] = config && running ? configChanges(running, config) : [];
  const needsConfirmation = changes.some((c) => c.widens);
  const file = basename(configPath);

  if (opts.json && !opts.apply) {
    console.log(
      JSON.stringify({ ok: !!config, sha, issues, changes, needsConfirmation: needsConfirmation || unreadable, firstApply: appliedText === undefined }, null, 2),
    );
    process.exit(config ? 0 : 1);
  }
  if (!config) {
    for (const i of issues) console.log(`${file}:${i.line ?? 1}: ${formatIssue({ ...i, line: undefined })}`);
    fail(`${issues.length} problem${issues.length > 1 ? 's' : ''}; nothing applies until they are fixed`);
  }
  if (!opts.apply) {
    console.log(`${file} is valid (${sha}${config.tests.length ? `, ${config.tests.length} tests pass` : ''})`);
    if (unreadable) console.log(UNREADABLE_RECORD);
    else if (!running) console.log('nothing applied yet: the bridge starts with this file as it is');
    else if (!changes.length) console.log('no changes against the running config');
    else {
      for (const line of describeChanges(changes)) console.log(`  ${line}`);
      console.log(
        needsConfirmation
          ? '"+" changes widen access: they wait for an owner — "bridge check --apply" here, the dashboard, or the IM buttons'
          : 'nothing widens access: the running bridge applies it on its own',
      );
    }
    return;
  }

  // --apply: whoever runs it on this machine stands in for the owner.
  const base = localBaseUrl(config.server);
  if (await reachable(base)) {
    const res = await fetch(`${base}/api/config/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sha, via: 'cli' }),
    });
    const body = (await res.json()) as { error?: string; changes?: ConfigChange[] };
    if (!res.ok) fail(`not applied: ${body.error ?? res.statusText}`);
    console.log(`applied ${sha} in the running bridge (${body.changes?.length ?? 0} changes)`);
  } else {
    applied.write(text);
    console.log(`confirmed ${sha}: the bridge is not running and starts with it next time`);
  }
}

function load(path: string, exitOnError = true): BridgeConfig {
  if (!existsSync(path)) {
    const msg = `no config at ${path} — run "bridge init"`;
    if (exitOnError) fail(msg);
    throw new Error(msg);
  }
  try {
    return loadConfigFile(path);
  } catch (err) {
    if (!exitOnError) throw err;
    fail(err instanceof ConfigError ? err.message : String(err));
  }
}

/** `server.data_dir`: `~/…` from home, a relative path from the config file's folder. */
function dataDir(cfg: BridgeConfig, configPath: string): string {
  return resolve(dirname(configPath), expandHome(cfg.server.data_dir));
}

function openStore(cfg: BridgeConfig, configPath: string): SqliteStore {
  return new SqliteStore(join(dataDir(cfg, configPath), 'bridge.db'));
}

function readSecretValue(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    return new Promise((res) => {
      let s = '';
      process.stdin.on('data', (d) => (s += d)).on('end', () => res(s.trim()));
    });
  }
  // Typed characters are echoed to a stream that drops them, so the secret never shows on screen.
  process.stdout.write(prompt);
  const hidden = new Writable({ write: (_chunk, _enc, done) => done() });
  return new Promise((res) => {
    const rl = createInterface({ input: process.stdin, output: hidden, terminal: true });
    rl.question('', (v) => {
      rl.close();
      process.stdout.write('\n');
      res(v.trim());
    });
  });
}

const FEISHU_SETUP = `Feishu (open.feishu.cn/app) or Lark (open.larksuite.com/app) → Create custom app named "Bridge", then:

1. Add features → Bot.
2. Permissions & Scopes → batch import (批量导入/导出权限), paste:
${JSON.stringify(
  {
    scopes: {
      tenant: [
        'im:message',
        'im:message:send_as_bot',
        'im:message.p2p_msg:readonly',
        'im:message.group_at_msg:readonly',
        'im:message.group_msg',
        'im:resource',
        'im:chat:readonly',
      ],
      user: [],
    },
  },
  null,
  2,
)}
   (im:message.group_msg is only needed for routes with \`mention: false\`, and for reading earlier messages in groups.)
3. Events & Callbacks:
   - Event configuration → subscription mode: "Receive events through persistent connection" (长连接),
     add event im.message.receive_v1.
   - Callback configuration → same persistent-connection mode, add card.action.trigger.
   (Start "bridge up" first: the console only saves long-connection mode while a client is connected.)
4. Version Management & Release → create a version and publish it (an admin may need to approve).
5. Credentials & Basic Info → copy App ID and App Secret:
     bridge secret set feishu_app_secret
   and in bridge.yaml:
     im:
       feishu: { app_id: cli_xxx, app_secret: secret:feishu_app_secret, domain: feishu }   # or lark
`;

function discordSetup(appId?: string): string {
  const invite = `https://discord.com/oauth2/authorize?client_id=${appId ?? '<application id>'}&scope=bot&permissions=${DISCORD_PERMISSIONS}`;
  return `Discord Developer Portal (discord.com/developers/applications) → New Application named "Bridge", then:

1. General Information → copy the Application ID${appId ? '' : ' (run "bridge discord setup <application id>" for a ready invite link)'}.
2. Bot → Reset Token, copy it, and store it:
     bridge secret set discord_bot_token
   Under Privileged Gateway Intents, Message Content is only needed for routes with \`mention: false\`
   (also set message_content: true below). Without it the bot reads DMs, messages that @-mention it and
   replies to it, so follow-ups in a thread must mention the bot too. Leave Public Bot off if only you invite it.
3. Invite the bot to your server (you need Manage Server there):
     ${invite}
   Permissions: View Channels, Send Messages, Read Message History, Create Public Threads,
   Send Messages in Threads.
4. In bridge.yaml:
     im:
       discord: { bot_token: secret:discord_bot_token }   # message_content: true for mention: false routes
     people:
       me: { discord: "<your user id>" }   # Discord → Settings → Advanced → Developer Mode, then right-click yourself → Copy User ID
   Routes use the channel name: discord:#general, discord:dm, discord:*. Each conversation in a channel
   gets its own thread, opened from the message that started it.
`;
}

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

main().catch((err) => fail(err?.stack ?? String(err)));

async function reachable(base: string): Promise<boolean> {
  try {
    return (await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

function openBrowser(url: string) {
  try {
    execFileSync(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore' });
  } catch {
    /* printed anyway */
  }
}

/** Sign in to an OAuth tool server: through the running bridge, or a temporary local listener. */
async function auth(cfg: BridgeConfig, server: string | undefined, signOut: boolean) {
  const base = localBaseUrl(cfg.server);
  const flows = new OAuthFlows(() => cfg.tools, keychainStorage(), `${base}/oauth/callback`, keychainSecrets);
  const oauthServers = Object.keys(cfg.tools).filter((n) => flows.status(n) !== 'not-oauth');
  if (!server) {
    if (!oauthServers.length) return void console.log('No tool servers use OAuth (add  oauth: true  to an HTTP tool server).');
    for (const n of oauthServers) console.log(`${flows.status(n) === 'signed-in' ? '✓' : '✗'} ${n}  ${flows.status(n)}`);
    return;
  }
  if (flows.status(server) === 'not-oauth') fail(`"${server}" is not an OAuth tool server (${oauthServers.length ? `OAuth servers: ${oauthServers.join(', ')}` : 'none configured'})`);
  const running = await reachable(base);
  if (signOut) {
    // The running bridge owns its copy of the tokens; otherwise forget them here.
    if (running) {
      const res = await fetch(`${base}/api/oauth/sign-out`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ server }) });
      if (!res.ok) fail(`sign-out failed: ${((await res.json()) as { error?: string }).error ?? res.status}`);
    } else flows.signOut(server);
    return void console.log(`signed out of ${server}`);
  }

  const start = `${base}/oauth/start/${encodeURIComponent(server)}`;
  if (running) {
    // The running bridge handles the callback; wait for this sign-in's outcome.
    const begun = Date.now();
    console.log(`Opening ${start}\nFinish signing in in the browser…`);
    openBrowser(start);
    const until = begun + 10 * 60e3;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 1000));
      const res = await fetch(`${base}/api/oauth/${encodeURIComponent(server)}`).catch(() => undefined);
      if (!res?.ok) continue;
      const { last } = (await res.json()) as { last: { at: number; ok: boolean; error?: string } | null };
      if (!last || last.at < begun) continue;
      if (last.ok) return void console.log(`✓ signed in to ${server}`);
      fail(`sign-in failed: ${last.error ?? 'unknown error'}`);
    }
    fail('timed out waiting for the sign-in (10 minutes)');
  }

  // Bridge not running: serve the callback ourselves on the same address.
  await new Promise<void>((resolveDone, reject) => {
    const http = createServer((req, res) => {
      const url = new URL(req.url ?? '/', base);
      void flows.handle(req, res, url, (name, err) => {
        if (err) reject(err);
        else if (name) resolveDone();
      }).then((handled) => handled || res.writeHead(404).end());
    });
    http.once('error', reject);
    http.listen(cfg.server.port, new URL(base).hostname.replace(/^\[|\]$/g, ''), () => {
      console.log(`Opening ${start}\nFinish signing in in the browser…`);
      openBrowser(start);
    });
    setTimeout(() => reject(new Error('timed out waiting for the sign-in (10 minutes)')), 10 * 60e3).unref();
  }).then(
    () => console.log(`✓ signed in to ${server}`),
    (err) => fail(`sign-in failed: ${(err as Error).message}`),
  );
  process.exit(0);
}

/**
 * launchd starts the bridge with a bare environment: every secret must be in the keychain.
 * Fail now rather than leave a service that restarts forever.
 */
function checkServiceSecrets(cfg: BridgeConfig) {
  const problems: string[] = [];
  const visit = (v: unknown, path: string) => {
    if (typeof v === 'string') {
      for (const name of envRefs(v)) problems.push(`${path}: env:${name} is not available to the service — store it with "bridge secret set" and use secret:`);
      for (const m of v.matchAll(/(?:^|\$\{)secret:([^}\s]+)/g)) {
        try {
          if (keychainRead(m[1]!) === undefined) problems.push(`${path}: secret "${m[1]}" is not in the keychain — run: bridge secret set ${m[1]}`);
        } catch (err) {
          problems.push(`${path}: ${(err as Error).message}`);
        }
      }
    } else if (Array.isArray(v)) v.forEach((x, i) => visit(x, `${path}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) visit(x, path ? `${path}.${k}` : k);
  };
  visit(cfg, '');
  if (problems.length) fail(`the service could not start with this config:\n  ${problems.join('\n  ')}`);
}
