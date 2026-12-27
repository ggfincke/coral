# Troubleshooting

Errors below are from live source paths. If your build differs, trust the running binary.

---

## Ollama will not talk

**Symptom:** picker `Failed to load models`, or a warning line above the hosted models when a hosted key is set, or `/model <name>` `Failed to fetch models: …`. Chat: `Cannot reach Ollama at {url}: {detail}`. When the connection drops after it was made, chat adds ` - the server may be down, or the request may have exceeded the model's context or memory`.

**Check:**

1. Ollama is running and `ollama list` shows models.
2. `--host` matches that server. Default `http://localhost:11434`. Coral does **not** read `OLLAMA_HOST`.
3. Host URL rules: `http` or `https` only; no username/password; no query or fragment. Errors: `Invalid Ollama host URL`, `Invalid Ollama host protocol …; use http or https`, `Ollama host URLs cannot include credentials…`, `…cannot include a query string or fragment`. Startup wraps these as `Cannot start Coral: …`.
4. API failures: `Ollama API error: {status} {body}`. For a model that is not on this machine, chat adds `Pull the model with: ollama pull <model>`. Coral does not follow redirects; the error names the target for `--host`. Empty stream body: `No response body`. `/api/tags` without a models array: `Ollama /api/tags response did not include a models array`.

