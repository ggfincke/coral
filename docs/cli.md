# CLI reference

`coral --help` lists interactive options, `exec`, `acp`, `models`, `calibrate`, and `skills`. Use `coral help exec` or `coral exec --help` for headless help, and `coral help acp` or `coral acp --help` for protocol help. Except for `coral jobs`, help and version exit before loading Agent or Ink. Version comes from `package.json`, and `--version` or `-V` works with every command. Root help ends with a pointer to `coral jobs --help`.

## Interactive: `coral [options] [prompt]`

```bash
coral -C /path/to/project "Explain the failing build"
coral --resume
coral -C /path/to/project --resume
coral --session abc1
coral --sessions
```

An initial positional prompt is submitted exactly once after model/session startup completes. A newer composer draft stays intact. `-C` sets the agent workspace without changing the shell's directory. An option with an empty value is a syntax error (exit 1).

| Option                | Behavior                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-m, --model <model>` | Select an Ollama tag, `anthropic/<id>`, `openai/<id>`, or `google/<id>`; overrides a resumed session's model when supplied                                    |
| `--host <url>`        | Ollama host, default `http://localhost:11434`; HTTP(S), without userinfo, query, or fragment                                                                  |
| `--thinking <level>`  | Request a specific Ollama thinking level for the first model                                                                                                  |
| `--no-think`          | Lock reasoning requests off for this launch                                                                                                                   |
| `-C, --cwd <path>`    | Existing workspace directory; filters `--resume` and `--sessions` when supplied                                                                               |
| `-V, --version`       | Print version and exit                                                                                                                                        |
| `--yolo`              | Auto-approve gated calls; denied tools stay blocked; MCP still requires exact pre-trusted tools                                                               |
| `--resume`            | Newest usable saved session, skipping unavailable directories, empty sessions, and sessions in use                                                            |
| `--session <id>`      | Exact ID or unique prefix; never substitutes another session; an explicit `--cwd` moves the session when its folder is gone and is an error when it conflicts |
| `--sessions`          | List saved sessions and exit                                                                                                                                  |
| `--theme <name>`      | Theme ID or label; overrides saved preferences                                                                                                                |
| `-h, --help`          | Show help and exit                                                                                                                                            |

Interactive conversations require terminal stdin **and** stdout, and a terminal other than `TERM=dumb`. Otherwise Coral writes an actionable message to stderr and exits 1. Help, version, and session listing work without a TTY. An explicitly requested unavailable or ambiguous session fails; it does not start a new conversation.

### Ollama thinking

Interactive Coral and `coral exec` accept `--thinking <low|medium|high|xhigh>`.
Use `coral models --details <model>` to check which levels the model advertises.
Coral rejects unsupported levels before inference. The flag conflicts with
`--no-think` and `--sessions`. Hosted models use [provider effort](configuration.md).

In the TUI, `/think` shows the current mode and available choices.
Use `/think <value>` to select a reported level. For models that advertise
boolean choices, use `/think on` or `/think off` (`true` and `false` also work).
`/think auto` restores the default request, `think: true`.
Coral leaves the level up to Ollama even when the model reports a default.
`/status` shows the current mode. `Ctrl+T` only changes reasoning visibility.

The launch level applies to the first selected model. Temporary choices reset
to Auto when you switch models, clear the conversation (`/clear` or `/new`),
resume a session or fork in the TUI. Sessions do not save them. `--no-think`
keeps thinking off across these changes and locks the controls until restart,
including in [ACP](acp.md).

## Headless: `coral exec [options] [prompt]`

Shared model, host, thinking, workspace, and version options work before or after `exec`. Options that only make sense in the TUI (`--yolo`, `--resume`, `--session`, `--sessions`, `--theme`) are syntax errors. A model is required, and an empty option value is a syntax error. Exec always runs one ephemeral turn without saving a conversation, prompt history, or interactive telemetry.

```bash
coral exec -m gemma4:31b-mlx -C /path/to/worktree --no-think \
  --permission-profile read-only --output-format json \
  --result-file result.json "Review the changes"
cat prompt.md | coral exec -m gemma4:31b-mlx --prompt-file - --output-format stream-json
```

