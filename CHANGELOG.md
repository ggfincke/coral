# Changelog

All notable changes to Coral are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **License:** Coral is now available under the MIT License.

### Fixed

- **Background tasks:** a task that failed after you chose to continue without
  replaying a command no longer replays it on the next resume.
- **Parallel tool calls:** a local model's calls all run when Ollama gives them
  the same index. Only the last one used to.
- **Git approvals:** hooks in `.git/hooks` are named. Only those set through
  `core.hooksPath` used to be.
- **MCP servers:** an absolute `command` that is a symlink starts by that path,
  so a virtualenv's `python` finds its packages.
- **Repeat guard:** `git add`, `git commit` and `git push` run through `bash`
  count as progress.
- **Tool calls written as text:** one that names an `always_deny` tool gets a
  retry instead of ending the turn as raw JSON.
- **Search:** an `include` or `pattern` that starts with `!` and names a folder
  starts at `path`, so it excludes what it says.
- **Task planning:** `list_files` with `.` or `/` lists the whole commit.
- **Vi mode:** `.` repeats `x`, and after a paste or an insert it no longer
  repeats an older change.
- **Vi mode:** `dj` and `yj` keep a blank second line for the next paste.
- **Google errors:** a model outside the free tier and a reached spend cap each
  say so. Both used to read as a rate limit.

## [0.19.0] - 2026-12-27

### Added

- **Google Gemini:** set `GEMINI_API_KEY` or store the key in the Linux
  keyring. Run `coral -m google/gemini-helium` or choose a `google/<id>` model
  with the picker or `/model`.
- **Coral Light:** a theme for light terminals. Pick it with
  `/theme coral-light` or `--theme coral-light`. With no theme chosen, Coral
  starts in it when the terminal reports a light background.
- **MCP `env`:** a server can take literal values that are not secret, such as
  `GITHUB_READ_ONLY=1`, from `~/.coral.json`. `/mcp` and the launch prompt show
  them.
- **Vi mode:** `C`, `D`, `s`, and `S`, and redo with `Ctrl+R` in NORMAL or
  `Meta+Z` anywhere. History search opens from INSERT.
- **Moving a session:** `coral --session <id> -C <dir>` and ACP `session/resume`
  move a session whose folder was renamed or deleted.
- **ACP model controls:** a local model that supports them gets a thinking
  setting (`coral.thinking`) and, with more than one calibrated window, a
  context profile (`coral.contextProfile`). A change that cannot fit the current
  conversation is refused.
- **ACP session details:** a client that asks for them gets the context budget,
  reply timings, and turn usage and cost, and can compact a session on request.
- **`coral models --details <names...>`:** prints capabilities and context sizing
  for up to 32 models, always as JSON.
- **`coral jobs --version`:** prints the version, like the other commands. `-V`
  works too.

### Changed

- Updated the MCP, Anthropic and OpenAI SDKs, `marked` and `strip-ansi`.
- Coral hides `always_deny` tools from model requests and removes hosted keys from clipboard helpers and external editors. Linked file approvals show the requested and resolved paths.

- **New terminal look:** tool calls branch off the reply that made them, with
  each result under its own call, and your messages, failures, diffs, and
  approvals are filled bands. The welcome screen has a new coral logo, stats
  sit under the message box with a context gauge, and long diff lines wrap
  instead of being cut. Terminals without truecolor, and the `adaptive` theme,
  get outlines and side bars instead of fills.
- **Clearer approvals:** each choice sits on its own row and says exactly what
  it covers when there is room. The keys are the same.
- **Saved sessions:** `--session`, `--resume`, and `/resume` refuse a session
  that is open in another process, such as an editor. Bare `--resume` skips
  those and empty sessions, and opening an old session no longer makes it the
  newest one.
- **File search:** outside a Git repository, `@`, `/index`, and `search_code`
  need `rg` to list files. Every project is indexed again once, and results say
  when the index is incomplete and which files were left out.
- **Git tools:** Coral no longer runs Git inside a bare repository; its
  worktrees still work. `git_add` stays inside the session folder, takes plain
  names instead of wildcards, and reports what it staged. `git_push` with a
  branch always pushes to the branch of the same name, and the approval shows
  the target. In a partial clone, reads that need missing objects fail with an
  explanation.
- **Code intelligence:** the TypeScript server stops after 5 idle minutes and
  starts again on the next query. `references` says that it covers only loaded
  projects, diagnostics say when no `tsconfig.json` includes the file, and
  locations outside the workspace show their folder.
- **MCP approvals:** each approved launch is remembered on its own, so approving
  a server under one `PATH` no longer cancels its approval under another.
- **Skills:** `coral skills` and `/skills` list packages that could not be
  loaded, with the reason. Personal skills come first in the list the model
  sees.
- **ACP:** choosing `approval-required` clears earlier "always allow" answers,
  and `--no-think` hides the reasoning effort option, which had no effect.
- **Background task ownership:** two Coral installs that share `CORAL_HOME` but
  not `/tmp` no longer interrupt each other's tasks. Let running tasks finish
  before you upgrade, because this version does not see a supervisor started by
  an older one.
- **Broken config files:** a `~/.coral.json` or `.coral.json` that is not valid
  JSON now stops Coral with the file and the error, because ignoring it also
  dropped its `always_deny` rules. Values that Coral does not know are reported.
- **Protected files:** writing a `.coral.json` in any folder always asks, since
  it can change permissions.
- **Git approvals:** committing shows the staged files, and committing or pushing
  names the hooks that will run. `/permissions revoke all` also drops the
  session's grants.
- **Leaving Coral:** `Ctrl+C` asks for a second press when a draft or held
  messages would be lost, or right after a run ends. In Vim NORMAL, Esc now
  interrupts a run like it does without Vim.
- **Long turns:** Coral summarizes older steps of a turn before tool results have
  to be cut to excerpts, so small windows summarize more often. When no summary
  can be made, it drops only as much as needed and keeps earlier handoffs.
- **Model choice:** the picker, ACP, and `coral calibrate` agree on the default
  model. Embedding models are hidden, also in `coral models`, and an Ollama cloud
  model starts on its own only when it is your default.
- **Vi mode undo:** everything typed in one INSERT session undoes as one step,
  except that text removed with `Ctrl+U` or `Ctrl+W` comes back on its own. Arrows,
  `Home`, and `End` also work in NORMAL.
- **Key names:** hints say `alt+`, or `option+` on macOS, instead of `meta+`.
  `Ctrl+Alt` with a letter no longer edits the draft, and an override such as
  `shift+a` that would block typing is refused. Hints, `/help`, and the command
  palette show your overrides, and Coral reports broken ones at startup.
- **`NO_COLOR`:** it now works in the terminal UI, and turns off bold and dim too.
- **Command line values:** an empty option value such as `-C ""` is an error,
  and `coral calibrate` refuses two different models. Coral refuses to start on
  Node older than 24.
- **Home folder:** `~` works in `CORAL_HOME` and `AGENTS_HOME`; state saved
  earlier in a folder that is literally named `~` has to be moved by hand. An
  empty or relative `HOME` stops Coral instead of using the project folder.
- **Config files:** a `.coral.json` that is a pipe, a device, or larger than
  1 MiB, or a project one that links outside the workspace, stops Coral.
- **Ollama redirects:** Coral no longer follows them and names the target, so you
  can set `--host` to it.
- **Task planning:** `coral jobs plan` with a hosted model uses its configured
  effort and may take up to 30 minutes. `plan` and `resume` read
  `--prompt-file -` from stdin.
- **`git_diff`:** without a path it stays inside the workspace folder, and a `ref`
  that names a file outside it asks first.
- **Command hints:** `ollama` commands suggested by `search_code`, `/index`, and
  `coral calibrate` name the host Coral uses, and task messages print full
  `coral jobs` commands. `/mcp` says to restart Coral after a config change,
  `/keybindings` shows the real path of `prefs.json`, and `ctx low` suggests
  `/compact` only when there is enough to summarize.
- **Permission commands:** `/permissions ask`, `yolo`, and `grants` refuse extra
  words, and `revoke` takes one tool at a time.
- **Unknown tool parameters:** a built-in tool that asks for approval refuses
  parameters it does not have, and the others say that they ignored them.
- **Whitespace in names:** `write_file` refuses to create a file whose path
  starts or ends in whitespace.

### Fixed

- Coral checks effective prompt capacity before changing model settings and keeps generated summaries and retry instructions out of user turns. Ollama retries transient connections only before response data arrives.
- Hosted requests respect model effort and output limits. Replay keeps message phases and signed reasoning with the right calls. Usage includes helper runs, summaries and billable fallback attempts.
- Truncated job plans stop before tools run. Interrupted calls, retry boundaries, context gauges and tool timings now reflect what ran.
- Focused terminal inputs track the real cursor. Queued sends preserve recalled drafts, and scrolling and streaming reuse unchanged transcript rows.

- **`/resume`:** opening the picker with no saved sessions no longer crashes.
- **Lost conversations:** two Coral processes on the same session no longer
  overwrite each other's turns; the second one continues in a new session. A
  failed or refused model lookup, or a lost connection while history is being
  summarized, no longer drops the conversation or shrinks it to an 8,192-token
  window. If Coral is killed during a turn, the finished tool rounds are kept and
  `/undo` still covers their edits.
- **Saving:** sessions are flushed to disk before they replace the old file, a
  failed save names its cause, a damaged file is reported with its path, and
  many processes saving at once no longer hit a lock error. A session held by a
  crashed process can be opened again, also after the hostname changed. `/theme`
  and `/vim` no longer overwrite a `prefs.json` that has a typo, and Coral says
  when a turn is too large to undo after a restart. Session files from a newer
  Coral are refused instead of misread.
- **Session titles:** a generated title that was cut off is not used, undoing the
  first turn drops its title, and `/rename` removes line breaks and control codes.
- **Context gauge:** it follows a reply, a cancel, `/new`, and a model switch, and
  an idle Coral no longer wakes the CPU 12 times a second. `ctx low` shows at 80%
  of the prompt limit, so it comes before Coral summarizes.
- **Interrupted replies:** cancelling while history is summarized no longer drops
  the reply you already saw.
- **Approvals:** typing a follow-up, or a paste that arrives in pieces, can no
  longer answer an approval that opens mid-sentence; prompts accept a letter
  after half a second without typing. Pressing Esc during a permission check no
  longer lets the pending write run, and a small window says when an approval is
  waiting. The MCP launch prompt shows and warns about hidden characters.
  `Super` and `Hyper` shortcuts no longer type or approve, and several keys that
  arrive at once can no longer run a command after the one that closed its list.
- **Approval contents:** approvals show the whole change, command, commit message,
  and MCP arguments, and say how large a change is when it is too large to diff.
  They also show a longer `bash` timeout, `-u` on a push, and why an edit will be
  refused.
- **Queue and interrupts:** an interrupt no longer pauses an empty queue, stopping
  a repeated call holds queued messages, an interrupted command keeps the output
  it had, and Esc or Ctrl+C cancels a model switch instead of closing Coral.
  Forking or `/resume` keeps the draft, cancelling `/clear`, `/new`, or
  `/todo clear` before it starts deletes nothing, and `/queue edit` refuses to
  turn a message into a command.
