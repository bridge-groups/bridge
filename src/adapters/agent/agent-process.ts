import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { terminateTree } from './process-tree.ts';

/** An agent's process for one turn, in a process group of its own: ending it also ends the commands it started. */
export class AgentProcess {
  readonly child: ChildProcessWithoutNullStreams;
  /** Settles once the process has ended and all its output is read, or it could not start. Never rejects. */
  readonly closed: Promise<void>;
  /** Tells the agent it is about to be ended, before it gets SIGTERM; must settle soon. */
  farewell?: () => Promise<void>;
  private stderr = '';
  private spawnError?: Error;
  private stdinError?: Error;
  private ending?: Promise<void>;

  constructor(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
    this.child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    this.closed = new Promise((resolve) => {
      this.child.on('error', (err) => {
        // Node reports a missing working directory as a missing executable.
        this.spawnError = existsSync(cwd) ? err : new Error(`the working directory ${cwd} doesn't exist`);
        // A process that never started emits no 'close'.
        if (this.child.pid === undefined) resolve();
      });
      this.child.on('close', () => resolve());
    });
    this.child.stderr.on('data', (d) => (this.stderr = (this.stderr + d).slice(-4000)));
    // EPIPE when the agent exits without reading its input: `failure` reports it.
    this.child.stdin.on('error', (err) => (this.stdinError = err));
  }

  /** Why the process ended without an answer: `why` if its output said so, else what it wrote to stderr. */
  failure(label: string, why?: string): Error {
    if (this.spawnError) return this.spawnError;
    const reason = why ?? this.stderr.trim();
    const detail = reason ? `: ${reason}` : this.stdinError ? ` before reading its prompt (${this.stdinError.message})` : '';
    return new Error(`${label} exited${detail}`);
  }

  /** SIGTERM the agent and the commands it runs, SIGKILL what is left after the grace period; resolves once closed. */
  terminate(): Promise<void> {
    this.ending ??= (async () => {
      await this.farewell?.();
      if (this.child.pid !== undefined) await terminateTree(this.child.pid, this.closed);
    })();
    return this.ending;
  }
}

export function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('aborted');
}
