# Permissions and approval

Coral has **four different knobs**. Mixing them up is the usual source of confusion.

| Knob                    | Values                                            | Where                                                                                                          |
| ----------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Per-tool policy**     | `always_allow`, `require_approval`, `always_deny` | Built-in defaults, `~/.coral.json` `permissions`, project `.coral.json` `permissions`                          |
| **TUI permission mode** | `ask` or `yolo`                                   | `--yolo`, `/permissions`, `Ctrl+Y`                                                                             |
| **MCP mode**            | `off`, `ask`, `yolo`                              | Interactive TUI always passes ask or yolo. `off` is Agent default, subagents, and `coral exec` without `--mcp` |
| **Workspace grants**    | per tool, per workspace                           | `(a)` for the session or `(p)` to persist, on a tool approval; `/permissions grants`, `/permissions revoke`    |

Policy is not a mode. Mode is not a sandbox.

---

## Per-tool policy

Resolved by `resolvePermissions(cwd)`:

1. Catalog defaults for built-ins
2. User `~/.coral.json` `permissions` (may loosen defaults)
3. Project `<cwd>/.coral.json` `permissions` — **stricter only** (`always_allow` < `require_approval` < `always_deny`)

Unknown names (including MCP tools you have not listed) use `require_approval`.

Invalid policy strings are dropped.

MCP tools are keyed by the canonical name `mcp__<alias>__<tool>`. Project config may tighten those keys; it cannot define the server or add it to `enabledTools` / `yoloTools`.

### Built-in defaults

**`always_allow`:** `read_file`, `grep`, `glob`, `list_files`, `search_code`, `skill`, `code_intel`, `git_status`, `git_diff`, `git_log`, `task`, `todo_write`

**`require_approval`:** `write_file`, `edit_file`, `bash`, `git_add`, `git_commit`, `git_switch`, `git_push`

Set `always_deny` in JSON to hide a tool from model requests. Coral still refuses calls to it by name.

---

## Ask vs yolo (interactive)

**Ask (default):** prompt before `require_approval` calls. MCP uses full permitted `enabledTools`. First or changed launch identity can show a trust modal.

**Yolo:** auto-approve `require_approval` **tool** calls, including file tools that were promoted because the path leaves the workspace. `always_deny` still blocks. MCP advertises only exact `yoloTools` whose **current** launch fingerprint was already approved in ask. Yolo never opens or persists new launch trust.

Mode change drops the old MCP catalog and processes immediately; the new allowlist is built on the **next chat turn**. You cannot toggle mode while a turn or command is running.

There is no TUI `off` permission mode. Turning MCP off for an interactive session is not a `/permissions` value — leave servers unconfigured, or use headless without `--mcp`.

---

## Workspace path gate

File/search/code-intel tools and `git_diff` / `git_log` / `git_add` that declare a `path` (or `paths`) argument still need a **separate** approval when that path is outside the workspace, even if their normal policy is `always_allow`. The same goes for a `git_diff` `ref` that names a path outside it. `grep`, `glob`, `list_files`, and `git_diff` default a missing path to `.`. `read_file`, `write_file`, `edit_file`, and `code_intel` require an explicit path.

- Lexical `..` escape: `Access outside workspace requires approval: …`
- Symlink escape: **fail closed** — `Access outside workspace through symlink is not allowed: …` (not an approval prompt)
- Dangling symlink, even one aimed inside the workspace: **fail closed** with `Cannot resolve … inside the workspace (dangling symlink or unreadable path)`
- `~` or a path starting with `~/`: rejected, never expanded, with `Paths starting with ~ are not expanded; use an absolute path: …`

After you approve, that invocation may read/write the resolved path. Outside-workspace **writes/edits are not undoable**. The approval prompt says the call is outside the workspace and still shows the diff for an outside `write_file` / `edit_file`.

For `code_intel`, the workspace path gate checks only the `path` argument. If a workspace file or its `tsconfig.json` / `jsconfig.json` imports or references TypeScript, JavaScript, or JSON files outside the workspace (for example a sibling package in a monorepo), `typescript-language-server` still loads them as part of the project, so `hover`, `diagnostics`, `definition`, and `references` on an in-workspace file can surface types (including literal constant values), diagnostics, or relative paths from those outside files without an additional approval prompt.

### Protected paths

`write_file` and `edit_file` calls aimed at a protected path always ask in ask mode, even when the tool is `always_allow` or a session or workspace grant exists. Protected paths are any `.git` directory or file (judged on both the path given and its symlink-resolved target), any folder laid out as a git directory under another name (`HEAD` with `objects` and `refs`, or with `commondir`), `CORAL_HOME`, `AGENTS_HOME`, `~/.coral.json`, a `.coral.json` in any folder, the file the workspace's own `.coral.json` links to, and any file that an MCP server in `~/.coral.json` names as its command or as an argument, links included. The prompt labels the call protected and offers no `(a)` or `(p)`. A root that does not exist yet still matches when reached through a symlinked parent, a symlinked `HOME`, or the macOS `/System/Volumes/Data` spelling. On macOS and Windows the comparison ignores case, so `~/.Coral.json` counts too, and on Windows trailing dots and spaces in a name are ignored. Only a jobs worktree (`CORAL_HOME/jobs/<id>/worktree`) keeps its own files ordinary, except a `.coral.json` or a file of a configured MCP server; any other workspace inside or equal to one of these directories asks for every file write. ACP `auto-accept-edits` and its session grants never cover them; yolo and ACP `full-access` still allow them. `coral exec` and jobs reject them like any other approval.

### Control characters on approval surfaces

For linked writes and edits, approvals show the requested path and its resolved destination, including links in parent directories. Coral checks the destination again before applying a previewed change.

