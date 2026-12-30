# Coral architecture

This is the systems document for Coral: what it is, how a turn actually runs, who owns which state, and what the product deliberately does not do.

It is written for people who run Coral and want to understand the machine. It is not a contributor onboarding dump and not an internal planner. Implementation trivia (ESM `.js` import suffixes, test doubles) appears only where it explains a boundary you can observe.

Related how-tos: [Getting started](getting-started.md), [CLI](cli.md), [TUI](tui.md), [Configuration](configuration.md), [Permissions](permissions.md), [Tools](tools.md), [Skills](skills.md), [MCP](mcp.md), [Sessions](sessions.md), [Context](context.md), [Troubleshooting](troubleshooting.md).

---

## What Coral is

Coral is a **local-first coding agent** that runs in your terminal. You type a request. Coral streams a model response from **Ollama**, detects tool calls, executes them against your workspace (and optionally against MCP servers you configured), feeds results back, and loops until the model is done or you interrupt.

That loop — stream, tools, settle, repeat — is the product. Conversational Q&A works, but the design assumes a capable local model doing coding work: reading a repo, editing files, running commands, using Git, searching by text or meaning, and keeping a multi-turn session.

Facts that follow from that:

- **Inference is Ollama by default.** Bare model names go to the host you configure (`http://localhost:11434` by default), and `search_code` / `/index` sends chunks of up to 2,000 workspace files to that host for embedding. The only hosted options are `anthropic/<id>` (Anthropic Messages API), `openai/<id>` (OpenAI Responses API), and `google/<id>` (Google Gemini API): prompts and conversations go there only when you pick such a model, though whenever `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY` is present in the environment or Linux keyring, Coral also contacts those APIs to list available models (no prompt or code sent) in the startup model picker, `/model`, `coral models`, and ACP `session/new`, `session/resume`, and model/control config changes (`model`, `coral.thinking`, `coral.contextProfile`; ACP `coral.runtime-mode` and `coral.effort` skip model listing). Embeddings stay on Ollama.
- **No remote telemetry.** Reliability counters stay in files under `CORAL_HOME` (default `~/.coral`). Coral does not upload them.
- **MCP is an extra data boundary you opt into.** Local stdio subprocesses you define in `~/.coral.json` may reach files, the host, or remote APIs according to _their_ behavior. Coral does not sandbox them.
- **Coding agent, not chatbot wrapper.** The model sees a structured tool catalog, a system prompt that scopes the model to those tools, a Git snapshot per turn when the repository changed, optional `@` file attachments, and conversation history that Coral compact/prune/trims when the window fills.

Coral currently targets **large local models** (the startup picker prefers `ollama.defaultModel`, else `orcarouter/Qwen4-35B-A3B-abliterated:latest`, when that tag is installed). Small models can run; prompts and tools are not dumbed down for them.

Package version at the time of this writing is `0.19.0`. Node.js `>=24` is required. The supported install surface is the `coral` executable (from a source checkout: `npm run dev` or `npm start` after `npm run build`). There is no supported JavaScript API.

---

## What Coral is not

- Not a general multi-provider agent. Bare model names go to Ollama; `anthropic/<id>`, `openai/<id>`, and `google/<id>` are the only other backends. The `AgentInferenceClient` seam is an Ollama-shaped test/runtime injection point. Production constructs a `RoutingInferenceClient` (`src/providers/router.ts`) over the Ollama client and the three hosted clients.
- Not a remote-hosted service. Processes on your machine own the TUI, the Agent, tools, and local files. Durable tasks add a local background supervisor and worker process; nothing runs elsewhere.
- Not a hostile-process sandbox. `bash` and MCP servers run as ordinary host processes. Headless permission profiles are **deterministic tool catalogs**, not isolation.
- Not an IDE. TypeScript/JavaScript code intelligence is a bundled language-server tool (`code_intel`), not an editor.
- Not a session sync or collaboration product. Sessions are whole-file JSON on disk; an active ACP lease refuses concurrent saves (`session_in_use`), and unleased concurrent saves on the same ID are split to a new ID, not merged.
- Not a plugin/extension host. Built-in tools are a static registry; the only dynamic tools are MCP tools you allowlist.

---

## Four layers

Coral is four layers with strict ownership. Each exists so a different kind of change stays local: swap the HTTP client without rewriting history; change the TUI without rewriting the Agent; add an MCP server without teaching subagents about it.

The mermaid below also shows the **CLI dispatcher** (`src/cli/main.tsx`) and the MCP helpers behind the manager. Those are not extra runtime layers. Session persistence sits **beside** the four layers (types / codec / store), not inside the Agent.

```mermaid
flowchart TB
  subgraph cliLayer [CLI]
    main["src/cli/main.tsx"]
    interactive["Interactive coral"]
    execCmd["coral exec"]
  end

  subgraph tuiLayer [TUI / application runtime]
    app["App.tsx — geometry, routing, render"]
    hook["useInteractiveSession"]
    runtime["InteractiveSessionRuntime"]
    commands["Slash-command registry"]
  end

  subgraph agentLayer [Agent loop]
    agent["Agent façade"]
    planner["RequestPlanner"]
    rounds["ToolRoundExecutor"]
    conv["ConversationState"]
    compact["CompactionCoordinator"]
    replay["ReplayCoordinator"]
    mcpScope["McpToolScope"]
  end

  subgraph transportLayer [Ollama transport]
    client["OllamaClient"]
    host["Configured Ollama host"]
  end

  subgraph mcpLayer [MCP client]
    manager["McpManager"]
    launch["launch / trust / adapter / output"]
  end

  main --> interactive
  main --> execCmd
  interactive --> app
  app --> hook
  hook --> runtime
  runtime --> commands
  runtime --> agent
  execCmd --> agent
  agent --> planner
  agent --> rounds
  agent --> conv
  agent --> compact
  agent --> replay
  agent --> mcpScope
  agent --> client
  client --> host
  mcpScope --> manager
  manager --> launch
```

### 1. Ollama transport

`src/ollama/client.ts` is the REST client. It streams `POST /api/chat` as NDJSON, lists models via `/api/tags`, resolves model metadata for context pinning, and (separately from the Agent chat loop) embeds text for semantic search.

The Agent does not depend on that whole class. It consumes `AgentInferenceClient` in `src/agent/inference-client.ts`: `startKeepAlive`, `showModel`, `listModels`, `chatStream`. Production constructs `createInferenceClient(baseUrl)` (`RoutingInferenceClient` in `src/providers/router.ts`), routing bare model names to `OllamaClient` and `anthropic/`, `openai/`, or `google/` refs to lazily loaded hosted clients, unless a test injects a double.

Coral calls the Google Gemini API directly over HTTPS without a Google SDK. It sends `store: false` and keeps no conversation state on Google's servers. The [session file](sessions.md) holds Gemini thought signatures for replay across tool rounds.

Default host is `http://localhost:11434`. URLs must be `http` or `https`, with no credentials, query string, or fragment. Trailing slashes on the path are stripped.

