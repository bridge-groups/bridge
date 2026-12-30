import type { ACP_PRESETS } from '../../config/schema.ts';

/** What the bridge knows about one ACP agent; everything else it asks the agent itself. */
export interface AcpPreset {
  command: string;
  args: string[];
  /** The session mode used when the config names none, for an agent whose sessions keep the last one they were given. */
  mode?: string;
  /** How long its MCP client waits for one tool call, when that is not the usual minute. */
  toolTimeout?: string;
  /** Session `_meta` that adds to the agent's system prompt, if its capabilities offer that but not ACP's own `systemPrompt`. */
  systemPromptMeta?: (capabilities: any, instructions: string) => Record<string, unknown> | undefined;
}

/**
 * To add one, check with the agent itself: how it starts, whether `initialize` offers MCP over HTTP and a way to
 * resume sessions (`bridge doctor` shows both), how long it lets an MCP call run, and what `name` it gives the
 * bridge's tools when it asks for permission (see `bridgeTool` in acp.ts).
 */
export const PRESETS: Record<(typeof ACP_PRESETS)[number], AcpPreset> = {
  // Google Antigravity CLI. Checked with 1.5.25.
  agy: {
    command: 'agy',
    // Before 1.5.26, only a process per session offers MCP over HTTP.
    args: ['acp', '--process-per-session'],
    mode: 'default',
    // https://antigravity.google/docs/mcp: raised only per server in the user's own mcp_config.json.
    toolTimeout: '3m',
    systemPromptMeta: (capabilities, append) =>
      capabilities._meta?.antigravity?.systemPrompt?.append ? { antigravity: { systemPrompt: { append } } } : undefined,
  },
  // Checked with 2.2.1.
  opencode: { command: 'opencode', args: ['acp'] },
};