**Long silence before the first token:** Ollama is reading the prompt. A large prompt that is not cached can take minutes, and Coral waits without a time limit. Coral asks Ollama to keep idle chat models loaded for 10 minutes by default. To change that, set [`ollama.keepAlive`](configuration.md#ollama-keep-alive) in `~/.coral.json` and restart Coral. Press Esc to cancel. If `ollama ps` stays empty, the model never loaded, so cancel and check the Ollama server log.

**No models:** the picker shows `No models found` / `Pull an Ollama model, set ANTHROPIC_API_KEY, GEMINI_API_KEY, or OPENAI_API_KEY, or pass --model.` Press `r` to reload the list. If a backend failed, the picker lists each error under the heading, followed by `Fix the problem above, pull an Ollama model, or pass --model.` `coral models` prints `No chat models found.` Embedding models do not count.

**Google quota error (`429`):** Many models, including Gemini 4 Carbon, are unavailable with a free-tier key. Check that your key has access to the model before retrying.

**`--model` tag missing:** Agent still starts; the first chat then fails against Ollama. Prefer pulling the tag or using the picker.

**Unsupported thinking value:** Check `coral models --details <model>` or `/think` for available choices. In the TUI, use `/think auto` to clear an unsupported launch level. If `/status` shows a `--no-think` lock, restart without the flag to enable thinking.

**Missing reasoning:** `Ctrl+T` toggles visibility only. If Ollama explicitly rejects `think` before output, Coral retries once without it. After a successful retry, Coral skips the rejected value for that model. If Ollama rejected the field itself, Coral omits it for all values. See [Ollama transport](architecture.md#1-ollama-transport).

---

## Context / memory / budget

**Symptom:** `Model request budget exceeded (promptTokens/promptLimit prompt tokens): the system prompt, active tools, and current turn cannot fit; shorten the turn, disable optional MCP tools, or raise the context limit`, followed by the setting when the prompt cap is what limits it — or the variant about **protected conversation history** (`history_overflow`).

**Do:** `/compact`, `/new`, fewer MCP `enabledTools`, smaller `@` attachments, or raise the ceiling (`CORAL_NUM_CTX`, `context.maxNumCtx`, or `context.maxPromptTokens`). If memory rather than the ceiling is the limit, set `ollama.minNumCtx` in `~/.coral.json`. Coral already compacts older rounds of a long turn before failing, so this error means the fixed cost or the newest rounds are too large. Remember the **8192** floor, the **57,344** default prompt cap (which also trims the pinned window to 65,536), and memory/native caps. See [Context](context.md).

Pinned window unexpectedly small: full-attention models are KV-capped (`0.75 × RAM − weights − 6 GiB` on unified memory, `VRAM − weights − 4 GiB` on an NVIDIA GPU). Gemma-family sliding-window models pin native after the weight check. Missing weight metadata is treated as 0 (more optimistic), and `/status` then says the model size is unknown. On a small GPU, running Ollama with a quantized K/V cache and declaring it in `~/.coral.json` `ollama.kvCacheType` roughly doubles the window that fits. A model whose weights do not fit in VRAM gets the 8,192 minimum unless `ollama.minNumCtx` raises it; weights at most 1.1× VRAM with a known KV estimate get at least a 256 MiB KV budget instead, which keeps a large window only for tiny-KV hybrids. `/status` shows why a local window sits below the model's native context. These are estimates; run [`coral calibrate`](cli.md#measure-windows-coral-calibrate-model) to measure what fits.

`coral calibrate` says the model does not fit fully on this GPU: even a 16,384-token window left less than 1,024 MiB of VRAM or ran partly on the CPU. Nothing is saved. Coral keeps its estimate, or an earlier measurement if there is one, and names the file to delete. Close other programs that use the GPU, use a smaller quantization, or set `ollama.minNumCtx` to accept a slower model that runs partly on the CPU.

`/compact` says `Conversation too short to compact` or `Compaction skipped — not enough context to summarize`. Auto-compact notices: prune (`Auto-pruned …`, undo kept), summarize (`Context auto-compacted` + `Undo history cleared`), or trim (`Context trimmed to recent history`). A trim gives its reason: `(message limit reached)` keeps undo for the remaining turns, while `(summarization unavailable)` and `(summary would not fit)` say `Undo history cleared` when earlier turns were dropped. `Compaction failed: …` means the summary request itself failed (for example Ollama is unreachable).

---

## MCP

Use `/mcp` first. It never launches a server.

| State / detail                                                 | What to do                                                                                                                                                      |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No servers in `~/.coral.json`                                  | Config belongs in the **user** file, not the project file                                                                                                       |
| `mcp.servers must be an object` / alias invalid / field errors | Fix JSON; `/mcp` lists per-server issues                                                                                                                        |
| `missing required environment variable(s)`                     | Export every `passEnv` name in the shell that starts Coral                                                                                                      |
| `needs_trust` in yolo                                          | `/permissions ask`, send a turn, approve launch                                                                                                                 |
| `needs_trust` after ask initialize with no tools               | Ask fails closed until every configured launch settles                                                                                                          |
| `blocked` / `no tools are enabled for yolo mode`               | Add a nonempty `yoloTools` subset, or stay in ask                                                                                                               |
| `failed` missing executable / Docker                           | PATH, absolute `command`, daemon running                                                                                                                        |
| `failed` timeout                                               | Raise `startupTimeoutMs` (max 60,000) or `toolTimeoutMs` (max 600,000)                                                                                          |
| Allowlisted tool not exposed                                   | Server did not advertise that exact `enabledTools` name                                                                                                         |
| Protocol / 16 MiB / 8192 fragments                             | Server stopped; inspect stderr on `/mcp`                                                                                                                        |
| `tool call timed out; server stopped for this session`         | Restart Coral or switch MCP mode to launch again                                                                                                                |
| Config edited but `/mcp` unchanged                             | Restart Coral (`Restart Coral to apply config changes. /new keeps the current config.`)                                                                         |
| Trust prompt every time                                        | Fingerprint includes argv, resolved executable, home `launchCwd`, env **names**, tools; nonempty `yoloTools` is hashed. Home directory change invalidates trust |

Headless `--mcp` still rejects prompts: only pre-trusted + `always_allow` namespaced tools run.

Windows: command must resolve to `.exe` or `.com`.

---

## ripgrep / grep / glob

`grep` and `glob` require `rg`, and so do `@` file suggestions, `search_code` and `/index` outside a git repository. Install: https://github.com/BurntSushi/ripgrep#installation

Timeout 15s, 200 grep hits / 100 glob files. A larger result shows the first hits and the real total (`Showing N of M …`); at most 5 MiB of output text is kept.

---

## Semantic search / `/index`

`search_code failed while using embedding model {name}: …` and, if the model is missing, a hint to run `ollama pull {name}` with `OLLAMA_HOST` set to the host Coral uses.

With an Ollama chat model, `search_code` is not offered at all while the embedding model is missing from `ollama list` at session start. After `ollama pull {name}`, start a new session or switch models to make it available.

`/index` uses a different string: `Index build failed (embedding model {name}): …` plus the same pull hint when the model is missing. Already in progress: `Index build already in progress`. Usage: `/index` or `/index rebuild` (`force` is the same as `rebuild`).

Caps: 2,000 files, 512 KiB each, no symlinks. Huge monorepos will be incomplete; `/index` and `search_code` say so, and both name files left out because they are unreadable, still changing, too large, UTF-16, or refused by the embedding model. `git could not list the files in …` means git failed inside a repository; Coral stops there because a plain folder walk could index ignored files, so fix the git error first. If the error says the search index cannot be used, quit Coral and delete the file it names. Digest errors (missing/ambiguous/invalid from `/api/tags`) fail closed so Coral will not reuse vectors under a mutable tag. Current index files: `CORAL_HOME/retrieval/v2/spaces/*.chunks-v3.sqlite`. The new chunk layout triggers a fresh build on first use; older space caches and legacy `retrieval/index.sqlite` remain unused and preserved.

---

## Sessions and resume

- `--resume` skips sessions whose directory is gone. With none left: `No sessions to resume.`, exit 1.
- `--session` and `/resume` accept an exact id or a unique prefix. Ambiguous prefix: list of matches, use the full id.
- `Working directory no longer exists` — the session's folder was renamed or deleted. `coral --session <id> -C <new-dir>` moves the session there. `Working directory cannot be read` means it still exists, so fix its permissions or mount instead.
- `Current session could not be saved; resume was canceled.` Same pattern for `/new`: `…the new conversation was not started.`
- `/clear` and `/new` do not delete JSON files.
- TUI resume: `No other sessions to resume.`; `Already in this session.`; `Failed to load session: {id}`.

---

## Undo

`Nothing to undo`, `Cannot undo after compaction or history changes`, `file changed outside Coral`, `file is missing`, concurrent/stale history. Outside-workspace edits were never recorded. Summarizing (`/compact` or auto-compaction) clears the stack; prune keeps it, and a trim keeps it for the turns that remain.

---

## Permissions and yolo

`Ctrl+Y` while a turn, command, or transition is active: `Permission mode is locked while a turn or command is running.` During an approval the key row says `Permission mode is locked during approval.` `/permissions` is refused during a run (`/permissions is not available during a run; wait for the run to end.`) and stays in the message box. `always_deny` still blocks in yolo. MCP launch is never auto-trusted. Path symlink escape is not approvable (`Access outside workspace through symlink is not allowed`).

---

## Tools and loops

`Unknown tool: …` — name not in the active catalog (MCP not admitted yet, or not in the headless profile).

Doom loop modal: identical tool+args or identical error **3** times in **12** calls. `y` continue, `n` stop, which also holds queued messages. Exec emits `doom_loop_stopped` and ends with status `doom_loop_stopped` (exit 1).

`code_intel`: `code_intel supports .ts, .tsx, .mts, .cts, .js, .jsx, .mjs, and .cjs files`; `code_intel is unavailable in this session` / `TypeScript language server is unavailable`; `TypeScript diagnostics timed out after 5000ms` (or `15000ms` for the first answer after a start). Run the project typecheck as a fallback when diagnostics time out; Coral does not run it automatically.

`bash` / MCP: not sandboxed. Approval of a command or trust of a server is host-level authority.

---

## Theme and prefs

`Unknown theme: …` on `--theme` exits 1. Unknown `prefs.json` theme is ignored (`Ignoring unknown theme in prefs.json: …`). Valid ids: `coral-reef`, `deep-sea`, `sunset-tide`, `kelp-forest`, `tide-pool`, `coral-light`, `adaptive`.

---

## Interrupt vs exit

During a run, `Ctrl+C` / `Esc` abort the Agent (partial assistant or `(interrupted)`). When idle, `Ctrl+C` exits (it asks again first if a draft or a held queue would be lost) and `Esc` twice opens the fork picker. MCP launch Esc **aborts the run**; tool-approval Esc **rejects the call**.

---

## Durable tasks

| Symptom                                                                                        | What to do                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `coral jobs` says the task supervisor is restarting                                            | It stopped because it could not prove a worker's processes exited. Run the command again; the new supervisor re-checks the previous worker first. If startup itself fails, the end of its launch log is printed; the file is not kept.          |
| `Background tasks require /bin/ps`                                                             | Install the `procps` package, then run the command again.                                                                                                                                                                                       |
| `The task supervisor (pid ... on ...) is running but cannot be reached`                        | It runs in another container or machine that shares this `CORAL_HOME`. Control tasks there, or stop it first.                                                                                                                                   |
| `The record of the last task worker is damaged`                                                | Check that no Coral task is still running, then delete the file it names.                                                                                                                                                                       |
| `coral jobs list` prints `unreadable`                                                          | That task's `job.json` is invalid (often a hand-edit typo in a draft). Fix or restore the file; other tasks keep running.                                                                                                                       |
| `needs_input`: source checkout is missing                                                      | The repository the task was approved against moved or was deleted. Restore it at the same path, then `coral jobs resume <id>`.                                                                                                                  |
| `needs_input`: the supervisor stopped before this task ran                                     | Its starting environment was held only in memory. Resume it from a shell with the intended `PATH` and credentials.                                                                                                                              |
| `needs_input`: repair or time budget exhausted                                                 | Inspect `coral jobs show <id>` and the checks output, then resume with instructions, or plan a new task with larger limits.                                                                                                                     |
| `Task HEAD moved from approved commit ... to ...`                                              | Someone committed on the task branch. `coral jobs diff <id>` still shows the changes. To keep them and resume, run the `git reset --soft` command that the error prints.                                                                        |
| `An older task supervisor is still finishing a task`                                           | Coral was upgraded while an older supervisor was running a task. Wait for it, or stop the task with `coral jobs cancel <id>`, then retry.                                                                                                       |
| A task shows `(no live supervisor)`                                                            | The supervisor died or the machine restarted. Continue it with `coral jobs resume <id>`, or end it with `coral jobs cancel <id>`.                                                                                                               |
| Task worktree is missing                                                                       | A verified worktree was deleted. The task's uncommitted changes were only in that folder, not on its branch. Restore the folder from a backup, or plan a new task.                                                                              |
| Branch `coral/job-<id>` already exists at a different commit                                   | Something moved the task branch before its worktree was verified. Inspect or delete the branch, then resume.                                                                                                                                    |
| Resume asks for `--setup-resolution` or `--shell-resolution`                                   | A command was interrupted with unknown effects. Inspect the files and the recorded command, then choose; see [Durable tasks](jobs.md#cancel-and-continue).                                                                                      |
| `Cannot establish ownership of task process group N; queue is blocked. Process record: <path>` | A crash left a command record, and Coral cannot prove the processes still in that group are the task's own (a member lacks the task's launch token). If none of that task's commands are still running, delete the named record file and retry. |

---

## Related

[Getting started](getting-started.md) · [Durable tasks](jobs.md) · [CLI](cli.md) · [TUI](tui.md) · [MCP](mcp.md) · [Context](context.md) · [Sessions](sessions.md) · [Architecture](architecture.md)