- **Full context:** Coral recovers when Ollama refuses a long prompt, shortens
  tool results that turn out larger than estimated, and no longer keeps a
  message that can never fit. `AGENTS.md` is no longer dropped when files change
  on disk during a nearly full request. A summary longer than what it replaces is
  not used, chats with many short messages keep up to 300 of them while the window
  is mostly empty, and `/undo` still reaches earlier turns after Coral summarized
  steps of the current one.
- **Edits and undo:** `edit_file` keeps a file's own indentation, CRLF line
  endings, and byte order mark. A failed edit or write puts the old text back, and
  neither overwrites a file that changed since Coral read it or since you saw the
  approval, also in `coral exec`. `/undo` and `/redo` no longer overwrite changes
  made between two edits. Text that matches at two overlapping places is refused,
  and a file keeps its last newline.
- **Repeat guard:** commands that fail without output, such as a `grep` that
  finds nothing, no longer stop a run, and repeating a denied call now does.
  Commands that write files count as progress, and edits that keep undoing each
  other are caught.
- **Subagents:** one that hits its round limit, repeats itself, or is interrupted
  is reported as failed, with what it found so far.
- **Tool calls written as text:** Coral runs every call a local model writes, in
  order, and no longer runs ones it only quotes as an example.
- **Files that change on disk:** the model gets one notice per change, and reading
  only a part of the file no longer clears it. Notices follow `/undo` and `/redo`,
  and no longer cost the prompt cache.
- **Long files:** `read_file` stops at a whole line and says where to continue,
  instead of cutting out the middle. A failed tool call still reads as an error
  when little room is left.
- **Self-check:** `/verify` names the changed files, checks again only after new
  work, and handles long requests and non-Latin text.
- **What the model is told:** read-only runs are no longer told how to edit or
  commit, and long instruction files are cut at the end of a line. When the
  workspace folder is gone, tools say so.
- **Message box:** history, search, and completion no longer lose a draft, undo
  brings back a replaced one, pastes leave no control codes behind, and slash
  commands work when the prompt history cannot be saved. Deleting part of a
  collapsed paste removes all of it, keys typed quickly after Up or Down act on
  the recalled prompt, and file completion replaces the whole path. `Shift+Enter` works
  inside tmux when `extended-keys` is on. Text typed right after a double Enter is
  kept, a pasted line works in history search, `/ls` picks `/sessions`, and `@`
  says when a project has more than 5,000 files. A huge damaged history file or a
  paste of thousands of brackets no longer stalls Coral.
- **Keyboard input:** keys from Kitty's protocol, the number pad, `Ctrl+Space`,
  `Alt` with punctuation, and `F1` to `F4` with modifiers are read correctly, and
  late replies from the terminal no longer show up as typed text.
- **Slash commands:** a message that starts with a file path or a code comment is
  sent instead of failing as an unknown command. A command that has to wait for
  the run to end says so and keeps the draft, and `/transcript` opens during a
  run.
- **`/raw`:** it prints each block once instead of the whole history on every key,
  fits the width, shows notices while a tool runs, and keeps replies that arrive
  while the editor is open.
- **External editor:** a running turn keeps going while the editor is open,
  Ctrl+C in vi no longer quits Coral, Ctrl+Z no longer hangs the terminal, and
  `cursor`, `zed`, and `subl` work without a wait flag.
- **Vi mode:** bracket objects such as `ci(` work, `ci"` between empty quotes
  starts typing instead of running your text as commands, and words, `.`, `$`,
  `j`, `k`, and pastes behave as in Vim.
- **`/copy` and `/export`:** neither hangs on Wayland. Both try the next
  clipboard program when one fails, and say when the text only reached tmux or
  the terminal. `/export file` creates a file only you can read.
- **Transcript:** huge diffs, replies, and reasoning, and very deeply nested
  Markdown, no longer end Coral with a stack overflow. Tool calls show up to two
  rows of the command or path, with the file name kept, instead of 60 characters,
  and all of it in the pager, MCP arguments included. A long one-line result
  collapses, resumed sessions show the same tool labels as live ones, long
  reasoning no longer slows the screen down, a notice during a tool call no longer
  separates it from its output, and lists and code blocks no longer flicker while
  they stream. Tabs no longer break tables, right-aligned columns line up, diffs
  say when only line endings changed, and marks that relied on color also show
  without it.
- **Task list:** the active task stays visible after eight tasks are done.
- **CRLF files:** diffs no longer end in a stray `\x0d`, and approvals no longer
  warn about hidden characters because of it.
- **`grep` and `glob`:** one unreadable or vanished path no longer hides every
  result, and a folder pattern such as `src/*.ts` now starts at `path`. Ignored
  files stay out whatever the pattern, also without a Git repository, and
  results name tracked files that an ignore rule hides. Your ripgrep config file
  and very long lines no longer garble or hide matches. Paths with brackets, such
  as `app/[id]/page.tsx`, and accented names match, `$` works in CRLF files, and
  `grep` lists matches in path order.
- **`list_files` and `bash`:** one big folder no longer hides the ones after it,
  an unreadable folder is an error instead of "empty", and broken links show. A
  silent command says `(no output)`, and a result says when a background process
  is still running. Files named `build`, `target`, `dist`, or `coverage` are listed.
- **Long output:** text cut to size keeps most of the budget when one line is
  very long, so a long error keeps its cause and `@` can attach part of a
  minified file. Accents, flags, and joined emoji are not split.
- **Semantic search:** one file that cannot be embedded no longer breaks
  `search_code` and `/index` for the whole project, both work inside a
  Git-ignored folder, and a rebuild no longer embeds everything twice. A file
  that keeps changing is skipped, and `/index rebuild` recovers when the
  embedding model changes its vector size.
- **Code intelligence:** the first query waits for the project to load, so it no
  longer misses other files, and answers are no longer stale after a cancelled
  query or a rewritten file. Columns are right on the first line of a file with a
  byte order mark, and a UTF-16 file gets a clear error instead of breaking the
  files that import it.
- **MCP servers:** servers and their helpers are always stopped when Coral
  closes them, Escape ends a turn at once during a call, and large results no
  longer freeze Coral. One malformed tool no longer disables its server, and
  problems show in the transcript and in `coral exec` instead of only in `/mcp`.
  A call to a stopped server says why and no longer asks first, and the text of a
  server error is sent to the model once instead of twice.
- **Hosted models:** one slow provider no longer blocks the model list, a
  replaced key works without a restart, an account without quota is told to
  check billing, tool calls from a declined reply no longer run, and cost
  estimates cover more models and cache writes. A Claude tool call with broken
  arguments fails alone instead of ending the turn, pruning old results keeps the
  prompt cache, and a malformed key is never printed in an error.
- **Ollama connection:** errors name the real cause, such as a refused connection
  or a bad host name, and a missing model comes with its `ollama pull` command. A
  long or stalled error reply no longer hangs Coral, long prompts refused by the
  MLX runner are compacted and tried again, and indexing waits while Ollama is
  busy instead of failing after five minutes. When Ollama is down and a hosted key
  is set, the picker, `/model`, and ACP say so instead of calling a local model
  unknown.
- **`coral calibrate`:** accuracy is checked on more Macs and models, replies
  cut at the token limit no longer look like lost accuracy, a window that stops
  fitting is no longer saved, and `safe` and `default` fall back to a measured
  window. Fewer model loads are needed, a GPU that the model does not use is
  ignored, and a slow battery check or a clock change no longer stops a run.
  Memory that runs low during later questions counts, embedding models are
  refused, and the result no longer claims that every larger window did worse.
- **Window size:** one failed model listing no longer makes Coral size a model
  as if it had no weights, a slow `nvidia-smi` no longer makes it size from
  system RAM without saying so, Ollama cloud models are not limited by local memory,
  and `CORAL_NUM_CTX` ignores values such as `128k` instead of reading 128.
- **Project instructions:** a blank `.coral.md` no longer hides `AGENTS.md`, an
  unreadable file is reported, and a notice names a parent folder's file that
  was not loaded. Skill descriptions that wrap load in full. A notice says when
  an instruction file, or your own `AGENTS.md`, is cut.
- **Background tasks:** resuming a task with a long history no longer fails
  because its evidence is larger than the model's window, and the model is told
  which checks failed and when the diff was cut. A shell command stopped by a
  cancel or shutdown needs your decision before it can run again. Instructions
  given to `coral jobs resume` are kept until the writable turn finishes. One
  damaged or deleted task no longer stops the others, sleep does not count
  against the time limit, and a container restart no longer keeps tasks from
  starting. Large checkouts are not cut off after a minute, `coral jobs diff`
  still shows changes that were committed, planning ends with a draft when its
  reading budget runs out, and Coral says when no supervisor owns a task. Planning
  works in repositories with more than 70,000 files, tells the model when a file
  was cut, and follows `.coral.md` and `CLAUDE.md` too. Cancelling works while a
  task starts or its result is checked, a worker that cannot be stopped no longer
  blocks the queue, and stopping the supervisor hands waiting tasks back to you.
  Tasks with very many commands or a very long error settle with a reason, records
  are much smaller while a task runs, and `coral jobs show` prints the flags that
  `resume` still needs. A missing `/bin/ps` is named. `coral jobs plan` in a
  repository without commits says to make one first.
- **`/jobs`:** editing a draft no longer leaves the terminal in a broken state,
  errors that are over go away, long tool output is complete in the transcript tab,
  and an idle panel no longer rereads everything every 1.5 seconds. Keys that
  arrive with the one that closes it no longer start an action.
- **Colors and cursor:** the message box shows its cursor when color is off, small
  headings are readable on light terminals, and themes look closer to themselves
  with 256 colors.
- **Closed terminals and pipes:** `coral exec`, `coral acp`, and
  `coral calibrate` stop their running work and save their results when the
  terminal closes, and `| head -1` no longer prints a crash. `coral exec` exits
  129 or 141 in those cases. The terminal UI saves the turn even if a command was
  running, and leaves no command or MCP server behind.
- **`coral exec`:** a second Ctrl+C no longer drops the result file, stopping at
  the round limit prints an error, an unusable `--result-file` fails before the
  model is called, and a named pipe as `--prompt-file` is refused instead of
  hanging.
- **Command line options:** `coral exec` and `coral acp` refuse options that
  only make sense in the TUI instead of ignoring them, `coral help jobs` and
  options placed before `jobs` point to `coral jobs --help`, and `TERM=dumb`
  points to `coral exec` instead of drawing a broken screen.
- **ACP:** cancelling `session/new` or `session/resume` no longer leaves the
  session locked, effort can be changed during a turn, a turn's cost includes
  subagents and summaries, and `--model qwen3.8` finds `qwen3.8:latest`. Tool
  calls show when they start to run, options appear at session start, saved todos
  come back on resume, and long tool output and arguments are cut with a mark.
  `coral acp` saves and exits when its input closes, even if the client stopped
  reading, and saves a session again when its file was deleted or damaged. Errors
  use codes that fit them, and a relative `cwd` is refused.