The routing client reads user-only [`ollama.keepAlive`](configuration.md#ollama-keep-alive) when it constructs its Ollama client. Chat requests use `ChatRequest.keep_alive` first, then an explicit client override, then the configured duration, then `10m`. Evals pin `10m`. Calibration and embeddings keep their own settings. Chat requests also send `options.num_ctx` (the pinned window) and `options.num_predict` (the request's reply limit, at least its response reserve).

Auto requests `think: true` regardless of the advertised default level. Explicit Ollama choices must appear in the model's reported values. `--no-think` locks requests to `think: false` even on models without advertised controls.

Before any output, an explicit `think` rejection in an HTTP **400, 404, or 422** response or the first nonblank NDJSON record triggers **one** retry without `think`. Only a completed retry caches the rejection for that model. A rejected value suppresses just that value on later requests. A rejected field suppresses every value. An observed model digest change clears the cache for that model. Unrelated errors and errors after output do not trigger this fallback.

Every non-cancelled chat stream must end with a valid `done: true` record. The client accepts an unterminated final line and metadata-only completion records, preserves server error messages, and rejects malformed records or premature EOF. On failure, Agent retains streamed text with its reasoning (reasoning-only output is not stored), discards incomplete tool calls, and reports failure without `onDone`.

`startKeepAlive(model)` only remembers `lastModel`. It does **not** send a keep-alive request. `evictModel` POSTs `keep_alive: 0`; Agent `dispose()` never calls it, so a loaded model stays on the Ollama host after Coral exits.

The client concatenates consecutive leading `system` messages into one wire system message. Frozen compaction handoffs are **user** messages, so they are not coalesced. Coral never adds Ollama's `format` field on tool-bearing requests because that drops `tool_calls`.

This layer exists so HTTP, NDJSON, and Ollama quirks do not leak into conversation state.

### 2. Agent loop

`src/agent/agent.ts` is the stable façade. It admits one turn at a time, streams the model, commits protected history, owns model/resource lifetime (MCP scope, optional LSP process, todos), finalizes undo records, and exposes snapshots the session layer can persist.

It **delegates** work it must not own:

| Collaborator            | Owns                                                                                                                 | Must not                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `RequestPlanner`        | Exact request bytes: system fit, git/project degrade, attachment fit, tool-result reservation                        | Conversation mutations, compaction commits              |
| `ToolRoundExecutor`     | One catalog snapshot: name repair, approval, parallel/serial execution, staged results                               | History commits (Agent pushes messages after the round) |
| `ConversationState`     | Stored messages, token estimates, frozen compaction prefix, active-turn anchor, undo/redo stacks, compaction metrics | Filesystem I/O, inference, MCP                          |
| `CompactionCoordinator` | Prune / summarize / hard-fit / trim via revision-checked plans                                                       | Direct history edits that skip the state API            |
| `ReplayCoordinator`     | Undo/redo across messages, files, and todos, fail-closed                                                             | Compaction                                              |
| `McpToolScope`          | Mode, lazy manager identity, bootstrap, admission, retirement                                                        | Conversation state                                      |

Public callbacks live on `AgentEvents` in `src/agent/contracts.ts` (`onToken`, `onThinking`, `onToolCall`, `onRetryBoundary`, `onToolSkipped`, `onToolStart`, `onToolResult`, `onToolRound`, `onToolApproval`, `onMcpLaunchApproval`, `onMcpNotice`, `onDoomLoop`, `onVerification`, `onUsage`, `onAnswer`, `onAttachments`, `onCompactionStart`, `onCompaction`, `onCompactionStop`, `onIterationLimit`, `onDone`, `onError`). Semantics that are easy to misread: `onCompactionStart` is summarization-only (not prune); `onCompactionStop` reports the single ending (`completed` / `cancelled` / `failed`) of an operation that started or replaced history (pruning alone has none); `onAnswer` fires when the last inference produced the accepted answer after retry checks; `onIterationLimit` fires when `maxIterations` is hit; `onAttachments` fires only after the user message is committed with a materialization; `onUsage` reports backend token counts (including cached tokens and hosted request cost when priced), nanosecond durations, and client-observed timings; `onVerification` is warn-only with one retry on FAIL.

This layer exists so the TUI is not the source of truth for history, and so compaction/undo cannot commit stale work.

### 3. TUI / application runtime

The Ink UI is not the Agent.

- `InteractiveSessionRuntime` (`src/runtime/interactive-session.ts`, re-exported by `src/tui/session/interactive-runtime.ts`) is **framework-neutral**. It owns Agent generations, one active operation (`turn` or `command`), one lifecycle transition (`model`, `permission`, or `session`), blocking prompts (`tool`, `mcp`, `doom`), session binding, persist-on-complete, and Agent retirement. Process signals are handled by the React hook plus `src/tui/shell/shutdown.ts`.
- `useInteractiveSession` adapts that authority into React: construct/switch/resume Agents, MCP ask/yolo, persist/rename/clear, SIGINT/SIGTERM.
- `useAgentTurn` projects Agent events into the transcript and run stage.
- `useModelPicker` owns model discovery and selection presentation.
- `App.tsx` retains terminal geometry, top-level input routing, modal composition, and rendering.
- Built-in slash commands combine four feature bundles (`conversation`, `runtime`, `workspace`, `sessions`) plus `/help`, `/queue` (inline in `registry.ts`), `/jobs` (`src/tui/commands/jobs.ts`), and `/transcript` (`src/tui/commands/transcript.ts`), registered in a **fixed order** in `src/tui/commands/registry.ts`. Discovered skill winners extend completion and the palette, but built-ins keep precedence.

`main.tsx` dispatches `jobs` to its own Commander program, which imports the worker and Agent even for help and version requests. For other commands, `src/cli/args.ts` parses the arguments before loading the selected implementation. Help and version requests on that path exit before loading Agent or Ink. Root help lists `exec`, `acp`, `models`, `calibrate`, and `skills` (plus an after-help line pointing to `coral jobs --help`); `coral help <command>` works.

This layer exists so Ink/React can be swapped or tested without rewriting the Agent, and so only one turn, command, or transition runs at a time.

### 4. MCP client

Each **primary** Agent owns one `McpToolScope`. Interactive sessions pass MCP mode `ask` or `yolo` (never `off`). Subagents, the Agent constructor default, and `coral exec` without `--mcp` use `off`.

The scope is the only production site that dynamically imports `McpManager`. The manager owns policy preflight, launch trust, discovery/admission budgets, **serialized** tool calls, status, rollback, and subprocess lifetime. Helpers stay behind that lazy entry:

- `src/mcp/launch.ts` — executable, env, diagnostics (no shell)
- `src/mcp/tool-adapter.ts` — strict schemas → Coral `Tool`s
- `src/mcp/output.ts` — sanitize, redact, bound results
- `src/mcp/trust.ts` — fingerprints on disk

This layer exists so MCP SDK cost is not paid when MCP is off, and so yolo cannot invent trust or extra tools.

### Session persistence (beside the four layers)

Not a fifth runtime layer, but a separate disk contract:

| Module                 | Job                                                               |
| ---------------------- | ----------------------------------------------------------------- |
| `src/session/types.ts` | Hydrated public values (`SessionData`, `SessionMeta`)             |
| `src/session/codec.ts` | Untrusted-bytes validation and serialization                      |
| `src/session/store.ts` | Paths, discovery, atomic whole-file writes, multiwriter semantics |

### Agent Skills (composition-root capability)

The TUI, exec, ACP and durable task workers discover an immutable `SkillIndex`
from personal and project roots and load bounded personal instructions for
the primary `Agent`.
Prompt assembly selects `AGENTS_HOME/AGENTS.md` for hosted models and prefers
`AGENTS_HOME/AGENTS.local.md` for Ollama. The built-in `skill` tool uses the
same index regardless of which file supplies the instructions. Loading a
skill never runs its scripts.

ASCII case-folded identity and precedence are owned by `src/skills/`. Personal
packages win, then `.coral`, then `.agents`; collision diagnostics retain every
rejected record. Project roots and packages are realpath-confined to the
checkout and corresponding project skill root. See [Skills](skills.md).

Codec owns “is this JSON a session?”. Store owns “where does it live and how is it replaced?”.

### Durable task processes (beside the four layers)

`coral jobs` and the `/jobs` panel are clients. Approved tasks run in separate local processes that outlive them:

| Process / module                      | Owns                                                                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Client (`src/jobs/client.ts`)         | Demand-starting the supervisor; sending authenticated control requests with the requesting environment                     |
| Supervisor (`src/jobs/supervisor.ts`) | One per `CORAL_HOME`: SQLite lock in `jobs/control/`, control socket, FIFO queue, queue/settle transitions, crash recovery |
| Worker (`src/jobs/worker.ts`)         | One active task: worktree, setup, Agent turns, checks, repairs, checkpoints, heartbeats                                    |
| `src/jobs/store.ts`                   | Task records, bounded events, checkpoints, command output files under `CORAL_HOME/jobs/<id>/`                              |
| `src/jobs/process.ts`, `git.ts`       | Process-group ownership journals and joined termination; worktree creation and identity checks                             |

The supervisor writes queue and settle transitions; a running worker writes its own record. A worker receives its start signal only after its process group is journaled, each task command is journaled before it runs, and cancellation waits for those groups to exit. When a worker's ownership cannot be proved, the supervisor stops taking work and exits so the next client's supervisor re-runs recovery. Problems confined to one task (an unreadable record, a missing checkout, a failed spawn) park only that task. `src/jobs` is imported only by `src/cli` and `src/tui`, and uses the Agent's public interface. See [Durable coding tasks](jobs.md).

---

## End-to-end turn

What happens when you type a prompt and press Enter.

```mermaid
sequenceDiagram
  participant User
  participant App as TUI / runtime
  participant Agent as Agent façade
  participant State as ConversationState
  participant Planner as RequestPlanner
  participant Ollama
  participant Round as ToolRoundExecutor
  participant Store as Session store

  User->>App: prompt, optional @paths
  App->>Agent: acceptTurn + runAcceptedTurn
  Agent->>State: acceptUserMessage (anchor)
  Agent->>Agent: pin context window
  Agent->>Agent: initialize MCP for this mode
  Agent->>Planner: fit system prompt to budget
  Agent->>Agent: capture @ attachments
  loop until model finishes, errors, or abort
    Agent->>Planner: planModelRequest (history, git, tools)
    Planner-->>Agent: messages + budget or needs compaction
    Agent->>Ollama: chatStream
    Ollama-->>App: tokens / thinking
    alt model emitted tool_calls
      Agent->>Round: prepare (catalog snapshot)
      Round->>User: approval prompt if require_approval
      Round-->>Agent: staged results + diffs / undo changes
      Agent->>State: commit assistant + tool messages
    else empty / invalid tool-shaped text
      Agent->>Ollama: stall nudge or repair reprompt
    else final assistant text
      opt verifyEdits and edits exist
        Agent->>Agent: read-only self-check subagent
      end
      Agent->>State: finalizeActiveTurn (undo record)
    end
  end
  App->>Store: persist session snapshot
```

### 1. Input

- Plain text starts a turn.
- Built-in lines starting with `/` stay local. A resolved skill slash name starts a turn whose stored/display text is the typed command while its model content instructs the Agent to load that winner.
- `@path` or `@"quoted path"` mentions are parsed on submit. The runtime passes `attachmentPaths` into `acceptTurn`. Coral reads those files only after the context window and tool budget are known, then fits them in mention order against the same whole-request limit as history, tools, Git context, and the reserved response.

### 2. Admission

`acceptTurn` refuses a second in-flight turn (`Agent already has an accepted turn`). `ConversationState.acceptUserMessage` records the user message and an opaque **anchor**. `runAcceptedTurn` joins cancelable enrichment to that receipt.

### 3. Before the first model call

In order:

1. **Pin `num_ctx`** for this Agent/model (`fetchContextWindow`). The value stays until `/model`. See [Context](context.md).
2. **Bootstrap MCP** for the current mode (`initializeMcp`). Ask may prompt launch trust. Yolo never prompts; untrusted servers stay `needs_trust`. Interactive MCP tools appear on this turn, not at process start.
3. **Fit the system prompt** so identity, tools, and project files fit the budget.
4. **Capture attachments** (skip missing, binary, oversized, outside workspace, or over budget).

### 4. Each iteration

- The **Git context** was gathered once before the first iteration and stored with the user message when it differs from the newest stored snapshot; every iteration resends it unchanged. If the cwd is not a git work tree, it is omitted.
- **Compact if needed** (prune old tool results, then summarize; fail-twice trim; plus a message-count guard). See [Context](context.md).
- `RequestPlanner.planModelRequest` builds the exact messages/tools payload. If it does not fit: compact git → drop git → hard-fit compaction (earlier history, then older rounds of the active turn) → strip project context → fit attachments. Overflow of protected history, fixed cost, or pending tool-round minimum results becomes a `RequestBudgetError` (`fixed_cost_overflow`, `history_overflow`, or `tool_round_overflow`) surfaced as `onError`.
- `chatStream` to Ollama. `thinking` chunks → `onThinking`. `content` → `onToken`. `tool_calls` are collected across chunks and ordered by function index.

### 5. Tool settlement

If the model emitted tool calls:

- `ToolRoundExecutor.prepare` snapshots the catalog, retries names after lowercasing and stripping non-alphanumerics (`Read_File` / `READFILE` → `read_file`; no edit-distance match), and may omit arguments larger than **2,048 tokens** from **stored** history (the live call still sees full args).
- `execute` runs the round. Parallel only when the tool is `parallelSafe` **and** the resolved policy is `always_allow`. Workspace-escaping paths promote `always_allow` to `require_approval`. MCP calls are serial at the manager.
- Results are **staged** before UI callbacks so a throwing `onToolResult` cannot drop a mutation that already happened.
- Agent then `pushMessages` assistant + tool results after a budget check.

The loop continues.

### 6. Completion, interrupt, persistence

- A tool-free assistant message ends the turn (after optional edit verification).
- Interrupt (`Ctrl+C` / `Esc` during a run) aborts. Streamed assistant text is kept. If only reasoning streamed, Coral stores an assistant message with content `(interrupted)` and that thinking. If **neither** content nor thinking arrived, history is unchanged. The TUI still appends `Generation interrupted`.
- Empty or stalled model turn: up to **2** stall nudges — _Your last turn was empty. Call a tool to make progress, or give your final answer as plain text._ (or tool-free wording when no tools are active). On hosted models, empty means no content **and** no thinking; on local (Ollama) models, blank visible content triggers a stall nudge even when thinking is present. When tools are active on a local model, a reply ending by announcing an action without calling a tool also gets **1** unfinished-action nudge (counted under `stallNudges`).
- Tool-shaped invalid text (local models with active tools): **1** reprompt — _That looked like a tool call, but it wasn't valid…_
- If `RequestPlanner` still cannot fit after compacting and dropping Git context, it returns `needs_history_compaction` before touching project context. The Agent then runs **hard-fit** compaction, which prunes tool results, summarizes history before the active turn, then older rounds of the active turn (or drops them when no summary can be generated), and retries the plan. A budget that still does not fit is retried once with the lowest prompt scale seen, then becomes `RequestBudgetError`.
- `finalizeActiveTurn` records an undo turn (messages, file changes, todo change), caps at 10, and **clears redo**.
- `InteractiveSessionRuntime.checkpointTurn` saves finished tool rounds while the turn runs, at most once a second and without notices. `completeTurn` saves the session after that turn unless nothing changed (`persistence`: `saved` / `error` / `not_attempted`). The React adapter's `persistCurrent` (slash commands) skips when there are zero non-system messages **and** no bound session id (`status: 'empty'`). `stale` means the Agent is already closing.

Headless `coral exec` runs the same Agent loop once, never creates a Coral session, and rejects every interactive approval. `--ephemeral` is a compatibility marker; exec never persists either way.

---

## Who mutates what

This is the ownership rule that keeps compaction, undo, and MCP from racing.

| Component                     | Mutates                                                                                                                               | Does not mutate                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **Agent**                     | Admission, which collaborator runs, tool catalog rebuild after MCP admit, `numCtx`, think/verify flags, reliability counters, dispose | Direct surgery of the message array (goes through `ConversationState`) |
| **RequestPlanner**            | Nothing durable — plans from a snapshot                                                                                               | `ConversationState`, files, MCP                                        |
| **ToolRoundExecutor**         | Host files/processes via tools; staged round outcomes                                                                                 | History (Agent commits after execute)                                  |
| **ConversationState**         | Messages, frozen prefix, anchors, undo/redo, revision, compaction counters                                                            | Disk, Ollama, MCP processes                                            |
| **CompactionCoordinator**     | History **only** by committing revision-checked plans                                                                                 | Files; must not apply a stale plan                                     |
| **ReplayCoordinator**         | Files + todos + history via `commitReplay`                                                                                            | Compaction prefix (undo is refused after compaction)                   |
| **McpToolScope**              | Mode, manager identity, admitted dynamic tools                                                                                        | Conversation messages                                                  |
| **InteractiveSessionRuntime** | Which Agent is current, session binding, prompts, shutdown                                                                            | Message contents (reads Agent snapshots)                               |
| **Session store**             | Files under `CORAL_HOME/sessions/`                                                                                                    | Live Agent memory except via load/restore                              |

`ConversationState.touch()` bumps a revision on every mutation. Compaction and undo plans carry that revision; a stale plan returns `{ status: 'stale' }` and does not commit. Summarize, hard-fit, `/compact`, and `/clear` **clear undo/redo**, except when only rounds inside the active turn are summarized or dropped. Tool-result **prune** does not (it rewrites tool bodies in place and leaves stacks aligned), and a trim keeps the records of surviving turns. Undo refuses “after compaction or history changes” and “after concurrent history changes”.

---

## The tool-use loop is the core primitive

Extending Coral means extending this loop: more tools, better selection, richer context — not a second chat path.

One round:

1. Model streams text and/or `tool_calls`.
2. Coral validates names and JSON arguments. Name repair is lowercase + strip separators, not fuzzy matching. A call whose arguments are not a JSON object (hosted or Ollama) is answered with a per-call tool error and is never approved or run.
3. Policy: `always_deny` → error to the model; `require_approval` → TUI prompt (or auto-true in yolo); `always_allow` → run, unless a workspace path escapes and is promoted, or a file write hits a protected path.
4. Execute. Capture diffs for the TUI (not sent back to the model). Capture `change` / `todoChange` for undo.
5. Bound the result (**40,000 characters** / 10,000 tokens for Ollama models; **100,000 characters** / 25,000 tokens for hosted models) and, if needed, omit it to fit the next request.
6. Append assistant + tool messages. Repeat.

If the model returns an empty turn, Coral injects a stall nudge (up to 2). If the text looks like a tool call but is not valid JSON, Coral reprompts once. Repeated identical calls or errors (3 in a window of 12) trip a **doom loop**: the TUI asks to continue (`y`) or stop (`n`); `coral exec` stops.

Tool names and schemas reach the model only through the native `tools` payload; the system prompt does not repeat them, and it tells the model to treat the provided tools as **exhaustive**. Project files (`.coral.md`, `AGENTS.md`, …) cannot grant a tool that is not in the catalog.

---

## Tool system

### Interface

A tool (`src/tools/tool.ts`) has `name`, `description`, JSON Schema `parameters`, and `execute` returning `{ output, error?, diff?, change?, todoChange?, repaired? }`.

- `diff` is TUI-only; the model never sees it.
- `change` / `todoChange` feed `/undo`.
- Optional `subagentSafe` / `parallelSafe` are **authority only on trusted built-ins**. Dynamic MCP tools cannot set them in a way the catalog honors.

### Registry vs catalog

- `src/tools/registry.ts` `allTools` is the executable list (order preserved). Startup asserts exact name coverage against `builtInToolRegistrations`.
- `src/tools/catalog.ts` holds **host-owned** default policy and workspace-path rules. Each Agent builds an immutable `ToolCatalog` (trusted tools + optional dynamic MCP tools) that derives lookup, Ollama schemas, token cost, and capability flags.

Adding a built-in means both files. MCP tools are never added to `allTools`.

### Built-in names

`read_file`, `write_file`, `edit_file`, `grep`, `glob`, `list_files`, `search_code`, `skill`, `code_intel`, `bash`, `git_status`, `git_diff`, `git_log`, `git_add`, `git_commit`, `git_switch`, `git_push`, `task`, `todo_write`.

Default policies and path rules: [Tools](tools.md) and [Permissions](permissions.md).

### Built-in vs MCP

|                                 | Built-in                  | MCP                                       |
| ------------------------------- | ------------------------- | ----------------------------------------- |
| Source                          | Static registry           | Discovered after launch                   |
| Name                            | Exact built-in            | `mcp__<alias>__<tool>`                    |
| Default policy                  | Per-tool in catalog       | `require_approval` (unknown-name default) |
| `subagentSafe` / `parallelSafe` | If the tool sets them     | Always false in the catalog               |
| Workspace path rule             | Some tools                | Never                                     |
| Yolo                            | Same as other gated tools | Only `yoloTools` + current trust          |
| Subagents                       | Nine read-only tools      | Never (`mcpMode: 'off'`)                  |

MCP tools cannot claim a built-in name (after normalization). They cannot self-grant workspace-path handling, parallel execution, or subagent eligibility.

### Todos

`AgentTodoState` is per primary Agent, injected into `todo_write`, snapshotted into the session, rendered in the TUI, and undone with the turn. There is no process-global todo store. Subagents get a fresh unused list and cannot call `todo_write`.

### `task` subagents

`task` runs a **read-only child Agent** with a 24-iteration cap, the parent's inference and LSP clients, inherited `num_ctx`, `mcpMode: 'off'`, `verifyEdits: false`, a bare system prompt (no project instruction file, skills catalog, or `AGENTS_HOME` instructions, so each delegation's cold prefill stays small), and tools limited to `read_file`, `grep`, `glob`, `list_files`, `search_code`, `code_intel`, `git_status`, `git_diff`, `git_log`. Unexpected `require_approval` calls are denied (no prompt). `task` itself is not subagent-safe (no recursion). The optional `description` argument is display-only; only `prompt` is forwarded.

