import { createInterface } from 'node:readline';
import type { AgentReply, AgentTurn } from './types.ts';
import { abortError } from './agent-process.ts';
import { CodingAgent, type CodingAgentConfig } from './coding-agent.ts';
import type { SecretResolver } from '../../core/secrets.ts';

/** One run of the CLI: its arguments, what goes to its stdin, and what to remove afterwards. */
export interface CliInvocation {
  args: string[];
  stdin: string;
  /** The process's environment (default: the bridge's). */
  env?: NodeJS.ProcessEnv;
  cleanup?: () => void;
}

/** Reads one turn's output, one JSON event per line, and says how the turn ended. */
export interface CliOutput {
  /** One parsed line of output. Report the agent's session id as soon as it is known with `sessionId`. */
  event(ev: any, sessionId: (id: string) => void): void;
  /** The reply, once the CLI has given one. */
  result(): AgentReply | undefined;
  /** Why the turn failed when the CLI exits without a reply, beyond what it wrote to stderr. */
  failure?(): string | undefined;
}

/** A coding agent run as a one-shot CLI per turn (Claude Code, Codex): the prompt on stdin, one JSON event per line on stdout. */
export abstract class CliAgent extends CodingAgent {
  /** The executable. */
  private readonly command: string;

  /** How to run one turn in `cwd`, resuming the CLI's session `resume` when given. */
  protected abstract invocation(cwd: string, turn: AgentTurn, instructions: string, resume: string | undefined): CliInvocation;
  /** A reader for one turn's output. */
  protected abstract output(turn: AgentTurn): CliOutput;

  constructor(name: string, cfg: CodingAgentConfig & { command: string }, secrets: SecretResolver) {
    super(name, cfg, secrets);
    this.command = cfg.command;
  }

  protected async runTurn(cwd: string, turn: AgentTurn, instructions: string, resume: string | undefined): Promise<AgentReply> {
    const inv = this.invocation(cwd, turn, instructions, resume);
    try {
      const output = this.output(turn);
      const proc = this.start(this.command, inv.args, cwd, turn.signal, inv.env);
      createInterface({ input: proc.child.stdout }).on('line', (line) => {
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        output.event(ev, (id) => turn.onSessionId?.(id));
      });
      proc.child.stdin.end(inv.stdin);
      await proc.closed;
      if (turn.signal?.aborted) throw abortError(turn.signal);
      const result = output.result();
      if (result) return result;
      throw proc.failure(this.label, output.failure?.());
    } finally {
      inv.cleanup?.();
    }
  }
}