- **Startup:** Coral starts faster in large projects on Linux, and
  `coral --resume` opens long sessions faster.
- **`/diff` and Git tools:** a Git error is reported instead of being hidden
  behind partial output, Esc cancels a slow diff, changes outside a subfolder are
  not hidden, and Coral's own reads no longer block a commit. Warnings from a
  successful commit or push are shown. `git_log` with `oneline: false` returns the
  full message, and `/status` names the commit of a detached checkout.
- **`/undo` and `/redo`:** interrupting one says so, also when files could not be
  put back, and `/redo` no longer brings back pruned tool results.
- **Overlays:** Backspace on an empty filter keeps the selected row, the `/resume`
  preview marks failed tool calls, and long errors wrap in the model picker. The
  transcript pager handles keys that arrive together, underlines the current match
  when color is off, and no longer stutters while the window is resized.
- **Linked `prefs.json`:** `/theme` and `/vim` keep the link and write its target.
- **Startup errors:** they are one line instead of a stack trace, and Coral exits
  with code 1 when its screen crashes.
- **Package size:** the npm package no longer ships source maps without sources.
- **Notifications:** they say `turn failed` after an error, and none is sent for
  a turn you interrupted. They pass through tmux when `allow-passthrough` is on.
- **Terminal title:** Coral puts the old one back when it exits.

### Security

- Updated `hono`, `@hono/node-server` and `ip-address` in Coral and the image
  inspector, plus `minimatch` and `semver` in Coral's development tools.
- **Protected files:** on macOS and Windows, look-alike spellings of Coral's
  control files count as protected. Changing a program or script that a configured
  MCP server runs always asks.
- **Ignored files:** files ignored by Git, such as `.env`, are no longer listed
  or indexed when Git fails in a repository, or when a plain folder has its own
  `.gitignore`.
- **Workspace boundary:** paths containing `..` can no longer reach outside the
  workspace through a link, `search_code` no longer reads through a tracked
  folder that became a link, and `git_diff` no longer compares files outside a
  repository.
- **Prepared repositories:** opening one, or planning a task in one, no longer
  runs commands from its partial clone settings, and diffs no longer run
  programs from a submodule's settings. Writing into a Git directory that is not
  named `.git` always asks.
- **Background task permissions:** tasks and planning follow the denied and
  disabled tools of your checkout and of the folder you planned from, even when
  the commit does not have that config, and the draft names such files. Commands
  with raw control characters are refused, and hidden characters are shown when
  you review a task.
- **Hosted keys:** `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL` no longer redirect
  Coral's key and prompts, and Ollama models named `openai/...` or
  `anthropic/...` are no longer listed, since choosing one sent the prompt to
  the hosted API.

## [0.18.0] - 2026-12-22

### Added

- **Hosted models:** choose `anthropic/<id>` (Anthropic Messages API) or
  `openai/<id>` (OpenAI Responses API) with `-m`, the picker, or `/model`.
  Coral checks `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` first, then the Linux
  keyring via `secret-tool`. Bare model names and embeddings stay on Ollama.
  Signed thinking and encrypted reasoning carry across tool rounds, prompt
  caching is on, and `/status` reports cached prompt tokens. Hosted context
  defaults to a 200,000-token ceiling and `high` effort, tunable in
  `~/.coral.json` under `providers`.
- **Default model setting:** set `ollama.defaultModel` in `~/.coral.json` to
  pick the local model for the startup picker, new ACP sessions, and
  `coral calibrate` on each machine.
- **`coral calibrate`:** measures the largest context windows a local model
  fits on this machine, with full prompts and an accuracy check, and saves them
  for the `safe`, `default`, and `aggressive` profiles. `--dry-run` prints the
  plan and `--json` the result. Coral checks for prompt reuse with a longer
  document when needed on Ollama's MLX runner. Thinking models get up to
  1,024 tokens per answer. Accuracy is unknown if the model gets fewer than
  6 of 12 short-prompt questions right or Ollama cannot reuse the prompt.
- **Measured context windows:** Coral reads calibration records from
  `CORAL_HOME/calibration.d/` and uses the measured window instead of the
  memory estimate when the model, server, and hardware match. User-only
  `ollama.contextProfile` or `CORAL_CONTEXT_PROFILE` picks `safe`, `default`,
  or `aggressive`. A measured window can lift the 57,344 prompt cap for that
  model. `/status` shows the profile and why a record is stale or ignored.
- **Local context override:** set `ollama.minNumCtx` in `~/.coral.json` to
  raise the window above the memory estimate or measured profile. The
  model's native window and explicit context and prompt limits still apply.
- **Local model controls:** configure the prompt cap with
  `context.maxPromptTokens` or `CORAL_MAX_PROMPT_TOKENS`, disable built-in
  tools with `tools.disabled`, and opt into local subagents with
  `tools.localTask`. User-only `skills.localAllowlist` filters the local
  prompt catalog without restricting skill loading.
- **ACP usage:** hosted sessions report known cumulative estimated USD cost,
  and prompt responses include available cache-read and cache-write tokens.
- **ACP reasoning effort:** hosted sessions expose a `coral.effort` config
  option (`low` to `max`) that overrides the `~/.coral.json` provider effort
  for the session. It can change mid-turn and is not saved. For each hosted
  model, `coral models --json` lists the default and the levels.
- **ACP runtime modes:** the `coral.runtime-mode` config option accepts
  `approval-required`, `auto-accept-edits` (in-workspace `write_file` /
  `edit_file` run without asking), and `full-access` (every gated call, like
  TUI yolo). The mode can change mid-turn, resets to `approval-required` for
  every new or resumed session, and never overrides `always_deny`. Approval
  prompts add an "Always allow this session" option kept in memory only.
- **Hard eval tasks:** `npm run eval` now ranks models on five streaming
  coding tasks with hidden checks, ten reps each at the model's own sampling
  settings. The earlier tasks moved to `--set smoke`, which defaults to one
  rep with temperature zero and the rep index as the seed.
- **Eval preflight and metadata:** `npm run eval -- --preflight` checks a
  set's graders and the sandbox without a model. This check also runs before
  each eval. Saved reports record the Coral build, model digest, Ollama
  version, context window, settings, and hardware.
- **SWE-bench-Live pilot:** `scripts/swe-bench-live.py` runs headless Coral on
  real GitHub issues in sealed containers and grades each change with the
  repo's own tests.

### Changed

- **Local cache counts:** `/status` and ACP usage include the prompt tokens
  Ollama served from its cache, as they already did for hosted models.
- **Eval results:** a run now ends as passed, failed, stopped, or ungraded. A
  broken grader no longer counts against the model. Graders run model-written
  code only in a sandbox (Bubblewrap on Linux, `sandbox-exec` on macOS). Pass
  rates show a 95% range, and overlapping ranges are called a tie. The
  `compare` command rejects incomplete or incompatible reports. By default
  it compares Coral builds, and `--models` compares models on the same build.
- **Default model:** when `ollama.defaultModel` is unset, Coral prefers
  `orcarouter/Qwen4-35B-A3B-abliterated:latest` over the previous
  `gemma4:31b-mlx`. If the preferred tag is missing, Coral picks the most
  recently modified local chat model.
- **Local context sizing:** the KV estimate counts only layers that keep a KV
  cache (`<arch>.full_attention_interval`, per-layer `head_count_kv`) and
  falls back to `embedding_length / head_count`, so hybrid models such as
  qwen3.8 and Nemotron-H get windows that match their real memory use. A
  discrete GPU keeps 4 GiB of VRAM for the runtime and desktop instead of
  2 GiB. Models whose weights barely fit or overflow VRAM keep at least a
  256 MiB KV budget. `/status` shows why a window sits below native context.
- **Local prompt budget:** the default prompt cap rises from 32,768 to 57,344
  tokens. Coral trims the window to what the prompt can fill, typically up
  to 65,536 tokens with the reply reserve. Projects can only lower the
  user's `context.maxNumCtx` and `context.maxPromptTokens`. Coral trims
  oversized `AGENTS_HOME` instructions at a paragraph boundary and offers
  `code_intel` only in TypeScript and JavaScript projects.
- **Quantized K/V cache sizing:** user `~/.coral.json` `ollama.kvCacheType`
  (`f16`, `q8_0`, or `q4_0`) tells Coral which K/V cache type the Ollama
  server runs, so a full-attention model on a small GPU can pin a larger
  window when the server uses `OLLAMA_KV_CACHE_TYPE`. The default stays f16.
- **Long-context evals:** the smoke set adds `long-context-fix`, a cross-module
  bug in a large project, and `long-context-followup`, which adds two more
  turns after the fix. Reports and `eval compare` show median wall time,
  prompt tokens, and prompt processing time, including time spent opening
  follow-up turns. Ollama counts the full prompt even on a cache hit.
- **Local tool rounds:** gather the labeled automatic Git snapshot once per
  turn, type the todo item schema, reserve todos for four or more steps with
  milestone updates, and disable thinking for local compaction summaries.
  Local tool results cap at about 10,000 tokens, skill descriptions at 80
  characters, and `task` defaults off. Hosted defaults remain unchanged.
- **Repository instructions:** a compact `.coral.md` supplies routine commands
  and conventions, with `AGENTS.md` available for architecture on demand.
- **Leaner system prompt:** the prompt no longer repeats the tool catalog that
  every provider already receives as native tool schemas, and drops rules that
  pushed the model to stop and ask or to re-read files after each edit.
- **Project context:** Coral injects only the first of `.coral.md`,
  `AGENTS.md`, or `CLAUDE.md` instead of also loading the README, manifests,
  and a directory tree. The root summary still names the project type.
- **Subagents:** `task` and edit-verification subagents get a bare prompt
  without the project file, skills catalog, or standing instructions, so each
  delegation's cold prefill is much smaller.
- **Standing instructions:** `AGENTS_HOME/AGENTS.md` is read up to 32 KiB, and
  hosted models now receive it in full. Ollama models keep the 4 KiB share.
- **Local tool set:** Ollama models no longer get `git_add`, `git_commit`,
  `git_switch`, or `git_push` by default, which removes their schemas and most
  of the commit rules from the fixed prompt (about 700 tokens). Set
  `tools.localGitWrite` to `true` to restore them; Git through `bash` still
  works and still asks for approval. `search_code` is also left out for Ollama
  models when its embedding model is not pulled, instead of being offered and
  failing on every call. Hosted models are unchanged.
- **Non-UTF-8 files:** `read_file` returns the text with a notice that the
  file is not valid UTF-8, and `edit_file` and `write_file` refuse to change
  it so the bytes stay intact.
- **Shell runner:** `bash` and mutating git run in their own process group,
  so a timeout or Esc stops the whole command tree, stdin readers return at
  once, and git never draws a credential prompt over the TUI.
- **Run limits:** `coral exec` and ACP cap a turn at 100 model rounds. A
  declined doom loop ends exec with a `doom_loop_stopped` status and exit 1,
  and ACP with `max_turn_requests`. `always_deny` now wins over exec and task
  permission maps.
- **Durable tasks:** task branches are named `coral/job-<id>` (older
  `codex/job-` records no longer load), and task workers load standing
  instructions and skills.