---

## MCP lifetime (architecture view)

Modes (`src/mcp/types.ts`): `'off' | 'ask' | 'yolo'`.

- **ask** — admit `enabledTools` (minus `always_deny`). First/changed launch identity can prompt. If any configured server is still `needs_trust` after initialize, Coral admits **no** MCP tools (fail closed).
- **yolo** — admit the intersection of `enabledTools` and `yoloTools`, and only if the current fingerprint is already trusted. Launch approval callback is not used; missing trust stays `needs_trust`. TUI `onMcpLaunchApproval` returns false in yolo.
- **off** — no manager load. `/mcp` reports `MCP is disabled for this Agent` for those servers.

Switching ask ↔ yolo **synchronously** drops the old dynamic catalog and prompt capabilities, retires processes, and builds a fresh mode-specific manager on the **next chat turn**.

Config is **user-only** (`~/.coral.json`). Project `.coral.json` cannot define servers, add enabled tools, or grant yolo eligibility. Details: [MCP](mcp.md).

---

## LSP / `code_intel`

Each interactive Agent constructs one `TypeScriptCodeIntel` (`src/lsp/client.ts`) unless a test injects a service. The bundled `typescript-language-server` starts on **first query**, not at construction.

- Operations: `definition`, `references`, `hover`, `diagnostics`.
- Files: `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`.
- Read-only: `workspace/applyEdit` is rejected (`Coral code intelligence is read-only`).
- Subagents **borrow** the same client (`ownsCodeIntel === false`) so dispose of a child does not kill the server.
- Primary `dispose()` stops the server when the Agent owns it. It also stops after 5 idle minutes, and the next query starts it again.

