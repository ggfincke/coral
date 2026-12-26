# Coral documentation

Guides for people running Coral: a local-first CLI/TUI coding agent that talks to your Ollama host.

Coral is pre-1.0. Interfaces, session files, and configuration can still change between minor releases.

## Start here

1. [Getting started](getting-started.md) — install, first session, default model and host.
2. [CLI reference](cli.md) — interactive flags, `coral exec`, `models`, `calibrate`, `skills`, `acp`, and `jobs`.
3. [TUI](tui.md) — slash commands, keys, pickers, approvals, `@` mentions.

## Configure and stay safe

4. [Configuration](configuration.md) — `.coral.json`, env vars, `CORAL_HOME`, precedence.
5. [Permissions](permissions.md) — ask vs yolo, per-tool policy, workspace paths.
6. [MCP](mcp.md) — local stdio servers, trust, `yoloTools`.

## What the agent can do

7. [Tools](tools.md) — every built-in tool, params, and policy highlights.
8. [Skills](skills.md) — personal/project instruction packs and slash invocation.
9. [Sessions](sessions.md) — save, resume, list, what is stored.
10. [Context, compaction, and undo](context.md) — window sizing, `/compact`, `/undo`.

## How it is put together

11. [Architecture](architecture.md) — layers, turn loop, ownership, compaction modes, constructor seams, and non-goals. This is the systems document, not a how-to.
12. [Troubleshooting](troubleshooting.md) — Ollama, context, MCP, sessions, common failures.

[ACP setup and recovery](acp.md) covers connecting app clients and native session ownership. [Durable coding tasks](jobs.md) covers `coral jobs` and `/jobs`: approval, background execution, recovery, and where task data lives.

## Reading order

- **Use Coral today:** getting started → TUI → permissions.
- **Wire MCP or lock down a project:** configuration → permissions → MCP.
- **Understand a session or a stuck turn:** architecture → context → troubleshooting.
