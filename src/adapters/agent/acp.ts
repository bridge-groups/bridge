import { basename, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentConfig } from '../../config/schema.ts';
import { parseDuration } from '../../core/address.ts';
import type { SecretResolver } from '../../core/secrets.ts';
import { VERSION } from '../../core/version.ts';
import { AcpConnection, AcpError } from './acp-connection.ts';
import { PRESETS, type AcpPreset } from './acp-presets.ts';
import { abortError } from './agent-process.ts';
import { CodingAgent, overBudget, shortStep, withFiles } from './coding-agent.ts';
import type { AgentAction, AgentReply, AgentTurn } from './types.ts';
import { expandHome } from './worktree.ts';

type AcpConfig = Extract<AgentConfig, { type: 'acp' }>;

const PROTOCOL_VERSION = 1;
/** How long an MCP client built on the official SDKs waits for a call unless it is told otherwise. */
const USUAL_TOOL_TIMEOUT = '60s';
/** How long the agent may take over each step before the prompt; opening a session connects its MCP servers. */
const SETUP_MS = 2 * 60e3;
const DESCRIBE_MS = 30e3;
/** How long a stopped agent gets to note in its session that the turn was cancelled, before it is ended. */
const CANCEL_MS = 2000;
/** JSON-RPC error codes ACP defines. */
const AUTH_REQUIRED = -32000;
const NOT_FOUND = -32002;

/** What the bridge keeps as the agent's session id. */
interface StoredSession {
  /** The agent's executable: a session of another agent (the config changed) is not resumed. */
  agent: string;
  id: string;
  /** What the session had cost when it was last heard from: agents report its running total, not each turn's cost. */
  costUsd?: number;
}

/**
 * Any local agent that speaks the Agent Client Protocol (https://agentclientprotocol.com), the way editors drive
 * coding agents: JSON-RPC over the agent's stdio. A turn is one process: it resumes the conversation's session, takes
 * the prompt, and asks (`session/request_permission`) before doing what its own settings leave to a person.
 */
export class AcpAgent extends CodingAgent {
  protected readonly label: string;
  readonly toolTimeoutMs: number;
  private readonly cfg: AcpConfig;
  private readonly preset?: AcpPreset;
  private readonly command: string;
  private readonly secrets: SecretResolver;

  constructor(name: string, cfg: AcpConfig, secrets: SecretResolver) {
    super(name, cfg, secrets);
    this.cfg = cfg;
    this.secrets = secrets;
    this.preset = cfg.preset && PRESETS[cfg.preset];
    const command = cfg.command ?? this.preset?.command;
    if (command === undefined) throw new Error(`agent "${name}" (type acp) needs a preset or a command`);
    this.command = command;
    this.label = basename(command);
    this.toolTimeoutMs = parseDuration(cfg.tool_timeout ?? this.preset?.toolTimeout ?? USUAL_TOOL_TIMEOUT);
  }

  /** Start the agent and read what it says about itself, without opening a session (for `bridge doctor`). */
  async describe(): Promise<string> {
    const { acp } = this.connect(expandHome(this.cfg.cwd ?? process.cwd()), undefined, { request: () => undefined, notification: () => {} });
    try {
      const { info, capabilities } = await this.initialize(acp, DESCRIBE_MS);
      const who = [info?.title ?? info?.name ?? this.label, info?.version].filter(Boolean).join(' ');
      return `${who}, ACP${canReopen(capabilities) ? '' : '; it can\'t reopen sessions, so it forgets each conversation after every reply'}`;
    } finally {
      await acp.end();
    }
  }