No other languages, no rename/refactor, no workspace-wide diagnostic sweep.

Each query serializes a disk refresh of previously opened documents plus its requested file before asking the same connection for semantic results. Retained documents are read in parallel, then synchronized in order. Changed documents receive `didChange`, or `didClose` and `didOpen` when the old text is uncertain or contains U+2028 or U+2029; missing or unreadable retained documents receive `didClose` and fall back to the server's own disk reads, while only an unreadable requested file fails the query. Cancellation prevents queued work from starting. Disposal aborts and joins active work before releasing the owned server.

Timeouts: 30s startup, 15s requests, 5s diagnostics (15s for the first answer after a start and for a project reload), 2s shutdown, 500ms process-exit wait. Two timeouts in a row retire the server, and the next query starts a new one. The restart budget allows **2** start attempts; intentional cancellation during startup refunds that attempt. Cancellation during a document notification keeps the server and marks that overlay uncertain, so the next query closes and reopens it with its full text. Genuine startup/connection failures remain charged and retire the server. Diagnostics synchronize the document and request complete syntax, semantic, and suggestion results through the bundled server's `typescript.tsserverRequest` command, sharing one deadline. If an import is reported missing, Coral reloads the projects once and asks again. Partial push notifications cannot settle the result. A timeout reports an error; the project typecheck remains a manual fallback.