- **History limit:** at 100 messages Coral trims older turns once down to 70,
  keeps undo for the turns that remain, and says so, instead of dropping
  history silently.
- **`/diff`:** shows staged, unstaged, and untracked changes.
- **Platforms:** Coral supports macOS and Linux.
- **Tests:** CI typechecks every test file (`npm run typecheck:tests`).
- **Dependencies:** updated the ACP SDK from 1.9.0 to 2.15.0 and
  `vscode-jsonrpc` from 9.x to 10.x, and added the Anthropic and OpenAI SDKs.

### Removed

- The legacy `mcp-trust.json` reader, the pre-2026-07-18 telemetry baseline
  reader, and the MLX benchmark harness (its recorded results stay).

### Fixed

- **Cut-off replies:** when a local reply hits its output limit after visible
  text, Coral asks the model to carry on, up to twice per turn, and saves the
  result as one message. `coral exec` returns the whole answer. If thinking
  uses the entire budget, Coral retries once with thinking off. A cut tool
  call never runs, and ACP reports unresolved cutoffs as `max_tokens`.
- **Tool call recovery:** if thinking leaves too little room for local tool
  calls and their results, Coral drops that round's reasoning and checks
  again. If the calls still cannot fit, Coral says that no tools ran.
- **Qwen4 on discrete GPUs:** sizing no longer counts the per-layer lookup
  table that Ollama keeps in system RAM, so a 33 GB Qwen4 build on a 24 GiB
  card gets a 24,576-token window instead of the 8,192 minimum.
- **Long local prompts:** Ollama chat requests no longer fail after five
  minutes without a byte. A large uncached prompt can take longer than that
  to read, so chat now waits until it is cancelled or the connection drops.
- **Local reply length:** a local reply can use up to 8,192 tokens when its
  prompt leaves room, instead of stopping at the reserve (2,048 in an 8,192
  window with thinking). A reply that fills the window is replanned only when
  the prompt was larger than planned, and the error now says the context
  window filled up rather than blaming the output limit.
- **Cancelled compaction:** cancelling while a hosted model writes a summary
  no longer replaces the conversation with the unfinished text.
- **ACP compaction:** a client that advertises `session.compaction` now sees
  when Coral starts compacting history and whether it completed, failed, or was
  cancelled, so it knows when to resend its instructions.
- **ACP error code:** Coral's own request errors use `-31000` instead of
  `-32000`, which ACP reserves for sign-in and clients showed that way.
- **ACP turn failures:** Coral sends the reason as a message so clients that
  hide request errors still show it. At the 100-round limit, Coral explains
  that another prompt can continue the work.
- **Local runner reloads:** compaction summaries, session titles, and job
  planning send the same `num_ctx` and strict-context flags as agent turns, so
  Ollama keeps the loaded runner instead of reloading it. A summary cut off by
  its output limit is rejected instead of saved as the handoff.
- **Small local windows:** with thinking on, a local window reserves at least
  a quarter of itself (up to 4,096 tokens) for the reply, so an 8,192 window
  gets 2,048 output tokens instead of 1,024, and the prompt limit no longer
  drops when the window reaches 16,384. A turn can recover from a cut-off reply
  or a stall more than once.
- **Edit-test-fix loops:** a successful file change resets the repeat guard
  for other calls, a call that succeeds after failing clears its failures, and
  errors only repeat when their output matches, so rerunning tests between
  fixes no longer stops the turn.
- **Repository instructions under pressure:** when a request does not fit,
  Coral compacts history before it drops `AGENTS.md` or `.coral.md` from the
  system prompt.
- **Malformed local tool arguments:** an Ollama tool call whose arguments are
  not an object goes back to the model as a tool error instead of failing the
  turn, in task planning too.
- **Small native windows:** a local model whose native context is under 8,192
  tokens is pinned at its native window instead of 8,192.
- **Local startup:** model listing for a local session stays on Ollama and no
  longer reads hosted keys or calls hosted model lists.
- **ACP local sessions:** `coral acp --no-think` turns thinking off, a new
  session without `-m` picks an installed local chat model (never an embedding
  model or a hosted one), and an Ollama outage is reported as such instead of
  `Unknown model`.
- **Long turns on small windows:** when pruning and summarizing earlier
  history cannot make a request fit, Coral summarizes the older rounds of the
  active turn and keeps its request and newest rounds, instead of failing the
  turn. If no summary can be generated, the older rounds are dropped. Local
  prompt budgets also follow the prompt tokens Ollama counts when they exceed
  Coral's estimate.
- **Silent prompt truncation:** local agent requests ask Ollama to refuse a
  prompt larger than the window instead of cutting it. Coral then compacts to
  the size Ollama measured and retries once.
- **ACP command display:** expose shell commands directly in tool-call and
  approval inputs so 456code shows the actual command instead of "Ran command".
- **Repeat guard:** rereading something whose earlier result was pruned or
  compacted no longer counts toward the three identical calls that stop a
  turn. Six identical calls still stop it.
- **Premature local completion:** retry thinking-only responses within the
  existing stall limit and nudge once when a response ends with a concrete
  promised action followed by a colon, without a tool call.
- **Interrupted tools:** a failed tool round now stays in history with
  interrupted results, so later turns can account for edits already made.
- **Self-checks:** Coral recognizes more verdict formats, reports a failed
  check as unknown, and ignores project requests to enable checks for hosted
  models.
- **File discovery:** tracked files under `build`, `dist`, `target`, and
  `coverage` appear in project file searches.
- **MCP and code intelligence:** a new turn retries cancelled MCP startup,
  disconnected servers report their status, and tools with older tuple
  schemas load correctly. The language server gets a fresh retry budget
  after a successful start.
- **Prompt cache across turns:** the Git snapshot is now stored with its turn
  and resent unchanged, so a new user turn no longer makes Ollama re-read the
  whole previous turn. A turn gets a snapshot only when the repository changed
  since the last one, and stale snapshots are cleared when old tool results
  are pruned. Sessions save it as an optional `gitContext` message field.
- **Local pruning:** automatic pruning now clears a batch of old tool results
  down to about half the prompt limit instead of one result per round. On a
  small window every round used to rewrite mid-history, so Ollama re-prefilled
  most of the conversation each time. Results from the round that just ran are
  never pruned.
- **Local session titles:** the background title request turns thinking off, so
  thinking models no longer spend the whole 32-token budget on reasoning and
  return no title.
- **Ollama prompt cache:** the per-round Git context snapshot no longer rewrites
  the leading system message, so an edit no longer forces Ollama to re-prefill
  the whole conversation on the next round. Later system text now stays in
  place as user text, as the hosted adapters already did.
- **Typing while busy:** keys that arrive together in one terminal read (fast
  typing during a streaming turn, `tmux send-keys`) now edit the latest draft.
  Enter inside such a run submits, and keys after it go to the new draft.
  Pastes in approval prompts and other overlays can no longer answer them.
- **Composer editing:** vi edits undo with `u` and Ctrl+_, Home and End stay
  on the current line, unbound control chords no longer type text, and an
  unquoted `@path` drops trailing punctuation.
- **Stuck turns:** a turn that was accepted but never ran no longer blocks
  the next submit, slash commands, or Ctrl+C in the TUI or ACP.
- **Hosted turns:** a token-limit or unfinished hosted response fails the turn
  instead of running a partial tool call, and malformed tool arguments get a
  per-call tool error.
- **Fuzzy edits:** `edit_file` refuses a re-indent that mixes tabs and
  spaces, gives the real reason when a fuzzy match fails, and keeps CRLF
  line endings.
- **Transcript and export:** restored sessions and `/export` hide internal
  nudges and match the live view, and the diff, list, tab, and code-fence
  rendering edge cases are fixed.
- **Session leases:** a lease whose process id now runs another process is
  recovered.
- **Durable task control:** malformed requests and commands no longer wedge
  the queue, and the event log batches its writes.
- **Retrieval:** an unreadable or still-changing file is skipped instead of
  failing the whole index refresh.
- **Terminal output:** `coral exec` and `coral models` strip control sequences
  when writing to a terminal, and SIGHUP runs the normal shutdown.

### Security

- **Tool argument hardening:** `grep` and `glob` end their options with `--`
  and never return `.git/` internals. Read-side git turns off fsmonitor,
  external diff, textconv, and config-defined hooks and filter drivers.
  `git_push` validates the branch and remote, and git pathspecs follow the
  workspace path rule.
- **Approvals show hidden bytes:** approval prompts, tool headers, diffs, and
  ACP tool titles show control, bidi, and zero-width characters escaped with
  a warning row instead of deleting them. `bash` refuses a command with raw
  control bytes other than tab and newline.
- **Scoped grants:** an "allow for session" answer covers only the scope it
  was given in (inside or outside the workspace), a persisted grant never
  covers an outside-workspace call, and persisted grants follow the active
  session's directory.
- **Protected paths:** `write_file` and `edit_file` aimed at `.git/`,
  `CORAL_HOME`, `AGENTS_HOME`, or `~/.coral.json` always prompt and are never
  covered by grants or ACP `auto-accept-edits`. Yolo and ACP `full-access`
  still allow them.
- **Workspace boundary:** dangling symlinks, FIFOs and other non-regular
  files, and a symlink swapped in after the check no longer reach outside
  the workspace. A project instruction file that links outside the workspace
  is skipped with a notice. Paths starting with `~` are rejected.
- **Child environments:** `bash`, git, `rg`, task commands, and language
  servers no longer inherit hosted API keys.
- **MCP results:** Coral redacts secrets in structured output before
  truncating it, so the cutoff cannot expose part of a secret.
- **Code intelligence:** the TypeScript server no longer downloads type
  packages automatically.

## [0.17.10] - 2026-10-21

### Added

- **Transcript pager:** `Ctrl+L` or `/transcript` opens the conversation
  full-screen with every tool output expanded, less-style paging (`j`/`k`,
  `Space`/`b`, `d`/`u`, `g`/`G`), and `/` search with `n`/`N` and a match count
  in the footer. It opens pinned to the newest rows and follows a streaming
  turn only while already at the bottom. `q` or Esc closes; an approval prompt
  closes it. The chord is rebindable as `open-transcript`.
- **Reject with a reason:** on a tool approval, `n` now opens a one-row reason
  field. Enter rejects with the reason quoted in the tool error the model sees,
  Enter on an empty row rejects plainly, Esc still rejects instantly, and
  Backspace on an empty row returns to the choices. MCP launch and doom-loop
  prompts keep `n` as an instant reject; ACP, exec, and jobs never carry a
  reason.
- **Workspace tool grants:** `(p)` on a tool approval remembers the grant for
  the current workspace, so the next session in that directory does not prompt
  for that built-in tool again. Grants are user-owned, keyed to the tool and
  the workspace realpath, and stored one file per grant under
  `CORAL_HOME/tool-grants.d/`. MCP tools and outside-workspace promotions stay
  session-scoped. `/permissions grants` lists them and `/permissions revoke
<tool|all>` forgets them.

### Changed

- **Dependencies:** update Ink to 8.0.0, the ACP SDK to 1.9.0, and React to
  19.3.1, and refresh runtime, development, and CI dependencies. Mouse wheel
  and terminal focus reports, which Ink 8 no longer delivers to input
  handlers, are read from stdin directly.