  protected async runTurn(cwd: string, turn: AgentTurn, instructions: string, resume: string | undefined): Promise<AgentReply> {
    const stored = parseSession(resume, this.label);
    const progress = new TurnProgress(turn, stored?.costUsd);
    /** Resolved when the bridge cancels the prompt: whatever the agent still asks is then answered "cancelled". */
    const cancelled = Promise.withResolvers<undefined>();
    const { proc, acp } = this.connect(cwd, turn.signal, {
      request: (method, params) =>
        method === 'session/request_permission' ? this.permit(turn, progress, params, cancelled.promise) : undefined,
      notification: (method, params) => {
        if (method === 'session/update') progress.update(params.update);
      },
    });
    try {
      const { capabilities } = await this.initialize(acp);
      const system = systemPrompt(capabilities, instructions, this.preset);
      const session = await this.openSession(acp, capabilities, cwd, turn, system, stored);
      if (!session.resumed) progress.newSession();
      turn.onSessionId?.(progress.sessionId(this.label, session.id));
      if (this.cfg.model) await this.choose(acp, session, 'model', this.cfg.model);
      const mode = this.cfg.mode ?? this.preset?.mode;
      if (mode) await this.choose(acp, session, 'mode', mode);

      const text = withFiles(turn, 'open them from these paths');
      // Without a way into the system prompt, the instructions open the session's first message.
      const prompt = system || session.resumed ? text : `${instructions}\n\n[bridge] The first message:\n\n${text}`;
      progress.start(() => void proc.terminate());
      const answer = acp.request('session/prompt', { sessionId: session.id, prompt: [{ type: 'text', text: prompt }] });
      proc.farewell = async () => {
        cancelled.resolve(undefined);
        acp.notify('session/cancel', { sessionId: session.id });
        await Promise.race([answer.catch(() => {}), delay(CANCEL_MS, undefined, { ref: false })]);
      };
      // Ended for its budget, the agent may be gone before it answers.
      const { stopReason } = await answer.catch((err) => {
        if (progress.stoppedOverBudget) return { stopReason: 'cancelled' };
        throw err;
      });
      if (turn.signal?.aborted) throw abortError(turn.signal);
      return { ...progress.reply(this.name, stopReason), agentSessionId: progress.sessionId(this.label, session.id) };
    } catch (err) {
      if (turn.signal?.aborted) throw abortError(turn.signal);
      if (err instanceof AcpError) {
        throw new Error(err.code === AUTH_REQUIRED ? `${this.label} is not signed in on the bridge's machine (${err.message})` : `${this.label}: ${err.message}`);
      }
      throw err;
    } finally {
      await acp.end();
    }
  }

