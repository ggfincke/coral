# ACP setup and recovery

Coral serves Agent Client Protocol over newline-delimited JSON on stdio through
`coral acp`. Node 24 is required. Build with `npm ci` and `npm run build`, then
point your client at the explicit `dist/cli/main.js` entrypoint through Node 24
or an executable wrapper. The client appends `acp` and its options.

```sh
CORAL_HOME=/absolute/path/to/app-coral-home coral acp \
  --host http://127.0.0.1:11434 --model qwen3.8:27b-mlx
```

The host is an existing Ollama endpoint; Coral does not download models. The
model option sets the new-session default only (`session/resume` keeps the saved
session's model and ignores `--model`). Without it, a new session uses
[`ollama.defaultModel`](configuration.md#default-model) or another installed
local chat model, never an embedding model or a hosted one, and an Ollama cloud
model only when it is that default. An unreachable Ollama is reported as such.
When `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY` is available
(env or Linux keyring), `session/new`, `session/resume`, and
`session/set_config_option` for `model`, `coral.thinking`, or
`coral.contextProfile` query the provider model lists (with no conversation or
code sent); `coral.runtime-mode` and
`coral.effort` update synchronously and skip model listing. `--no-think` locks
thinking requests off for the launch and hides both `coral.thinking` and
`coral.effort`. Neither individual changes nor bundled settings can re-enable
them. A local name without a tag means `:latest`, as in Ollama.
The normal `coral` command still opens the current TUI. ACP dispatch does not
load that TUI.

## Supported operations

- Initialize protocol version 1 without creating a session or loading a model.
  No authentication method is advertised or required.
- Create one session per connection, send text turns, and receive streamed text,
  thinking, usage and tool evidence. A `resource_link` block becomes a plain
  reference (name and URI) in the turn; Coral never fetches it. Approvals allow
  one call, always allow that tool for the rest of the session in the call's
  scope (inside or outside the workspace), or reject one call. Protected-path
  writes are labelled protected and offer no always option.
- Pick a runtime mode with the `coral.runtime-mode` session config option, even
  mid-turn; the next approval uses the new mode, and the update skips model
  listing.
- Pick reasoning effort for a hosted model with the `coral.effort` session
  config option, even mid-turn; the next model request uses it, and the update
  skips model listing. The list follows reported model capabilities. Local
  models, known models without reasoning controls, and `--no-think` omit the
  option. It starts at the provider's `~/.coral.json` value and Coral does not
  save the choice. Changing the model keeps it, and a change during a model
  switch or a compaction is refused.
- Pick local Ollama model controls while idle with `coral.thinking` (`auto`
  plus the model's reported thinking choices, omitted when the model exposes
  none or on hosted models) and `coral.contextProfile` (`auto` plus distinct
  calibrated `safe` / `default` / `aggressive` profiles when more than one
  distinct window exists for the installed model). Choices populate once the
  model's limits resolve and are announced via `config_option_update` if filled
  in after setup. Thinking values are strings (`true`, `false`, `low`,
  `medium`, `high`, `xhigh`) when advertised. With thinking enabled, `auto`
  sends the boolean `think: true` and leaves the level to Ollama.
- Negotiate Coral extension capabilities by sending value `1` under
  `clientCapabilities._meta` during `initialize` (Coral echoes enabled keys in
  `agentCapabilities._meta`):
  - `coral.dev/session`: publishes content-free session insights on
    `usage_update._meta['coral.dev/session']` (budget breakdown, last reply
    timings, turn usage/cost, compaction changes, native window, profile, and
    cap source).
  - `coral.dev/compact` (requires `coral.dev/session`): enables the
    `_coral/compact` request (`{ sessionId }`, idle-only) to run manual
    compaction, save the compacted snapshot (or roll back on save failure), and
    emit `compaction_update` when `session.compaction` is advertised.
  - `coral.dev/settings`: lets `session/set_config_option` for `model` include
    `_meta['coral.dev/settings']` (`thinking`, `contextProfile`, `effort`) to
    apply model and settings atomically, and exposes `auto` reset on
    `coral.effort`.
  - `coral.dev/userGoal` lets a client mark the user's request within a longer
    prompt. After negotiating version `1`, send `{ block, start, end }` in
    `session/prompt` request `_meta['coral.dev/userGoal']`. `block` is the
    zero-based index in the original `prompt` array and must identify a text
    block. Count UTF-16 code units within that block, from `start` inclusive
    to `end` exclusive. Coral uses the span for the initial session title and
    the active request excerpt during in-turn compaction. The full normalized
    prompt still goes to the model and stays in history for replay. Coral
    ignores unnegotiated, invalid or blank spans.
- Follow each tool call from `pending` through `in_progress`, when it starts to
  run, to `completed` or `failed`. Permission requests carry the full arguments.
  Updates shorten long arguments and mark them `truncated`, and long output keeps
  its start and end.
- Cancel an active turn, then continue the same session. Updates the cancelled
  turn already produced still arrive before its response, and any tool call it
  left open ends as `failed`.
- Change the model while idle using session config options.
- Resume an existing native session using `session/resume`, keeping its saved
  model (ignoring `--model`) without replaying its messages to the client. Saved
  todos arrive as one `plan` update. Close the session and release its
  resources.

Runtime modes:

- `approval-required` (Supervised): every gated call asks. Each new or resumed
  session starts here; Coral does not save the mode.
- `auto-accept-edits`: `write_file` and `edit_file` inside the workspace run
  without asking. Shell, git, outside-workspace paths, protected paths (git
  directories, `CORAL_HOME`, `AGENTS_HOME`, `~/.coral.json`, and any
  `.coral.json`), and other gated tools still ask.
- `full-access`: every gated call runs without asking, like TUI yolo, including
  outside-workspace paths.

No mode overrides `always_deny`. Always-allow grants live in memory for the
session binding only and are never written to workspace grants. Setting
`approval-required` clears them.

A turn is capped at 100 model rounds. Coral then sends an agent message saying
so and ends with `max_turn_requests`; another prompt continues the work.
When the doom-loop guard stops repeated identical calls or errors, Coral sends
an agent message saying why and also ends with `max_turn_requests`, since ACP
has no closer stop reason. A reply that hits its output token limit ends with
`max_tokens`. A local reply cut off while still thinking is first retried once
with thinking off, and one cut off after visible text is continued up to twice
per turn in the same agent message. A turn that fails or hits that limit also announces the
reason in an agent message before the request error or stop reason. The
post-edit self-check is off in ACP, and file changes made between turns are
reported to the model as in the TUI. Settings that Coral ignored, and a session that
moved to a new folder, are told in an agent message when the next turn starts. A
turn too large to undo after a restart is told when it ends.

A client that advertises `session.compaction` receives `compaction_update`
notifications. When Coral starts summarizing history it sends `in_progress`,
then exactly one ending with the same ID:

- `completed`: history was replaced by a summary or trimmed. Resend any
  instructions the agent must keep. A trim that needed no summary sends only
  this one.
- `failed`: nothing was replaced; `error` gives a short reason.
- `cancelled`: the turn was cancelled first. It arrives before the prompt
  response.

These updates never include conversation text. Pruning old tool results or
reasoning leaves the client's instructions in place and is not reported.

Only the default session mode is supported. Image, audio, and embedded resource
blocks, additional directories, and client-supplied MCP servers are rejected. MCP is disabled, including the
user's configured servers. App MCP, session import/replacement, and speculative
plan publishing are outside this integration.

For generated titles, clients may run:

```sh
coral exec --permission-profile none --ephemeral --no-mcp \
  --output-format json --model qwen3.8:27b-mlx \
  --cwd /absolute/path/to/worktree 'Return a short title'
```

This profile exposes no tools and starts no MCP servers even with `--mcp`.
Exec never writes conversation sessions. A result-file option, if supplied,
still writes its explicitly requested result. Final status distinguishes
completion, failure, cancellation, the iteration limit, and a doom-loop stop;
only completion exits successfully.

## Native session ownership

Use a fresh `CORAL_HOME` for each app instance. ACP stores the same native JSON
snapshots as the TUI (`meta`, `messages`, `sessionCost`, `todos`, `undo`,
`redo`), with no separate transcript/provenance ledger. Legacy native snapshots
remain readable. Resume requires the requested canonical working directory to
match the saved one. Only when the saved folder is gone does the session move
to the requested one.

An ACP session holds an exclusive token-owned lease in
`CORAL_HOME/sessions/leases.sqlite`. Native saves and renames check this lease;
another process cannot overwrite or resume an active ACP session. Lists and
previews remain available. Close and shutdown join active work before releasing
ownership.

A settled turn is captured and atomically saved before successful ACP completion.
If saving fails, the last valid on-disk snapshot remains intact and the captured
snapshot remains pending in the owning process. Subsequent turns first retry
that same snapshot; they cannot start while saving still fails. Model metadata
writes follow the same retry rule.

## Recovery

Coral's own request errors use JSON-RPC code `-31000` and name the cause in
`data.code`, such as `session_busy` or `session_in_use`. ACP's sign-in code
`-32000` is not used.

- **Session in use:** close the owning app/session and retry. Do not delete
  lease storage while an owner may still be alive. A lease belongs to a machine
  by its machine ID, so a new hostname or network does not strand it. Leases of
  the same machine are automatically recovered only when their process is
  conclusively gone: the PID is absent, its process has exited, or it now runs a
  process whose start time differs from the one the lease recorded. A lease from
  before 0.18 also counts as gone once the machine restarted. Leases of other
  machines, leases taken in
  another PID namespace (such as a container), and leases whose start time
  cannot be read remain blocked conservatively.
- **Save failure:** repair disk space or permissions while the owning process
  remains alive, then retry. Close/shutdown also tries the captured write. If
  persistence remains impossible or the process is lost, only the last valid
  snapshot is durable; an unsaved turn is not acknowledged as successful. If the
  session file was deleted or damaged while Coral still holds the lease, saving
  writes it again from memory. A damaged file is kept next to it as
  `<id>.damaged-<time>.json`.
- **Invalid snapshot or working directory:** restore the original directory or
  a known-good native snapshot while all owners are stopped. Do not change the
  stored directory to redirect a session into another project. Creating and
  resuming need an absolute `cwd`. Resuming a session that is damaged or from a
  newer Coral returns `invalid_session` with the path of its file.
- **Incompatible executable:** run `coral acp --help`, not just `coral --version`.
  A launcher must invoke Node and an explicit build entrypoint; recursively
  resolving `coral` from within a wrapper named `coral` cannot work.

## Implementation boundaries

`src/acp` owns protocol projection and the connection controller;
`src/cli/acp.ts` owns stdio. `src/runtime/interactive-session.ts` is the current
shared operation lifecycle, re-exported from the existing TUI module.
`src/session/lease.ts` and the native store own snapshots and write exclusion.
The Agent adds only the tool-call identity, iteration-limit, and
compaction-ending callbacks these clients need. Current dependencies and TUI
behavior are retained, with the ACP SDK added as a direct dependency.
