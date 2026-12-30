import { fileURLToPath } from 'node:url';

import { SCHEMA_FILE } from './config/json-schema.ts';

/** The bundled example agent; resolves from src/ and from the compiled out/ alike. */
const ECHO_AGENT = fileURLToPath(new URL('../src/examples/echo-agent.mjs', import.meta.url));

export const TEMPLATE = `# yaml-language-server: $schema=${SCHEMA_FILE}
# bridge config. Edit it, or ask an agent on this machine to in a chat with the bot: it shows you the edit to approve.
# "bridge check" lists problems and what an edit changes.
# A running bridge applies edits on save; edits that widen access wait for an owner to confirm them.
version: 1

# Who is who across IMs. Routes and approvals refer to these ids.
people:
  me:
    trust: owner
    # slack: U0123456789      # your Slack member id
    # feishu: ou_xxx          # your Feishu / Lark open_id (\`bridge up\` prints unknown ones)
    # telegram: "123456789"   # your Telegram user id
    # discord: "123456789012345678"   # your Discord user id (Developer Mode → Copy User ID)

# IM connections (outbound only; no public URL needed). Store tokens with:
#   bridge secret set slack_app_token
im: {}
  # slack:
  #   app_token: secret:slack_app_token   # xapp-… (Socket Mode)
  #   bot_token: secret:slack_bot_token   # xoxb-…
  # feishu:                  # see: bridge feishu setup
  #   app_id: cli_xxx
  #   app_secret: secret:feishu_app_secret
  #   domain: feishu          # or lark (larksuite.com)
  # telegram:
  #   bot_token: env:TELEGRAM_BOT_TOKEN
  # discord:                 # see: bridge discord setup
  #   bot_token: secret:discord_bot_token

agents:
  echo:
    type: stdio
    command: node
    args: [${JSON.stringify(ECHO_AGENT)}]
    description: replies with what you sent
  # claude-code:
  #   type: claude-code
  #   cwd: ~/code/my-app
  #   permission_mode: acceptEdits
  # codex:
  #   type: codex
  #   cwd: ~/code/my-app
  #   sandbox: workspace-write
  # agy:                     # Google Antigravity CLI, over ACP; other agents: preset: opencode, or command + args
  #   type: acp
  #   preset: agy
  #   cwd: ~/code/my-app
  #   mode: accept-edits
  # data-agent:
  #   type: webhook
  #   url: http://localhost:8080/agent
  # researcher:              # a remote A2A agent: its agent card is read from this URL
  #   type: a2a
  #   url: https://agents.example.com/researcher
  #   headers:
  #     Authorization: "Bearer \${secret:researcher_token}"

# External tools (MCP servers) the bridge connects to with its own credentials.
tools: {}
  # github:                   # GitHub's hosted MCP server (remote, over HTTP)
  #   url: https://api.githubcopilot.com/mcp/
  #   headers:
  #     Authorization: "Bearer \${secret:github_token}"
  #     X-MCP-Toolsets: repos,pull_requests,issues
  # files:                    # or a local MCP server started as a child process (stdio)
  #   command: npx
  #   args: ["-y", "@modelcontextprotocol/server-filesystem", "~/notes"]

# First match wins; anything unmatched is ignored.
routes:
  - from: local:*            # bridge chat
    when: { sender: [me] }
    to: echo
  # - from: slack:#dev
  #   when: { mention: claude-code, sender: [me] }
  #   to: claude-code
  # - from: claude-code       # what claude-code may reach
  #   to: [github.*, data-agent]

policies: []
  # - match: { tool: ["github.push*", "*.delete*"] }
  #   approve_by: [initiator]
  #   timeout: 10m
  # - match: { agent: "*" }
  #   max_hops: 4
  #   budget_usd: 2

# Assertions about the routes above, checked on every load: a file whose tests fail is not applied.
tests:
  - { from: local:dm, sender: me, expect: echo }
  - { from: local:dm, sender: stranger, expect: none }
  # - { from: slack:#random, sender: me, mention: true, expect: none }
  # - { agent: claude-code, calls: github.create_issue, expect: allow }

defaults:
  dm_idle_reset: 2h
  offline_queue_ttl: 24h
  progress: collapsed
`;
