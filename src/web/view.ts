import { isDeepStrictEqual } from 'node:util';
import { runsHere, type AgentConfig, type BridgeConfig, type Policy, type Route, type ToolServerConfig } from '../config/schema.ts';
import { anyGlob, globMatch, parseAddress } from '../core/address.ts';
import { APPROVAL_TIMEOUT, PolicyEngine } from '../core/policy.ts';
import { Router } from '../core/router.ts';

/** A line of a settings card: what it is about, and its value in words. */
export type Row = [label: string, value: string];

/**
 * The running config as the dashboard draws it. The config check refuses only credentials with a known shape, so
 * this is built setting by setting: a credential appears as the reference that names it, and the places where one
 * can hide (header and env values, command arguments, URLs beyond the host) are left out.
 */
export interface ConfigView {
  /** Routes from IM, in the order they are tried. No `senders`: anyone. */
  routes: { platform: string; chat: string; how: string; senders?: string[]; to: string }[];
  agents: {
    name: string;
    type: string;
    /** Runs on this machine. */
    local: boolean;
    where?: string;
    description?: string;
    /** What it may do on this machine without asking, and how far that goes. */
    access?: { label: string; level: 'ok' | 'warn' | 'err' };
    tags: string[];
    credentials: string[];
  }[];
  /** Tool servers, and the agents that others may delegate to. */
  targets: {
    name: string;
    kind: 'tools' | 'agent';
    where: string;
    description?: string;
    /** Which agent may use it, and for what: tool globs, or "delegate". */
    allow: { agent: string; what: string[] }[];
    /** The calls a policy puts to someone first. */
    asks: string[];
    credentials: string[];
  }[];
  people: { id: string; trust: string; ims: string[] }[];
  ims: { platform: string; note?: string; credentials: string[] }[];
  limits: Row[];
  settings: Row[];
  /** How many routing tests the file has; a config whose tests fail never runs. */
  tests: number;
  /** Sections changed since the bridge started, which only a restart puts into use. */
  restart: ('im' | 'server')[];
}

export function configView(cfg: BridgeConfig, started: BridgeConfig): ConfigView {
  const policies = new PolicyEngine(cfg);
  const agents = Object.keys(cfg.agents);
  return {
    routes: cfg.routes.flatMap(imRoute),
    agents: Object.entries(cfg.agents).map(([name, a]) => {
      const budget = policies.budgetUsd(name);
      const hops = policies.maxHops(name);
      return {
        name,
        type: a.type,
        local: runsHere(a),
        description: a.description,
        ...agentSettings(a),
        tags: [
          ...agentTags(a),
          ...(budget === undefined ? [] : [`$${budget} per conversation`]),
          ...(hops < cfg.defaults.max_hops ? [`${hops} delegation hop${hops === 1 ? '' : 's'}`] : []),
        ],
      };
    }),
    targets: [...Object.entries(cfg.tools).map(([name, t]) => toolTarget(cfg, name, t)), ...agents.flatMap((name) => agentTarget(cfg, name))],
    people: Object.entries(cfg.people).map(([id, { trust, ...ids }]) => ({ id, trust, ims: Object.keys(ids) })),
    ims: imConnections(cfg.im),
    limits: [...cfg.policies.flatMap(policyRow), ...defaultLimits(cfg.defaults)],
    settings: settingRows(cfg),
    tests: cfg.tests.length,
    restart: (['im', 'server'] as const).filter((section) => !isDeepStrictEqual(cfg[section], started[section])),
  };
}

function imRoute(route: Route): ConfigView['routes'] {
  const from = parseAddress(route.from);
  if (from.kind !== 'im') return [];
  // The console is always a direct message, and a direct message never needs a mention.
  const dm = from.channel === 'dm' || from.platform === 'local';
  const { mention, sender } = route.when;
  const start = typeof mention === 'string' ? `start with "${mention}"` : '';
  const how = dm
    ? start && `must ${start}`
    : mention === false
      ? 'every message'
      : `must @mention the bot${start && ` and ${start}`}${from.channel === '*' ? ' (no @mention in a DM)' : ''}`;
  return [{
    platform: from.platform,
    chat: from.channel === 'dm' ? 'direct messages' : from.channel === '*' ? 'any chat' : from.channel,
    how,
    senders: Array.isArray(sender) ? sender : undefined,
    to: many(route.to)[0]!,
  }];
}

