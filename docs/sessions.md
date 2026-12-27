# Sessions

Coral saves conversations as JSON under `CORAL_HOME/sessions/` (default `~/.coral/sessions/`). Interactive turns persist after completion, and their finished tool rounds while they run. `coral exec` never writes a session.

---

## Identifiers

- 8 lowercase hex characters (`[0-9a-f]{8}`), from 4 random bytes
- Filename `{id}.json` must match `meta.id`
- A new ID that is already saved or in use is drawn again

Title is derived from the first user message (ellipsized to 80 characters), or `(empty session)`.

---

## What is stored

`SessionData`:

- **meta:** `id`, `model`, `cwd`, `createdAt`, `updatedAt`, `title`, `messageCount` (non-system messages), optional `compactionCount`, `lastCompactedAt`
- **messages:** `system` \| `user` \| `assistant` \| `tool` with `content`; optional `displayContent`, `thinking`, `tool_name`, `tool_calls`, `attachmentReport`, `gitContext` (the Git snapshot sent with that user turn), `providerState` (what a hosted provider needs back on the next request)
- **sessionCost:** optional estimated spend on hosted models, by model
- **todos:** `{ content, status }` with `pending` \| `in_progress` \| `completed`
- **undo / redo:** up to **10** live-tail turns; persisted JSON byte cap **8 MiB**; Coral says so when the newest turn alone is larger and cannot be undone after a restart. File `before`/`after` snapshots can duplicate secrets. A turn that changed the task list also keeps that change (`todoChange`). Aligned undo may omit redundant `messages` and rehydrate from history; redo always stores messages

For Google models, Coral saves thought signatures in `providerState` so reasoning carries across tool rounds. After a model switch or when older rounds are pruned, Coral rebuilds the affected history without those signatures.

Invalid files are skipped in lists. Opening one by its full ID says that it is damaged or from a newer Coral and names the file.

### Not stored in the session file

Think flag, ask/yolo, `/verify`, pinned `num_ctx`, Ollama token totals, reliability counters, MCP processes, theme, prompt-history JSONL, transcript UI scroll.

On restore, Coral keeps the **new** system prompt (current model and tools), not the saved system message. Frozen compaction prefix is reconstructed from `[Conversation handoff` markers in messages.

Successful compaction count and timestamp survive first save, TUI/ACP resume, and subsequent saves. Legacy sessions without those fields start at zero with no timestamp. Runtime failure counters and token totals remain separate; clearing the session resets compaction metrics.

---

## When Coral writes

- After every completed Agent **turn**, and during a turn in the terminal UI after each finished tool round, at most once a second. A round that finishes sooner is saved when the second is over
- After `/compact`, `/undo`, `/redo`, `/todo clear`, `/new` (save then unbind), `/resume` (save current first), `/model` (persist current)
- On `/rename`, when an automatic title arrives, on a fork (the original, then the new session), and at shutdown
- Skipped if there are zero non-system messages **and** no bound session id (`empty`)
- Skipped if nothing changed since the session was loaded or last saved, so opening and quitting leaves the file alone

Writes: unique same-dir temp, flushed to disk, then renamed, file mode `0o600`. If another process saved the session since this one loaded or saved it, the file is kept and this conversation continues under a new ID. Nothing is merged. Temps left by a killed process are removed after a day.

Discovery lists `sessions/*.json`. A legacy `sessions/index.json` is not read or written.

---

## List, resume, rename, new

| Action                  | Prefix id? | Cwd must exist? | Notes                                                                                                                                                     |
| ----------------------- | ---------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `coral --sessions`      | n/a        | n/a             | All sessions, newest `updatedAt` first, then exit. Hint: `coral --session <id>`                                                                           |
| `/sessions [n]` (`/ls`) | n/a        | n/a             | Default **10**. Hint: `/resume <id>`                                                                                                                      |
| `coral --resume`        | n/a        | **yes**         | Newest usable session; skips unavailable directories, sessions without messages, and sessions another process holds; `-C` filters workspace               |
| `coral --session <id>`  | **yes**    | **yes**         | Wins over `--resume`                                                                                                                                      |
| `/resume [id]`          | **yes**    | **yes**         | No args: searchable global picker; Tab filters the current project. Saves current first; save error cancels resume                                        |
| `/rename <title>`       | n/a        | n/a             | Needs a bound session; line breaks and control codes are removed; refused if nothing is left, or if another process changed the session since             |
| `/new`                  | n/a        | n/a             | Save first; on save error/stale **abort** (`Current session could not be saved; the new conversation was not started.`). Success: `clearHistory` + unbind |
| `/clear` (`/reset`)     | n/a        | n/a             | Clear history/todos/undo/metrics, unbind. Does not rewrite or delete the old file                                                                         |

`--model` plus `--resume` / `--session`: Agent is built with the **CLI model** and restored messages (picker skipped). `/resume` uses the **session file's** `meta.model`.

There is **no delete-session command**. `/clear` and `/new` leave the old file on disk. “Retirement” in the runtime means MCP managers and Agent dispose, not garbage-collecting session JSON.

If the folder of an explicitly selected session is gone, Coral prints `Cannot resume session {id}.` / `Working directory no longer exists: {cwd}` (TUI: `Session unavailable: {id}`) and how to move it: `coral --session <id> -C <dir>` binds the session to `<dir>` and says so. A folder that exists but cannot be read gives `Working directory cannot be read: {cwd}`, and its session stays where it is.

---

## Multi-process

Several Coral processes may share `CORAL_HOME`. Session files are complete snapshots. Histories are never merged: if two processes work on the same ID, the second one to save continues under a new ID. An ACP client holds its session exclusively: until it closes the session or its process ends, other Coral processes cannot open, save, or rename it.

---

## Privacy

Session JSON is local. Coral does not upload it.

With an `anthropic/<id>`, `openai/<id>`, or `google/<id>` model, prompts, attachments, tool results, and history go to that provider. If `--host` points at a non-local Ollama server, the same data goes there. If MCP is enabled, model-generated arguments go to that subprocess (and onward to whatever it calls).

Treat `CORAL_HOME/sessions/` like the workspace: undo snapshots can contain file contents, including secrets.

Relocate everything in this table (and other `CORAL_HOME` files) with `CORAL_HOME`. User config stays `~/.coral.json`. See [Configuration](configuration.md).

---

## Related

[CLI](cli.md) · [TUI](tui.md) · [Context](context.md) · [Architecture](architecture.md) · [Troubleshooting](troubleshooting.md)

## Fork from an earlier prompt

Press Esc twice while idle, select a user prompt, and press Enter. Coral saves the complete original conversation first. A failed or stale save cancels the fork. A separate session named `<original title> (fork)` contains messages before that prompt, current todos, and empty undo/redo stacks. Files stay current. Model, workspace, thinking, and permission mode are retained; session approval grants are reset. The selected prompt returns to the composer without being sent.

If the child is saved but cannot be activated, Coral reports its ID for recovery through `/resume`. Compacted-away boundaries cannot be selected. Forking does not change the session-file schema or add lineage metadata.

Resumed/forked transcripts reconstruct recorded tool names and arguments without claiming a historical success, duration, or active spinner. Context occupancy has a `~` estimate until fresh measured usage arrives; cumulative tokens count only since the session was opened.

Session search matches title, ID, cwd, and model, with every ranked match navigable. Previews prioritize prompts and assistant answers over reasoning and tool payloads.