---

## TUI stack vs CLI

```mermaid
flowchart TB
  argv["process.argv"]
  argv -->|argv2 jobs| jobs["src/cli/jobs.ts"]
  argv -->|acp| acp["src/cli/acp.ts"]
  argv -->|models| models["src/cli/models.ts"]
  argv -->|calibrate| calibrate["src/cli/calibrate.ts"]
  argv -->|skills| skills["src/cli/skills.ts"]
  argv -->|exec| exec["src/cli/exec.ts"]
  argv -->|else| interactive["src/cli/interactive.tsx"]
  interactive --> launch["launchCliApp"]
  launch --> app["App.tsx"]
  app --> session["useInteractiveSession"]
  app --> turn["useAgentTurn"]
  app --> picker["useModelPicker"]
  session --> runtime["InteractiveSessionRuntime"]
  runtime --> agent["Agent"]
  exec --> agent
  app --> registry["commands/registry.ts"]
  registry --> conv["conversation"]
  registry --> rt["runtime"]
  registry --> ws["workspace"]
  registry --> sess["sessions"]
```

**App retains:** columns/rows, palette open, prompt text, thinking **visibility**, theme generation, command-running flag, transcript scroll, header (workspace, model, permission mode), welcome vs transcript, status row, todo panel (max 8 rows), approval box, stats and key hints.

**Runtime retains:** the live Agent, generation numbers so stale events are ignored, session id/meta. Turn completion persistence is `'saved' | 'error' | 'not_attempted'`. Slash-command `SessionSaveResult` is `'saved' | 'empty' | 'error' | 'stale'`. SIGINT/SIGTERM are owned by the React hook plus `src/tui/shell/shutdown.ts`, not by the runtime class itself.

Slash-command **order** is mixed across the four bundles plus `/help`, `/queue`, `/jobs`, and `/transcript`, and is fixed in `src/tui/commands/registry.ts`. `/help`, `/` completion, and the palette all use that order. Palette titles are canonical names (`/permissions`, not `/perm`).