function agentSettings(a: AgentConfig): Pick<ConfigView['agents'][number], 'where' | 'access' | 'credentials'> {
  switch (a.type) {
    case 'claude-code': {
      const level = a.permission_mode === 'bypassPermissions' ? 'err' : ['acceptEdits', 'auto'].includes(a.permission_mode) ? 'warn' : 'ok';
      return { where: a.cwd, access: { label: a.permission_mode, level }, credentials: credential(a.git_token) };
    }
    case 'codex': {
      const level = a.sandbox === 'danger-full-access' ? 'err' : a.sandbox === 'workspace-write' || a.auto_review ? 'warn' : 'ok';
      return { where: a.cwd, access: { label: a.sandbox, level }, credentials: credential(a.git_token) };
    }
    case 'acp': {
      // Modes are the agent's own, so how far one goes is unknown here.
      const access = { label: a.mode ?? 'its default mode', level: 'warn' as const };
      return { where: a.cwd, access, credentials: unique([...referenced(a.env), ...credential(a.git_token)]) };
    }
    case 'stdio':
      return { where: a.command, credentials: referenced(a.env) };
    case 'webhook':
    case 'a2a':
      return { where: new URL(a.url).host, credentials: referenced(a.headers) };
  }
}

function agentTags(a: AgentConfig): string[] {
  if (!('worktree' in a)) return [];
  const allowed = a.type === 'claude-code' ? a.allowed_tools.length : 0;
  return [
    ...(a.type === 'acp' ? [a.preset ?? a.command!] : []),
    ...(a.model ? [a.model] : []),
    ...(a.worktree ? ['own worktree'] : []),
    ...(a.type === 'codex' && a.auto_review ? ['its own reviewer decides what may leave the sandbox'] : []),
    ...(a.type === 'acp' ? [a.permissions === 'ask' ? 'owners approve what it asks for' : 'what it asks for is denied'] : []),
    ...(allowed ? [`${allowed} pre-approved tool${allowed === 1 ? '' : 's'}`] : []),
  ];
}

function toolTarget(cfg: BridgeConfig, name: string, t: ToolServerConfig): ConfigView['targets'][number] {
  const allow = Object.keys(cfg.agents).flatMap((agent) => {
    const what = cfg.routes.flatMap((r) => {
      const from = parseAddress(r.from);
      return from.kind === 'agent' && globMatch(from.name, agent) ? many(r.to).filter((glob) => mayMatch(glob, name)) : [];
    });
    return what.length ? [{ agent, what: unique(what) }] : [];
  });
  const asks = cfg.policies.flatMap(({ approve_by, match }) => {
    if (!approve_by?.length || !allow.some(({ agent }) => match.agent === undefined || anyGlob(match.agent, agent))) return [];
    const tools = match.tool === undefined ? undefined : many(match.tool).filter((glob) => mayMatch(glob, name));
    return tools?.length === 0 ? [] : [callsMatched({ ...match, tool: tools })];
  });
  const http = 'url' in t;
  const oauth = http && typeof t.oauth === 'object' ? t.oauth : undefined;
  return {
    name,
    kind: 'tools',
    where: http ? `HTTP · ${new URL(t.url).host}${t.oauth ? ' · OAuth' : ''}` : `stdio · ${t.command}`,
    description: t.description,
    allow,
    asks: unique(asks),
    credentials: unique([...referenced(http ? t.headers : t.env), ...credential(oauth?.client_secret)]),
  };
}

function agentTarget(cfg: BridgeConfig, name: string): ConfigView['targets'] {
  const router = new Router(cfg);
  const from = Object.keys(cfg.agents).filter((a) => a !== name && router.allowsOutbound(a, name));
  if (!from.length) return [];
  return [{ name, kind: 'agent', where: 'another agent', allow: from.map((agent) => ({ agent, what: ['delegate'] })), asks: [], credentials: [] }];
}

function imConnections(im: BridgeConfig['im']): ConfigView['ims'] {
  const { slack, feishu, telegram, discord } = im;
  return [
    ...(slack ? [{ platform: 'slack', credentials: unique([...credential(slack.app_token), ...credential(slack.bot_token)]) }] : []),
    ...(feishu ? [{ platform: 'feishu', note: feishu.domain === 'lark' ? 'larksuite.com' : 'feishu.cn', credentials: credential(feishu.app_secret) }] : []),
    ...(telegram ? [{ platform: 'telegram', credentials: credential(telegram.bot_token) }] : []),
    ...(discord
      ? [{ platform: 'discord', note: discord.message_content ? 'may read every message' : undefined, credentials: credential(discord.bot_token) }]
      : []),
  ];
}