  private connect(cwd: string, signal: AbortSignal | undefined, handlers: ConstructorParameters<typeof AcpConnection>[2]) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [k, v] of Object.entries(this.cfg.env)) env[k] = this.secrets(v);
    const proc = this.start(this.command, [...(this.preset?.args ?? []), ...this.cfg.args], cwd, signal, env);
    return { proc, acp: new AcpConnection(proc, this.label, handlers) };
  }

  private async initialize(acp: AcpConnection, timeoutMs = SETUP_MS): Promise<{ capabilities: any; info: any }> {
    const init = await acp.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        // The agent works on the files and in the shell itself.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'bridge', version: VERSION },
      },
      timeoutMs,
    );
    if (init?.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`${this.label} speaks ACP version ${init?.protocolVersion}, the bridge speaks version ${PROTOCOL_VERSION}`);
    }
    const capabilities = init.agentCapabilities ?? {};
    if (!capabilities.mcpCapabilities?.http) {
      throw new Error(`${this.label} can't use the bridge's tools: it doesn't take MCP servers over HTTP (mcpCapabilities.http)`);
    }
    return { capabilities, info: init.agentInfo };
  }

  /** Resume the conversation's session, or start one; `state` is what the agent says can be chosen in it. */
  private async openSession(acp: AcpConnection, capabilities: any, cwd: string, turn: AgentTurn, system: object | undefined, stored: StoredSession | undefined): Promise<Session> {
    // Attachments live outside the working directory; let the agent read their folder.
    const dirs = [...new Set((turn.files ?? []).map((f) => dirname(f.path)))];
    const setup = {
      cwd,
      // The token goes in a header: agents may show or store a server's URL.
      mcpServers: [{ type: 'http', name: 'bridge', url: turn.mcp.endpoint, headers: [{ name: 'Authorization', value: `Bearer ${turn.mcp.token}` }] }],
      ...(dirs.length && capabilities.sessionCapabilities?.additionalDirectories ? { additionalDirectories: dirs } : {}),
      ...system,
    };
    if (stored) {
      const state = await reopen(acp, capabilities, { sessionId: stored.id, ...setup });
      if (state) return { id: stored.id, state, resumed: true };
      const why = canReopen(capabilities) ? "no longer has this conversation's session" : "can't reopen its sessions";
      turn.onNotice?.(`⚠️ ${this.name} ${why}: it starts a new one and doesn't remember what was said before.`);
    }
    const state = await acp.request('session/new', setup, SETUP_MS);
    return { id: state.sessionId, state, resumed: false };
  }

  /** Choose the session's mode or model, by the agent's own name for it. */
  private async choose(acp: AcpConnection, session: Session, what: 'mode' | 'model', value: string) {
    const { state, id: sessionId } = session;
    const option = state.configOptions?.find((o: any) => o.type === 'select' && (o.category ?? o.id) === what);
    const modes = what === 'mode' ? state.modes : undefined;
    // Options may come in groups.
    const values: string[] = option
      ? option.options.flatMap((o: any) => o.options ?? o).map((o: any) => o.value)
      : (modes?.availableModes ?? []).map((m: any) => m.id);
    if (!values.includes(value)) {
      throw new Error(values.length ? `${this.label} has no ${what} "${value}" (it has ${values.join(', ')})` : `${this.label} doesn't let the bridge choose its ${what}`);
    }
    if (value === (option ? option.currentValue : modes.currentModeId)) return;
    if (!option) return void (await acp.request('session/set_mode', { sessionId, modeId: value }, SETUP_MS));
    const next = await acp.request('session/set_config_option', { sessionId, configId: option.id, value }, SETUP_MS);
    // One choice can change what else there is to choose.
    if (next?.configOptions) state.configOptions = next.configOptions;
  }

  /** The agent asks before a tool call: the bridge's own tools may run, anything else is up to the owners. */
  private async permit(turn: AgentTurn, progress: TurnProgress, { toolCall, options }: any, cancelled: Promise<undefined>) {
    const call = progress.call(toolCall);
    const pick = (kind: string) => options.filter((o: any) => o.kind === kind);
    // Only ever a one-time yes: "always" would outlive the turn, and several are a question, not a permission.
    const once = pick('allow_once');
    const allow = once.length === 1 ? once[0] : undefined;
    let allowed: boolean | undefined = false;
    if (!allow) turn.onNotice?.(`⚠️ ${this.name} asked something the bridge can't pass on (${call.title ?? 'no title'}), so the answer was no.`);
    else if (turn.mcp.offers(bridgeTool(call) ?? '')) allowed = true;
    else if (this.cfg.permissions === 'ask') allowed = await Promise.race([turn.approve(describeAction(call)), cancelled]);
    if (allowed === false) progress.refused(call);
    const chosen = allowed ? allow : [...pick('reject_once'), ...pick('reject_always')][0];
    return { outcome: allowed === undefined || turn.signal?.aborted || !chosen ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: chosen.optionId } };
  }
}

interface Session {
  id: string;
  /** The answer that opened it: `modes`, `configOptions`. */
  state: any;
  resumed: boolean;
}

/** What is known of a tool call: updates only carry what changed. */
interface ToolCall {
  title?: string;
  /** The tool's programmatic name. */
  name?: string;
  kind?: string;
  status?: string;
  rawInput?: any;
  content?: any[];
  locations?: { path: string }[];
}

