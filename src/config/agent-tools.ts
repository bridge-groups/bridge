import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { AppTool, AppToolTurn } from '../core/bridge.ts';
import { describeChanges, type ConfigChange } from './changes.ts';
import type { ConfigGate } from './gate.ts';
import { configJsonSchema } from './json-schema.ts';
import { runsHere, type BridgeConfig } from './schema.ts';

/** How to write bridge.yaml, shipped in doc/; resolves from src/ and out/. */
const GUIDE_FILE = fileURLToPath(new URL('../../doc/config.md', import.meta.url));

/** How long an edit waits for an owner. The agent's turn waits with it. */
const APPROVE_MS = 30 * 60e3;

const ReadArgs = z.object({ part: z.enum(['file', 'guide', 'schema']).default('file') });
const EditArgs = z.object({
  edits: z.array(z.object({ old_text: z.string().min(1), new_text: z.string() })).min(1),
});

const inputSchema = (args: z.ZodType) => z.toJSONSchema(args, { io: 'input' }) as Tool['inputSchema'];

/**
 * The tools an agent changes bridge.yaml with when an owner asks for it in a chat. Only a message straight from an
 * owner to an agent on this machine gets them: not a delegated turn, not anyone else's. The bridge writes the file,
 * so they work whatever the agent itself may touch, and nothing is written before an owner has seen the edit and
 * approved it in the conversation.
 */
export function configTools(gate: ConfigGate, running: () => BridgeConfig): AppTool[] {
  const offered = ({ agent, initiator, trust }: AppToolTurn) => {
    // Trust is as of the message; the running config may have changed since.
    const { agents, people } = running();
    const isOwner = trust === 'owner' && Object.hasOwn(people, initiator) && people[initiator]!.trust === 'owner';
    return isOwner && Object.hasOwn(agents, agent) && runsHere(agents[agent]!);
  };
  return [
    {
      tool: {
        name: 'read_config',
        description:
          'Read bridge.yaml, the config of the bridge this conversation runs through: people, IM connections, agents, ' +
          'tool servers, routes, approvals, limits. part "file" (default) is the file and whether it is in effect; ' +
          '"guide" says how to write it: read it before your first edit; "schema" lists every key.',
        inputSchema: inputSchema(ReadArgs),
        annotations: { readOnlyHint: true },
      },
      offered,
      async call(args) {
        const { part } = ReadArgs.parse(args);
        if (part === 'guide') return { text: readFileSync(GUIDE_FILE, 'utf8') };
        if (part === 'schema') return { text: configJsonSchema() };
        const text = gate.text();
        return { text: `${standing(gate, text)}\n\n${text}` };
      },
    },
    {
      tool: {
        name: 'edit_config',
        description:
          'Change bridge.yaml, the config of the bridge this conversation runs through, when the person asks for it. Each ' +
          'edit replaces old_text, which must occur exactly once in the file, by new_text; they apply in order, all or ' +
          'none. The bridge checks the result and shows the edit to an owner in the conversation to approve, so don\'t ask ' +
          'for a confirmation yourself. Never write a credential: refer to it as secret:<name> and tell the person to ' +
          'run "bridge secret set <name>" on the machine the bridge runs on.',
        inputSchema: inputSchema(EditArgs),
      },
      offered,
      async call(args, turn) {
        const base = gate.text();
        const { text, hunks } = applyEdits(base, EditArgs.parse(args).edits);
        if (text === base) return { text: 'these edits change nothing', isError: true };
        const result = gate.review(text);
        if (result.status === 'invalid') {
          return { text: `nothing was changed: bridge.yaml would be invalid:\n${result.issues.map((i) => `- ${i}`).join('\n')}`, isError: true };
        }
        const approval = await turn.approval({
          header: 'change `bridge.yaml`',
          detail: [summary(result.changes), ...hunks].join('\n\n'),
          approvers: Object.entries(running().people).filter(([, p]) => p.trust === 'owner').map(([id]) => id),
          timeoutMs: APPROVE_MS,
        });
        if (approval.refusal) return { ...approval.refusal, text: `nothing was changed: ${approval.refusal.text}` };
        const changes = gate.replace(base, text, approval.by);
        return { text: [`Approved by ${approval.by} and applied.`, summary(changes), ...afterwards(changes)].join('\n') };
      },
    },
  ];
}

/** Whether the file is what the bridge runs with, in a sentence or a list. */
function standing(gate: ConfigGate, text: string): string {
  const r = gate.review(text);
  if (r.status === 'invalid') return `bridge.yaml is invalid, so the bridge keeps running with the config applied last:\n${r.issues.map((i) => `- ${i}`).join('\n')}`;
  if (!r.changes.length) return 'bridge.yaml, in effect:';
  return `bridge.yaml, with changes that are not in effect yet:\n${describeChanges(r.changes).join('\n')}`;
}

function summary(changes: ConfigChange[]): string {
  if (!changes.length) return 'No setting changes, only comments or layout.';
  return `${describeChanges(changes).join('\n')}\n("+" widens access, "-" narrows it, "~" neither)`;
}

/** What still has to happen for the change to work. */
function afterwards(changes: ConfigChange[]): string[] {
  const sections = ['im', 'server'].filter((s) => changes.some((c) => c.section === s));
  if (!sections.length) return [];
  return [`${sections.join(' and ')}: read only at start, so ask the person to restart the bridge (bridge service restart).`];
}

/** The text after `edits`, and each one as the whole lines it takes out (<) and puts in (>). */
function applyEdits(base: string, edits: { old_text: string; new_text: string }[]): { text: string; hunks: string[] } {
  let text = base;
  const hunks: string[] = [];
  for (const [i, { old_text, new_text }] of edits.entries()) {
    const at = text.indexOf(old_text);
    const problem = at < 0 ? 'is not in bridge.yaml: read it again' : text.indexOf(old_text, at + 1) >= 0 ? 'occurs more than once: include more of the text around it' : undefined;
    if (problem) throw new Error(`nothing was changed: old_text of edit ${i + 1} ${problem}`);
    const next = text.slice(0, at) + new_text + text.slice(at + old_text.length);
    if (next !== text) hunks.push(hunk(text, next));
    text = next;
  }
  return { text, hunks };
}

/** Where two texts differ, from the first differing line to the last. */
function hunk(before: string, after: string): string {
  const a = before.split('\n');
  const b = after.split('\n');
  let line = 1;
  while (a.length && b.length && a[0] === b[0]) {
    a.shift();
    b.shift();
    line++;
  }
  while (a.length && b.length && a.at(-1) === b.at(-1)) {
    a.pop();
    b.pop();
  }
  return [`line ${line}:`, ...a.map((l) => `< ${l}`), ...b.map((l) => `> ${l}`)].join('\n');
}
