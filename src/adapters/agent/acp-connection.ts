import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentProcess } from './agent-process.ts';

/** After its last answer, how long the agent gets to exit on its own before it is ended. */
const EXIT_MS = 3000;

/** An error the agent answered a request with. */
export class AcpError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = 'AcpError';
    this.code = code;
  }
}

interface Handlers {
  /** The agent asks something; what this returns is the answer. Undefined: the method isn't supported. */
  request(method: string, params: any): Promise<object> | undefined;
  /** The agent tells something. */
  notification(method: string, params: any): void;
}

/** JSON-RPC 2.0 with an agent process, one message per line in both directions (ACP's stdio transport). */
export class AcpConnection {
  private readonly proc: AgentProcess;
  private readonly label: string;
  private readonly pending = new Map<number, { resolve: (result: any) => void; reject: (err: Error) => void }>();
  private nextId = 0;
  private closed = false;

  constructor(proc: AgentProcess, label: string, handlers: Handlers) {
    this.proc = proc;
    this.label = label;
    createInterface({ input: proc.child.stdout }).on('line', (line) => {
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return; // a stray log line
      }
      if (typeof msg !== 'object' || msg === null) return;
      if (typeof msg.method !== 'string') this.settle(msg);
      else if (msg.id === undefined) handlers.notification(msg.method, msg.params ?? {});
      else void this.answer(msg.id, msg.method, () => handlers.request(msg.method, msg.params ?? {}));
    });
    void proc.closed.then(() => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(proc.failure(label));
      this.pending.clear();
    });
  }

  /** Ask the agent; rejects with its error, when the process ends, or after `timeoutMs` without an answer. */
  async request(method: string, params: object, timeoutMs?: number): Promise<any> {
    if (this.closed) throw this.proc.failure(this.label);
    const id = this.nextId++;
    const answer = Promise.withResolvers<any>();
    this.pending.set(id, answer);
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => answer.reject(new Error(`${this.label} did not answer "${method}" within ${timeoutMs / 1e3}s`)), timeoutMs);
    this.write({ id, method, params });
    try {
      return await answer.promise;
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  notify(method: string, params: object) {
    this.write({ method, params });
  }

  /** The conversation is over: closing its input asks the agent to exit; one that doesn't is ended. */
  async end() {
    this.proc.child.stdin.end();
    const exited = await Promise.race([this.proc.closed.then(() => true), delay(EXIT_MS, false, { ref: false })]);
    if (!exited) await this.proc.terminate();
  }

  private settle(msg: any) {
    const p = this.pending.get(msg.id);
    if (!p) return;
    if (!msg.error) return p.resolve(msg.result);
    // `data` often has the actual reason ("Internal error" alone says nothing).
    const { code, message, data } = msg.error;
    const detail = typeof data === 'string' ? data : (data?.details ?? data?.message);
    p.reject(new AcpError(Number(code), [message, detail].filter((s) => typeof s === 'string' && s).join(': ') || 'unknown error'));
  }

  private async answer(id: number | string, method: string, handle: () => Promise<object> | undefined) {
    try {
      const result = await handle();
      this.write(result ? { id, result } : { id, error: { code: -32601, message: `${method} is not supported` } });
    } catch (err) {
      this.write({ id, error: { code: -32603, message: (err as Error).message } });
    }
  }

  private write(msg: object) {
    const { stdin } = this.proc.child;
    if (stdin.writable) stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  }
}