function policyRow(p: Policy): Row[] {
  const effects: string[] = [];
  const calls = p.match.tool !== undefined || p.match.writes !== undefined;
  if (p.approve_by?.length) {
    const who = p.approve_by.map((w) => (w === 'initiator' ? 'whoever asked' : w)).join(' or ');
    effects.push(`${calls ? '' : 'every tool call '}approved by ${who} within ${p.timeout ?? APPROVAL_TIMEOUT}`);
  }
  if (p.budget_usd !== undefined) effects.push(`at most $${p.budget_usd} per conversation`);
  if (p.max_hops !== undefined) effects.push(`at most ${p.max_hops} delegation hop${p.max_hops === 1 ? '' : 's'}`);
  if (!effects.length) return [];
  return [[calls ? callsMatched(p.match) : (agentsMatched(p.match) ?? 'every agent'), effects.join(', ')]];
}

/** The tool calls a policy matches, in words: "github.push*", "every write by codex". */
function callsMatched(match: Policy['match']): string {
  const tools = match.tool === undefined ? undefined : many(match.tool).join(', ');
  const what = match.writes ? (tools ? `writes of ${tools}` : 'every write') : (tools ?? 'every tool call');
  const agents = agentsMatched(match);
  return agents ? `${what} by ${agents}` : what;
}

function agentsMatched(match: Policy['match']): string | undefined {
  return match.agent === undefined || many(match.agent).includes('*') ? undefined : many(match.agent).join(', ');
}

function defaultLimits(d: BridgeConfig['defaults']): Row[] {
  const { external_budget: budget } = d;
  return [
    ['Delegation', `at most ${d.max_hops} hop${d.max_hops === 1 ? '' : 's'}`],
    ['Each sender outside people:', budget === 'off' ? 'no limit of their own' : `at most $${budget.usd} per ${budget.per}`],
  ];
}

function settingRows({ defaults: d, server }: BridgeConfig): Row[] {
  return [
    ['A DM starts afresh after', `${d.dm_idle_reset} idle`],
    ['Messages wait while the bridge is down', `up to ${d.offline_queue_ttl}`],
    ['Attachments', `up to ${d.max_file_mb} MB, kept ${d.files_ttl}`],
    ['Idle worktrees', d.worktree_prune_after === 'off' ? 'kept' : `removed after ${d.worktree_prune_after}`],
    ['Audit trail', d.retention === 'off' ? 'kept forever' : `kept ${d.retention}`],
    ['Progress in chat', d.progress],
    ['Listens on', `${server.host}:${server.port}`],
    ['Data folder', server.data_dir],
  ];
}

/** Whether a glob can match some tool of `server`, as "server.tool". */
function mayMatch(glob: string, server: string): boolean {
  const prefix = `${server}.`.toLowerCase();
  const [literal = ''] = glob.toLowerCase().split('*');
  return literal.startsWith(prefix) || (glob.includes('*') && prefix.startsWith(literal));
}

/** The references in a value: `secret:x`, `env:X`, or ${secret:x} / ${env:X} inside it. */
function references(value: string): string[] {
  const inside = [...value.matchAll(/\$\{(secret|env):([^}]+)\}/g)];
  const whole = /^(secret|env):(.+)$/.exec(value);
  return (inside.length || !whole ? inside : [whole]).map(([, kind, name]) => `${kind === 'secret' ? 'keychain' : 'env'}: ${name}`);
}

/** A setting that is always a credential: its reference, or that it is written out (never the value). */
function credential(value: string | undefined): string[] {
  if (value === undefined) return [];
  const refs = references(value);
  return refs.length ? refs : ['written in bridge.yaml'];
}

/** Headers or environment variables: only what they reference. Others may or may not be credentials, so none is shown. */
function referenced(values: Record<string, string>): string[] {
  return unique(Object.values(values).flatMap(references));
}

function many(v: string | string[]): string[] {
  return Array.isArray(v) ? v : [v];
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