### Fixed

- **Context sizing on discrete GPUs:** the pinned `num_ctx` is now budgeted
  from total VRAM (via `nvidia-smi`) instead of system RAM when an NVIDIA GPU
  is present, so the model and its KV cache stay on the GPU instead of
  spilling to CPU. Unified memory and machines without `nvidia-smi` keep the
  RAM budget (#128).
- **Composer:** pressing Enter on an exactly typed slash command such as `/new`
  now sends it. The completion menu used to swallow that first Enter by
  re-accepting the suggestion it already matched, so the command only ran on
  the second press and anything typed in between was appended to it.
- **External editor:** a one-line result from `$VISUAL`/`$EDITOR` no longer
  keeps its trailing newline, so the next Enter sends it instead of confirming
  a paste. A result that arrives after the draft was reset is now reported
  instead of dropped silently.

## [0.17.1] - 2026-10-13

### Fixed

- **Chat streams:** require every Ollama stream to end with a valid completion
  record. Malformed records, in-stream server errors, and early EOF now fail
  the turn instead of completing silently; streamed text is kept, but partial
  tool calls never run.
- **Conversation history:** compaction and the message-count trim no longer
  split an assistant's tool calls from their results. Compaction count and
  timestamp survive save, resume (TUI and ACP), and forks.
- **Code intelligence:** refresh previously opened files before each query so
  diagnostics follow dependency edits on disk. A file that disappears or
  becomes unreadable no longer fails queries about other files, and cancelling
  a query no longer restarts the language server.
- **Composer:** large pastes are no longer silently evicted while still in the
  draft; at the 32-paste limit, unreachable payloads are released before a
  paste is refused. Vim mode keeps emoji and combining marks whole, and
  linewise `P` inserts above the current line. `/copy code` finds code blocks
  nested in lists.
- **Tools:** cancelling a turn stops running read-only git commands, while
  add, commit, switch, and push finish so completed changes are never reported
  as cancelled. Slow diff previews give up after 250 ms, and the approval
  prompt says when a preview was omitted. MCP servers that reuse schema `$id`s
  no longer collide.
- **Model context sizing:** tagless model names (such as `gemma4`) resolve
  through Ollama aliases instead of reading as zero bytes, which overstated the
  available context. `task` subagents reuse the parent's inference client.
- **Evaluation:** eval and benchmark runs that hit the iteration cap, a
  doom-loop stop, or a timeout now fail even when the grader accepts the
  partial result.

## [0.17.0] - 2026-10-09

### Added

- **Agent Skills:** discover personal and project instruction packs, advertise
  a bounded catalog, load bodies on demand with the read-only `skill` tool, and
  invoke winners as slash commands. Personal skills take precedence, project
  symlink escapes fail closed, and `/skills` and `coral skills` report rejected
  collisions.
- **Standing instructions:** load bounded `AGENTS_HOME/AGENTS.md` (default
  `~/.agents/AGENTS.md`) into interactive and exec system prompts.
- **Durable coding tasks:** `coral jobs` and the `/jobs` panel plan from
  committed source, run an exactly approved draft in a preserved Git worktree
  through a background FIFO queue, and stop at `ready_for_review` without
  committing, pushing, or merging.
- **Task recovery and verification:** checkpoints, explicit crash recovery,
  bounded check-and-repair cycles, process-group cancellation, and reviewable
  verification evidence on macOS and Linux.

### Security

- **Dependencies:** update the MCP SDK to 1.32.1 (GHSA-6qxp-vccf-f47h) and
  `sharp` to 0.35.5, and refresh vulnerable transitive dependencies within
  their existing ranges for Coral and the image-inspector helper.

## [0.16.0] - 2026-09-23

### Added

- **Optional local image inspection prototype:** a standalone MCP helper reads
  staged images through a separate local Ollama vision model and returns text
  observations, with bounded file access, cancellation, and browser screenshot
  setup guidance. Coral's main model and runtime dependencies are unchanged.

- **ACP:** text-only stdio sessions with streamed tool evidence, supervised
  approvals, cancellation, model changes, and native resume on the current
  Agent/runtime. Session leases protect native snapshots from concurrent saves
  and renames; failed saves must recover before another turn can run.
- **Tool-free execution:** `coral exec --permission-profile none` exposes no
  tools or MCP servers, keeps execution ephemeral, and reports failed,
  cancelled, and iteration-limited results explicitly.

### Changed

- **Semantic indexing:** group TS/JS source at declaration and class-member
  boundaries, retaining bounded line-based fallback for oversized units and
  other files. Keep search ranking and excerpts unchanged. Separate cache
  filenames by chunker version so older Coral processes retain their own
  indexes; the new layout rebuilds embeddings on first use without deleting
  old caches.
- **CLI dispatch:** share launch-option parsing across interactive, exec, and
  ACP modes; help and version exit without loading the Agent or terminal UI.
- **Dependencies:** update the TypeScript language server to 6.0.0 and refresh
  runtime, development, and CI dependencies while retaining the Node 24 baseline.

### Fixed

- **Terminal workflows:** pause queued messages after failed or cancelled turns,
  save the parent session before backtracking, and preserve drafts and explicit
  options across composer, editor, and export interactions.
- **Code intelligence:** wait for complete syntax, semantic, and suggestion
  diagnostics after document changes instead of accepting partial notifications.
- **ACP reliability:** observe failed outgoing notifications promptly while
  preserving error propagation during turn settlement.
- **Image inspection:** reject animated PNGs before decoding so the helper does
  not silently inspect only the first frame.

## [0.15.0] - 2026-09-07

### Added

- **Terminal editing and run control:** multiline paste protection, editor
  history and reverse search, Vi editing, external editor handoff, validated
  keybinding overrides, queued follow-ups, and conversation backtracking.
- **Session and transcript tools:** searchable resume picker, generated
  session titles, Markdown export, plain transcript mode, expandable tool
  output, progressive Markdown styling, and word-highlighted side-by-side
  diffs on wide terminals.
- **Terminal integration:** focus-aware completion and approval notifications,
  activity titles, optional file hyperlinks and extended keyboard input,
  reduced-motion rendering, and Unix suspend/resume with terminal restoration.
- **Interactive file-change awareness:** refresh file-picker catalogs after
  creation or deletion and provide bounded request-context notices when
  recently observed workspace files change, including during compaction.
- **Tag-triggered GitHub Release:** pushing an annotated `v*` tag that is
  already on `main` (typically `git push --follow-tags`) runs the release
  workflow. It repeats the CI gates, requires the tag to match `package.json`,
  and publishes a GitHub Release from that version's changelog section.

### Changed

- **Refined Reef terminal layout:** a workspace-focused header, framed composer,
  separate activity and complete statistics rows, consistent selected picker
  rows, and clearer approval and transcript styling. Narrow terminals wrap
  statistics instead of dropping measurements.

- **Long-session performance:** bound transcript highlighting and resize caches,
  reuse captured context during prompt fitting, batch embeddings across files,
  and limit retrieval result materialization to the best matches.
- **Compaction:** prune stale reasoning while retaining conversation content
  and the existing Ollama inference path.
- **Dependencies:** update SQLite to 13.0.3, Chalk to 6.0.0, Markdown and terminal
  wrapping libraries, development tooling, and CI/release actions. Node 24 remains
  the supported minimum and the type-checking baseline.

### Fixed

- **File edits:** preserve literal dollar replacement sequences and align repeated
  unchanged lines correctly during whitespace-tolerant edits.
- **Turn reliability:** preserve explicit thinking suppression in Ollama requests
  and release the active operation when slash-command history persistence fails.
- **Terminal row accounting:** retain intentional blank rows, size the composer
  using wrapped text and its cursor, hints, and completions, and preserve drafts
  behind a resize prompt when the terminal cannot fit its controls.

### Security

- Refresh transitive Browserslist, fast-uri, and qs dependencies to resolve
  dependency audit advisories within the existing dependency ranges.

## [0.14.0] - 2026-08-14

### Added

- **Noninteractive `coral exec`:** add an ephemeral headless Agent command with
  read-only and constrained workspace-write tool profiles, deterministic
  approval rejection, opt-in pre-trusted MCP capabilities, JSON/JSONL output,
  atomic structured result files, signal-aware cancellation, and joined
  resource disposal for local worker orchestration.
- **Explicit MCP tools for yolo:** add an optional exact `yoloTools` subset to
  each user-owned MCP server definition. Ask mode keeps the full permitted
  `enabledTools` allowlist, while yolo advertises and invokes only the selected
  non-denied subset.

### Changed

- **Mode-owned MCP capability lifetime:** replace boolean MCP enablement with an
  explicit `off` / `ask` / `yolo` runtime mode. Ask/yolo transitions detach the
  old catalog and matching system prompt synchronously, join manager/process
  retirement, and lazily admit a fresh mode-specific catalog on the next turn.
  `/mcp`, permission output, and CLI help now report the active mode, configured
  ask tools, yolo tools, available namespaced tools, and actionable trust state.

### Fixed

- **Leading system message for Ollama:** collapse every system turn into one
  leading `system` message before `/api/chat`, so Ollama's first-message
  contract is met without dropping system authority.

### Security

- **Pre-trust-only yolo launch:** yolo never opens or persists launch trust.
  Servers need a current fingerprint commissioned in ask mode, exact
  `always_deny` policy remains a prelaunch veto, and one stale server no longer
  suppresses unrelated trusted yolo servers. Every nonempty `yoloTools` subset
  is disclosed and fingerprinted, while empty lists preserve existing v0.13
  ask-only trust identities.

## [0.13.0] - 2026-07-18

### Added

- **Safe local MCP tools:** add a user-configured stdio MCP client for explicitly
  allowlisted tools from up to four local server processes and twelve tools
  total. Tools are namespaced as `mcp__<server>__<tool>`, validated against
  server JSON Schemas, executed serially, bounded for output and diagnostics,
  excluded from read-only subagents, and observable through `/mcp`. MCP is
  available in ask mode only for this initial release.

### Changed

- **Reviewable MCP security boundaries:** keep `McpManager` as the sole lazy
  trust/process/session owner while extracting stateless launch preparation,
  dialect-aware schema and Coral-tool adaptation, and bounded/redacted protocol
  result conversion into explicit MCP modules. The architecture gate now keeps
  SDK/AJV imports and MCP runtime internals behind that dynamic manager entry;
  launch trust, allowlist/budget admission, serialized calls, timeout/abort
  retirement, status, rollback, and subprocess cleanup remain manager-owned.
- **Feature-owned TUI and session persistence:** split the 21 slash commands
  into four feature bundles behind one canonical ordered registry, colocate
  input, prompt, palette, run, model, and session adapters, and move neutral
  transcript values out of the renderer. `useAgentTurn` now owns streaming and
  Agent-event projection while `useModelPicker` owns discovery and activation;
  `App` remains the Ink composition root and `InteractiveSessionRuntime`
  remains the sole lifecycle authority. Session hydrated values and pure
  current/legacy decoding now live in `session/types` and `session/codec`, while
  `session/store` retains paths, discovery, atomic whole-file writes, and
  multiwriter semantics.
- **Explicit Agent coordination boundaries:** preserve `Agent` as the public
  façade while moving public values, request projection/budget policy,
  conversation/todo/compaction state, revision-checked compaction inference,
  transactional file/todo replay, exact request planning, Agent-local MCP
  capability lifetime, and complete tool-round settlement into dedicated
  `agent/contracts`, `agent/request`, `agent/state`, `agent/loop`, and
  `agent/effects` owners. Prepared tool rounds bind immutable catalog and
  budget snapshots, stage every sibling outcome and effect before callbacks,
  and leave protected history commit on the façade. MCP bootstrap and
  retirement are epoch-checked and joined so stale initialization cannot
  resurrect tools across disable or model switches. Compaction callbacks are
  operation-local snapshots rather than mutable per-run Agent fields, while
  abort, stale-plan, rollback, persistence, and model-request behavior remain
  unchanged.
- **CLI-only package and enforced module boundaries:** declare the `coral`
  executable as the supported npm surface, close undocumented JavaScript and
  deep-import paths, and add an architecture gate for local import resolution,
  runtime cycles, application entry direction, subsystem ownership, lazy MCP
  loading, and ambient-cwd consumers. Neutral retrieval config, LSP contracts,
  workspace containment, and tool validation now live with their actual
  owners; the active tool catalog also snapshots bounded, sanitized display
  data for built-in, custom, and MCP calls so the TUI does not load the
  executable registry.
- **Dedicated conversation-state boundary:** move stored messages, exact cached
  estimates, frozen compaction state, active-turn anchors, undo/redo records,
  and compaction metrics behind one revision-checked `ConversationState` while
  Agent retains inference, tools, external replay, callbacks, request
  projection, and persistence. Narrow inference, read-only-subagent, and MCP
  constructor seams replace private test patching without introducing a
  provider or transcript framework.
- **Unified request-context budgeting:** submit `@` mentions as semantic paths,
  accept one clean turn before cancelable work, and let the Agent capture
  workspace files atomically only after the pinned context window, active tool
  catalog, history, project/Git context, framing, and response reserve are
  known. Attachments are fitted in mention order, use bounded durable
  truncated/skipped provenance without sending that metadata to Ollama, and
  remain byte-stable across resume/redo. Parallel tool rounds now reserve every
  sibling reply and share one cumulative allowance. The file picker uses a
  cancellable session-owned catalog with explicit refresh/invalidation, and an
  unavailable `/api/show` result sends the same explicit 8K fallback window
  used for budgeting.
- **Joined interactive-session lifecycle:** move Agent generation, admitted
  turns and commands, prompts, model/permission transitions, session binding,
  persistence, and shutdown behind one lifecycle owner. Cancellation now joins
  active work and Agent retirements, rejects callbacks from retired generations,
  rolls back interrupted undo/redo file replay, and reports committed terminal
  outcomes and save failures instead of silently losing or misattributing them.
- **Multi-process local-state safety:** make session files authoritative, use
  collision-free private atomic replacements, preserve concurrent telemetry as
  immutable deltas, shard new MCP trust by alias, and keep prompt history
  append-only with a bounded navigation tail. Concurrent saves of one session
  and preference writes are explicitly complete-file last-writer-wins.
- **Verified retrieval spaces:** bind persisted vectors to the normalized
  Ollama host and verified model-manifest digest, isolate spaces in versioned
  side-by-side SQLite caches, and use bounded WAL transactions for concurrent
  indexers. Mutable or unavailable artifact identity now fails closed, while
  legacy and superseded reproducible caches remain untouched.
- **Capability-aware tool catalog:** derive each Agent's lookup, Ollama schemas,
  token cost, prompt guidance, and trusted execution profile from one immutable
  active catalog. Restricted and custom profiles no longer receive instructions
  for absent tools; dynamic MCP tools remain Agent-local, default to approval,
  and cannot self-grant path, parallel, or subagent authority.
- **Bounded approval prompts:** tool approval, MCP launch-trust, and confirm
  prompts render inside a terminal-height viewport with pinned title and action
  rows, `↑`/`↓` and `PgUp`/`PgDn` scrolling, and a position indicator, so long
  prompts can no longer push their action keys off-screen. Box rows measure
  fullwidth characters correctly and truncation never splits surrogate pairs.
- **Permission-toggle feedback:** the ask/yolo transition has one owner shared
  by `ctrl+y` and `/permissions`; toggling while a turn or command runs now
  prints a lock notice instead of silently ignoring the keypress, and `/status`
  states MCP availability per mode.
- **Context-aware MCP discovery:** include model-visible tool definitions in
  token estimates and admit dynamic MCP tools only within a context-relative
  budget. Trust prompts remain sequential, while up to two approved servers
  start concurrently and their tools are installed in deterministic config
  order.
- **Bounded MCP transport and results:** replace cumulative stdio frame copies
  with one bounded line buffer, reject protocol messages above 16 MiB or 8,192
  retained fragments, and sanitize, redact, and truncate large text results
  incrementally before they enter model context.

### Security

- **Fingerprint-gated MCP launch trust:** accept MCP process definitions only
  from `~/.coral.json`, resolve and disclose the executable before spawn, launch
  without a shell from a neutral home-directory working directory, forward only
  the SDK's minimal default environment plus explicitly named variables, and
  persist approval for the exact alias/executable/args/env-name/tool allowlist
  fingerprint. Project config may tighten namespaced MCP tool permissions but
  cannot add servers or loosen user policy.

## [0.12.0] - 2026-07-10

### Added

- **TypeScript/JavaScript code intelligence:** add one read-only `code_intel`
  tool for definitions, references, hover/type information, and per-file
  diagnostics across TypeScript and JavaScript source variants. Coral lazily
  starts a bundled `typescript-language-server` with its pinned TypeScript
  runtime, shares the process with read-only subagents, keeps documents synced
  from disk, bounds formatted results, supports request cancellation/timeouts,
  and shuts the server down with its owning Agent. Other languages and mutating
  LSP operations remain deferred.
- **Undo / redo for live turns:** `/undo` removes the last live-tail turn and
  reverts captured `write_file` / `edit_file` snapshots when the current disk
  still matches Coral's recorded post-edit state. `/redo` replays the last
  undone turn and reapplies the captured snapshots after the same safety check.
  Undo/redo metadata persists with sessions and is bounded to recent turns so
  saved sessions do not grow without limit.
- **Command palette:** `Ctrl+P` opens a fuzzy command palette over slash
  commands and keybindings. Command entries run through the same slash-command
  dispatcher as typed input; supported keybinding entries trigger their existing
  TUI callbacks.
- **Dynamic project-context injection budget:** startup project context now
  sizes its auto-loaded file budget from the pinned `num_ctx` window instead of
  using a fixed 16 KB cap. The agent rebuilds the system prompt after the async
  context-window resolution so the first model request uses the model-aware
  budget.
- **Per-model reliability telemetry persists across sessions:** the
  reliability-layer counters (`/status` "Repairs" line) are now folded into
  `~/.coral/telemetry.json`, keyed by model, when an agent is disposed — so a
  model's lifetime tool-call repairs, edit fixes, reprompts, doom-loop trips,
  and verify flags accumulate across sessions instead of resetting each run.
  The fold happens once per agent lifetime and only after the model has
  produced a turn, so picker churn doesn't inflate the counts. A new
  `/telemetry` command prints the per-model lifetime totals. This makes v0.11.0
  the baseline epoch for tracking whether a model gets more or less reliable
  over time.
- **Eval harness `--save-telemetry`:** running the eval harness with
  `--save-telemetry` now sums each model's reliability counters across every rep
  and task into one entry and folds it into `~/.coral/eval-telemetry.json`, so
  benchmark reliability becomes longitudinal across runs instead of dying with
  the process. The eval store is kept separate from the interactive
  `~/.coral/telemetry.json` that `/telemetry` reads, so synthetic benchmark
  counters never swamp the real-usage signal. After a saving run the cumulative
  lifetime view prints below the per-run report (suppressed under `--json`).
- **Cap model-facing error text:** the text fed back to the model on a tool
  failure is now bounded the same way tool output already was. An oversized
  error string (e.g. a multi-KB stack trace) is truncated in the model history,
  and the pre-dispatch validator now shows the first eight argument problems
  plus a "plus N more" summary instead of an unbounded list — keeping the
  trailing fix instruction intact. This stops a weak local model from stalling
  or hallucinating on feedback larger than its own request. The full error still
  reaches the UI; only the model's history copy is capped.

### Changed

- **Node 24 and TypeScript 7 toolchain:** Coral now requires Node.js 24 or newer,
  builds and typechecks with TypeScript 7, and runs CI on the same Node baseline.
  TypeScript 6 is a runtime dependency for bundled code intelligence and remains
  compatible with the current lint parser.
- **Publish only the runnable package:** npm package contents now use an explicit
  allowlist for `dist/`, the README, and the changelog instead of inheriting the
  checkout's local excludes. This keeps source, tests, internal audits, and the
  git-excluded reference projects out of release artifacts.
- **Semantic index & `@`-mentions now respect `.gitignore`:** project file
  discovery prefers `git ls-files --cached --others --exclude-standard`, so
  git-ignored files no longer land in the semantic index or the `@`-mention
  picker (previously a raw filesystem walk indexed them). Outside a git repo it
  falls back to the ignore-aware filesystem walk.
- **Project `.coral.json` permissions are tighten-only:** a project-level
  permission config can now only make a tool's policy stricter than the
  user/default policy, never looser. A repo can tighten `always_allow` to
  `require_approval`/`always_deny`, but a project asking for `always_allow` on a
  tool the user left at `require_approval` is ignored — so cloning an untrusted
  repo can't silently widen what its config auto-approves.

### Fixed

- **Accurate yolo-mode guidance:** CLI, status, and `/permissions` text now say
  that yolo auto-approves approval-gated calls without overriding configured
  `always_deny` policies.
- **Undo/redo safety hardening:** replay now revalidates workspace and symlink
  boundaries before mutating files, rolls back earlier file changes when a later
  undo/redo write fails, restores `todo_write` state, records mutations when a
  later stream errors without also signaling clean completion, and applies the
  file-capture ceiling to UTF-8 bytes. Persisted undo state omits duplicate live
  transcript messages, drops whole oldest records under an aggregate byte cap,
  and writes Coral session JSON under private POSIX modes.
- **TUI lifecycle polish:** restored and redone `@`-mention prompts now display
  the clean user text instead of model-facing attachment context, context-window
  metadata lookup is abortable before the first chat request starts, and the
  command palette accepts literal `j`/`k` filter text while keeping the selected
  command visible and aligned with Enter in constrained viewports.
- **Per-turn latency on large sliding-window contexts:** a single model call
  could stall for tens of minutes deep into a long session. Two causes, both
  fixed. First, the generate path sent no token ceiling, so a runaway reasoner
  could decode thinking until it filled the entire window — requests now send a
  bounded `num_predict` (a tighter ceiling for the one-shot compaction summary).
  Second, compaction triggered at a fraction of the pinned `num_ctx`, so on a
  model pinned to a very large native window (e.g. `gemma4` at 262144) the live
  context was allowed to grow toward ~196k tokens before compacting — and a
  sliding-window model on the MLX engine re-prefills the whole prompt every turn
  with no KV-cache reuse, so each turn paid a full prefill of that context.
  Compaction now targets a fixed working-set budget (`MAX_WORKING_SET_TOKENS`,
  32k) decoupled from `num_ctx`, keeping the re-prefilled context small while the
  window stays maxed. Together these bound both the decode and prefill cost of a
  single turn.

### Security

- **Workspace boundaries for file, search, and code-intelligence tools:** reads,
  writes, edits, greps, globs, directory listings, and code-intelligence queries
  outside the active workspace now require explicit approval even when the tool
  is otherwise auto-allowed. Symlink paths that escape the workspace fail closed
  instead of following the target.

## [0.11.0] - 2026-06-21

### Added

- **Whitespace-tolerant `edit_file`:** when `old_string` doesn't match the file
  verbatim, `edit_file` now falls back to a block match that ignores
  per-line indentation, trailing whitespace, and CRLF/LF drift — the single
  most common way a small local model botches an edit. The replacement is
  re-indented onto the file's own indentation, so the fix lands correctly even
  when the model copied the wrong leading whitespace. The fallback refuses an
  ambiguous match (more than one normalized hit without `replace_all`) so a loose
  match can never edit the wrong block, and the approval-box preview reflects the
  fuzzy-resolved target (preview and execution share the same `applyEdit`, so
  they can't drift). A recovered edit is reported back to the model as matched on
  normalized whitespace (so it copies exact text next time) and counted in a new
  `edit-fix` reliability counter surfaced in `/status` (and the eval harness's
  compensation rate). On a genuine miss the error now points at where
  `old_string`'s first line does or doesn't appear in the file instead of a bare
  "not found".
- **Prompt completion + `@`-file mentions:** typing `/` opens a live
  command-autocomplete menu (prefix-ranked, Tab/Enter to accept, arrows to
  move, Esc to dismiss); typing `@` opens a fuzzy file picker over the
  ignore-aware project tree (binary files filtered out), with quoted-path
  support for names with spaces. Selecting an `@`-mention inserts the path and,
  on submit, pre-reads each mentioned file into the model's context (transcript
  still shows the clean prompt) so a small-context model gets the right code
  without burning its window on blind `grep`. Pre-reads are bounded by a shared
  budget (the same scale as one large tool result), so `@`-mentions can never
  overflow the window; files past the budget are head-truncated or skipped, and
  any truncated/skipped/missing/binary mention is reported in a one-line
  transcript note instead of vanishing silently. Pure completion logic lives in
  `src/tui/prompt/completion.ts` and mention parsing/expansion in
  `src/tui/prompt/mentions.ts`,
  both unit-tested.
- **Todo session persistence + `/todo`:** the task list now persists with the
  session, so `/resume` restores it (and re-renders the panel) instead of
  dropping it. Adds a `/todo` command (view the list, `/todo clear` to clear &
  flush) and strikethrough styling for completed items in the live panel.
- **`/index` command:** build or refresh the semantic code index on demand
  (`/index`, or `/index rebuild` to force a full re-embed) with throttled
  first-build progress in the transcript, instead of waiting for the first
  `search_code` to index lazily. A re-entrancy guard blocks overlapping builds.
- **`/status` frozen-prefix coverage:** `/status` now reports how much of the
  context Coral keeps byte-stable across compaction (frozen prefix tokens, % of
  the pinned window, & summary-block count) once compaction has run. Honest
  bookkeeping only — SWA/MLX models (default Gemma) re-prefill regardless, so
  it's labeled "kept stable", not a measured cache hit.
- **`/copy` command:** `/copy` copies the last assistant response to the system
  clipboard & `/copy code` copies its last fenced code block. Uses the platform's
  native clipboard CLI (`pbcopy` / `clip` / `wl-copy` / `xclip` / `xsel`) with no
  new dependency; extraction helpers live in `src/tui/shell/copy.ts`.
- **Eval harness:** add a live-model benchmark (`npm run eval -- <model...>`)
  that drives a real Ollama model through 6 deterministic coding tasks
  (read-report, single-edit, create-file, search-multi-edit, build-run,
  bug-fix-verify) in throwaway temp dirs & reports per-model task completion,
  tool-call cleanliness (clean calls vs. reliability-layer compensations), &
  throughput — so model selection & reliability tuning become data-driven
  instead of vibes. Supports `--reps`, `--json`, repeatable `--task <id>`, &
  `--host`; see `tests/scripts/eval/README.md`.
- **Cache-friendly compaction:** compaction now keeps a byte-stable prefix
  (system prompt + append-only frozen summary blocks) and only ever summarizes,
  prunes, or trims the live tail, so llama.cpp reuses its KV cache through the
  prefix instead of re-prefilling the whole context after every compaction.
  Frozen summaries are appended, not re-summarized turn to turn, so there's no
  per-compaction summary-of-summary drift; only when they exceed a cap do they
  consolidate into a single block (and `/compact` always consolidates). Adds a
  `tests/scripts/bench-compaction.ts` harness
  (`npm run bench:compaction -- <model>`) that measures prefix reuse on a live
  model and flags SWA/MLX models where reuse is currently a no-op.
- **Pinned `num_ctx`:** the resolved context window is now sent as
  `options.num_ctx` on every request and held constant per session (inherited by
  subagents), so Ollama never reloads the runner mid-session. Coral pins the
  largest window that fits its memory budget (75% of unified RAM minus model
  weights and a 6 GB reserve), capped by the model's native window; `.coral.json`
  `context.maxNumCtx` and `CORAL_NUM_CTX` act as optional ceilings.
- **Semantic code search MVP:** add a read-only `search_code` tool backed by
  local Ollama embeddings, deterministic source chunking, & a SQLite project
  index under Coral local state. The MVP lazily indexes the current project on
  first use, respects Coral's ignored-entry policy, defaults to
  `nomic-embed-text`, and exposes clean embedder/index-store seams for later
  vector extensions or alternate providers.
- **Tool-call reliability layer:** recover tool calls emitted as text content
  (the most common local-model failure), canonicalize hallucinated tool-name
  variants (`Read_File` -> `read_file`), nudge fully empty turns (capped at 2
  per run), validate & coerce tool args against each tool's JSON schema before
  execution w/ model-friendly retry errors, & surface repair/nudge/validation
  counters in `/status`.
- `format` field on `ChatRequest` for tool-free structured-output calls.
  Never combined w/ `tools` — Ollama silently drops tool calls when both are
  set (ollama/ollama#8095), so constrained decoding of tool calls is not
  viable upstream.
- **Diff display for file edits:** after `write_file`/`edit_file`, the
  transcript shows a colored unified diff (line-number gutter, 3 context
  lines, large diffs truncated w/ a summary marker) instead of the plain
  result line, & the approval box renders the exact pending change before
  authorization. New `diff` (jsdiff) dependency for diff generation.
- **Git workflow context:** inject a capped, volatile git snapshot into each
  model request so branch, upstream, operation state, staged/unstaged/untracked
  files, diff stats, & recent commits are visible without rewriting the stable
  system prompt. Adds approval-gated `git_switch` for structured branch
  switching/creation.

### Changed

- **Self-check now self-corrects:** when the post-edit verify pass returns a
  FAIL, the agent feeds the reason back to the model and gives it one bounded
  chance to fix the changes (`MAX_VERIFY_REPROMPTS`), instead of only warning
  and finishing. A fresh self-check reviews the fix on the next finish, so the
  surfaced verdict is always the final one; the reprompt asks the model to fix
  _or_ briefly justify, so a weak reviewer's false FAIL doesn't force a needless
  edit. Inconclusive verdicts still don't loop, the loop only runs when
  `/verify` is on, and `/status` reports a `verify-fix` counter. Closes the
  warn-only gap left by the verify MVP.
- Tool dispatch now resolves tools from the agent's own toolset instead of the
  global registry, so restricted toolsets (e.g. read-only subagents) can no
  longer reach tools outside their subset.
- Commit workflow guidance now treats untracked files as part of "current diff"
  unless narrowed, requires explicit path staging for grouped commits, and
  requires a status check before claiming commit work is complete.

### Fixed

- **Subagent abort threading:** the `task` tool now forwards the run's
  `AbortSignal` to the subagent runner, so `Escape` / `Ctrl+C` interrupts an
  in-flight subagent at its next round boundary instead of running until the
  `maxIterations` cap. The signal was already plumbed end-to-end everywhere
  except the `task` tool itself.
- `/diff` output now renders w/ proper git-diff coloring & a line-number
  gutter — its colors were previously clobbered by the system block's dim
  styling.

## [0.10.0] - 2026-06-11

### Added

- **GitHub PR workflow & CI:** add Actions coverage for clean install, audit,
  lint, formatting, changelog validation, typecheck, tests, & build.
- **Repo automation templates:** add Dependabot config, PR checklist, bug report
  template, & feature request template.
- **Changelog gate:** add `npm run check:changelog` plus an `npm version`
  guard so releases require a matching changelog entry.
- **Slash command control surface:** add abort support, slash commands, git
  tools, token tracking, in-place model switching, permission toggles, & context
  gauge polish (`394f0ce`, `254801c`).
- **Input history & two-phase compaction:** add prompt history navigation,
  richer session restoration, & safer conversation compaction controls
  (`92aa2b1`, `a29a863`).
- **Parallel agent execution:** run safe tool calls in parallel & normalize tool
  output handling in the agent loop (`809d352`).
- **Research subagents & todos:** add read-only task delegation and structured
  task tracking with a TUI todo panel (`a5fc925`, `50caa78`).
- **Dynamic TUI themes:** add a theme system, built-in theme palette, and
  persisted theme preferences (`1865677`, `0c5555d`).
- **Git commit workflow support:** add `git_push`, richer git tool definitions,
  and commit-workflow prompt guidance (`1a2d10f`, `b2c60a8`).
- **Shared project utilities:** add reusable project-tree, Coral home, and git
  helpers for tool and session features (`f410517`).
- **Repository setup:** initial project infrastructure and CI configuration (`1e4817e`).

### Changed

- Refactored the TUI into smaller command, transcript, input-history, approval,
  metrics, status-line, and restoration modules (`438cdf4`).
- Moved shared inference types and updated the Ollama client/session store
  boundary for the newer agent loop (`9e4122f`).
- Updated the test suite and test philosophy docs to match the current core,
  tool, session, TUI, theme, and compaction behavior (`0de32d7`).

### Fixed

- Allow safe agent planning tools by default so planning helpers do not trip the
  approval policy (`68fceac`).

## [0.9.0] - 2026-04-05

### Added

- **Session persistence** — save & resume conversations to disk as JSON in `~/.coral/sessions/` (`be8b243`)
  - 8-character hex session IDs w/ metadata (model, cwd, title, timestamps, message count)
  - Auto-generated session titles from first user message (truncated to 80 chars)
  - CLI flags: `--resume` (latest session), `--session <id>` (specific session), `--sessions` (list all)
  - Auto-save on every turn completion (both success & error) to preserve partial progress
  - Session restoration rebuilds TUI output blocks from saved message history
  - Auto-selects the original model when resuming a session
- **Context injection at startup** — auto-load project files into the system prompt (`be8b243`)
  - 17 file types scanned in priority order (`.coral.md`, `README.md`, `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, etc.)
  - Project type detection: Node.js, Python, Rust, Go, Ruby, Java/JVM
  - Directory tree builder (2 levels deep, 25 entries/level, filters noise dirs)
  - Budget management: 16K total chars, 8K per file, with truncation markers
- **Conversation compaction** — summarize old turns to stay within context limits (`be8b243`)
  - Token estimation heuristic (chars / 4) w/ configurable thresholds
  - Splits at user message boundaries to avoid breaking mid-turn
  - Model-based summarization: older messages replaced w/ a condensed summary
  - Non-fatal — continues with uncompacted history if summarization fails
  - Configurable via `CompactionConfig` (contextWindow, minRecentMessages, minMessagesForCompaction)
- **Configurable tool permissions** — per-tool policies via `.coral.json` config files (`be8b243`)
  - Three-level merge: built-in defaults -> user `~/.coral.json` -> project `.coral.json`
  - Three policies: `always_allow`, `require_approval`, `always_deny`
  - Sensible defaults: read/search tools auto-allow, write/edit/bash require approval
  - Unknown tools default to `require_approval`; invalid config values silently ignored
- Tests for session persistence (10), context injection (11), conversation compaction (12), tool permissions (6), Ollama client (2), & agent permission enforcement (`be8b243`)

### Changed

- Agent tool dispatch now uses policy-based permission checks instead of a hardcoded approval set (`be8b243`)
- Agent exposes `restoreMessages()`, `getMessages()`, `getModel()`, & `setCompactionConfig()` for session & compaction support (`be8b243`)
- Compaction check runs at the start of every agent loop iteration (`be8b243`)
- System prompt appends gathered project context when available (`be8b243`)
- `chatStream` refactored to use `ReadableStream` instead of ndjson line splitting (`be8b243`)

## [0.8.0] - 2026-04-05

### Added

- **Model picker at startup** — query Ollama for available models & present interactive selection when no `-m` flag is passed (`34766ce`)
  - Shows model name, size, & last modified date
  - Arrow keys + j/k for navigation, Enter to select, Escape to quit
  - Auto-selects if only 1 model available
  - Error state with 'r' to retry if Ollama is unreachable
  - Pagination for long model lists
- **Scrollable output** — viewport w/ scroll when conversation exceeds terminal height (`34766ce`)
  - Terminal resize tracking, dynamic viewport height calculation
  - PageUp/PageDown & arrow keys (when input empty) for scrolling
  - Auto-scroll on new content unless user has scrolled back
  - Status line shows "scrollback active" when scrolled
- **Markdown rendering** — rich terminal output for model responses (`34766ce`)
  - Headings h1-h6 with colors & underlines for h1/h2
  - Bold, italic, strikethrough, inline code spans
  - Code blocks with syntax highlighting via `cli-highlight` (language-aware + auto-detect fallback)
  - Ordered/unordered/task lists with proper indentation
  - Tables with box-drawing characters & column alignment
  - Blockquotes, links, horizontal rules
  - Applied to both completed & streaming assistant output
- **Streaming display improvements** — word-wrap, visual separation, & syntax highlighting in streamed output (`34766ce`)
  - ANSI-aware word wrapping to terminal width via `wrap-ansi`
  - Visual separation: blank lines between turns, colored headers per role (green "You", cyan "Coral", dim "Tool", red "Error")
  - Token batching with 32ms flush interval for smooth rendering
- **Test suite** — 8 tests covering agent loop, system prompt, tools, TUI rendering, & model picker (`34766ce`)

### Changed

- TUI rewritten with state-machine architecture: model picker -> agent conversation -> scrollable viewport (`34766ce`)
- Agent streams now accumulate thinking content & merge tool call chunks into stable ordered lists (`34766ce`)
- System prompt includes lightweight project root file listing for model awareness (`34766ce`)
- Ollama client exposes `listModels()` querying `/api/tags` (`34766ce`)

### Added (dependencies)

- `chalk` ^5.6.2, `cli-highlight` ^2.1.11, `marked` ^17.0.6, `strip-ansi` ^7.2.0, `wrap-ansi` ^10.0.0 (`34766ce`)

## [0.7.0] - 2026-04-05

### Added

- **Tool approval UX** — y/n confirmation prompt before executing dangerous tools (`845d6f9`)
  - Async `onToolApproval` callback in agent events interface
  - TUI renders approval prompt: shows tool name & formatted args (command for bash, path for write/edit)
  - Y/y to approve, N/n or Escape to reject
  - Rejection recorded as tool result so the model knows the call was denied
- **Keep-alive for loaded models** — prevent Ollama from unloading the model mid-session (`845d6f9`)
  - Periodic keep-alive pings while the agent is active
  - `chatStream` sends `keep_alive: "10m"` by default
  - `Agent.dispose()` stops keep-alive & unloads model on exit

### Changed

- Agent tool dispatch checks an approval set & calls `onToolApproval` before executing write/edit/bash (`845d6f9`)
- TUI handles approval state, keyboard input for y/n, & prompt rendering (`845d6f9`)
- Ollama client sends `keep_alive` field with chat requests (`845d6f9`)

## [0.6.0] - 2026-04-03

### Added

- **Centralized CWD module** — single source of truth for working directory (`5d929ab`)
  - `getCwd()`, `setCwd()`, `resolvePath()` — resolves relative paths against CWD, passes absolute paths through
  - All 7 tools now resolve paths via `resolvePath()`
  - `bash` tool executes child processes in the correct working directory
  - Agent constructor initializes CWD from provided path or `process.cwd()`

### Changed

- Every tool file updated to use centralized path resolution instead of ad-hoc logic (`5d929ab`)

## [0.5.1] - 2026-04-03

### Changed

- **Consolidated shared utilities** — extracted common patterns into reusable modules (`0096d5a`)
  - `readFileGuarded()` with 1MB size guard & typed result union
  - Shared ripgrep runner with timeout (15s), buffer limit (5MB), & proper error handling
  - `truncateOutput()` for consistent result limiting across tools
  - Tools refactored to use shared utils: read_file, edit_file, grep, glob, list_files
- Improved streaming display with better turn separation & status indicators (`0096d5a`)
- Improved Ollama stream parsing robustness & error handling (`0096d5a`)
- Cleaner agent tool dispatch loop with better error messages (`0096d5a`)

### Fixed

- `--host` CLI flag now correctly passed to Ollama client (`0096d5a`)

## [0.5.0] - 2026-04-03

### Added

- **List files tool** — directory tree listing w/ configurable recursion depth (`1bee633`)
  - `path` & `depth` parameters (depth clamped to 1-5, default 2)
  - Tree-formatted output with indentation, `/` suffix for dirs, `@` for symlinks
  - Ignores noise directories: .git, node_modules, .next, .cache, dist, build, **pycache**, .venv, target, .DS_Store
  - 200-entry limit with truncation message

## [0.4.0] - 2026-04-03

### Added

- **Grep tool** — search file contents by regex pattern, backed by ripgrep (`74b7dac`)
  - Parameters: `pattern` (regex), `path` (directory scope), `include` (file type glob filter)
  - Returns matching lines with file paths & line numbers
  - 200-match result limit with truncation
- **Glob tool** — find files by name pattern, backed by ripgrep (`74b7dac`)
  - Parameters: `pattern` (glob, e.g. `**/*.ts`), `path` (search root)
  - Results sorted by modification time (newest first)
  - 100-file result limit with truncation

## [0.3.0] - 2026-04-03

### Added

- **Edit tool** — surgical find/replace file editing (`6c3f8f7`)
  - `path`, `old_string`, `new_string`, `replace_all` parameters
  - Fails if `old_string` not found in file
  - Fails if `old_string` matches multiple locations (unless `replace_all: true`)
  - Reports file path, replacement count, & character delta on success

### Changed

- System prompt flattened — removed nested sections, more direct behavioral rules (`6c3f8f7`)

## [0.2.0] - 2026-04-03

### Added

- **System prompt** — model identity, tool awareness, & behavioral guidelines (`39eac65`)
  - Context-aware system message injected at conversation start
  - Tells model what it is, lists available tools w/ parameter schemas, injects working directory
  - Two-tier system: full prompt for large models (31B+), compact variant for small models
  - Behavioral guidelines: conciseness, tool verification, relative paths, error handling

### Changed

- Agent injects system prompt as first message in conversation history (`39eac65`)

## [0.1.1] - 2026-04-03

### Added

- Test philosophy documentation (`8a34d6c`)

## [0.1.0] - 2026-04-03

### Added

- **Initial scaffold** — CLI/TUI coding agent for Ollama (`6326d14`)
  - Ollama REST client wrapping `/api/chat` with ndjson streaming
  - Agent conversation loop with tool-use cycling — streams response, detects tool calls, executes, feeds results back, loops until done
  - React Ink TUI — conversation display, user input, streaming token rendering
  - CLI entry point with commander — `-m` model flag, `--host` Ollama URL
  - Tool interface & registry with `toolToOllamaFormat()` converter
  - `read_file` tool — read file contents by path
  - `write_file` tool — create/overwrite files with content
  - `bash` tool — execute shell commands with timeout (30s default)
  - ESM throughout with `NodeNext` module resolution

[Unreleased]: https://github.com/ggfincke/coral/compare/v0.19.0...HEAD
[0.19.0]: https://github.com/ggfincke/coral/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/ggfincke/coral/compare/v0.17.10...v0.18.0
[0.17.10]: https://github.com/ggfincke/coral/compare/v0.17.1...v0.17.10
[0.17.1]: https://github.com/ggfincke/coral/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/ggfincke/coral/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/ggfincke/coral/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/ggfincke/coral/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/ggfincke/coral/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/ggfincke/coral/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/ggfincke/coral/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/ggfincke/coral/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/ggfincke/coral/compare/be8b243...1e4817e
[0.9.0]: https://github.com/ggfincke/coral/compare/34766ce...be8b243
[0.8.0]: https://github.com/ggfincke/coral/compare/845d6f9...34766ce
[0.7.0]: https://github.com/ggfincke/coral/compare/5d929ab...845d6f9
[0.6.0]: https://github.com/ggfincke/coral/compare/0096d5a...5d929ab
[0.5.1]: https://github.com/ggfincke/coral/compare/1bee633...0096d5a
[0.5.0]: https://github.com/ggfincke/coral/compare/74b7dac...1bee633
[0.4.0]: https://github.com/ggfincke/coral/compare/6c3f8f7...74b7dac
[0.3.0]: https://github.com/ggfincke/coral/compare/39eac65...6c3f8f7
[0.2.0]: https://github.com/ggfincke/coral/compare/8a34d6c...39eac65
[0.1.1]: https://github.com/ggfincke/coral/compare/6326d14...8a34d6c
[0.1.0]: https://github.com/ggfincke/coral/releases/tag/6326d14
