# Configuration

Coral reads JSON from two files, environment variables, and CLI flags. Mutable state lives under `CORAL_HOME` (default `~/.coral`). **User config is not relocated** when you set `CORAL_HOME`.

---

## Files

| File                      | What is read                                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `~/.coral.json`           | `permissions`, `tools`, `context`, `providers`, `ollama`, `skills`, `mcp` only. Always in your home folder; `HOME` must be an absolute path |
| `<workspace>/.coral.json` | `permissions`, `tools`, `retrieval`, `context`, `verify` only                                                                               |
| `CORAL_HOME/prefs.json`   | UI prefs; reads `theme`, `vim`, `notifications`, and `keybindings` (the code writes `theme` and `vim`)                                      |

Unknown top-level keys are ignored. User file ignores `retrieval` / `verify` even if present. Project file ignores `mcp` even if present.

A **missing or empty** `.coral.json` counts as `{}`. One that cannot be read, is not a regular file, is larger than 1 MiB, is not valid JSON, or is not a JSON object stops the TUI, `coral exec`, planning or running a task, and new or resumed ACP sessions with an error that names the file, so its `always_deny` rules are never dropped silently. A project file that links outside the workspace stops them too. **Invalid values** (wrong types, unknown policy values, misspelled built-in tool names) are ignored and reported; valid sibling fields still apply. MCP is stricter about **server entries**: bad servers are excluded and `/mcp` lists issues. If `mcp` exists but `mcp.servers` is not an object: `mcp.servers must be an object`. A damaged `prefs.json` counts as empty when read, but `/theme` and `/vim` then change only the current session and name the file instead of overwriting it.

Numeric `context.maxNumCtx` is still clamped to supported token bounds later. Strings such as `"32768"` are **not** numbers and are ignored.

---

## Precedence

