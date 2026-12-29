---
name: config
description: Change a bridge.yaml (people, IM connections, agents, tool servers, routes, policies, tests) for the user. Use when the user asks to connect a channel or person to an agent, add an agent or MCP tool server, grant or restrict tools, add approvals or budgets, or otherwise change how bridge routes messages.
---

# Change bridge.yaml

Outcome: `bridge.yaml` does what the user asked and nothing more, `bridge check` passes, the file's `tests` pin
the behaviour the user relies on, and the user knows which changes wait for their confirmation.

If you have the bridge's own tools `read_config` and `edit_config` (you were reached through a chat), use those: read
the file and its guide with the first, edit with the second. It checks the edit and asks an owner to approve it, so
only steps 2 to 5 apply, and its answer is what you report. Otherwise:

1. Read the user's `bridge.yaml` and [doc/config.md](../../../doc/config.md). The schema with every key and default
   is `doc/schema.json`; `bridge schema` prints it.
2. Make the smallest edit that does what was asked. Keep comments and ordering, and follow the routing and policy
   rules in doc/config.md (a new route goes where it wins only for the messages it is meant for).
3. Never write a credential into the file. If one is needed, tell the user to run
   `bridge secret set <name>` themselves (the value goes in on stdin) and reference it as `secret:<name>`.
4. Name people in `when.sender`, not `anyone`, unless the user asked for anyone.
5. Add or update `tests` for what the user relies on, including who must not get through
   (`expect: none`, `expect: deny`).
6. Run `bridge check` (from a checkout: `node src/cli.ts check -c <path>`; add `--json` for structured output)
   and fix every problem it lists.
7. Report the change list `bridge check` prints. Changes marked `+` widen access and wait for an owner: tell the
   user to confirm them with the buttons in their DM with the bot, on the dashboard, or with
   `bridge check --apply`. Never run `bridge check --apply` yourself: confirming is the user's decision.

If you cannot run commands, still make the edit and the tests, then ask the user to run `bridge check`.
