# Coral

Coral is a local-first CLI/TUI coding agent powered by Ollama. It can inspect a
codebase, search by text or meaning, edit files, run commands, work with Git,
delegate read-only research, and preserve multi-turn sessions from a terminal.

Coral has no remote telemetry. Model requests go to the Ollama host you
configure (`http://localhost:11434` by default) unless you pick an
`anthropic/<id>`, `openai/<id>`, or `google/<id>` model and export that
provider's API key, and Coral's reliability telemetry stays in local files under
`CORAL_HOME`. Optional MCP servers are separate subprocesses that you explicitly
configure and trust; they may access local files, the host, or remote services
according to their own behavior.

> Coral is pre-1.0 and built for capable local models. Interfaces, session data,
> and configuration may still change between minor releases.

User guides live in [`docs/`](docs/README.md). How the layers and turn loop
fit together is in [`docs/architecture.md`](docs/architecture.md).

## Requirements

- macOS or Linux; Windows is not supported
- Node.js 24 or newer
- A running [Ollama](https://ollama.com/) server
- At least one model already pulled into Ollama
- [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`) for the `grep` and
  `glob` tools, and to list files for `@` and search outside a git repository
- Optional: the executable or container runtime required by any MCP server you
  configure
- Optional: `nomic-embed-text` (or another configured Ollama embedding model)
  for semantic code search

TypeScript/JavaScript code intelligence is bundled with Coral; it does not need
a separately installed language server.

## Quick start

Coral is currently run from a source checkout:

```bash
git clone https://github.com/ggfincke/coral.git
cd coral
npm install
npm run dev
```

The checkout itself is the workspace unless you pass another project:

```bash
npm run dev -- -C /path/to/project
```

The startup picker lists the chat models installed in Ollama, plus hosted ones
when a provider key is set. Pass one directly when you do not want the picker:

```bash
npm run dev -- --model gemma4:31b-mlx
```

To get the `coral` command used in the rest of this README, build and link it
once. Then run `coral` from any project directory:

```bash
npm run build
npm link
```

Without the link, `npm start -- -C /path/to/project` runs the compiled CLI.

For semantic search, pull the default embedding model once:

```bash
ollama pull nomic-embed-text
```

## CLI options

| Option                  | Behavior                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `-V`, `--version`       | Print the Coral version                                                              |
| `-m`, `--model <model>` | Skip the picker with an Ollama tag, `anthropic/<id>`, `openai/<id>` or `google/<id>` |
| `--host <url>`          | Set the Ollama host; defaults to `http://localhost:11434`                            |
| `-C, --cwd <path>`      | Use a workspace; with `--resume`, restrict selection to that workspace               |
| `--thinking <level>`    | Request an Ollama thinking level in the TUI or `coral exec`                          |
| `--no-think`            | Lock reasoning requests off for this launch, including ACP                           |
| `--yolo`                | Auto-approve gated calls; denies stay blocked; use exact pre-trusted MCP `yoloTools` |
| `--resume`              | Resume the most recent usable session                                                |
| `--session <id>`        | Resume an exact session ID or a unique start of one                                  |
| `--sessions`            | List saved sessions and exit                                                         |
| `--theme <name>`        | Select a color theme; `/theme` lists available names                                 |
| `-h`, `--help`          | Show CLI help                                                                        |

Use `coral models --details <model>` to see which levels the model offers
(`low`, `medium`, `high`, `xhigh`). The [launch level](docs/cli.md#ollama-thinking)
applies only to the first model and conflicts with `--no-think`.

## Headless execution

`coral exec` runs one noninteractive Agent turn without creating a saved Coral
session. A model is required, and the prompt may be passed as one quoted
argument or through `--prompt-file`:

```bash
coral exec \
  --model gemma4:31b-mlx \
  --cwd /path/to/worktree \
  --permission-profile read-only \
  --output-format stream-json \
  --result-file /path/to/result.json \
  --prompt-file /path/to/prompt.md \
  --ephemeral \
  --no-mcp
```

The `none` profile exposes no tools and never starts MCP, including when `--mcp`
is supplied. It supports tool-free titles and other generated text.

The default `read-only` profile exposes file/search/code-intelligence tools plus
Git status, diff, and log. `workspace-write` additionally exposes in-workspace
write/edit tools and `bash`; it excludes Coral's task subagent and Git mutation
tools. Every unexpected tool or MCP launch approval is rejected instead of
opening an interactive prompt. MCP is off by default; `--mcp` starts only
pre-trusted servers and runs only their tools configured as `always_allow`.
`--no-mcp` remains available when an orchestrator wants to state that isolation
requirement explicitly.

`stream-json` emits token, thinking, tool, usage, completion, and error events
as JSONL. `json` emits one final object, while `text` prints the final assistant
response. `--result-file` atomically writes the same structured final evidence
with a run ID, status, model, response, token usage, and any terminal error.

Headless profiles are deterministic tool catalogs, not a hostile-process
sandbox. In particular, `bash` runs directly on the host. External callers must
still isolate workspaces and validate final filesystem or Git scope.

## ACP clients

`coral acp` serves text sessions over stdio for clients such as 456code:

```bash
CORAL_HOME=/path/to/separate-coral-home coral acp \
  --host http://localhost:11434 --model qwen3.8:27b-mlx
```

It supports supervised, auto-accept-edits, and full-access runtime modes,
session-scoped always-allow approvals, streamed text/tool evidence, cancellation,
model changes, and native `session/resume`. Attachments and client-supplied MCP
servers are rejected; MCP is disabled. Use a separate home for each app instance.
See [ACP setup and recovery](docs/acp.md) for protocol boundaries, native session
ownership, and save-failure handling.

## Durable coding tasks

`coral jobs` runs persistent coding tasks in separate Git worktrees on macOS
and Linux. One background supervisor maintains a FIFO queue, with one active
worker per `CORAL_HOME`. Closing the terminal or a task viewer leaves the task
running; restarting the machine does not automatically restart interrupted work.

Create a proposal from committed code:

```bash
coral jobs plan "Update the greeting implementation and verify its output" \
  --model qwen3.8:27b-mlx \
  --time-limit 120 \
  --max-repairs 3
```

Planning reads the selected commit and proposes implementation, setup, and
verification commands without running them. The default starting point is
`HEAD`. When the source checkout has uncommitted changes, explicitly pass
`--ref HEAD` (or another commit/ref) to choose committed code. Uncommitted and
ignored files are not copied into the task worktree.

Review the proposal with `coral jobs show <id>`. It prints the editable draft
file and an approval digest. Edit only its `spec` fields while the task is a
draft, then show it again to inspect the final commands and updated digest.
Start that exact proposal with:

```bash
coral jobs start <id> --approve <digest> --allow-host-shell
coral jobs logs <id> --follow
coral jobs show <id>
coral jobs diff <id>
```

In the interactive TUI, `/jobs` opens the task list and creation/review panel.
The panel supports draft editing, explicit host-shell authorization, progress,
transcript, check results, diffs, cancellation, and continuation. Closing the
panel only closes the viewer.

Tasks run setup once, implement the approved objective, and execute the complete
agreed check suite. Failed checks allow up to three repair attempts by default,
rerunning the full suite after each repair. The default two-hour active budget
includes setup, inference, shell commands, and checks; queue time does not count.
Limits are chosen before launch and consumed allowance is retained on continuation.
The final `ready_for_review` state means the Agent finished naturally, the
agreed checks passed, and the supervisor confirmed stopped execution and an intact
worktree. Review the resulting changes
yourself; a task does not automatically commit, apply, push, merge, or open a PR.

```bash
coral jobs cancel <id>
coral jobs resume <id> --instructions "Inspect the current changes and continue"
```

Cancellation waits for owned processes to stop. A crash leaves the task
`interrupted`, preserving its worktree, logs, and last settled conversation.
Explicit continuation first reconciles the actual files; it does not
automatically replay an interrupted command. If setup was interrupted, inspect
its effects and supply `--setup-resolution retry` or `--setup-resolution skip`
when continuing. Agent-issued shell commands are also journaled before execution.
When a result is uncertain, inspect the recorded command and current files, then use
`--shell-resolution continue` to continue without replaying it, or
`--shell-resolution retry` to authorize another attempt after reconciliation.
An interrupted verification command also requires `--shell-resolution retry`
before the full agreed check suite can run again.
Iteration limits, exhausted repair/time budgets, and uncertain
execution are surfaced instead of being reported as success.

Task records and checkpoints live under `CORAL_HOME/jobs` (normally
`~/.coral/jobs`), separate from ordinary saved sessions. See [Durable coding
tasks](docs/jobs.md) for the full lifecycle and recovery reference. Worktrees
and task evidence are retained. `list`, `show`, and `diff` support `--json` for
inspection; `logs --follow` can be interrupted without cancelling the task.

**Host execution:** tasks explicitly authorize host shell commands. A Git
worktree is not a sandbox. Workers are instructed to remain in their worktree
and avoid Git mutations and background processes, but shell access is still
host access. The task profile excludes MCP and nested workers. Container
sandboxing and automatic integration are not included.

## Interactive use

The header identifies the workspace, active model, and permission mode. A
status row above the message box shows activity and elapsed time. Below it are
the latest reported decode and prefill speeds, context usage, and cumulative
session tokens, then the keys that work right now. Statistics wrap onto additional rows in narrow terminals; unavailable
measurements show a dash. `/status` includes the session ID and message count.

- Type a normal prompt to start an agent turn.
- Type `/` to autocomplete slash commands and discovered Agent Skills.
- Type `@` to pick a project file. The picker refreshes a session-owned project
  file catalog, and the Agent captures mentioned text only after it knows the
  final context/tool budget. Attachments are fitted in mention order within the
  same whole-request limit as history, tools, Git context, and the response.
- Interactive sessions refresh the file picker after file creation or deletion.
  When a recently read, attached, or edited workspace file changes on disk,
  Coral gives the model a bounded notice before its next request so it can
  reread the file, and `write_file` refuses to overwrite it until then. Notices
  are temporary context and reset with the session; they do not refresh the
  semantic index.
- Press `Ctrl+P` to search commands and keybindings in the command palette.
- Approval boxes show pending write/edit diffs when a preview is available.
- In ask mode, the first or changed launch of each MCP server shows its full
  launch identity in a separate trust prompt before Coral starts the process.
  Yolo never opens or persists launch trust; commission the identity in ask
  first.
- Press `Ctrl+C` or `Esc` during a run to interrupt it. While idle, `Ctrl+C`
  exits, asking again first if a draft or a held queue would be lost, and pressing `Esc` twice opens the fork picker. Forking saves the original conversation and restores the selected prompt in a fresh session; files and todos stay current.
- Submit during a run to queue a follow-up. Coral sends it after the active
  turn succeeds. Interruptions and failures hold the waiting messages until `/queue resume`; `/queue` lists controls. `Alt+Backspace` restores the newest entry for editing and pauses the rest. On macOS, `Alt` is the Option key; Terminal and iTerm2 need "Use Option as Meta key" for it.
- The composer follows the cursor through up to eight wrapped draft rows.
  Resizing preserves the draft; if the controls and statistics cannot fit,
  Coral asks you to enlarge the terminal before accepting further input.
- Pastes up to 1,000 characters stay inline; larger pastes collapse to a label that is deleted as a whole. Multiline and large pastes require two Enters to send, even after editing.
  `Ctrl+J` or `Alt+Enter` inserts a newline; `Shift+Enter` also works when the
  terminal reports it distinctly; inside tmux that needs `extended-keys on`.
  `Ctrl+G` opens the draft in `$VISUAL` or
  `$EDITOR`, and `/vim` toggles modal editing. `Ctrl+_` undoes a draft edit and
  `Alt+Z` redoes it. In Vim NORMAL, `Ctrl+R` redoes too, and history search
  opens from INSERT.
- Use `PageUp`/`PageDown` to move through the transcript. Up/Down move through visual draft rows and recall history only beyond the first/last row. Completion menus temporarily own arrows, Tab, Enter, and Esc.

### Slash commands

| Command                                                                    | Behavior                                                                |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `/help`                                                                    | List commands and keybindings                                           |
| `/queue [pause\|resume\|edit <id>\|remove <id>\|clear]`                    | List or manage queued messages                                          |
| `/clear` (`/reset`)                                                        | Clear conversation history and the transcript                           |
| `/compact`                                                                 | Summarize older conversation history to free context                    |
| `/status`                                                                  | Show model, thinking, session, tokens, context, permissions, Git branch |
| `/think [auto\|value]`                                                     | Show or change the current Ollama model's thinking mode                 |
| `/mcp`                                                                     | Show MCP config, launch, server, and available-tool status              |
| `/skills`                                                                  | Show skill winners, rejected name collisions, and skipped packages      |
| `/model [name]`                                                            | Open the model picker or switch to a named installed model              |
| `/permissions [ask\|yolo\|grants\|revoke <tool\|all>]` (`/perm`, `/perms`) | Show or change approval mode, or list and revoke "allow always" grants  |
| `/verify [on\|off]`                                                        | Toggle the post-edit read-only self-check                               |
| `/theme [name]`                                                            | List or switch color themes                                             |
| `/keybindings`                                                             | Show effective keybinding overrides and configuration errors            |
| `/undo`                                                                    | Remove the latest live turn and safely revert captured edits            |
| `/redo`                                                                    | Restore the latest undone turn and captured edits                       |
| `/diff`                                                                    | Render staged and unstaged changes, then list untracked files           |
| `/copy [code]`                                                             | Copy the last response or its last fenced code block                    |
| `/export [file\|--file "path.md"] [--tools] [--thinking]`                  | Export Markdown to clipboard or a new workspace file                    |
| `/raw [on\|off]`                                                           | Switch to plain transcript output for native terminal selection         |
| `/vim [on\|off]`                                                           | Toggle modal editing in the composer                                    |
| `/todo [clear]`                                                            | Show or clear the model-maintained task list                            |
| `/index [rebuild\|force]`                                                  | Refresh the semantic code index; `rebuild` or `force` rebuilds it fully |
| `/sessions [count]` (`/ls`)                                                | List recent saved sessions                                              |
| `/resume [id]`                                                             | Resume by ID, or open the searchable session picker                     |
| `/rename <title>`                                                          | Rename the current saved session                                        |
| `/new`                                                                     | Save the current session and start a new conversation                   |
| `/jobs`                                                                    | Open the durable task panel                                             |
| `/transcript`                                                              | Open the full-screen, searchable transcript                             |
| `/telemetry`                                                               | Show local lifetime reliability counters per model                      |
| `/exit` (`/quit`)                                                          | Exit Coral                                                              |

### Keybindings

| Keys                         | Behavior                                                         |
| ---------------------------- | ---------------------------------------------------------------- |
| `Ctrl+P`                     | Open the command palette                                         |
| `Ctrl+Y`                     | Toggle `ask` / `yolo` permission mode                            |
| `Ctrl+T`                     | Toggle streamed reasoning visibility                             |
| `Ctrl+C`                     | Interrupt a run or model switch, or exit while idle              |
| `Esc`                        | Interrupt a run; twice while idle opens backtrack                |
| Up/Down                      | Move visual rows; history at draft boundaries                    |
| `Ctrl+R`                     | Search prompt history (redo in Vim NORMAL)                       |
| `Ctrl+J`, `Alt+Enter`        | Insert a newline                                                 |
| `\` then `Enter`             | Continue the draft on a new line                                 |
| `Ctrl+W`, `Ctrl+U`, `Ctrl+K` | Delete the word before the cursor, to line start, or to line end |
| `Ctrl+V`                     | Yank the most recently killed text                               |
| `Alt+Y`                      | Cycle the previous yank through the kill ring                    |
| `Ctrl+_`, `Alt+Z`            | Undo or redo a draft edit                                        |
| `Ctrl+O`                     | Expand or collapse the targeted visible result                   |
| `Ctrl+G`                     | Edit the draft in an external editor                             |
| `Ctrl+L`                     | Open the full-screen transcript                                  |
| `Alt+Backspace`              | With an empty message box, edit the newest queued message        |
| PageUp/PageDown              | Page through the transcript                                      |
| `Alt+Up`, `Alt+Down`         | Move the transcript half a page                                  |
| `Ctrl+Home`, `Ctrl+End`      | Jump to the top or bottom of the transcript                      |
| `Ctrl+Z`                     | Suspend on Unix; use the shell's `fg` to resume                  |

User keybinding overrides are an array of `{ "action": "open-editor",
"chord": "ctrl+e" }` entries in `keybindings` in `~/.coral/prefs.json`
(or `$CORAL_HOME/prefs.json`). Restart Coral after editing this file.
Hints, `/help`, and the command palette show your chords. `/keybindings` reports
unsupported actions, reserved shortcuts, conflicts, and chords that would block
typing, such as `shift+a`; Coral also lists them at startup.

Completion, failure, and approval notifications are quiet while the terminal
reports that it is focused. A turn you interrupt sends none. Inside tmux they
need `set -g allow-passthrough on`, or `all` to also arrive from background
windows. Terminals without focus reporting retain notifications; set
`notifications` to `false` in the same preferences file to disable them.
`CORAL_KITTY_KEYBOARD=1` enables the optional extended keyboard protocol,
`CORAL_HYPERLINKS=1` enables file hyperlinks (never over ssh), and
`CORAL_REDUCED_MOTION=1` disables animated shimmer and spinner frames.
`NO_COLOR=1` turns off colors, bold, and dim text. See
[Accessibility](docs/tui.md#accessibility).

## Agent capabilities

Coral exposes a small structured toolset to the model:

- File reads, writes, surgical edits, directory listings, text search, and glob
  search
- Git status, diff, log, add, commit, branch switching, and push; local models
  get the last four only with `tools.localGitWrite`
- Shell execution with bounded output, timeouts, and interrupt support
- Semantic `search_code` over a local Ollama embedding index
- On-demand `skill` instruction packs from `AGENTS_HOME/skills` and project
  skill directories
- TypeScript/JavaScript `code_intel` for definitions, references, hover/type
  information, and per-file diagnostics, when the project root has a
  `tsconfig.json`, `jsconfig.json`, or `package.json`
- A read-only `task` subagent for bounded research that should not consume the
  parent conversation's context; local models get it only with `tools.localTask`
- A persistent `todo_write` plan rendered in the TUI
- Trusted, explicitly allowlisted MCP tools from local stdio server processes;
  MCP tools are namespaced as `mcp__<server>__<tool>`, executed serially, and
  admitted by the current ask/yolo mode within the active model's context
  budget, and never exposed to read-only subagents

`code_intel` starts its bundled TypeScript language server only on first use,
shares it with read-only subagents, and shuts it down after 5 idle minutes or
when Coral disposes the owning Agent. It supports `.ts`, `.tsx`, `.mts`, `.cts`,
`.js`, `.jsx`, `.mjs`, and `.cjs`. Other languages, code actions,
rename/refactor operations, and workspace-wide diagnostics are not part of the
current MVP.

## Permissions and safety

The default policy auto-allows read/search/code-intelligence operations and
requires approval for file mutations, shell commands, Git mutations, and every
MCP tool. Project and user configuration can set any tool to:

- `always_allow`
- `require_approval`
- `always_deny`

`yolo` skips prompts for approval-gated calls but does not override
`always_deny`. MCP adds three explicit gates: the user-owned `enabledTools`
allowlist defines ask-mode capabilities, its optional `yoloTools` subset defines
the only capabilities advertised in yolo, and launch trust authorizes one exact
process identity before spawn. Yolo starts only servers whose current
fingerprint was already approved in ask mode; it never prompts for or persists
new launch trust.

Normal namespaced tool policy applies after mode-specific admission. In ask,
`require_approval` prompts and `always_allow` suppresses that prompt. In yolo,
`require_approval` calls are auto-approved just like gated built-ins, while
`always_deny` remains blocked. `always_allow` is not required for a tool already
listed in `yoloTools`. Project configuration may tighten namespaced permissions
but cannot define an MCP server, add an enabled tool, or grant yolo eligibility.

Both ask -> yolo and yolo -> ask synchronously remove the old dynamic catalog
and matching prompt capabilities, retire the old server processes, and create a
fresh mode-specific manager on the next chat turn.

Approval prompts that exceed the terminal height scroll inside a bounded
viewport: `↑`/`↓` move one line, `PgUp`/`PgDn` move one page, and a position
indicator shows where you are. The title and action keys stay pinned, so the
complete launch identity remains inspectable before trusting a server.

Neither `bash` nor MCP server processes are sandboxed. They run directly on the
host and may access the network or files outside the project. MCP reduces
ambient authority by launching without a shell, using the home directory as a
neutral working directory, forwarding only a minimal process environment plus
named variables, exposing only exact allowlisted tools, and refusing launch
when every configured tool is denied. These controls do not make an untrusted
server safe. `yoloTools` limits which calls the model can make without a prompt;
it does not restrict what a launched server process can do with its own host,
filesystem, network, or forwarded-secret access.

File, search, and code-intelligence tools request separate approval for explicit
paths outside the active workspace even when their normal policy is
`always_allow`. Symlink paths that escape the workspace fail closed.

Undo/redo verifies that the current file still matches Coral's recorded state
before changing it, and refuses a turn in which something else changed a file
between two of Coral's edits. Session snapshots used by undo can duplicate edited file
contents, including secrets, under `~/.coral/sessions/` (or `CORAL_HOME`). Treat
that directory with the same care as the workspace.

## Configuration

Coral reads JSON configuration from two places:

- `~/.coral.json`: user-level permission defaults, MCP server definitions,
  context limits, and `tools`, `providers`, `ollama`, and `skills` settings
- `<workspace>/.coral.json`: project permissions plus tools, retrieval, context,
  and verification settings

Project permission settings may tighten user/default policy but cannot loosen
it. For example, a cloned project may deny `bash`, but it cannot silently make a
user-gated tool auto-allowed.

Each configuration section is parsed independently. Invalid JSON shapes and
wrong-typed permission, retrieval, context, and verification fields are ignored
in favor of their defaults; valid sibling fields still apply. Numeric context
limits are still normalized to supported token bounds. MCP keeps its stricter
diagnostic behavior: invalid server definitions are excluded and their issues
appear in `/mcp`.

Example project `.coral.json`:

```json
{
  "permissions": {
    "bash": "always_deny",
    "git_push": "always_deny",
    "write_file": "require_approval"
  },
  "retrieval": {
    "embeddingModel": "nomic-embed-text"
  },
  "context": {
    "maxNumCtx": 32768
  },
  "verify": {
    "enabled": true
  }
}
```

`context.maxNumCtx` is a ceiling, not a fixed allocation. Coral pins the largest
window that fits its memory-aware budget and the model's native limit. A
user-only `ollama.minNumCtx` in `~/.coral.json` can raise that budget, and a
[window measured on this machine](docs/configuration.md#measured-windows)
replaces it. Run `coral calibrate` to measure one. The
resolved window remains stable for the session so Ollama does not reload the
runner between turns.

To keep an idle Ollama chat model loaded longer, set
[`ollama.keepAlive`](docs/configuration.md#ollama-keep-alive) in `~/.coral.json`.
The default is `10m`.

Configuration is pinned to the lifetime of its owner rather than live-reloaded:
permissions and verification resolve when an Agent is created, MCP config when
the interactive application starts, context when the active model session
begins, and retrieval whenever an indexer is constructed.

Before opening a persistent retrieval cache, Coral resolves the configured
embedding tag through Ollama's model list and binds the cache to the normalized
host plus the model manifest digest. A missing, ambiguous, or malformed digest
fails closed instead of reusing vectors under a mutable display tag. Coral also
rechecks the digest around embedding requests because Ollama's embed endpoint
accepts a model name, not a digest-pinned artifact reference.

### Local MCP servers

Coral's MCP client supports local stdio servers that expose tools in ask mode
and exact pre-trusted subsets in yolo. Server definitions are accepted only
from the user-owned `~/.coral.json`; a cloned project cannot add a process
launch through `<workspace>/.coral.json`.

```json
{
  "mcp": {
    "servers": {
      "github": {
        "command": "docker",
        "args": [
          "run",
          "-i",
          "--rm",
          "-e",
          "GITHUB_PERSONAL_ACCESS_TOKEN",
          "-e",
          "GITHUB_READ_ONLY",
          "-e",
          "GITHUB_TOOLS",
          "ghcr.io/github/github-mcp-server"
        ],
        "enabledTools": ["get_me", "get_file_contents", "pull_request_read"],
        "yoloTools": ["get_me", "get_file_contents"],
        "env": {
          "GITHUB_READ_ONLY": "1",
          "GITHUB_TOOLS": "get_me,get_file_contents,pull_request_read"
        },
        "passEnv": ["GITHUB_PERSONAL_ACCESS_TOKEN"],
        "startupTimeoutMs": 30000,
        "toolTimeoutMs": 60000
      }
    }
  },
  "permissions": {
    "mcp__github__get_me": "always_allow"
  }
}
```

Set secrets in the environment that starts Coral; `env` in the JSON file is only
for values that anyone may see:

```bash
export GITHUB_PERSONAL_ACCESS_TOKEN="$(gh auth token)"
npm run dev
```

This example uses the official
[GitHub MCP Server](https://github.com/github/github-mcp-server), restricts the
server itself to read-only mode and three tools, then applies Coral's own exact
three-tool ask allowlist and two-tool yolo subset. `pull_request_read` therefore
remains ask-only. `always_allow` above is optional and only suppresses the
ask-mode prompt for `get_me`; `yoloTools` is the independent yolo opt-in. Pin the
container image by digest when immutable server code is important to your
threat model.

Server fields:

| Field              | Contract                                                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`          | Required executable name resolved through `PATH`, or an absolute path; never passed through a shell; Windows accepts native `.exe`/`.com` only |
| `args`             | Ordered argument array; defaults to `[]`; maximum 64 items                                                                                     |
| `enabledTools`     | Required exact names using 1–128 letters, digits, `_`, or `-`; wildcards are rejected                                                          |
| `yoloTools`        | Optional exact unique subset of `enabledTools`; defaults to `[]`, which prevents that server from starting in yolo                             |
| `env`              | Optional literal values that are not secret, up to 32; shown by `/mcp` and in the launch prompt; no name may also be in `passEnv`              |
| `passEnv`          | Environment-variable names to forward; values are read at launch and never shown by `/mcp`                                                     |
| `startupTimeoutMs` | Total server startup/discovery timeout; default 10,000; allowed range 1,000–60,000                                                             |
| `toolTimeoutMs`    | Per-call timeout; default 60,000; allowed range 1,000–600,000                                                                                  |

Configuration is limited to four servers and twelve enabled tools total;
`yoloTools` does not add to that limit because it can only narrow
`enabledTools`. Alias names must start with a lowercase letter or digit and
contain only lowercase letters, digits, `_`, or `-`. If any environment
variable named in `passEnv` is unset, Coral disables that server for the session
rather than launching it with an incomplete environment. Coral also skips
discovered definitions that would push the complete tool payload beyond the
active model's context-relative budget; `/mcp` reports the skipped tool. Changes
to server configuration, context size, model, or discovered tools require a
fresh manager or session.

On first use, Coral resolves the executable to its real path and asks you to
approve the alias, configured command, resolved executable, complete ordered
arguments, neutral home-directory working directory, `env` values, forwarded
environment names, enabled tools, yolo-eligible tools, and SHA-256 launch fingerprint. Approvals
are stored as one record per approved launch under `CORAL_HOME/mcp-trust.d/`. A
nonempty `yoloTools` list is fingerprinted, so adding, widening, narrowing, or
removing yolo authority requires ask-mode approval again unless that exact
launch was approved before. The same goes for `env`. When either is missing or
empty it is omitted from the hash, so older trust records stay valid. The fingerprint
does not hash executable contents or resolve a mutable container tag, so an
update at the same path or tag does not trigger reapproval.

In ask mode, launch approval is requested sequentially in configuration order.
In yolo, Coral never prompts: servers with missing or stale trust remain
`needs_trust`, while unrelated current-trust servers may still start. Coral
starts at most two authorized servers at once, then installs their tools in
configuration order so collisions, budgets, and model-visible ordering remain
deterministic.

MCP stdio messages are newline-delimited and limited to 16 MiB or 8,192 retained
fragments per unfinished message. Supported tool result content is sanitized and
redacted incrementally; Coral retains at most a 100,000-character result body
before appending an explicit omitted-character marker. A server that exceeds a
protocol-message limit is stopped and shown as failed in `/mcp`.

Use `/mcp` at any time to inspect configuration errors and each server's state,
resolved executable, working directory, forwarded environment names, ask tools,
yolo tools, currently available namespaced tools, and bounded diagnostic text.
The command is observational and never launches a server. Common states:

- `configured`: valid config has not started yet; send a chat turn in the active
  mode
- `needs_trust`: ask can show the launch prompt on a turn; yolo skips the server
  and directs you to switch to ask
- `blocked`: the active mode has no opted-in tools, or hard permission denies
  removed every active-mode candidate before launch
- `failed`: inspect the bounded detail/stderr for a missing executable, missing
  environment variable, Docker daemon failure, timeout, protocol error, or
  allowlisted tool the server did not expose
- `rejected`: ask-mode launch trust was declined for this session
- `stopped`: an interrupted/timed-out call retired the server; restart Coral to
  use it again
- `ready`: discovery succeeded and only the listed active-mode namespaced tools
  are available

### Environment variables

| Variable                | Behavior                                                                         |
| ----------------------- | -------------------------------------------------------------------------------- |
| `CORAL_HOME`            | Move mutable Coral state from `~/.coral` to another directory                    |
| `CORAL_NUM_CTX`         | Override the project context-window ceiling; environment wins over `.coral.json` |
| `CORAL_EMBEDDING_MODEL` | Override the semantic embedding model; environment wins over `.coral.json`       |
| `AGENTS_HOME`           | Shared Agents directory for personal skills and standing instructions            |

## Local data and privacy

By default Coral stores:

| Path                                              | Contents                                                               |
| ------------------------------------------------- | ---------------------------------------------------------------------- |
| `~/.coral/sessions/*.json`                        | Authoritative saved conversations, todos, and bounded undo/redo        |
| `~/.coral/sessions/leases.sqlite`                 | Which sessions an ACP client holds, and the session write lock         |
| `~/.coral/history.jsonl`                          | Append-only prompt history; navigation loads the newest 500 valid rows |
| `~/.coral/prefs.json`                             | Mutable UI preferences such as the selected theme                      |
| `~/.coral/telemetry.d/`                           | Immutable per-Agent-lifetime counter deltas                            |
| `~/.coral/eval-telemetry.d/`                      | Optional immutable eval counter deltas                                 |
| `~/.coral/eval-runs/`                             | Finished reps of an eval run in progress                               |
| `~/.coral/retrieval/v2/spaces/*.chunks-v3.sqlite` | Semantic indexes isolated by embedding space and chunker version       |
| `~/.coral/retrieval/index.sqlite`                 | Preserved legacy retrieval cache; current Coral does not open it       |
| `~/.coral/mcp-trust.d/<alias>.<fingerprint>.json` | Atomic MCP launch approval records, one per approved launch            |
| `~/.coral/calibration.d/*.json`                   | Context-window measurements, one file per model and server             |
| `~/.coral/tool-grants.d/<sha256>.json`            | One persistent grant per tool and workspace                            |
| `~/.coral/jobs/<id>/`                             | Durable task records, events, checkpoints, command output, worktree    |

Personal skills live under `AGENTS_HOME/skills` (default
`~/.agents/skills`), with standing instructions in `AGENTS_HOME/AGENTS.md`.
For Ollama, an optional [`AGENTS_HOME/AGENTS.local.md`](docs/skills.md#prompt-and-loading)
replaces those instructions.
Those user-owned paths are not relocated by `CORAL_HOME`.

`CORAL_HOME` relocates every path in this table. The separate read-only user
configuration remains `~/.coral.json`.

Durable tasks also keep a private directory for the control socket at
`/tmp/coral-jobs-<uid>-<hash>/`, a locked worktree for each task in the source
repository's worktree list, and a `coral/job-<id>` branch. Coral retains all of
these after a task settles. See [Durable coding tasks](docs/jobs.md).

Semantic indexing keeps fitting TS/JS declarations and class members together.
The chunker-version suffix preserves older caches and lets old and new Coral
processes coexist; the next search or `/index` builds the new cache.

Multiple Coral processes may share one `CORAL_HOME`. Atomic replacements use
private unique temporary files. Session discovery scans the authoritative
session files, so a stale legacy `sessions/index.json` cannot hide a session;
two processes working on the same session ID are not merged; the second one to
save continues under a new ID. A session that an ACP client holds cannot be
opened, saved, or renamed by another process. Telemetry deltas and per-launch
trust records avoid unrelated lost updates. Preferences remain whole-file last-writer-wins.
History is not compacted during ordinary reads, so its file can grow beyond the
500 entries retained for navigation.

Retrieval databases use a bounded SQLite wait and WAL transactions when two
processes index the same workspace and embedding space. Coral preserves old and
superseded caches because deleting a database another process may still have
open is unsafe. To clear them, first close every Coral process, then remove the
desired files under `CORAL_HOME/retrieval/`; they are reproducible caches.

Coral does not upload these files or emit remote telemetry. If you use a hosted
`anthropic/<id>`, `openai/<id>`, or `google/<id>` model, prompts, attached files,
tool results, and conversation context are sent to that provider. With a
free-tier key, or a project in its invite-only Contributor Tier, Google may use
prompts and replies to improve its products and people may read them. If you set
`--host` to a non-local Ollama server, they are sent to that server. If you
enable MCP, Coral sends model-generated MCP arguments to the trusted subprocess
and returns its results to the model, so any remote service used by that
subprocess becomes an additional data boundary.

## Development

```bash
npm run typecheck -- --pretty false
npm run format:check
npm test
npm run build
npm run typecheck:tests
npm run check:dev-tools
npm run check:architecture
npm run check:changelog
npm audit --audit-level=high
```

See [scripts/README.md](scripts/README.md) for maintenance/research tooling and
[tests/scripts/eval/README.md](tests/scripts/eval/README.md) for the live-model
evaluation harness.

The supported npm package surface is the `coral` executable. Coral does not
expose a JavaScript API or supported deep-import paths from its emitted `dist/`
tree.

## Known limitations

- Coral is pre-1.0 and currently optimized for large, capable local models.
- TypeScript/JavaScript are the only languages with LSP-backed code intelligence.
- `bash` is not sandboxed; use `ask` mode with models you do not fully trust.
- MCP supports local stdio tool servers in ask mode plus exact pre-trusted
  `yoloTools` subsets. Remote transports, OAuth, standalone resource
  discovery/reads, prompts, sampling, elicitation, hot config/tool-list updates,
  MCP use from subagents, and parallel MCP calls are deferred. Text resources
  embedded directly in a tool result are supported.
- MCP processes are not sandboxed. Coral bounds each newline-delimited stdio
  protocol message, but a trusted server can still consume host resources in
  its own process; use only servers you trust.
- Semantic search uses an in-process vector scan and is intended for ordinary
  project sizes, not giant monorepos.

## License

Coral is available under the [MIT License](LICENSE).