| Option                           | Behavior                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `[prompt]`                       | Quoted prompt text, mutually exclusive with `--prompt-file`                                                               |
| `--prompt-file <path>`           | Regular UTF-8 file, or `-` to read piped stdin; nonempty, at most 1 MiB, bounded while reading and cancellable            |
| `--permission-profile <profile>` | `none`, `read-only` (default), or `workspace-write`                                                                       |
| `--output-format <format>`       | `text` (default), `json`, or `stream-json` (NDJSON)                                                                       |
| `--result-file <path>`           | Atomically write the version-1 result, including parsed input failures; an unusable path fails before the model is called |
| `--ephemeral`                    | Compatibility marker; exec is always ephemeral                                                                            |
| `--mcp`, `--no-mcp`              | Opt into pre-trusted, always-allowed MCP tools, or explicitly disable them (default)                                      |

Relative prompt-file and result-file paths resolve from the invoking shell directory. Input is never implicitly read from stdin.

### Exit codes

| Outcome                                                                                         | Code |
| ----------------------------------------------------------------------------------------------- | ---- |
| Completed, help, version                                                                        | 0    |
| Syntax errors (stderr), runtime errors, iteration limits, doom-loop stops, result-file failures | 1    |
| Validly parsed input failures: model, cwd, host, prompt                                         | 2    |
| SIGHUP cancellation, such as a closed terminal                                                  | 129  |
| SIGINT cancellation, including stdin reads                                                      | 130  |
| Reader of stdout closed early, after cleanup and the result file                                | 141  |
| SIGTERM cancellation, including stdin reads                                                     | 143  |

Parsed input failures produce the requested JSON/NDJSON result with empty response and zero usage, plus a stderr explanation. Syntax errors produce stderr only. The version-1 result shape below is unchanged.

### Permission profiles

Every listed tool is set to `always_allow` inside the profile unless user or project config sets it to `always_deny`, which still wins. Approvals still **always return false**, so anything that still requires a prompt (including MCP launch, doom-loop continue, and tools not in the profile) is rejected.

**`none`:** no tools, no MCP startup, and no conversation writes. This profile
overrides `--mcp`.

**`read-only`:**

`read_file`, `grep`, `glob`, `list_files`, `search_code`, `code_intel`, `git_status`, `git_diff`, `git_log`, and `skill` when Coral discovers any [skills](skills.md)

Coral hides `search_code` for local models when Ollama’s model list shows the embedding model is missing. If listing fails, the tool stays available.
`code_intel` needs a `tsconfig.json`, `jsconfig.json`, or `package.json` in the
project root.

**`workspace-write`:** those plus `write_file`, `edit_file`, `bash`.

**In neither profile:** `git_add`, `git_commit`, `git_switch`, `git_push`, `task`, `todo_write`.

