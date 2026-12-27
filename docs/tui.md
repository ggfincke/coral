# TUI

Interactive Coral is an Ink app. Type a prompt to run a turn. Slash commands and keybindings are handled by Coral, not the model.

`/help` prints the same command list (canonical order), discovered skill
winners, and advertised keybindings. Built-in commands stay local; a skill
slash name starts a semantic Agent turn.

---

## Header and status

Header: `coral`, the workspace path, the model (or `pick a model`), and `[ask]` or `[YOLO]`.

The status row sits right above the message box: `ready`, or the run stage (`waiting for model`, `thinking`, `responding`, `compacting context`, `running {tool}`) with elapsed time. Notices such as `no tokens` and `ctx low · /compact` follow it, and hints such as `ctrl+c interrupts` sit at the right. Scrolling back shows `scrollback`.

Below the message box, the stats row shows the last decode and prefill speed, context use with a gauge, tokens since open, and the session cost when there is one. A dash means no measurement yet. The last row lists the keys that work right now. Small terminals stack the stats and drop blank rows and rules first, never a stat.

Welcome (`welcome to coral`) shows only while the transcript is empty.

The todo panel under the status row shows the live `todo_write` list (max **8** rows, always including the active task; glyphs `○` pending, `●` in progress, `✓` completed). `/todo` is the command view of the same state.

---

## Slash commands

Parser: input must start with `/`; the name is lowercased; whitespace splits arguments. A name that contains `/` or starts with `*` is not a command, so messages that start with a path (`/tmp/a.png`) or a comment (`//`, `/*`) are sent as they are. Unknown: `Unknown command: /name` plus a hint to `/help`.

Aliases work for dispatch and `/` completion. The command palette runs the **canonical** name (`/permissions`, not `/perm`).

Discovered skill names share this registry. Built-ins win exact collisions;
otherwise only the full name invokes the skill, case-insensitively; completion
fills in partial names. While a run is active, a skill invocation queues like a
plain message. The transcript, history, session title,
and restored session preserve the typed slash text while the model receives a
synthetic instruction to load the selected skill.