| Concern          | Winner                                                                                                                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool policy      | Built-in defaults ← user `permissions` (may loosen defaults) ← project `permissions` (**tighten only**)                                                                                               |
| Local prompt cap | `CORAL_MAX_PROMPT_TOKENS` (integer `> 0`) **replaces** `context.maxPromptTokens`; project can lower the user value (or the model's default), not raise it                                             |
| Context ceiling  | `CORAL_NUM_CTX` (integer `> 0`) **replaces** `context.maxNumCtx`; project `context.maxNumCtx` can tighten user `context.maxNumCtx` but cannot raise it                                                |
| Context profile  | `CORAL_CONTEXT_PROFILE` (known value) else user `ollama.contextProfile` else `default`; project files are ignored                                                                                     |
| Embedding model  | `CORAL_EMBEDDING_MODEL` (nonempty trimmed) else project `retrieval.embeddingModel` else `nomic-embed-text`                                                                                            |
| Tool profile     | User + project `tools.disabled` union; project `tools.localTask` and `tools.localGitWrite` override user; default `false`                                                                             |
| Verify           | Project `verify.enabled` boolean (Ollama models only); otherwise `false`                                                                                                                              |
| MCP servers      | User `mcp` only                                                                                                                                                                                       |
| Theme            | `--theme` > `prefs.json` > `coral-light` when the terminal reports a light background, else `coral-reef`                                                                                              |
| Ollama host      | `--host` else `http://localhost:11434` (not `OLLAMA_HOST`)                                                                                                                                            |
| Model            | TUI: `--model` else resumed session's model else picker (starts on user `ollama.defaultModel`); ACP: `session/resume` keeps the saved session's model and `--model` sets the new-session default only |
| Think requests   | `--no-think` locks requests off. Ollama defaults to Auto (`think: true`), with temporary [`--thinking` and `/think` overrides](cli.md#ollama-thinking)                                                |
| Permission mode  | `--yolo` else ask                                                                                                                                                                                     |

Project policy rank: `always_allow` < `require_approval` < `always_deny`. A clone can deny `bash`; it cannot silently make a user-gated tool `always_allow`. Unknown tool names (including `mcp__…` you have not set) default to `require_approval`.

---

## When config is pinned

Coral does **not** live-reload JSON on an existing Agent:

| Section                      | When resolved                                                                                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Permissions + tools + verify | Agent construction                                                                                                                                          |
| MCP config snapshot          | Interactive session hook mount (app start)                                                                                                                  |
| Ollama chat keep-alive       | When Coral constructs the routing client                                                                                                                    |
| Local prompt cap             | With the context window                                                                                                                                     |
| Context window               | First need for this Agent/model; `/model` re-resolves                                                                                                       |
| Retrieval / embedding        | Whenever an indexer is constructed (`search_code` or `/index`), and during context sizing (first need and `/model`) to gate `search_code` for Ollama models |

`/new` and `/clear` keep the same Agent. `/model` switches models in place, re-evaluates context limits and checks embedding availability for local models. To pick up changes to `permissions`, `tools` or `verify`, restart Coral or replace the Agent by resuming or forking a session. Restart Coral to apply MCP configuration changes. `/new` keeps the current MCP configuration.

Empty `mcp: {}` (object without a `servers` object) yields issue `mcp.servers must be an object`. Working directory for launches is always your home folder; there is no `launchCwd` JSON field.

---

## User `~/.coral.json`

```json
{
  "permissions": {
    "bash": "require_approval",
    "mcp__github__get_me": "always_allow"
  },
  "mcp": {
    "servers": {
      "github": {
        "command": "docker",
        "args": ["run", "-i", "--rm", "ghcr.io/github/github-mcp-server"],
        "enabledTools": ["get_me"],
        "yoloTools": ["get_me"],
        "passEnv": ["GITHUB_PERSONAL_ACCESS_TOKEN"],
        "startupTimeoutMs": 30000,
        "toolTimeoutMs": 60000
      }
    }
  }
}
```

MCP field contract: [MCP](mcp.md). Permission values: `always_allow` | `require_approval` | `always_deny`.

Hosted model tuning lives only in the user file, so a cloned repository cannot raise spend:

```json
{
  "providers": {
    "anthropic": { "effort": "high", "maxContextTokens": 200000 },
    "openai": { "effort": "medium", "maxContextTokens": 128000 },
    "google": { "effort": "high", "maxContextTokens": 200000 }
  }
}
```

| Key                                 | Type                                                                               | Default if missing/malformed |
| ----------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------- |
| `providers.<name>.effort`           | `low` \| `medium` \| `high` \| `xhigh` \| `max`                                    | `high`                       |
| `providers.<name>.maxContextTokens` | number `>= 1` (floored, raised to at least 8,192), capped by the model's own limit | `200000`                     |

Coral resends history on every turn, so `maxContextTokens` is effectively the per-turn cost ceiling. `--no-think` requests disabled thinking where available and otherwise uses the lowest supported setting up to `low`. Coral omits reasoning controls on known non-reasoning models. If a provider reports a limited set of effort levels, Coral chooses the highest supported level at or below the request and omits effort when none fits.

The same defaults apply to `providers.google.maxContextTokens` and `providers.google.effort`. Gemini 4 Neon, Helium and Hydrogen accept `low` through `xhigh`. Gemini 2.x takes no effort setting. Other Gemini models accept `low` through `high`. Coral caps effort at the model's highest level.

Skills catalog preferences also live only in the user file:

```json
{
  "skills": {
    "localAllowlist": ["code-review", "simplification-review"]
  }
}
```

`skills.localAllowlist` is an optional string array of skill names to show in
Ollama prompts, matched case-insensitively. An empty array hides the catalog;
missing or malformed values allow all discovered names within the prompt budget.
Unknown names are ignored. Hosted catalogs remain unchanged. This preference
does not restrict the `skill` tool, skill listings, or slash commands, and is
ignored in project config. Catalog descriptions are capped at 80 characters for
Ollama and 120 for hosted models. See [Skills](skills.md).

`context` (`context.maxPromptTokens` and `context.maxNumCtx`) is supported in
`~/.coral.json` as well as project `<workspace>/.coral.json`:

```json
{
  "context": {
    "maxNumCtx": 65536,
    "maxPromptTokens": 57344
  }
}
```

Environment variables (`CORAL_NUM_CTX` and `CORAL_MAX_PROMPT_TOKENS`) win over
both files. Project `.coral.json` can tighten either setting but cannot raise
it: `context.maxNumCtx` below the user ceiling, and `context.maxPromptTokens`
below the user cap (or the model's default when the user sets none, which is
57,344 unless a [measured window](#measured-windows) lifts it). A cloned
repo therefore cannot grow the pinned window.

`ollama.kvCacheType` tells Coral which K/V cache type your Ollama server uses:
`"f16"` (the default), `"q8_0"`, or `"q4_0"`. Coral cannot read the server's
environment, so it sizes the pinned window for f16 unless you say otherwise.

```json
{
  "ollama": { "kvCacheType": "q8_0" }
}
```

Set it only after the server itself runs with the matching
`OLLAMA_KV_CACHE_TYPE` (Ollama needs flash attention on for a quantized cache)
and `ollama ps` still shows the model at `100% GPU`. If the server is on f16
while Coral assumes a smaller cache, the pinned window can outgrow memory and
the model spills off the GPU. The setting is user-only and ignored in project
config. It changes nothing for the Gemma family, which pins its native window,
or for hosted models, and the pin is still trimmed to what the local prompt cap
can fill (65,536 tokens at the default `context.maxPromptTokens` of 57,344).
Unknown values mean f16.

`ollama.minNumCtx` asks for a larger window than the memory estimate allows, for
a model whose weights leave no room and that Coral would otherwise give 8,192
tokens. It must be a positive integer (strings and fractions are ignored),
applies to every local model, and is capped by the model's native context. An
explicit `CORAL_NUM_CTX` or `context.maxNumCtx` below it still wins. The window
is still trimmed to what the prompt cap can fill, so values above about 65,536
(the default) have no effect unless `context.maxPromptTokens` is raised, which
you can set in `~/.coral.json` next to it. It is user-only and ignored in
project config, because a window that does not fit in VRAM makes Ollama offload
layers to the CPU. Start a new session after changing it.

```json
{
  "ollama": { "minNumCtx": 32768 }
}
```

### Default model

New sessions start with `ollama.defaultModel` when that tag is installed. This
applies to the model picker, ACP clients, and `coral calibrate` without a model:

```json
{
  "ollama": { "defaultModel": "qwen3.8:27b" }
}
```

Use the full tag from `ollama list`; a name without a tag means its `:latest`
tag. When it is unset, Coral prefers
`orcarouter/Qwen4-35B-A3B-abliterated:latest`. If the preferred model is not
installed, Coral uses the most recently modified local chat model, never an
embedding, hosted, or Ollama cloud model. `--model` still wins, and project files
cannot set this.

### Ollama keep-alive

Set `ollama.keepAlive` in `~/.coral.json` to request how long Ollama keeps an
idle chat model loaded. Use a positive whole number followed by `s`, `m` or
`h`, such as `"90s"`, `"30m"` or `"2h"`. Missing or invalid values fall back
to `"10m"`. Project config cannot set this.

An explicit request or client override takes priority. Evals pin `10m`.
Calibration and embedding requests ignore this setting.

### Measured windows

Coral can use a window that was measured on this machine instead of its memory
estimate. [`coral calibrate`](cli.md#measure-windows-coral-calibrate-model)
writes one record per model and server under `CORAL_HOME/calibration.d/`. `ollama.contextProfile` picks how much of the
hardware the window may use:

```json
{
  "ollama": { "contextProfile": "safe" }
}
```

| Profile      | NVIDIA: VRAM left free | Unified memory: share of RAM the model may use |
| ------------ | ---------------------- | ---------------------------------------------- |
| `safe`       | 1,536 MiB              | 35%                                            |
| `default`    | 1,280 MiB              | 50%                                            |
| `aggressive` | 1,024 MiB              | 65%                                            |

On NVIDIA every profile also needs the whole model on the GPU. Each profile takes the largest window that stayed inside its limit with every
full prompt it was given. If `safe` or `default` has none, Coral also measures
16,384 and that profile uses it, or the smallest window that passed `aggressive`
when 16,384 did not. An unknown value in the file means `default`. Run
`CORAL_CONTEXT_PROFILE=safe coral` to switch for one launch.

A measured window can lift the 57,344 prompt cap for that model only.
`ollama.minNumCtx` still raises the window, and explicit prompt and context
ceilings still lower it. The profile is user-only and ignored in project
config. Without a record it does nothing.

| Changed since measuring                                                                                                  | Result                                                              |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| Model digest, server address, operating system or CPU type, GPU, VRAM, Mac chip or RAM, `ollama.kvCacheType`, the runner | Coral ignores the record and uses the estimate                      |
| Ollama version, or the version, runner, GPU name or Mac chip cannot be read                                              | Coral keeps the window, marks it stale, and says so once in the TUI |
| GPU driver, model tag                                                                                                    | Nothing                                                             |

Records apply only to a server on `localhost`, `127.0.0.1` or `[::1]`, on any
port. Any other `--host` keeps the estimate, which still comes from this
machine's memory. An SSH tunnel on a local port looks local, so do not measure
through one. Coral cannot see a change to the server's own K/V cache type or
parallel setting, so measure again after changing either.

---

## Project `<workspace>/.coral.json`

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
    "maxNumCtx": 32768,
    "maxPromptTokens": 16384
  },
  "verify": {
    "enabled": true
  }
}
```

| Key                        | Type                           | Default if missing/malformed                        |
| -------------------------- | ------------------------------ | --------------------------------------------------- |
| `permissions`              | map of tool name → policy      | built-in + user                                     |
| `retrieval.embeddingModel` | trimmed string                 | `nomic-embed-text` unless env set                   |
| `context.maxPromptTokens`  | finite number `>= 1` (floored) | user value, else the model's default                |
| `context.maxNumCtx`        | finite number `>= 1` (floored) | user ceiling, else memory + native only             |
| `verify.enabled`           | boolean                        | `false` (non-booleans, including `"true"`, → false) |

`context.maxPromptTokens` limits local request and compaction prompts to the smaller of this cap and the pinned context window minus the applicable response reserve. It also trims the pinned local `num_ctx` to the smallest 1,024-aligned window whose prompt limit reaches the cap (65,536 at the default 57,344, never below 8,192). It does not apply to hosted models. A project value only takes effect when it is lower than the user value (or the model's default); invalid values are ignored.

`context.maxNumCtx` is a **ceiling**, not a fixed allocation. To raise the window past the memory estimate, use the user-only `ollama.minNumCtx` above. See [Context](context.md).

`verify.enabled` only affects **new** Agents and only turns the self-check on for Ollama models, so a cloned repo cannot add paid requests on a hosted provider model; use `/verify on` there. `/verify on|off` toggles the live Agent and is not written back to this file. `coral exec` always uses `verifyEdits: false`.

---

## Tool profiles

Both user and project files accept:

```json
{
  "tools": {
    "disabled": ["search_code"],
    "localTask": false,
    "localGitWrite": false
  }
}
```

`tools.disabled` removes built-in tools from the Agent's active catalog, schemas, and prompt guidance. User and project lists are combined, so a project cannot re-enable a tool disabled by the user. Entries must be exact built-in tool names; unknown names, non-string entries, and malformed fields are silently ignored. MCP tools remain controlled by the user MCP configuration and permissions. Disabled built-in names remain reserved and cannot be claimed by MCP tools.

`task` is omitted for Ollama models unless `tools.localTask` is `true`. A valid project boolean overrides the user boolean; the default is `false`. An explicit `"task"` in either disabled list always wins. Switching models rebuilds the catalog for the selected provider and retires the previous model's MCP tools. Switching to a hosted provider restores `task` only if it was included in the Agent's original tool set and was not explicitly disabled. Tool profile config is read at Agent construction and is not reloaded on model switches.

`git_add`, `git_commit`, `git_switch`, and `git_push` are omitted for Ollama models unless `tools.localGitWrite` is `true`, with the same precedence as `localTask`. Local models keep `git_status`, `git_diff`, and `git_log` and can still run Git through `bash`, which asks for approval. Leaving the four write tools out removes their schemas and most of the "Committing changes" prompt rules, about 700 tokens of fixed prompt. Hosted models always get them unless they are disabled.

`search_code` is also omitted for Ollama models when the configured embedding model is not in the Ollama model list at session start. Pull the model and start a new session (or switch models) to get it back. If the model list cannot be read, the tool stays.

---

## Environment variables

Coral-owned reads in `src/`:

| Variable                  | Behavior                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CORAL_HOME`              | If set and not blank, that path. A leading `~` is your home folder, and a relative value resolves against it, not the cwd. Else `~/.coral`. Relocates **mutable state only**, not `~/.coral.json`                                                                                                                                            |
| `CORAL_NUM_CTX`           | Used only when it is a whole decimal number `> 0`; anything else (`128k`, `1e5`) is ignored. Wins over user and project `maxNumCtx`. Still floored at **8192** unless native is smaller, and capped by native and by memory unless `ollama.minNumCtx` raises it. Local request prompts default to **57,344** tokens, configurable separately |
| `CORAL_MAX_PROMPT_TOKENS` | Used only when it is a whole decimal number `> 0`; anything else (`128k`, `1e5`) is ignored. Otherwise falls back to user `context.maxPromptTokens` (or the model's default), lowered by a smaller project value. Local models only; bounded by the window minus response reserve                                                            |
| `CORAL_CONTEXT_PROFILE`   | `safe`, `default`, or `aggressive`. Overrides user `ollama.contextProfile` for models with a [measured window](#measured-windows). An empty or unknown value is ignored                                                                                                                                                                      |
| `CORAL_EMBEDDING_MODEL`   | Trimmed nonempty wins over project embedding model                                                                                                                                                                                                                                                                                           |
| `CORAL_REDUCED_MOTION`    | `1`, `true`, or `yes` (case-insensitive) asks for calmer TUI rendering (same as `TERM=dumb`)                                                                                                                                                                                                                                                 |
| `CORAL_KITTY_KEYBOARD`    | `1` opts in to the Kitty keyboard protocol in the TUI (off by default)                                                                                                                                                                                                                                                                       |
| `CORAL_HYPERLINKS`        | `1` opts in to OSC 8 file hyperlinks in the TUI (ignored when `SSH_CONNECTION` is set)                                                                                                                                                                                                                                                       |
| `ANTHROPIC_API_KEY`       | Enables `anthropic/<id>` models and lists them when models are listed; re-read after the provider rejects it (see below)                                                                                                                                                                                                                     |
| `OPENAI_API_KEY`          | Enables `openai/<id>` models and lists them when models are listed; re-read after the provider rejects it (see below)                                                                                                                                                                                                                        |
| `GEMINI_API_KEY`          | Enables `google/<id>` models and lists them when models are listed; re-read after the provider rejects it (see below). Gemini API keys only, not Vertex AI                                                                                                                                                                                   |
| `AGENTS_HOME`             | Shared Agents directory; defaults to `~/.agents`. A leading `~` is your home folder, and a relative value resolves against it. Personal skills use `skills/`. [Standing instructions](skills.md#prompt-and-loading) use `AGENTS.md` with an optional `AGENTS.local.md` replacement for Ollama                                                |

On Linux, hosted credentials can also be stored in the desktop keyring with
`secret-tool`, using attributes `application coral` and `provider anthropic`,
`provider openai`, or `provider google`. Environment variables take precedence
over keyring entries.

When any hosted key is available (in the environment or Linux keyring), Coral
contacts that provider's model-list endpoint before any hosted model is selected
(no prompt or workspace code is sent): in the startup model picker, `/model`,
`coral models`, and ACP `session/new`, `session/resume`, and model/control
config changes (`model`, `coral.thinking`, `coral.contextProfile`). ACP
`coral.runtime-mode` and `coral.effort` updates skip model listing. Context sizing and task planning restrict model lists to Ollama. Looking up an individual hosted model can still request metadata from its provider.

No other user-configured `CORAL_*` variables are read by the product (`CORAL_JOB_PROCESS_TOKEN` is set internally by the durable-task supervisor on spawned processes to track owned process groups). Coral does not read `OLLAMA_HOST`, `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, or `GOOGLE_API_KEY`; hosted requests always go to the official APIs.
`AGENTS_HOME` is separate from `CORAL_HOME` and is not relocated with it.

MCP `passEnv` names are read from `process.env` at launch. **Unset** names disable that server for the session. An empty string is not treated as missing.

The bundled TypeScript language server inherits a copy of `process.env` minus the hosted API keys (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`, `GEMINI_API_KEY`).

---

## `CORAL_HOME` layout

Default root: `~/.coral`. Directories `0o700`, session/trust/index files typically `0o600`.

| Path                                            | Contents                                                                                                              |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `sessions/<8hex>.json`                          | Authoritative conversations, `sessionCost`, todos, bounded undo/redo                                                  |
| `sessions/leases.sqlite`                        | Exclusive owner-token leases for active ACP sessions and serialized session write lock (`0o600`)                      |
| `history.jsonl`                                 | Append-only prompt history; navigation uses newest 500 valid rows                                                     |
| `prefs.json`                                    | Whole-file last-writer-wins; reads `theme`, `vim`, `notifications`, and `keybindings` (writes `theme` and `vim`)      |
| `telemetry.d/<uuid>.json`                       | Immutable per-Agent-lifetime reliability counters                                                                     |
| `eval-telemetry.d/<uuid>.json`                  | Eval harness only (`npm run eval -- --save-telemetry`), not the interactive CLI                                       |
| `eval-runs/<timestamp>-<id>.jsonl`              | Eval harness only: the finished reps of a run in progress, removed once its report prints                             |
| `mcp-trust.d/<alias>.<fingerprint>.json`        | Atomic approvals, one per approved launch                                                                             |
| `tool-grants.d/<64-hex>.json`                   | Persistent per-workspace tool grants from `(p)`; see [Permissions](permissions.md#session-and-workspace-grants)       |
| `calibration.d/<64-hex>.json`                   | Context measurements, one file per model and server; see [Measured windows](#measured-windows)                        |
| `retrieval/v2/spaces/<64-hex>.chunks-v3.sqlite` | Semantic indexes, isolated by embedding space and chunker version                                                     |
| `retrieval/index.sqlite`                        | Legacy cache; current Coral does **not** open it                                                                      |
| `jobs/<8hex>/`                                  | Durable task record, events, checkpoints, command output, and worktree; see [Durable tasks](jobs.md#where-data-lives) |

Durable tasks also use `jobs/control/` for their locks and a private directory, `/tmp/coral-jobs-<uid>-<hash>/`, for the control socket and a launch log while the supervisor starts; one supervisor serves each `CORAL_HOME`.

Multiple Coral processes may share one `CORAL_HOME`. Session discovery scans files (a stale index cannot hide a session). Same session ID: while another process holds an active lease in `sessions/leases.sqlite` (an open ACP session), saves and renames for that ID are **refused** (`session_in_use`); otherwise, if another Coral process saved that ID since this process loaded or last wrote it (`session_changed`), the TUI leaves the file on disk untouched and saves its own conversation under a new ID. Telemetry deltas and per-launch trust avoid unrelated lost updates. Preferences are whole-file LWW. History is not rewritten on ordinary reads.

Retrieval uses SQLite WAL and a bounded busy wait. Older `retrieval/v2/spaces/<64-hex>.sqlite` and `<64-hex>.chunks-v2.sqlite` files remain untouched; current Coral builds a separate cache on the first search or `/index`. Coral does not delete old caches while another process might have them open. Opening an index removes the rows of task worktrees and eval workspaces that no longer exist. To drop indexes: quit every Coral, then remove files under `CORAL_HOME/retrieval/`.

---

## CLI flags that are not JSON

Think, yolo, host, model, `--theme` for this process: [CLI](cli.md). Slash-command toggles (`/verify`, `/permissions`, `/theme`) are documented in [TUI](tui.md).

---

## Project prompt files (not `.coral.json`)

At request time Coral injects one project instruction file into the system prompt: the first of `.coral.md`, `AGENTS.md`, or `CLAUDE.md` that exists as a regular, non-blank file inside the workspace. A symlink that resolves outside it or a file that cannot be read is skipped, and the TUI and `/status` show a one-line notice such as "AGENTS.md links outside the workspace; not loaded". When Coral starts in a subfolder of a repository, an instruction file in a parent folder is not loaded, and the same notice names it. READMEs, manifests, and the directory tree are not loaded; the model reads them with tools when it needs them. The prompt always carries a short root summary (project name, project type detected from root manifests, top-level entries), captured once per session and refreshed on a model switch, `/new`, or `/clear` so a new root entry does not rewrite the prompt prefix.

Cap 8,192 bytes. In a small window the budget is about 1/8 of it, at least 4,096 characters. It is dropped only after Git context and history compaction cannot make the request fit. When a file is cut, the TUI and `/status` say how much was loaded, and the prompt tells the model which file to read for the rest. Injected text **cannot grant tools**.

---

## Related

[Permissions](permissions.md) · [MCP](mcp.md) · [Context](context.md) · [Sessions](sessions.md) · [CLI](cli.md) · [Architecture](architecture.md)
