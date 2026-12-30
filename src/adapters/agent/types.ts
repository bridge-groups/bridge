import type { Envelope } from '../../core/envelope.ts';

export interface AgentTurn {
  envelope: Envelope;
  /** Prompt text for this turn. */
  text: string;
  /** The agent's own session id from the previous turn in this bridge session, if any. */
  agentSessionId?: string;
  /** Files that came with this message, downloaded to local paths. */
  files?: { name: string; path: string; mime?: string }[];
  /** USD left in this conversation's budget; agents should stop before spending more. */
  budgetUsd?: number;
  /**
   * Session-scoped MCP endpoint the agent can call back into (send_message, ask_human, delegate, tools): `url`
   * carries the token in its path; `endpoint` is the same server for clients that send the token as
   * `Authorization: Bearer <token>` instead, which keeps it out of a command line. `callTimeoutMs` is how long one
   * call may wait for its result (an answer from a person, an approval, a delegated turn): agents whose MCP client
   * gives up sooner by default are told to allow this much. `offers` says whether the agent was told of a bridge tool
   * of that name: the bridge's own policies decide about those, so the agent needn't ask for permission to use them.
   */
  mcp: { url: string; endpoint: string; token: string; callTimeoutMs: number; offers: (tool: string) => boolean };
  /**
   * Ask in the conversation whether the agent may do something its own settings leave to a person. Resolves false when
   * it is denied, nobody answers in time, nobody may decide, or the turn ends first.
   */
  approve: (action: AgentAction) => Promise<boolean>;
  /** Short progress lines ("Reading src/…"). */
  onProgress?: (line: string) => void;
  /** The agent's session id, as soon as it is known (lets a crashed turn be resumed). */
  onSessionId?: (id: string) => void;
  /** A one-off note for the conversation (e.g. "working on branch X"). */
  onNotice?: (text: string) => void;
  /**
   * The bridge restarted during this turn and runs it again; `text` asks the agent to finish the original
   * request. An agent whose work goes on elsewhere may rejoin that work instead.
   */
  resume?: boolean;
  /** Ends the turn; its reason is a ShuttingDown when the bridge is stopping and the turn resumes on the next start. */
  signal?: AbortSignal;
}

/** Something an agent asks permission for. */
export interface AgentAction {
  /** What it wants to do, continuing "claude wants to …": "run a command". */
  action: string;
  /** Exactly what, for the person deciding: the command, the edit. */
  detail: string;
}

/** Why a turn ended when the bridge shuts down: it resumes on the next start, so work running elsewhere can go on. */
export class ShuttingDown extends Error {
  constructor() {
    super('the bridge is shutting down');
    this.name = 'ShuttingDown';
  }
}

export interface AgentReply {
  text: string;
  agentSessionId?: string;
  costUsd?: number;
}

/**
 * Where an agent's work lives between turns (a git branch), for the in-thread status/merge/discard commands.
 * Every method runs git (possibly over the network for PRs), so all of them are async.
 */
export interface Workspace {
  /**
   * The branch's status for people (name, unmerged commits, diffstat, uncommitted files), or undefined when
   * this conversation has no branch yet.
   */
  status(sessionKey: string): Promise<string | undefined>;
  /** What merging would do, or why it can't happen now. */
  previewMerge(sessionKey: string): Promise<{ ok: true; summary: string } | { ok: false; reason: string }>;
  merge(sessionKey: string): Promise<string>;
  /**
   * What discarding would throw away: '' when there is nothing to lose, undefined when there is no
   * branch. Anything else (including "can't tell") must be confirmed before discarding.
   */
  previewDiscard(sessionKey: string): Promise<string | undefined>;
  discard(sessionKey: string): Promise<string>;
  /**
   * Remove worktrees whose conversation is idle and that are known to hold nothing unmerged.
   * `isIdle(slug)` decides (slug = sessionSlug(key)). A worktree that fails is listed in `errors`
   * and doesn't stop the others.
   */
  prune(isIdle: (slug: string) => boolean): Promise<{ removed: string[]; errors: string[] }>;
  /** Push the branch and open a pull request; absent when no git token is configured. */
  previewPr?(sessionKey: string): Promise<{ ok: true; summary: string } | { ok: false; reason: string }>;
  pr?(sessionKey: string): Promise<string>;
}

export interface AgentAdapter {
  readonly name: string;
  /**
   * How long the agent's MCP client waits for one tool call, when it can't be told to wait as long as the bridge may
   * take: calls that need longer are answered with "not finished yet" and collected with the `wait` tool.
   */
  readonly toolTimeoutMs?: number;
  run(turn: AgentTurn): Promise<AgentReply>;
  stop?(): Promise<void>;
  /** Present when the agent keeps its work on a per-conversation branch. */
  readonly workspace?: Workspace;
}