Approval prompts, tool-call headers, diffs, and ACP tool titles show C0/C1 control bytes, bidi controls, zero-width marks, variation selectors, other default-ignorable or format characters, and line or paragraph separators escaped as `\xNN` (ASCII controls) or `\u{...}` (everything else) instead of removing them, and the prompt adds a warning row when the call or MCP server entry contains any. Text that starts or ends in whitespace is shown in quotes. Ordinary emoji presentation stays as is: a variation selector right after an emoji or keycap base, and a zero-width joiner between two emoji. Ordinary tool output in the transcript is still stripped.

**Not covered by path policy:** `bash`, the other `git_*` tools, `search_code`, `skill`, `task`, `todo_write`, MCP tools. The `skill` tool can read only its discovered package's `SKILL.md` and `references/`; it cannot execute scripts. `bash` runs in the session cwd with no workspace fence; after you approve the command, the shell can touch anything the OS user can.

---

## Parallel calls

A batch of consecutive calls runs in parallel only if each tool is `parallelSafe` **and** the resolved policy is `always_allow`. Promoted outside-workspace calls are serial. MCP is always serial across servers.

---

## What yolo does not do

- Override `always_deny`
- Prompt for or save MCP launch trust
- Widen `yoloTools` (only user `~/.coral.json` can list them, as a subset of `enabledTools`)
- Sandbox `bash` or MCP processes
- Change headless exec: exec **always rejects** approval prompts. Yolo is an interactive concept
- Write workspace grants. Yolo never needs them; grants are written only by `(p)` on an ask-mode approval

---

## Approval UX

See [TUI](tui.md) for keys and scrolling. Tool reject message to the model: `Tool call rejected by user`, or with a typed reason `Tool call rejected by user: "<reason>". Adjust your approach to follow this feedback instead of retrying the same call.` (reason sanitized, one line, max 500 characters). ACP, exec, and jobs never carry a reason. Deny: `Tool {name} is denied by permission policy`. Unknown: `Unknown tool: {name}`. Interrupt: `Tool call interrupted`.

MCP launch body includes alias, command, resolved executable, args, home-directory working directory, literal `env` values, forwarded **environment names** (not their values), enabled tools, yolo tools, SHA-256 fingerprint, and a not-sandboxed warning.

### Session and workspace grants

On a tool approval, `(a)` approves and grants that tool identity, with **any arguments in the same scope**, for the rest of the session. Scopes are separate: `(a)` on an in-workspace prompt covers only in-workspace calls of that tool, and `(a)` on an outside-workspace prompt covers only outside-workspace calls. The prompt says which scope it grants. `(p)` does the same as an in-workspace `(a)` and also remembers the grant for this workspace, so the next Coral session in the same directory does not prompt for that tool again.

- A grant covers a tool name, not its arguments. `bash` granted means any command in that workspace.
- Grants are keyed to the tool and the realpath of the active session's cwd. Resuming a session from another directory uses that directory's grants, never the launch directory's. A clone, a jobs worktree, or a different `CORAL_HOME` sees none of them.
- Only trusted built-in tools can be persisted. MCP tools keep session-scoped `(a)`; their persistent authority is `~/.coral.json` `permissions` and `yoloTools`, fingerprinted by launch trust.
- Outside-workspace promotions are never persisted, and a workspace grant never covers an outside-workspace call. `(p)` is hidden on those prompts and `(a)` grants the outside scope for the session.
- Protected-path writes are never covered by any grant (see [Protected paths](#protected-paths)).
- `always_deny` is checked before any approval, so a grant can never override it. A project `require_approval` tightening does not block a grant, matching yolo.
- Project config cannot create, read, or widen a grant. Only a key press in an interactive approval writes one.
- `coral exec` and ACP never consult workspace grants. ACP's always-allow option (named for its inside- or outside-workspace scope) keeps an in-memory grant for its session binding only, with the same in-workspace and outside-workspace scopes.

`/permissions grants` lists the active session workspace's grants. `/permissions revoke <tool>` forgets one and also drops the matching session grant (names are case-sensitive, and an unknown name is reported); `/permissions revoke all` forgets every grant for the workspace and every session grant, MCP and outside-workspace ones included. Saved grants are read on each call, so a revoke also reaches other open sessions. Storage: `CORAL_HOME/tool-grants.d/<sha256>.json`, one file per grant, validated and fail-closed on read.

---

## Headless

`coral exec` profiles force `always_allow` on their built-in catalog tools: a configured `always_deny` still wins, whereas a configured `require_approval` does not override the profile's forced `always_allow` (outside-workspace and protected-path promotions still require approval and are rejected). Every `onToolApproval` / `onMcpLaunchApproval` / doom continue is rejected, so unexpected tools never run. For `--mcp`, configured per-tool policies (`always_allow`, `require_approval`, `always_deny`) still apply, so `--mcp` only runs tools from already-trusted servers whose namespaced tools are `always_allow`. Durable tasks (`coral jobs`) follow the same built-in rule for their worker catalog (`always_deny` wins; `require_approval` does not override worker pre-approval). Details: [CLI](cli.md), [Durable coding tasks](jobs.md).

---

## Undo and secrets

`/undo` checks that the file on disk still matches Coral's recorded `after` (undo) or `before` (redo). If you or another process edited it: `file changed outside Coral`. Summarize, `/compact`, and `/clear` clear undo; tool-result prune does not, and a history trim drops undo only for the turns it removes. Session snapshots under `CORAL_HOME/sessions/` can duplicate file contents, including secrets.

---

## Related

[Configuration](configuration.md) · [MCP](mcp.md) · [Tools](tools.md) · [TUI](tui.md) · [Architecture](architecture.md)