**Headless** constructs an Agent with a profile tool list, always-reject approvals, `verifyEdits: false`, the [CLI thinking selection](cli.md#ollama-thinking), and `mcpMode: 'ask'` only if `--mcp` (except `none`, which always keeps MCP off; approvals and launch prompts are still rejected). It never calls the session store.

| Profile               | Tools (configured `always_deny` still wins)                                                                                                                                                                                      |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`                | None (`[]`); starts no MCP servers even with `--mcp`                                                                                                                                                                             |
| `read-only` (default) | The ten `subagentSafe` tools (`subagentTools`): `read_file`, `grep`, `glob`, `list_files`, `search_code`, `skill` (omitted if no skills are discovered), `code_intel` (TS/JS projects only), `git_status`, `git_diff`, `git_log` |
| `workspace-write`     | Those plus `write_file`, `edit_file`, `bash`                                                                                                                                                                                     |

**In none of the profiles:** `git_add`, `git_commit`, `git_switch`, `git_push`, `task`, `todo_write`. Unexpected tools and every approval prompt are rejected. `--ephemeral` does nothing.

---

## Session persistence

```mermaid
flowchart LR
  snap["Agent snapshot: messages, sessionCost, todos, undo/redo, model, cwd, compaction hints"]
  types["types.ts hydrated values"]
  codec["codec.ts validate / serialize"]
  store["store.ts atomic write + discover"]
  disk["CORAL_HOME/sessions/&lt;8-hex&gt;.json"]

  snap --> types --> codec --> store --> disk
  disk --> store
  store --> codec
  codec --> types
```

**ID:** 8 lowercase hex characters (`randomBytes(4)`). Filename must match `meta.id`. Discovery scans `*.json`; a legacy `sessions/index.json` is not read or written.

**Persisted:** `meta` (id, model, cwd, timestamps, title, non-system `messageCount`, optional compaction fields), messages (roles, content, optional display/thinking/tool fields/attachment report), `sessionCost` (hosted spend snapshot), todos, undo, redo.

**Not persisted:** think flag, ask/yolo, `/verify` toggle, pinned `num_ctx`, Ollama token totals, reliability counters (those flush to telemetry files when an **interactive** Agent that produced a turn is closed), MCP processes, theme (prefs file), prompt history (separate JSONL).

Restore keeps the **current** system prompt (this model, these tools), not the saved system message. Undo/redo stacks are restored when present. `/clear` unbinds **without** rewriting the file. `/new` saves first; on save `error`/`stale` it **does not** start a new conversation. There is no delete-session command.

Writes are unique same-directory temp files then rename, mode `0o600`, serialized under `CORAL_HOME/sessions/leases.sqlite`. If another process holds an active ACP lease on the session ID, saves and renames for that ID are **refused** (`session_in_use`). Otherwise, if another Coral process saved the same ID since this process loaded or last wrote it (`session_changed`), the TUI leaves the file on disk intact and continues under a new ID rather than merging. Undo JSON in the session file is capped at **8 MiB**; aligned undo may omit redundant `messages` and rehydrate from history; redo always stores messages.

Secrets in edited files can be duplicated in undo snapshots. Treat `CORAL_HOME/sessions/` like the workspace.

---

## Context window

Coral pins one `num_ctx` per Agent+model so Ollama does not reload the runner between turns.

Formula (`src/config/context.ts`):

1. Read native context length from Ollama `showModel`.
2. Estimate weights from `/api/tags` `size` (asked once more when the listing fails; still missing → 0, and the reason says the model size is unknown).
3. Memory cap: `0.75 × total RAM − weights − 6 GiB` for KV on unified memory, or `total VRAM − weights − 4 GiB` when `nvidia-smi` reports a discrete GPU (`src/config/memory-budget.ts`). On a discrete GPU, weights at most 1.1× VRAM and a known KV estimate never get less than a 256 MiB KV budget, so a model that barely fits is never sized below one that overflows. The weight figure there leaves out the `qwen4exp` per-layer table, which stays in system RAM, when at least 3 GiB of VRAM remains. Sliding-window architectures (`gemma`, `gemma2`, `gemma3`, `gemma4`) and unknown KV dims are treated as KV-light and pin **native** after the weight check. Full-attention models divide remaining bytes by estimated KV bytes/token (attention layers × KV heads × (key + value length) × KV element width from user-only `ollama.kvCacheType`: `f16` default at 2 bytes, `q8_0` at 34/32, or `q4_0` at 18/32; counting only every Nth layer when `<arch>.full_attention_interval` is set and summing a per-layer `head_count_kv` array) and round down to 1024.
   A [calibration record](configuration.md#measured-windows) for this model, server, and machine replaces the estimate (`src/config/calibration.ts`). `coral calibrate` writes it: `src/calibration/policy.ts` picks the next window from the trials so far, and `run.ts` loads the model and measures it.
4. Raise the memory cap to `ollama.minNumCtx` from `~/.coral.json` (positive integer, user file only, local models) when it is larger.
5. Apply user ceiling: `CORAL_NUM_CTX` if it parses as an integer `> 0`, else `context.maxNumCtx` (number only; strings ignored) from `~/.coral.json` or project `.coral.json`, the smaller when both set it.
6. Clamp: `min(native, max(8192, min(max(memoryCap, minNumCtx), ceiling)))`. If native is **smaller** than 8192, the pin is native. A tiny `CORAL_NUM_CTX` (for example 512) still floors at 8192 unless native is smaller.
7. Trim to the smallest 1,024-aligned window whose prompt limit reaches the local prompt cap (65,536 at the default 57,344), never below 8,192 or above the step 6 window. The cap is `CORAL_MAX_PROMPT_TOKENS`, else user `context.maxPromptTokens`, else 57,344 or a larger measured window; a project value can only lower it.

`/model` zeros the pin and resolves again. Subagents inherit the parent's `num_ctx` and prompt cap. The pin is not stored in the session file.

The pin is what Ollama allocates for KV. **Request budgeting is a separate, tighter cap** (`src/agent/request/budget.ts`):

- Response reserve: about **1/8** of the window, capped at **16,384** tokens; with thinking on, at least `min(4,096, 25% of the window)`. Local replies may borrow unused window up to **8,192** tokens (`num_predict`).
- Prompt limit: `window − responseReserve`, then capped at the local prompt cap (`context.maxPromptTokens`, default **57,344**), then divided by the observed prompt scale for local models. A 128k native pin does not mean Coral sends a 128k prompt.
- Summary calls use a smaller response reserve (cap **8,192**).
- Attachments may use up to half of the remaining flexible budget, capped at **25,000 tokens (100,000 characters)** rendered (1 MiB text per file, 64 files). Aggregate capture is bounded to `min(1 MiB + 4 × rendered char allowance, 4 MiB)` — at most **1,448,576 bytes (~1.38 MiB)** inside `Agent`.

Degrade order when the request does not fit: compact Git → drop Git (one line says the repository changed if an older snapshot is still in history) → hard-fit history compaction if allowed → strip project files from the system prompt → fit attachments. Overflow of protected history, fixed cost, or a pending tool round becomes `RequestBudgetError`:

| `code`                | Advice in the message                                                                                                              |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `fixed_cost_overflow` | shorten the turn, disable optional MCP tools, or raise the context limit                                                           |
| `history_overflow`    | start a new session, compact earlier, or raise the context limit                                                                   |
| `tool_round_overflow` | the pending tool calls and minimum results cannot fit. No tools ran in this round. Shorten the request or raise the context limit. |

If `showModel` fails, the turn fails with that error, history is kept, and the next turn looks again. Coral falls back to **8192** only when the lookup works but reports no length, or when the server has no `/api/show`. Compaction uses **32,768** as a conservative window when the live pin is still unknown.

See [Context](context.md) for prune/summarize/`/compact`/`/undo` thresholds.

---

## CompactionCoordinator modes

`src/agent/state/conversation.ts` exposes four `prepareSummary` modes (`automatic`, `manual`, `hard-fit`, `in-turn`). `CompactionCoordinator` (`src/agent/loop/compactor.ts`) is the only caller that commits them, and only if the state's revision still matches.

```mermaid
flowchart TD
  need["Need more room"]
  need --> prune["automatic prune: old tool bodies & reasoning"]
  prune --> summarize["automatic summarize at 90% of prompt limit"]
  summarize -->|2 failures| pause["pause until the turn ends or +5% history"]
  round["Tool round needs room"] --> early["early: prune, older turns, older rounds"]
  need --> hard["hard-fit: summarize between system and active turn"]
  user["/compact"] --> manual["manual: system-only frozen prefix"]
  count["message count > 100, or 300 in a roomy window"] --> trimGuard["trim once to 70, cut at a turn start"]
```

| Mode                    | When                                                                                                                        | What it keeps / replaces                                                                                                                                                                 | Clears undo?                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| **automatic prune**     | ≥ 10 messages, estimated tokens > **75%** of the scaled **request prompt limit**, and at least **5%** of that limit to free | Batch-prunes toward **50%** of the prompt limit: newest **6** down to **2** tool results, newest **1** reasoning block, and stale `gitContext` snapshots (see protections below)         | **No**                                            |
| **automatic summarize** | ≥ 20 messages and estimated tokens > **90%** of the scaled **request prompt limit**                                         | Newest **10** messages verbatim, plus at most **4** frozen `[Conversation handoff` summaries (skipped if the summary would not shorten history)                                          | **Yes**                                           |
| **early**               | A tool round has less free room than its results want (`makeResultRoom`)                                                    | Nothing is dropped. Prunes, then summarizes older turns (`automatic`) and/or older rounds of the active turn (`in-turn`)                                                                 | **Yes** for older turns                           |
| **hard-fit**            | Planner returned `needs_history_compaction` (`compactHistoryForHardFit`)                                                    | Prunes, summarizes history before the active turn (`hard-fit`), then summarizes or drops older rounds of the active turn (`in-turn`), redoing frozen summaries last if still over budget | **Yes**, except for rounds inside the active turn |
| **manual** (`/compact`) | User command                                                                                                                | Frozen prefix is **system only**, then the new handoff. TUI refuses when **non-system** messages < 4; `forceCompact` / `prepareSummary('manual')` refuse when **total** messages < 4     | **Yes**                                           |

**Pruning protections and savings rules** (`pruneToolResultsToTarget` in `src/agent/state/compaction.ts`, committed via `ConversationState.commitPrune`):

- **Protected items:** starts by protecting the newest **6** tool results and steps down to as few as **2** (`PRUNE_MIN_PROTECT_COUNT`) to reach the 50% target, always keeping unseen newest-round tool results, the newest `skill` result, and active-turn `skill` results. Keeps the **newest 1** assistant reasoning block (`PRUNE_PROTECT_THINKING_COUNT = 1`).
- **Tool results:** older results become `[tool result pruned — toolName: preview, ~N tokens]` only when the marker strictly shrinks the message's estimated token count.
- **Assistant reasoning and `providerState`:** strips older `thinking` and `providerState.items`; when `providerState.phases` is present, keeps `phases` with `items: []` (otherwise deletes `providerState`); if no content or tool calls remain, replaces content with `[reasoning pruned]`. Plain reasoning is pruned only when it strictly shrinks the estimate, while opaque `providerState` is cleared whenever it does not grow the estimate.
- **Git context:** clears stale stored `gitContext` snapshots outside the frozen prefix (keeping only the newest) in the same rewrite.

A separate **message-count guard** (`CompactionCoordinator.enforceHistoryLimit`) runs every model-request iteration after `compactIfNeeded`: if stored messages exceed 100, or 300 while the request uses at most half of the prompt limit, Coral trims once to at most **70** at the oldest turn start that fits (long turns can leave fewer) while keeping the active turn whole, even when it alone exceeds 70, so the request prefix changes only at that crossing. Undo records of surviving turns are rebased, not cleared. Compaction and trim boundaries move backward to the owning assistant when a cutoff would split its tool results; an indivisible group can therefore exceed the target. Summary preparation returns a no-op when no complete group can be summarized. The count guard is independent of whether prune/summarize ran.

`onCompactionStart` fires only before a **summarization** model call, not before prune. TUI notices include `Undo history cleared` whenever the change cleared it: a summary or a drop of history before the active turn. Prune, message-limit, and in-turn notices do not.

---

## Constructor seams (not a provider matrix)

`AgentOptions` includes five narrow injections. None of them is a plugin host or a second inference provider.

| Option                   | Type                                                  | Why it exists                                                                                                                     |
| ------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `inferenceClient`        | `AgentInferenceClient`                                | Tests and causal doubles. Production: `RoutingInferenceClient` via `createInferenceClient(baseUrl)`.                              |
| `readOnlySubagentRunner` | `SubagentRunner`                                      | Share one runner between `task` and post-edit verification.                                                                       |
| `mcpManagerFactory`      | `(mode: 'ask' \| 'yolo') => Promise<AgentMcpManager>` | Lazy SDK load + manager test doubles.                                                                                             |
| `turnContext`            | `TurnContextDependencies`                             | Git and attachment I/O. Tests replace it; the self-check and the read-only phases of a task use it to leave out the Git snapshot. |
| `skills`                 | `SkillIndex`                                          | Composition roots discover and inject skills; Agent never scans the home directory.                                               |

Other options you can observe: `think` (boolean or `low`, `medium`, `high`, `xhigh`), `tools`, `maxIterations`, `numCtx`, `verifyEdits`, `permissions`, `codeIntel`, `mcpMode`, `mcpConfig`, `todoState`.

`dispose()` aborts Agent-local work, disposes MCP, and stops LSP if owned. It does **not** evict models from the Ollama host.

---

## Directory map (`src/`)

Useful granularity for navigating behavior, not every file.

| Path                            | Role                                                                                                                                                                                                            |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/cli/`                      | `main.tsx` dispatch; `args.ts` shared Commander flags; `interactive.tsx` startup; `exec.ts` headless turn; `acp.ts`, `models.ts`, `calibrate.ts`, `jobs.ts`, `skills.ts` subcommands; `app-launch.ts` Ink mount |
| `src/cwd.ts`                    | Process workspace directory for tools                                                                                                                                                                           |
| `src/runtime/`                  | Framework-neutral `InteractiveSessionRuntime` shared by TUI and ACP                                                                                                                                             |
| `src/acp/`                      | ACP connection controller, event projection, session insights, model/effort/runtime-mode config                                                                                                                 |
| `src/tui/App.tsx`               | Terminal chrome, input routing, modals                                                                                                                                                                          |
| `src/tui/session/`              | React session hook, runtime re-export, Agent bind/persist, `@` file catalog                                                                                                                                     |
| `src/tui/commands/`             | Slash commands (conversation, runtime, workspace, sessions, jobs, transcript; `/help` and `/queue` in `registry.ts`)                                                                                            |
| `src/tui/run/`                  | Turn projection, approval box, status line                                                                                                                                                                      |
| `src/tui/prompt/`               | Input, `@`/`/` completion, Emacs-style edit, history JSONL                                                                                                                                                      |
| `src/tui/model/`                | Picker; pins the startup model from `src/config/startup-model.ts`                                                                                                                                               |
| `src/tui/input/`                | Keybindings, keypress                                                                                                                                                                                           |
| `src/tui/shell/`                | Shutdown coordinator, copy, welcome, screen frame, metrics                                                                                                                                                      |
| `src/tui/transcript/`           | Transcript, todo panel, markdown, sanitize                                                                                                                                                                      |
| `src/tui/palette/`              | Command palette                                                                                                                                                                                                 |
| `src/tui/jobs/`                 | `/jobs` task panel and its presentation                                                                                                                                                                         |
| `src/agent/agent.ts`            | Façade                                                                                                                                                                                                          |
| `src/agent/contracts.ts`        | Public events and options                                                                                                                                                                                       |
| `src/agent/inference-client.ts` | Transport seam                                                                                                                                                                                                  |
| `src/agent/mcp-scope.ts`        | Per-Agent MCP lifetime                                                                                                                                                                                          |
| `src/agent/loop/`               | Planner, tool rounds, compaction coordinator, doom loop, repair, verify                                                                                                                                         |
| `src/agent/state/`              | Conversation, compaction shaping, todos                                                                                                                                                                         |
| `src/agent/effects/`            | Undo/redo coordination and file replay                                                                                                                                                                          |
| `src/agent/request/`            | System prompt, budget, attachments, git/project context, projection                                                                                                                                             |
| `src/ollama/`                   | Host canonicalize, REST client, API errors, running-model metadata                                                                                                                                              |
| `src/providers/`                | `RoutingInferenceClient`, model refs, hosted pricing/config, lazy Anthropic/OpenAI/Google adapters                                                                                                              |
| `src/inventory/`                | `coral models` inventory and per-model sizing/capability details                                                                                                                                                |
| `src/tools/`                    | Built-ins, catalog, registry, path policy                                                                                                                                                                       |
| `src/mcp/`                      | Manager, launch, trust, adapter, output, stdio bounds                                                                                                                                                           |
| `src/lsp/`                      | Bundled TypeScript language-server client                                                                                                                                                                       |
| `src/retrieval/`                | Semantic index, embeddings, SQLite spaces                                                                                                                                                                       |
| `src/session/`                  | Types, codec, store, resume, undo persist shaping                                                                                                                                                               |
| `src/jobs/`                     | Durable task client, supervisor, worker, store, Git worktrees, process ownership                                                                                                                                |
| `src/skills/`                   | Discovery, realpath confinement, case-folded precedence, immutable catalog                                                                                                                                      |
| `src/config/`                   | User/project JSON, permissions, MCP parse, context, verify, prefs                                                                                                                                               |
| `src/calibration/`              | `coral calibrate`: window policy, question workload, memory readings, trials                                                                                                                                    |
| `src/telemetry/`                | Local reliability deltas                                                                                                                                                                                        |
| `src/shared/`                   | Workspace paths, project files/tree, ignored names                                                                                                                                                              |
| `src/types/`                    | Inference, todos, undo, attachments                                                                                                                                                                             |
| `src/utils/`                    | `CORAL_HOME`, JSON IO, limits, git helpers                                                                                                                                                                      |

---

## Reliability behavior you can see

These are Agent-loop features, not separate products:

- **Name repair:** lowercase and strip non-alphanumerics so `Read_File` matches `read_file`. Unknown after that stays unknown.
- **Cut replies** from local models: text cut off by the output limit is continued up to 2 times per turn and stored as one message. The held text and any continue instruction are request-only (`src/agent/loop/cut-reply.ts`).
- **Stall nudges** (max 2; hosted empty means no content **and** no thinking, while local Ollama models also nudge on reasoning-only replies with blank visible content, plus **1** unfinished-action nudge when tools are active) and **tool-call reprompts** (max 1, local models with active tools) when the model emits empty or tool-shaped junk.
- **Doom loop** pause (interactive) or stop (exec): 3 identical calls **or** identical errors in a window of 12.
- **`/verify`** — off by default; project `.coral.json` `verify.enabled: true` can turn it on for new Agents. After an edit-producing completion, a read-only subagent must answer `VERDICT: PASS` or `VERDICT: FAIL`. FAIL gets one model retry (`onVerification` is warn-only). Headless ignores this (`verifyEdits: false`).
- **`/status`** shows estimated tokens, Ollama prompt/decode counts and speeds, compaction count, frozen-prefix coverage, and a Repairs line once **any** reliability counter is nonzero. On that line, `tool-call`, `nudge`, and `invalid-args` always appear (zeros included); `nameRepairs` is folded into `tool-call`; the last five labels appear only when nonzero.
- **`/telemetry`** shows **lifetime** per-model counters from `CORAL_HOME/telemetry.d/` (written when an interactive Agent that produced a turn is closed). Not a network service.

`onAttachments` fires only after the user message is committed with a materialization. `onUsage` reports backend token counts (including cached tokens and hosted request cost when priced), nanosecond durations, and client-observed timings.

---

## Errors you can grep

These names and strings are what a stuck session actually prints. They are not an SDK.

| Surface                                                                                                                | Where it comes from                              |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `RequestBudgetError` (`fixed_cost_overflow` / `history_overflow` / `tool_round_overflow`)                              | `src/agent/request/budget.ts` — `onError`        |
| `OllamaApiError: {status} {body}`                                                                                      | `src/ollama/errors.ts`                           |
| `OllamaModelIdentityError` (`missing` \| `ambiguous` \| `invalid_digest` \| `invalid_response`)                        | embedding-space digest checks                    |
| `Agent already has an accepted turn`                                                                                   | second `acceptTurn` while one is live            |
| `Request planning requires a system message`                                                                           | `RequestPlanner` if history[0] is not system     |
| `Cannot start Coral: …`                                                                                                | invalid `--host` at interactive startup          |
| `Nothing to undo` / `Cannot undo after compaction or history changes` / `Cannot undo after concurrent history changes` | `ReplayCoordinator`                              |
| `Conversation too short to compact`                                                                                    | TUI `/compact` when non-system messages < 4      |
| `Generation interrupted`                                                                                               | TUI after abort (history may still be unchanged) |

---

## Explicit non-goals

- A general provider matrix or OpenAI-compatible “just add another client” shim beyond the three hosted APIs.
- Remote telemetry, crash reporting, or usage analytics.
- Sandboxing `bash` or MCP (no seccomp, no containers-by-default).
- Remote MCP transports, OAuth, MCP resources/prompts/sampling/elicitation as first-class, hot reload of MCP config, MCP inside subagents, parallel MCP calls.
- Language servers beyond the bundled TypeScript/JavaScript client; code actions; rename; workspace-wide diagnostics.
- Live-reload of `.coral.json` on an existing Agent (permissions/verify at Agent create; MCP config at interactive app start; context at model session start; retrieval when an indexer is built).
- Session merge, session delete UI, or sync across machines.
- A supported library API (`package.json` `"exports": {}`).
- Documenting `reference/` or git-excluded `dev-docs/` as user features.

---

## Related pages

- Run it: [Getting started](getting-started.md)
- Flags: [CLI](cli.md)
- Keys and slash commands: [TUI](tui.md)
- Files and env: [Configuration](configuration.md)
- Ask / yolo / path gates: [Permissions](permissions.md)
- Tool catalog: [Tools](tools.md)
- Servers and trust: [MCP](mcp.md)
- Disk conversations: [Sessions](sessions.md)
- Windows, `/compact`, `/undo`: [Context](context.md)
- Failures: [Troubleshooting](troubleshooting.md)
