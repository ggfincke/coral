# Tools

Coral exposes a fixed built-in catalog to the model, plus optional MCP tools you allowlist. Names below are the **exact** tool names in `src/tools/registry.ts`.

Policy and path-gate summary: [Permissions](permissions.md). MCP names: `mcp__<alias>__<tool>` — [MCP](mcp.md).

TUI labels (Read, Write, Shell, …) are display only.

---

## Catalog at a glance

| Name          | Default policy   | Path gate            | Subagent | Parallel | Approval notes                                         |
| ------------- | ---------------- | -------------------- | -------- | -------- | ------------------------------------------------------ |
| `read_file`   | always_allow     | `path`               | yes      | yes      | Outside workspace still prompts                        |
| `write_file`  | require_approval | `path`               | no       | no       | Outside workspace: not undoable                        |
| `edit_file`   | require_approval | `path`               | no       | no       | Exact match; optional `replace_all`                    |
| `grep`        | always_allow     | `path` (default `.`) | yes      | yes      | Needs `rg`                                             |
| `glob`        | always_allow     | `path` (default `.`) | yes      | yes      | Needs `rg`                                             |
| `list_files`  | always_allow     | `path` (default `.`) | yes      | yes      | Tree, depth cap 5                                      |
| `search_code` | always_allow     | no                   | yes      | no       | Local embedding index                                  |
| `skill`       | always_allow     | no                   | no       | yes      | Discovered instruction files only; in `exec` read-only |
| `code_intel`  | always_allow     | `path`               | yes      | no       | TS/JS LSP                                              |
| `bash`        | require_approval | no                   | no       | no       | Not sandboxed                                          |
| `git_status`  | always_allow     | no                   | yes      | yes      |                                                        |
| `git_diff`    | always_allow     | `path`, `ref`        | yes      | yes      |                                                        |
| `git_log`     | always_allow     | `path`               | yes      | yes      |                                                        |
| `git_add`     | require_approval | `paths`              | no       | no       |                                                        |
| `git_commit`  | require_approval | no                   | no       | no       | Staged only                                            |
| `git_switch`  | require_approval | no                   | no       | no       |                                                        |
| `git_push`    | require_approval | no                   | no       | no       | 5 min timeout                                          |
| `task`        | always_allow     | no                   | no       | no       | Spawns read-only child                                 |
| `todo_write`  | always_allow     | no                   | no       | no       | Primary session only                                   |

