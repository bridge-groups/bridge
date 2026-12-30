import { AcpAgent } from './acp.ts';
import { ClaudeCodeAgent } from './claude-code.ts';
import { CodexAgent } from './codex.ts';
import { remoteAgents, type AgentFactory } from './index.ts';
import { StdioAgent } from './stdio.ts';

/** Every agent type, including those that run code on this machine: claude-code, codex and acp (with git worktrees), stdio. */
export const localAgents: AgentFactory = (name, cfg, ctx) => {
  if (cfg.type === 'claude-code') return new ClaudeCodeAgent(name, cfg, ctx.secrets, ctx.tempDir);
  if (cfg.type === 'codex') return new CodexAgent(name, cfg, ctx.secrets);
  if (cfg.type === 'acp') return new AcpAgent(name, cfg, ctx.secrets);
  if (cfg.type === 'stdio') return new StdioAgent(name, cfg, ctx.secrets);
  return remoteAgents(name, cfg, ctx);
};