`--mcp` copies `mcp__*` keys from `resolvePermissions(cwd)` into the map. Only tools that are already launch-trusted **and** `always_allow` can run; launch prompts and `require_approval` MCP calls are rejected. `verifyEdits` is always `false` (project `verify.enabled` is ignored). A turn is capped at 100 model rounds and then ends as `iteration_limited`. [Ollama thinking](#ollama-thinking) defaults to Auto.

These profiles are catalogs, not a sandbox. `bash` still runs on the host.

### Output

**`text`:** final assistant response plus a newline if nonempty. On a terminal, control sequences in the response are stripped; a pipe gets the raw text. Errors written to a terminal stderr are stripped the same way in every format.

**`json`:** one `CoralExecResult` object.

**`stream-json`:** NDJSON events, then `{ "type": "result", …result }`.

Event `type` strings: `init`, `assistant_delta`, `thinking_delta`, `tool_call`, `tool_result`, `approval_rejected`, `mcp_launch_rejected`, `mcp_warning`, `doom_loop_stopped`, `usage`, `done`, `error`, `result`. The other formats print MCP warnings on stderr.

Result object:

- `version`: `1`
- `run_id`: UUID
- `status`: `completed` \| `failed` \| `cancelled` \| `iteration_limited` (`error` names the round limit) \| `doom_loop_stopped` (the doom-loop guard ended the run; `error` names the repeated call)
- `model`, `response`
- `usage`: `prompt_tokens`, `completion_tokens`, `prompt_eval_duration_ns`, `eval_duration_ns`
- optional `error`

Result-file write failures set `error` to `failed to write result file: …`, or append it after `; ` if an Agent error already exists, and force `status: failed`. Errors are also written to stderr.

`stream-json` `usage` events carry Agent `TokenUsage` (**camelCase**: `promptTokens`, `completionTokens`, `promptEvalDurationNs`, `evalDurationNs`, …). The final result object's `usage` field is **snake_case** as listed above.

---

## List models: `coral models`

`coral models` prints one chat model per line: local Ollama models, then hosted
ones for each provider with an API key. Embedding models are left out. It does
not run a model.

For Google, Coral lists current Gemini chat models. It skips image, speech,
live, embedding and other non-chat models, `-latest` aliases, Gemini 2.x and
retired IDs. You can still pass an unlisted ID with `-m`.

| Option                 | Behavior                                                          |
| ---------------------- | ----------------------------------------------------------------- |
| `--host <url>`         | Ollama host                                                       |
| `--json`               | Print the preferred model, the backends that answered, and models |
| `--details <names...>` | Print capabilities and context sizing for these models, as JSON   |

With `--json`, `backends.google` says whether Google answered. A hosted model
that takes effort levels has an `effort` object with its `levels` and, when
there is one, its `default`. Other models have no `effort`.

An empty list is not an error. Text output then prints nothing on stdout and
`No chat models found.` on stderr, `--json` prints an empty `models` array, and
the exit code is 0. When no backend answers, Coral prints
`Cannot list Coral models: …` and exits 1.

For Ollama models, `--details` lists supported choices from `/api/show` in
`thinking` as strings, including `"true"` and `"false"` for boolean choices
(`off` becomes `"false"`). `thinkingDefault` appears only when the reported
default is among those choices. Both fields are absent without usable choices.

`--details` trims the names, drops duplicates, and inspects the first 32. A note
on stderr says when it left some out. If a model cannot be sized, its entry has
`"provenance": "unavailable"` and a `reason`. The command still exits 0.
Hosted models can return built-in limits even when the provider rejects the key.
Check `backends` in `coral models --json` for availability. `-C` selects the workspace whose context
settings apply, and a folder that does not exist exits 1.

---

## Measure windows: `coral calibrate [model]`

`coral calibrate` finds the largest context windows a local model fits on this
machine and saves them as a [calibration record](configuration.md#measured-windows).
New sessions for that model then use the measured window instead of Coral's
memory estimate. Without a model it measures the one Coral would start with. Name the
model as the argument or with `-m`; two different names are an error.

```bash
coral calibrate --dry-run
coral calibrate qwen3.8:27b
```

| Option         | Behavior                                                       |
| -------------- | -------------------------------------------------------------- |
| `--host <url>` | Ollama host. It must be on this machine                        |
| `--dry-run`    | Run the checks and print the plan without loading a model      |
| `--json`       | Print the plan, the saved record, or the failed trials as JSON |

1. **Search.** Short requests at growing windows show where memory runs out.
   Models on Ollama's MLX runner get one small window here, since their memory
   grows with the prompt. One longer request measures how many tokens the test
   text takes.
2. **Confirm.** For each profile, Coral loads the model fresh and sends one
   prompt at the input limit a session would have. A window that misses the
   profile's memory limit, or makes Ollama run out of memory, is dropped and a
   smaller one is tried. Any other failed request stops the run.
3. **Accuracy.** With the `aggressive` window full, the model answers 12
   questions about generated TypeScript modules, then the same 12 with a short
   prompt. If the full prompt loses at least 3, it asks 12 more of each. If the
   gap is then 6 or more of 24, Coral goes down through the smaller windows it
   already confirmed, and measures smaller ones only when none is left. No
   profile goes above the first one that keeps its accuracy. Windows skipped on
   the way down are not checked. If none keeps it, nothing is saved. A window that runs out of memory during its questions is
   dropped too. So is one that no longer fits when it is loaded again. A reply
   cut at the token limit counts as wrong, but Coral skips the check when cut
   replies alone decide it. Coral skips this step when Ollama does not reuse the
   cached prompt, since every question would then read the whole prompt again.
   The result says when the answers were not checked, and why.
4. **Save.** The record is written once at the end. A stopped or failed run
   leaves the old one in place.

Leave Ollama alone during a run. Coral stops when `/api/ps` shows another model
or a different window, but it cannot prove that no other client is using the
server. On exit it unloads the model only if the server still holds what the run
loaded. When it cannot tell whose model is loaded, it leaves it and says so.
Ctrl+C stops the run and saves nothing.

It refuses hosted models, embedding models, a server on another machine, a server that already has
a model loaded, a Mac on battery, a Mac whose chip name it cannot read, and
memory it cannot read. It needs an NVIDIA GPU with `nvidia-smi`, or a Mac. With
several GPUs, only the ones the model uses count. A trial that leaves a Mac less than 15% free
memory is stopped and counts as a miss. On a Mac, a window is measured again
when another app freed memory meanwhile, at most three times in a run. A run
also stops when free memory does not come back after a window is unloaded, so
close large apps before you start and do not open more.

A run has no time limit. A small GPU takes minutes. On a Mac with a lot of
memory, one full prompt can take more than 20 minutes. Coral prints a time for a
prompt only after it has measured another one.

Progress goes to stderr and the result to stdout. The exit status is 0 when a
record was saved or a dry run passed, 1 when the run was refused, failed, or
found no window that fits, 129 after SIGHUP, 130 after Ctrl+C or
SIGTERM, and 141 when the reader of its output closes.

---

## Skills: `coral skills`

`coral skills` (or `coral skills list`) lists winning packages for the workspace, every rejected case-folded collision, and every skipped package with the reason; `-C` selects the workspace. `coral skills path` prints `AGENTS_HOME/skills`.

---

## ACP

`coral acp [--host <url>] [-m, --model <model>]` runs an ACP agent over stdio.
It does not open the TUI, and it refuses `-C` and options that only make sense
there, because the client chooses the folder. SIGHUP, SIGINT, and SIGTERM save
the session and stop running commands. An incoming message over 32 MiB ends it
with an error on stderr and exit code 1. See [ACP setup and recovery](acp.md).

## Durable tasks: `coral jobs`

`coral jobs <command>` prepares, runs, and reviews background coding tasks in dedicated Git worktrees on macOS and Linux. `jobs` must come first, because it has its own options: pass `--cwd` to `plan` instead of the global `-C`.

| Command                     | Purpose                                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------------------- |
| `plan [objective] -m <tag>` | Save an editable draft from committed code (`--ref`, `--time-limit`, `--max-repairs`, `--cwd`) |
| `start <id>`                | Approve the exact draft: `--approve <digest> --allow-host-shell`                               |
| `list`                      | All tasks; unreadable records are named on stderr                                              |
| `show <id>`                 | Status, budgets, checks, worktree; `--transcript` adds the last checkpoint                     |
| `logs <id>`                 | Bounded events; `--follow` until settlement, `--after <n>` to resume a cursor                  |
| `cancel <id>`               | Cancel queued work or stop a running task after its processes exit                             |
| `resume <id>`               | Reconcile and continue; `--setup-resolution`, `--shell-resolution` for interrupted commands    |
| `diff <id>`                 | Staged, unstaged, and untracked changes in the task worktree                                   |

Every subcommand accepts `--json`. See [Durable coding tasks](jobs.md).

## Related

[Getting started](getting-started.md) · [Durable tasks](jobs.md) · [TUI](tui.md) · [Permissions](permissions.md) · [Sessions](sessions.md) · [Configuration](configuration.md) · [Architecture](architecture.md)