Ollama models do not get `task`, `git_add`, `git_commit`, `git_switch`, or `git_push` by default; see [Tool profiles](configuration.md#tool-profiles) for `tools.localTask` and `tools.localGitWrite`. They also do not get `search_code` while its embedding model is not pulled.

Subagent set: the nine `yes` rows under Subagent (read-only `task` subagents omit `skill` and the skill catalog to keep their prompt bare). `coral exec --permission-profile read-only` uses those nine tools plus `skill` when skills are installed. `workspace-write` adds `write_file`, `edit_file`, `bash` only.

A built-in tool that asks for approval by default refuses parameters it does not have before it asks. The others ignore them and say so in the result.

Ripgrep timeout 15s. `grep` and `glob` read rg output as it streams and keep only the lines they show, at most 5 MiB of text; the rest is counted, so a large result returns the first hits and the real total. Git default timeout 10s except `git_add`, `git_commit`, `git_switch`, and `git_push` (5 min, since they run hooks or filters). Each tool result can use up to 40,000 characters for Ollama or 100,000 for hosted models. The remaining request budget can reduce either limit.

---

## File and search

### `read_file`

Read a text file. **Required:** `path` (absolute or relative). Optional `offset` (first line, 1-based) and `limit` (line count) return one page with the total line count. A read ends at a whole line when it reaches the output limit or the room left in the request, and reports the real last line and `Next offset`. A single line over the limit shows its start.

Cap: 1,048,576 bytes. Oversized files tell the model to use `grep`, or `bash` with `head`/`tail` when it has `bash`. Missing or unreadable paths error, and only regular files are read (a FIFO or device is refused instead of blocking). Binary files are **not** detected. Invalid UTF-8 is shown with U+FFFD in place of the bad bytes, after a note that `edit_file` and `write_file` will refuse to change that file. Workspace check as above.

### `write_file`

Create/overwrite a file, creating parent directories. Refuses to create a path that starts or ends with whitespace. **Required:** `path`, `content`.

In-workspace: refuses content over the 1 MiB undo-capture limit, and refuses if the previous file cannot be read for a snapshot; records a diff and undo snapshot. Outside workspace (after approval): writes, **not undoable**, and refuses an existing file that is over 1 MiB or cannot be read. Either way it refuses to overwrite an existing file that is not valid UTF-8, a file that changed on disk since the model last read all of it, and a file that changed after you saw its approval.

### `edit_file`

Surgical replace. **Required:** `path`, `old_string`, `new_string`. Optional `replace_all` (default false).

Fails if `old_string` is empty, equals `new_string`, is missing, or matches more than once unless `replace_all`. Whitespace-tolerant fuzzy match may still apply and mark the call repaired (the model is told to copy exact text next time). Same undo size cap as write for in-workspace results. Refuses a file that is not valid UTF-8, and a fuzzy match whose indentation could mean two things. CRLF files keep CRLF, so an edit that changes only line endings is refused. If a write fails, `edit_file` and `write_file` put the old text back. Both refuse when the file changed after you saw the approval. If a file the model had read changed before that, `edit_file` still edits the current text and tells the model to read it again.

### `grep`

Regex search via `rg -n -H --sort=path --hidden --regexp`, skipping `.git/` and files that ignore rules match. **Required:** `pattern`. Optional `path` (default cwd), non-empty `include` glob. `$` also matches before a CRLF line end. [Search rules](#search-rules) cover both.

Max **200** hits. For every provider, each matching line shows up to **2,000 source bytes** around the start of its first match. An ellipsis marks each clipped end. A long match can extend past the preview. No matches: `No matches found.` Missing `rg`: install hint `https://github.com/BurntSushi/ripgrep#installation`.

### `glob`

File names via `rg --files --hidden --sortr=modified`, skipping `.git/` and files that ignore rules match. **Required:** non-empty `pattern`. Optional `path` (default cwd).

Max **100** paths, newest first. No matches: `No matching files found.`

### Search rules

These hold for `grep` and `glob`:

- A `pattern` or `include` with a folder in it starts at `path`. Repeating `path` in front, a leading `./`, and an absolute path inside the workspace work too.
- `.gitignore`, `.ignore`, and `.git/info/exclude` always apply, whatever the glob says. To search an ignored file or folder, name it as `path`. In a folder without a Git repository, the workspace's own `.gitignore` files apply as well, but not one above the workspace.
- Git can track a file that an ignore rule matches, for example one added with `git add -f`. Those are skipped, and the result names the first three.
- If some paths cannot be read, the result holds what was found and says it is incomplete.
- Your own ripgrep config file (`RIPGREP_CONFIG_PATH`) is not used.

### `list_files`

Indented tree. Optional `path` (default cwd), `depth` (default **2**, max **5**, minimum 1).

Max **200** entries; the requested folder's own entries come first. A folder that cannot be read is an error. Directories show `/`. Symlink directories show `/@` and are **not** recursed. Symlink files show `@`, also when their target is missing. Skips folders and links with common noise names: `.git`, `node_modules`, `.next`, `.cache`, `dist`, `build`, `__pycache__`, `.venv`, `venv`, `target`, `.DS_Store`, `.idea`, `.vscode`, `coverage`, `.nyc_output`, `.turbo`, `.parcel-cache`. A plain file is skipped only when it is named `.git` or `.DS_Store`.

---

## Semantic search

### `search_code`

Natural-language search over an on-disk embedding index for **this project**. **Required:** nonempty `query` after trim (`search_code requires a non-empty query`). Optional `topK` (default **5**, clamped 1–**20**).

Each search refreshes the index (`refreshDeduped`). Snippets: at most 12 lines / 1,200 characters. Empty: `No semantically similar code chunks found.`

Index path: `CORAL_HOME/retrieval/v2/spaces/<sha256>.chunks-v3.sqlite`. Space id is SHA-256 of a version string plus normalized Ollama host plus the embedding model's **manifest digest** from `/api/tags`. Missing/ambiguous digest fails closed (no reuse under a mutable tag). The chunker-version suffix isolates different chunk layouts. Older caches remain untouched; the first search or `/index` builds the new cache.

Indexing limits: 2,000 files, 512 KiB per file, skip binaries, the `list_files` noise set (except tracked files under `build/`, `dist/`, `target/`, and `coverage/` in Git repos, which stay indexed), extra names `.coral` / `.coral-retrieval`, **reject symlinks**. Git repos use `git ls-files` (tracked files, plus untracked ones that are not ignored). Outside a repository, or in a folder that an outer repository ignores, `rg` lists the files and applies `.gitignore`. Any other git error fails the refresh and keeps the old index. Files in submodules and nested repositories are not indexed and do not show in the `@` picker; open that folder as the workspace to search it. When the index is incomplete, the result says so.

TS/JS chunks follow top-level statements, preserving fitting declarations and leading comments. Oversized class declarations split at direct member boundaries so fitting methods stay whole. Parsing supports `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, and `.cjs`; it uses the existing TypeScript parser lazily, without type checking or a language server. Incomplete syntax can use recovered boundaries when they still cover the source safely.

Chunks have an 80-line / 6,000-character budget. Oversized units, unsupported files, and unusable syntax boundaries use the existing line splitter. Windows overlap by 10 lines, or by a quarter of the window when long lines make it shorter than 40. A single indivisible line may exceed the character budget. Original line ranges are retained, CRLF is normalized, and outer whitespace is trimmed; no synthetic context is added. Search ranking and the 12-line snippet display are unchanged. Structural checks do not establish improved semantic ranking.

Default embedding model: `nomic-embed-text`. `/index` and `/index rebuild` (or `force`) share this indexer. Intended for ordinary project sizes, not giant monorepos (in-process vector scan).

---

## Skills

### `skill`

Load one discovered instruction pack. **Required:** `name` from the system
prompt's bounded Skills catalog. Optional `file` defaults to `SKILL.md` and may
name only a file under `references/`. Lookup uses the same ASCII case-folded
identity as slash commands.

The tool is offered only when at least one skill is installed. It is
read-only and parallel-safe; `coral exec --permission-profile read-only`
includes it, while read-only `task` subagents omit it (and the skill catalog)
to keep their prompt bare. It never reads `scripts/` or executes package files. Missing, escaping,
non-regular, and files over 1 MiB fail closed. Discovery, precedence, and
collision diagnostics are documented in [Skills](skills.md).

---

## Code intelligence

### `code_intel`

Coral offers this tool when the working directory contains `tsconfig.json`, `jsconfig.json`, or `package.json`. It uses the bundled `typescript-language-server`. **Required:** `operation` (`definition` | `references` | `hover` | `diagnostics`), `path`. Position ops need 1-based integer `line` and `character` ≥ 1 (UTF-16). Diagnostics needs path only. Unsupported path: `code_intel supports .ts, .tsx, .mts, .cts, .js, .jsx, .mjs, and .cjs files`. UTF-16 files are refused too. No service: `code_intel is unavailable in this session`.

The server starts on first use, is shared with `task` subagents, and stops after 5 idle minutes or when the owning Agent disposes. Timeouts: 30s startup, 15s requests, 5s diagnostics (15s for the first answer after a start). `references` covers only the projects the server has loaded; use `grep` for a workspace-wide check. Diagnostics start with a note when no `tsconfig.json` or `jsconfig.json` includes the file. The workspace path gate checks only `path`; if a workspace file or its `tsconfig.json` / `jsconfig.json` imports or references TS, JS, or JSON files outside the workspace, the language server still loads them, so `hover`, `diagnostics`, `definition`, and `references` on an in-workspace file can surface types (including literal constant values), diagnostics, or paths from those imported files without another prompt (see [Permissions](permissions.md#workspace-path-gate)). Other languages, code actions, rename, and workspace-wide diagnostics are out of scope. See [Architecture](architecture.md).

---

## Shell

### `bash`

**Required:** `command`. Optional `timeout`, a whole number of milliseconds from 1 to 2,147,483,647 (default **30,000**). Runs under `/bin/bash -c` in its own process group with no stdin and no controlling terminal; a timeout or cancel stops the whole group. Background jobs (`cmd &`) of a finished command keep running with their output discarded until Coral exits, when their next write ends them; redirect their output (`cmd > log 2>&1 &`) to keep them past the session. Output past 1,048,576 characters per stream keeps its first 65,536 and its last characters around an omitted-count marker. A failure's error starts with a line naming the exit code, signal, timeout, or cancel, followed by stderr cut to its head and tail when long. Commands containing raw control characters other than tab and newline are refused. Hosted API keys (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) are removed from the environment of `bash`, Git, task commands, clipboard programs, external editors and other helper processes. MCP servers keep their explicit environment configuration.

Every call starts in the session cwd, so a `cd` or `export` does not carry over. A command that prints nothing returns `(no output)`. If a background process is still running when the command ends, the result says so, and what it prints later is lost unless it goes to a file. **Not sandboxed.** Network and paths outside the project are allowed once you approve the command (or yolo auto-approves).

---

## Git

Refs, branches, remotes, and `git_add` paths starting with `-` are rejected so git does not treat them as options; `git_diff` and `git_log` pass `path` after `--`, so file names starting with `-` are accepted there. Pathspecs starting with `:` (pathspec magic) are rejected, and `path` / `paths` go through the workspace path gate. Every call disables `core.fsmonitor` and refuses a bare repository found in the current folder (`safe.bareRepository=explicit`); a worktree of a bare repository works. Read-only calls never download: in a partial clone, a diff or log that needs a missing object fails and says so. Read-only calls (status, diff, log, and Coral's own git context) also turn off every hook (`core.hooksPath` and each event a config-defined `hook.*` names) and blank every `filter.*` driver in the repository's own config; a config too large to override that way makes the read fail instead. Filter drivers defined in a submodule's own config are not covered and can still run when status or diff recurse into it. Durable tasks (`coral jobs`) run git on the source repo with fsmonitor and hooks off but filter drivers on, so a configured `clean` filter there still runs. Task git never prompts on the terminal, and only the worktree checkout may download missing objects. Read-only calls take no index lock, so they cannot get in the way of a commit. Coral overrides `diff.relative`, disables external diffs, text conversion and color, and shows submodules in short form. Logs use `--no-color --no-show-signature`. Hooks and filter drivers still run for the approval-gated `git_add`, `git_commit`, `git_switch`, and `git_push`, so repo config can run commands there. Those four run without a terminal and with `GPG_TTY` empty, so a credential, host-key, or passphrase prompt fails instead of waiting; use a credential helper, ssh-agent, or a GUI pinentry. A gpg-agent that already knows a terminal from its own startup can still draw a terminal pinentry there. A timeout stops their hooks too. `git_push` refuses a remote with `mirror = true` or a push refspec led by `+` or `:` (with no remote given, any such remote, and the error says to pass `remote`), and refuses when it cannot read those settings.

### Read

- **`git_status`** — optional `short` (default **true**) → `git status --short` vs `git status`. Short output prints names as they are on disk, relative to the session folder, so they can be passed to `git_add`.
- **`git_diff`** — optional `staged`, `stat`, `ref`, `path`. Uses `--staged`, `--stat`, optional ref, `-- path`. Without `path` it covers the workspace folder only, also inside a larger repository. A `ref` that names a file outside the workspace, such as `HEAD:../other/a.ts`, needs approval like `path`. Output cut off by the buffer or a timeout is an error, not a partial diff. Outside a usable repository it fails instead of comparing files.
- **`git_log`** — optional `count` (default **10**, a whole number from 1), `oneline` (default **true**), `ref`, `path`. Without `path` it shows repository-wide history, even from a nested workspace. With `oneline: false` it shows the full hash, author, date, and message.

### Mutation (always approval-gated by default)

- **`git_add`** — `all:true` → `git add -A -- .`, which stays inside the session folder; else `git add -- …paths`. Requires `paths` or `all`. Paths are plain names, so wildcards are not expanded. Reports what the call staged. All four tools add git's warnings and server messages to a successful result.
- **`git_commit`** — required nonempty `message` after trim (`git_commit requires a non-empty message`). Does **not** auto-stage. `git commit -m`. The approval shows the staged files and the hooks that will run, and the result lists the committed files. When a hook times out after the commit exists, the error names the new commit.
- **`git_switch`** — required `branch`; optional `create` (default false), `startPoint` (requires `create:true`). Create path runs `git check-ref-format --branch`.
- **`git_push`** — `git push --porcelain`; optional `remote` (must be a configured remote), `branch` (requires `remote`; `HEAD` or a plain branch name, no `+`, `:`, `^`, `~`, or `@{`), `setUpstream` (requires both) → `-u`. A given `branch` always lands on the branch of the same name, whatever `push.default` or `remote.<name>.push` says. Without `branch`, git's settings pick the target, except that `push.default=matching` pushes only the current branch, and the approval box shows the branch, the remote, and the hooks that will run. Timeout 5 min.

`/diff` in the TUI is a user command (staged and unstaged changes plus a list of untracked files), not this tool.

---

## Subagents and todos

### `task`

Delegate bounded research. **Required:** nonempty `prompt` after trim (`task requires a non-empty prompt`; the child sees **only** this, not the parent conversation). Optional `description` (3–5 words) is the TUI summary only — **not** forwarded.

Child: 24 tool-round cap; the nine read-only subagent tools listed above; no `skill`; no MCP; no `todo_write`; denies unexpected approval-gated tools; shares LSP and `num_ctx`. Returns a final report. Hitting the round cap, repeating the same call, or an interrupt is reported as an error, with what the child found so far. Interrupt/`Esc` aborts the child via the run signal.

### `todo_write`

Replace the whole list each call. **Required:** `todos` array of `{ content, status }` where status is `pending` | `in_progress` | `completed`. **At most** one `in_progress` (zero is allowed). Empty list: `Cleared the task list`. Glyphs: `[ ]` `[~]` `[x]` in the `todo_write` tool result; `/todo` and the live panel use `○` `●` `✓`.

`/todo` and `/todo clear` are the user-facing views. State is per primary Agent and persisted with the session. Undo restores todo snapshots when the turn recorded a change.

---

## MCP tools

Discovered after a trusted launch. Serial execution. Default `require_approval`. Cannot impersonate built-in names or inherit subagent/parallel/path metadata. Not visible to `task`. Full contract: [MCP](mcp.md).

---

## Related

[Permissions](permissions.md) · [Architecture](architecture.md) · [Context](context.md) · [MCP](mcp.md)