function canReopen(capabilities: any): boolean {
  return Boolean(capabilities.sessionCapabilities?.resume || capabilities.loadSession);
}

/** Reopen a session; undefined when the agent no longer has it or can't. */
async function reopen(acp: AcpConnection, capabilities: any, params: object): Promise<any> {
  // `resume` doesn't replay the conversation; `load` does, which nobody reads here.
  const methods = [...(capabilities.sessionCapabilities?.resume ? ['session/resume'] : []), ...(capabilities.loadSession ? ['session/load'] : [])];
  let error: unknown;
  for (const method of methods) {
    try {
      return (await acp.request(method, params, SETUP_MS)) ?? {};
    } catch (err) {
      if (!(err instanceof AcpError)) throw err;
      error = err;
    }
  }
  // Agents differ in the code for an unknown session (opencode: -32602, "session not found").
  if (error instanceof AcpError && error.code !== NOT_FOUND && !/not found/i.test(error.message)) throw error;
  return undefined;
}

/** The session parameters that add the bridge's instructions to the system prompt; undefined if the agent has no way. */
function systemPrompt(capabilities: any, instructions: string, preset: AcpPreset | undefined): object | undefined {
  if (capabilities.sessionCapabilities?.systemPrompt) return { systemPrompt: { mode: 'append', content: [{ type: 'text', text: instructions }] } };
  const meta = preset?.systemPromptMeta?.(capabilities, instructions);
  return meta && { _meta: meta };
}

function parseSession(stored: string | undefined, agent: string): StoredSession | undefined {
  if (!stored) return undefined;
  try {
    const s = JSON.parse(stored) as StoredSession;
    return s.agent === agent && typeof s.id === 'string' ? s : undefined;
  } catch {
    return undefined; // a session of another type of agent
  }
}

/** Reads what the agent reports while it works: the reply, its steps, the session's cost. */
class TurnProgress {
  private readonly turn: AgentTurn;
  private readonly calls = new Map<string, ToolCall>();
  private readonly announced = new Set<string>();
  private text = '';
  /** A step came after `text`: what the agent says next is a new message. */
  private stepped = false;
  /** The step that was refused, until the agent says something after it. */
  private refusedStep?: string;
  /** Cost of the session before this turn and now. */
  private costBefore: number;
  private cost?: number;
  /** Ends the turn; set once the prompt goes out. */
  private stop?: () => void;
  stoppedOverBudget = false;

  constructor(turn: AgentTurn, costBefore = 0) {
    this.turn = turn;
    this.costBefore = costBefore;
  }

  /** The turn runs in a fresh session, which has cost nothing yet. */
  newSession() {
    this.costBefore = 0;
  }

  /** The prompt goes out: updates before it replay the session's past. `stop` ends the turn when it is over budget. */
  start(stop: () => void) {
    this.stop = stop;
  }