| Command        | Aliases           | Arguments                                                    | What it does                                                                                                                                                                                                                                                                                                                                           |
| -------------- | ----------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/help`        |                   |                                                              | List commands and advertised keybindings                                                                                                                                                                                                                                                                                                               |
| `/queue`       |                   | none, `pause`, `resume`, `edit <id>`, `remove <id>`, `clear` | List queued messages, or change the queue. See [Queue and interruption](#queue-and-interruption)                                                                                                                                                                                                                                                       |
| `/clear`       | `/reset`          |                                                              | Clear conversation history, todos, and undo. Unbinds the session. Does **not** delete the session file                                                                                                                                                                                                                                                 |
| `/compact`     |                   |                                                              | Summarize older history. TUI needs at least 4 non-system messages. Clears undo. See [Context](context.md)                                                                                                                                                                                                                                              |
| `/status`      |                   |                                                              | Model, thinking selection, permission mode, session id, message count, estimated tokens, context cap, Ollama prompt/decode counts and speeds when present, compaction count, frozen-prefix coverage, repair counters, self-check flag, cwd, git branch                                                                                                 |
| `/mcp`         |                   |                                                              | Observational MCP status. Never launches a server. See [MCP](mcp.md)                                                                                                                                                                                                                                                                                   |
| `/skills`      |                   |                                                              | List skill winners, every rejected source/root collision, and every skipped package. Does not load a package                                                                                                                                                                                                                                           |
| `/model`       |                   | none or tag                                                  | No args: reopen picker. Else exact tag, then unique prefix among installed models                                                                                                                                                                                                                                                                      |
| `/think`       |                   | none, `auto` or a reported value                             | Show or set [Ollama thinking](cli.md#ollama-thinking) for this session. `--no-think` locks the setting off.                                                                                                                                                                                                                                            |
| `/permissions` | `/perm`, `/perms` | none, `ask`, `yolo`, `grants`, `revoke <tool\|all>`          | Show or set mode, or list and revoke "allow always" grants. MCP catalog for the new mode starts on the **next chat turn**                                                                                                                                                                                                                              |
| `/verify`      |                   | none, `on`, `off`                                            | Post-edit self-check. Off by default. Not written to `.coral.json`                                                                                                                                                                                                                                                                                     |
| `/theme`       |                   | none or name/label                                           | List or switch. `/theme` writes `prefs.json`. Match is case-insensitive id **or** label                                                                                                                                                                                                                                                                |
| `/keybindings` |                   |                                                              | Show the active key bindings, the prefs file they come from, and any conflicts or errors in it                                                                                                                                                                                                                                                         |
| `/undo`        |                   |                                                              | Revert last live turn and captured in-workspace file/todo edits. Session JSON can duplicate file contents (including secrets)                                                                                                                                                                                                                          |
| `/redo`        |                   |                                                              | Restore the last undone turn                                                                                                                                                                                                                                                                                                                           |
| `/diff`        |                   |                                                              | Staged and unstaged changes (`git diff HEAD`, or the index and worktree diffs before the first commit), then a list of untracked files. Empty → `No uncommitted changes`. `Esc` cancels it. Outside a repository → `Not a git repository, or git is not installed`. A diff that is too large or takes too long says so and still lists untracked files |
| `/copy`        |                   | optional `code`                                              | Copy last assistant response, or its last fenced code block                                                                                                                                                                                                                                                                                            |
| `/export`      |                   | optional `file` or `--file <path>`, `--tools`, `--thinking`  | Copy the conversation as Markdown, or write it to a file. See [Markdown export](#markdown-export)                                                                                                                                                                                                                                                      |
| `/raw`         |                   | none, `on`, `off`                                            | Show the transcript as plain text, for selecting it with the terminal                                                                                                                                                                                                                                                                                  |
| `/vim`         |                   | none, `on`, `off`                                            | Vim editing in the message box. Saved in `prefs.json`                                                                                                                                                                                                                                                                                                  |
| `/todo`        |                   | none or `clear`                                              | Show the model-maintained list, or clear it and save                                                                                                                                                                                                                                                                                                   |
| `/index`       |                   | none, `rebuild`, `force`                                     | Incremental semantic index, or full rebuild (`rebuild` and `force` are equivalent)                                                                                                                                                                                                                                                                     |
| `/sessions`    | `/ls`             | optional positive int                                        | Recent sessions. Default **10** if missing or invalid                                                                                                                                                                                                                                                                                                  |
| `/resume`      |                   | none or id/prefix                                            | Prefix match allowed. No args: searchable session picker; Tab toggles current-project filtering. Saves current first; save error cancels (`Current session could not be saved; resume was canceled.`). Cwd must still exist                                                                                                                            |
| `/rename`      |                   | title                                                        | Rename the bound session. No args: print current id/title and `Usage: /rename <new title>`. No session: `No active session to rename. Send a message first.`                                                                                                                                                                                           |
| `/new`         |                   |                                                              | Save first, then clear history and unbind. Does not delete the old file. Save `error`/`stale` **aborts**: `Current session could not be saved; the new conversation was not started.`                                                                                                                                                                  |
| `/jobs`        |                   |                                                              | Open the durable task panel: list, create, edit drafts, approve with explicit host-shell acknowledgement, and follow overview, transcript, events, checks, and diff tabs. Closing the panel leaves tasks running. See [Durable tasks](jobs.md)                                                                                                         |
| `/transcript`  |                   |                                                              | Open the full-screen transcript pager; see [Transcript pager](#transcript-pager)                                                                                                                                                                                                                                                                       |
| `/telemetry`   |                   |                                                              | Lifetime local reliability counters per model                                                                                                                                                                                                                                                                                                          |
| `/exit`        | `/quit`           |                                                              | Shutdown                                                                                                                                                                                                                                                                                                                                               |

`Ctrl+Y` while a turn, command, or transition is active: `Permission mode is locked while a turn or command is running.` While an approval is open, the key row says `Permission mode is locked during approval.` Of the built-in commands, only `/queue` and `/transcript` work during a turn; the others print a notice and keep the draft. Palette cannot open during a run or while a queued message is about to start. A queued message waits until an open picker closes.

When no backend answers, `/model` opens the picker with `Failed to load models` and the reason, and `/model <name>` prints `Failed to fetch models: …` with the reason. If only Ollama is down, the picker lists the hosted models under a warning, and `/model <name>` for a local model prints the same error.

After abort, the transcript adds `Generation interrupted`. History keeps streamed assistant text; if only reasoning arrived, the stored assistant content is `(interrupted)`; if nothing streamed, history is unchanged.

`/verify` self-check lines: `✓ self-check passed — N edit(s) reviewed`, `⚠ self-check flagged N edit(s): …`, `self-check inconclusive`, or `⚠ self-check errored, N edit(s) not reviewed: …` when the check itself could not run. FAIL may append ` — asking the model to fix it`.

---

## Advertised keybindings

From `src/tui/input/keybindings.ts` (same list as `/help`, which shows your overrides instead of these defaults):

| Keys                                        | Action                                                            |
| ------------------------------------------- | ----------------------------------------------------------------- |
| `Ctrl+P`                                    | Command palette                                                   |
| `Ctrl+Y`                                    | Toggle ask / yolo                                                 |
| `Ctrl+T`                                    | Toggle **visibility** of streamed reasoning (not `--no-think`)    |
| `Ctrl+C`                                    | Interrupt a run or model switch, or exit when idle                |
| `Esc`                                       | Interrupt; twice while idle opens the fork picker                 |
| `↑` / `↓`                                   | Move through visual draft rows; history beyond the first/last row |
| `Ctrl+R`                                    | Search input history backward                                     |
| `Ctrl+J` / `Alt+Enter`                      | Insert a newline                                                  |
| `\` then `Enter`                            | Continue the draft on a new line                                  |
| `Ctrl+W` / `Ctrl+U` / `Ctrl+K`              | Kill the word before the cursor / to line start / to line end     |
| `Ctrl+V`                                    | Yank the last kill; `Alt+Y` cycles older ones                     |
| `Ctrl+_`                                    | Undo a draft edit; `Alt+Z` redoes it                              |
| `Ctrl+O`                                    | Expand or collapse the targeted tool output                       |
| `Ctrl+G`                                    | Edit the draft in `$VISUAL` or `$EDITOR`                          |
| `Ctrl+L`                                    | [Transcript pager](#transcript-pager)                             |
| `Alt+Backspace`                             | With an empty composer, pause the queue and edit its newest entry |
| `PageUp` / `PageDown`                       | Page the transcript                                               |
| `Alt+↑` / `Alt+↓`, `Ctrl+Home` / `Ctrl+End` | Move the transcript half a page / jump to its top or bottom       |

On macOS, `/help` shows `Alt` as `option`.

`Ctrl+T` vs `--no-think`: the flag disables reasoning **requests**. The key only hides or shows thinking already (or still) being streamed.

Palette Enter runs keybindings that declare an `action` (`toggle-thinking`, `toggle-permissions`, `open-transcript`). `Ctrl+P` / paging / interrupt keys are advertised but not palette-runnable.

---

## Prompt editing

Emacs-style editing on the prompt line (`src/tui/prompt/prompt-edit.ts`). Most of these keys are not in `/help`:

| Keys                                          | Effect               |
| --------------------------------------------- | -------------------- |
| `Ctrl+A` / Home                               | Start of line        |
| `Ctrl+E` / End                                | End of line          |
| `Ctrl+B` / Left                               | Grapheme left        |
| `Ctrl+F` / Right                              | Grapheme right       |
| `Ctrl/Alt+Left`                               | Previous word        |
| `Ctrl/Alt+Right`                              | Next word            |
| `Ctrl+U`                                      | Delete to line start |
| `Ctrl+K`                                      | Delete to line end   |
| `Ctrl+W` / `Ctrl+Backspace` / `Alt+Backspace` | Delete word before   |
| `Ctrl+D`                                      | Delete forward       |
| `Ctrl+Delete` / `Alt+Delete`                  | Delete to line end   |
| `Alt+D`                                       | Delete word after    |
| Backspace / `Ctrl+H`                          | Delete backward      |
| Delete                                        | Delete forward       |

Mouse wheel over the prompt scrolls the transcript by 3 lines.

---

## `@` mentions and `/` completion

- `/` + a word completes built-ins and discovered skill winners (max 8 rows).
- `@` completes project files from a session-owned catalog (text-like paths, up to 5,000 files, **max 8 rows**). In a project with more files the menu says so, and you can still type a path. The list is read again after files are created or deleted.
- Mentions: `@path` or `@"quoted path"` after start-of-line, whitespace, or `(`. An unquoted mention drops trailing `.,;:!?` and an unmatched `)` or `]`, so `see @README.md.` attaches `README.md`; quote a name that really ends in one of those (completion does this for you).
- On submit, mentioned files are attached in order, fitted to the request budget. Skip reasons: `not found`, `too large`, `binary`, `directory`, `unreadable`, `outside workspace`, `over budget`. Caps include 64 files and a 1 MiB text read limit per file.

Completion menu: Up/Down select; Tab/Enter accept; Esc dismisses the **menu** (does not abort a run).

Placeholder when idle: `ask coral anything`.

Input history is `CORAL_HOME/history.jsonl` (default `~/.coral/history.jsonl`), mode `0o600`. Navigation loads the newest **500** valid rows from the last 8 MiB. The file is append-only and is not compacted on read, so it can grow past 500. Slash commands and chat prompts are both recorded. If the file cannot be written, Coral says so and still runs them. Consecutive identical text is deduped.

---

## Model picker

The model picker shows selection keys and whether Esc/Ctrl+C quits startup or returns to an existing chat.

- Up/`k`, Down/`j`, and PageUp/PageDown move, Enter selects, Esc / Ctrl+C cancel in loading, error, and ready states (startup quits; an existing session returns to chat).
- `r` / `R` retries after an error and reloads an empty list.
- Empty: `No models found` / `Pull an Ollama model, set ANTHROPIC_API_KEY, GEMINI_API_KEY, or OPENAI_API_KEY, or pass --model.` If a backend failed, the picker lists each error under the heading, followed by `Fix the problem above, pull an Ollama model, or pass --model.`

Preferred pin: user [`ollama.defaultModel`](configuration.md#default-model), else `orcarouter/Qwen4-35B-A3B-abliterated:latest`.

---

## Command palette

`Ctrl+P`, or your `open-palette` chord. The header shows the position and the chord, as in `command palette · 1/40 · ctrl+p`. Filter by typing. Enter runs a command or a palette-bound action. Esc, `Ctrl+C`, or the same chord closes it. Empty filter result: `no matches`.

---

## Approval boxes

Gated tool calls, MCP launch trust, and doom-loop pauses open a modal. If the body is taller than the terminal, it scrolls: `↑`/`↓` one line, `PgUp`/`PgDn` one page. The title and choices stay pinned, and each choice says how far it reaches. Every available diff preview line is scrollable.

| Kind       | Title / actions                                                                                     | Keys                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool       | `Allow {tool}?` · `y` approve, `a` allow always (session), `p` allow always (workspace), `n` reject | `y` approve; `a` approve and grant for the session in the prompt's scope (inside or outside the workspace); `p` also persist for this workspace (built-ins gated by policy only); protected-path prompts offer neither; `n` opens a reason row (Enter rejects with the reason, Enter on an empty row rejects plainly, Backspace on an empty row returns); Esc reject; `Ctrl+C` abort the run |
| MCP launch | `Trust & launch MCP server "{alias}"?` · `y` trust & launch, `n` reject                             | `y` trust; `n` reject; **Esc and Ctrl+C abort the run** (Esc is not a clean reject)                                                                                                                                                                                                                                                                                                          |
| Doom loop  | `y` continue, `n` stop                                                                              | `y` continue; `n` or Esc stop; `Ctrl+C` abort                                                                                                                                                                                                                                                                                                                                                |

Yolo auto-approves `require_approval` **tool** calls (including outside-workspace promotions). Yolo **never** auto-approves MCP launch trust.

---

## Transcript pager

`Ctrl+L` or `/transcript` opens the whole transcript full-screen with every tool call and output expanded; the header, status lines, and composer hide until it closes and the draft survives. Keys: `j`/`k` or arrows one row, `Space`/`f`/`PgDn` and `b`/`PgUp` one page, `d`/`u` or `Ctrl+D`/`Ctrl+U` half a page, `g`/`Home` and `G`/`End` top and bottom, mouse wheel three rows. `/` types a case-insensitive search; Enter commits it and jumps to the first match at or below the top row, `n`/`N` cycle matches, Esc while typing keeps the previous query. The footer shows the visible row range, the current match count, and how many rows wait below. The pager opens pinned to the newest rows and follows new output only while already at the bottom; a streaming turn keeps the top row in place otherwise. `q` or Esc closes; `Ctrl+C` stops a running turn if there is one, otherwise closes. An approval prompt closes the pager. Search runs over wrapped rows, so a match split across a soft wrap is not found. Rebind the chord through `keybindings` in prefs (`open-transcript`).

## Themes

| Id            | Label       | Description                                     |
| ------------- | ----------- | ----------------------------------------------- |
| `coral-reef`  | Coral Reef  | warm coral & ocean teal (default)               |
| `deep-sea`    | Deep Sea    | bioluminescent cyan & violet for dark terminals |
| `sunset-tide` | Sunset Tide | warm coral, pink & amber                        |
| `kelp-forest` | Kelp Forest | greens, teals & earthy sand                     |
| `tide-pool`   | Tide Pool   | soft pastel pinks, teals & lavender             |
| `coral-light` | Coral Light | warm coral & deep teal for light terminals      |
| `adaptive`    | Adaptive    | inherits your terminal's ANSI palette           |

Coral never paints the whole screen: your terminal's background and text color show through, and only the message box, your messages, failures, diffs, and approvals are filled. Fills need a truecolor terminal. With `adaptive`, or with fewer colors, the message box and approvals get an outline, your messages and failures get a bar on the left, and wrapped diff rows repeat their `+` or `-`. With 16 colors every theme uses the `adaptive` colors. With no saved theme and no `--theme`, Coral asks the terminal for its background and starts in `coral-light` if it is light. The other themes, apart from `coral-light`, are tuned for dark backgrounds.

CLI `--theme` applies for this process. `/theme` saves `theme` in `CORAL_HOME/prefs.json`; if that file is a link, Coral keeps the link and writes its target. With `NO_COLOR` set, Coral uses no colors, bold, or dim text in any theme.

---

## Accessibility

- **Color:** set `NO_COLOR` to any non-empty value, or `FORCE_COLOR=0`, to turn off colors, bold, and dim text. Selected rows keep their `›` marker. For low contrast, try `/theme coral-light` on a light background, or `/theme adaptive` to use your terminal's own palette.
- **Motion:** `CORAL_REDUCED_MOTION=1` (or `true` or `yes`) stops the spinner and the shimmer. The elapsed time still updates.
- **Plain text:** `/raw` shows the transcript without styling, `/transcript` opens all of it for paging and search, and `/export` writes Markdown. The TUI redraws the screen as it runs, so for plain sequential output use [`coral exec`](cli.md#headless-coral-exec-options-prompt).
- **Keys:** `/keybindings` lists the active keys. Rebind chords under `keybindings` in [`prefs.json`](configuration.md).
- **Alerts:** Coral rings the bell and sends a desktop notification when a turn finishes, fails, or needs an approval, unless the terminal reports that it is focused. Set `"notifications": false` in `prefs.json` to turn them off.

---

## Shutdown

Idle `Ctrl+C`, Esc or `Ctrl+C` in the startup model picker, `/exit`, `/quit`, SIGINT, SIGTERM, and SIGHUP go through the shutdown coordinator: cleanup (Agent dispose, telemetry flush when a turn was produced), then Ink exit. `exitOnCtrlC` is disabled so Coral owns interrupt vs exit. `Ctrl+C` asks for a second press when a draft or a held queue would be lost, and for one second after a run ends.

---

## Related

[CLI](cli.md) · [Permissions](permissions.md) · [Sessions](sessions.md) · [Context](context.md) · [Architecture](architecture.md) · [Troubleshooting](troubleshooting.md)

## Queue and interruption

Submitting a message during generation queues it. Successful completion continues FIFO processing; interruption, abort, failure, or stopping a doom loop pauses it while messages wait. That pause ends when the last held message is sent, removed, or recalled. Sending a separate message keeps paused entries paused. The newest entries show above the message box with their IDs, its title shows the count, and the last rows show the paused state and `/queue resume`. In a short window the key row shows them instead.

- `/queue` lists stable IDs and previews.
- `/queue pause`, `/queue resume`, `/queue remove <id>`, and `/queue clear` work locally during generation. An explicit `/queue pause` lasts until `/queue resume`, also while the queue is empty.
- `/queue edit <id>` requires idle state and uses the external editor. IDs and order stay fixed; the queue stays paused. Cancellation, errors, and an edit that turns the entry into a command other than a skill keep the old text.
- `Alt+Backspace` (`Option+Backspace` on macOS) with an empty composer returns the newest entry for editing and pauses the rest.

New, clear/reset, resume, undo, redo, and forking refuse to proceed while queued entries remain. Resume or clear the queue first. Model changes, compaction, and rename retain it.

## Drafts, paste, and inspection

Up/Down move through visual rows, including wrapped text, graphemes, and tabs. Only movement beyond the first/last visual row enters history. Home/End and kill-line commands retain logical-line behavior. Completion menus take priority. In Vim mode, arrows, Home, and End also work in NORMAL, and completion works in INSERT.

Pastes of 1,000 characters or fewer stay inline, including multiline text. Larger pastes collapse to a label. Deleting any part of the label removes the whole paste, and text typed inside it lands after it. Multiline and large pastes require Enter to confirm, then Enter to send; ordinary edits do not remove that protection. Oversized pastes show dropped-character counts. Ctrl+G opens expanded paste contents in `$VISUAL` or `$EDITOR`; empty/unchanged output cancels, failures explain how to retry, and successful edits use normal composer undo/cursor handling. A one-line result drops its single trailing newline so Enter sends it directly; a result that arrives after the draft was reset is discarded with a notice.

A draft retains at most 32 collapsed paste payloads. At capacity, payloads no longer reachable from the draft, undo and redo history, kill ring, or Vim register are released first; if 32 remain reachable, another large paste is refused with a hint when the composer has room. Reachable payloads remain available through editing and undo. Successful submission releases that draft's payload storage and undo history, including `:wq`; declined submissions retain both. Any Vim register or kill-ring entry retained across prompts keeps its expanded text. An editor result from a retired draft is ignored.

Vim character operations preserve whole graphemes, including emoji and combining marks. Linewise `P` inserts above the current line; `p` inserts below it. In NORMAL, Esc does what it does without Vim: it interrupts a run, and twice while idle opens the fork picker. In INSERT or after a half-typed command it only ends that. `Ctrl+R` redoes in NORMAL. A command Coral does not have changes nothing and shows `not supported`.

Ctrl+O targets the newest expandable output at the bottom. In scrollback it targets a visible output nearest the viewport center. Its status hint identifies the result and action. Expansion preserves its position, and the target stays selected until navigation changes. Unrelated output blocks do not advertise Ctrl+O. Palette and session results show position/count and allow navigation through all matches.

Context occupancy starts with `~` at startup, after a turn ends, and after `/new`, `/clear`, `/model`, resume, fork, undo, redo, or transcript rebuilding, until measured usage arrives. Tokens “since open” are cumulative only for the current opening of a session.

## Approvals and forks

Only unmodified `y/Y`, `n/N`, and the tool prompt's `a` and `p` can answer approvals, and only after half a second without typing, so a sentence meant for the message box cannot answer a prompt that opens under it. Esc, Ctrl+C, and scrolling work at once. `p` is ignored on MCP, outside-workspace, and protected-path prompts, and `a` on protected-path prompts. On tool prompts `n` opens a one-row reason field; MCP and doom prompts keep `n` as an instant reject. The reason is sanitized, flattened to one line, capped at 500 characters, and quoted inside the tool error the model sees. Ctrl/Alt variants do not settle them. Ctrl+Y explains that permission mode is locked; Ctrl+C interrupts. Esc rejects a tool, aborts MCP launch approval, or stops a doom loop. Full available diff previews scroll beneath pinned titles and action keys.

Large or expensive diffs may omit the preview after reaching a source-size or computation-time limit; the approval title then says so and gives the size of the new file. File edits and their undo snapshots remain available when a display diff is omitted.

Idle Esc twice opens **fork from this prompt**. The original is saved, files and current todos remain unchanged, and the selected prompt returns unsent in a fresh child session. See [Sessions](sessions.md).

## Markdown export

`/export` copies user/assistant text with the actual session title. `/export file` writes a new timestamped workspace file. `/export --file "notes/My Session.md"` uses the specified path, relative to the active workspace; a leading `~` expands to the home directory. Existing files are never overwritten and directories are never created implicitly. `--tools` (or the existing `tools` keyword) and `--thinking` opt into additional detail. Unknown or conflicting arguments are rejected; path case is preserved.