  update(u: any) {
    if (!this.stop) return;
    switch (u?.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type !== 'text') return;
        // Like Claude Code and Codex, the reply is the agent's last message, not what it said between steps.
        if (this.stepped) this.text = '';
        this.stepped = false;
        this.refusedStep = undefined;
        this.text += u.content.text;
        return;
      case 'tool_call':
      case 'tool_call_update': {
        this.stepped = true;
        const call = this.call(u);
        if (this.announced.has(u.toolCallId) || (call.status ?? 'pending') === 'pending') return;
        this.announced.add(u.toolCallId);
        this.turn.onProgress?.(describeStep(call));
        return;
      }
      case 'usage_update':
        if (typeof u.cost?.amount !== 'number' || u.cost.currency !== 'USD') return;
        this.cost = u.cost.amount;
        if (this.turn.budgetUsd !== undefined && this.spent()! >= this.turn.budgetUsd && !this.stoppedOverBudget) {
          this.stoppedOverBudget = true;
          this.stop();
        }
    }
  }

  /** Everything known of a tool call, with what `u` adds. */
  call(u: any): ToolCall {
    const known = this.calls.get(u.toolCallId) ?? {};
    for (const key of ['title', 'name', 'kind', 'status', 'rawInput', 'content', 'locations'] as const) if (u[key] != null) known[key] = u[key];
    this.calls.set(u.toolCallId, known);
    return known;
  }

  /** The agent was told no. Some (agy) end the turn right there, without a word and as if it had simply ended. */
  refused(call: ToolCall) {
    this.refusedStep = describeStep(call);
  }

  reply(agent: string, stopReason: string): AgentReply {
    const costUsd = this.spent();
    // The last update can arrive with the answer: a turn that finished anyway keeps its reply.
    if (this.stoppedOverBudget && stopReason === 'cancelled') return { text: overBudget(this.turn), costUsd };
    const why = STOPPED[stopReason] ?? (stopReason === 'end_turn' ? undefined : stopReason);
    const note =
      this.refusedStep && ['end_turn', 'cancelled'].includes(stopReason)
        ? `🚫 ${agent} stopped there: "${this.refusedStep}" was not allowed.`
        : why && `⚠️ ${agent} stopped early: ${why}.`;
    return { text: [this.text.trim(), note].filter(Boolean).join('\n\n'), costUsd };
  }

  /** The session as the bridge stores it, for the conversation's next turn. */
  sessionId(agent: string, id: string): string {
    const costUsd = this.cost ?? (this.costBefore || undefined);
    return JSON.stringify({ agent, id, costUsd } satisfies StoredSession);
  }

  private spent(): number | undefined {
    return this.cost === undefined ? undefined : Math.max(0, this.cost - this.costBefore);
  }
}

/** ACP's stop reasons for a turn that didn't simply end, in words. */
const STOPPED: Record<string, string> = {
  max_tokens: 'it reached the token limit',
  max_turn_requests: 'it reached its limit of model requests per turn',
  refusal: 'the model declined to go on',
  cancelled: 'the turn was cancelled',
};

/**
 * The bridge tool a call is for, by the tool's programmatic name. Never by the title: that may be the model's own
 * words, and a yes here means nobody is asked.
 */
function bridgeTool({ name, rawInput }: ToolCall): string | undefined {
  // Claude Code and its kin, then agy.
  for (const prefix of ['mcp__bridge__', 'mcp_bridge_']) if (name?.startsWith(prefix)) return name.slice(prefix.length);
  // agy again, for tools it loads on demand (https://antigravity.google/docs/mcp).
  if (name === 'call_mcp_tool' && rawInput?.ServerName === 'bridge' && typeof rawInput.ToolName === 'string') return rawInput.ToolName;
  return undefined;
}

/** A progress line for a step: "Run git status", "Edit src/a.ts", "send_message". */
function describeStep(call: ToolCall): string {
  const verb = { execute: 'Run', edit: 'Edit', read: 'Read', delete: 'Delete', move: 'Move', search: 'Search', fetch: 'Fetch' }[call.kind ?? ''];
  if (!verb) return shortStep(bridgeTool(call) ?? call.title ?? 'Use a tool', undefined);
  return shortStep(verb, call.kind === 'execute' ? call.title : (call.locations?.[0]?.path ?? call.title));
}

/** What the agent wants to do, for the person who decides: its title for it, and exactly what it would run or write. */
function describeAction(call: ToolCall): AgentAction {
  const action =
    { execute: 'run a command', edit: 'edit files', delete: 'delete files', move: 'move files', read: 'read files', search: 'search', fetch: 'fetch from the network' }[
      call.kind ?? ''
    ] ?? 'use a tool';
  const exact = call.rawInput ?? call.content ?? call.locations;
  return { action, detail: [call.title ?? call.name, exact && JSON.stringify(exact, null, 2)].filter(Boolean).join('\n') };
}
