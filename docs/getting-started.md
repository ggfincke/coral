# Getting started

Coral is a local-first coding agent in your terminal. It talks to **your** Ollama server, not a Coral cloud.

## Requirements

- macOS or Linux; Windows is not supported
- **Node.js 24** or newer (`package.json` `engines.node` is `>=24`)
- A running [Ollama](https://ollama.com/) server
- At least one model already pulled into Ollama
- [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`) for the `grep` and `glob` tools, and to list files for `@` and `search_code` outside a git repository
- Optional: whatever executable or container runtime your MCP servers need
- Optional: `nomic-embed-text` (or another embedding model you configure) for semantic `search_code`

TypeScript/JavaScript `code_intel` is bundled. You do not install a separate language server.

## Run from a source checkout

Coral is currently run from the repo, not as a published-with-docs npm workflow:

```bash
git clone https://github.com/ggfincke/coral.git
cd coral
npm install
npm run dev
```

`npm run dev` is `tsx src/cli/main.tsx` — no compile step.

Compiled CLI:

```bash
npm run build
npm start
```

`npm start` runs `node dist/cli/main.js`. To get the `coral` command that these docs use, run `npm link` once after the build. Rebuild after you update the checkout.

Pass flags after `--` with `npm run dev` or `npm start`:

```bash
npm run dev -- -C /path/to/project
npm run dev -- --model gemma4:31b-mlx
npm run dev -- --host http://localhost:11434
```

## First session

1. Start Ollama and confirm `ollama list` shows a model.
2. From the Coral checkout, run `npm run dev -- -C /path/to/project`. Without `-C`, the workspace is the checkout itself. With the linked `coral` command, run `coral` from the project directory instead.
3. If you did not pass `--model`, Coral opens a **model picker** with the models installed in Ollama, plus hosted ones when a provider key is set.
   - User [`ollama.defaultModel`](configuration.md#default-model), or `orcarouter/Qwen4-35B-A3B-abliterated:latest` when unset, is pinned to the top and pre-selected **when that model is installed**. A name without a tag means its `:latest` tag.
   - Below it come local models, then a combined group of Ollama cloud (marked `cloud`) and hosted models. Each group is sorted newest first. Embedding models are hidden.
   - For a new session, Coral selects a lone model automatically only when Ollama answered and there are no backend notices. A lone Ollama cloud model must also be your default. A resumed session skips the picker only when its own model is listed.
4. Type a normal prompt and press Enter. `/` autocompletes slash commands. `@` picks a project file.
5. `/help` lists built-in commands, discovered skill names, and keybindings.
   Built-ins stay local; choosing a skill name starts an Agent turn.

Optional Agent Skills need no install step inside Coral. Put personal packages
under `AGENTS_HOME/skills` (default `~/.agents/skills`), then run
`coral skills` to inspect the winning catalog. See [Skills](skills.md).

Default Ollama host is `http://localhost:11434`. Override with `--host`. Coral does not read `OLLAMA_HOST`.

Streamed reasoning requests are **on** unless you pass `--no-think`. `Ctrl+T` only hides or shows thinking in the transcript; it does not change what is requested.

Permission mode starts as **ask** (prompt before gated calls) unless you pass `--yolo`. See [Permissions](permissions.md).

`--resume` loads the newest usable session by `updatedAt`, skipping unavailable directories, empty sessions, and sessions in use. Add `-C /path/to/project` to restrict selection. Explicit `--session` targets never substitute another session. Details: [CLI](cli.md), [Sessions](sessions.md).

## Hosted models (optional)

Claude Max and ChatGPT Pro subscriptions include monthly API credits you can claim from each provider's billing page. Coral can spend them on hosted models alongside Ollama. A Gemini API key works too:

```bash
export ANTHROPIC_API_KEY=...
export OPENAI_API_KEY=...
export GEMINI_API_KEY=...
npm run dev -- --model anthropic/claude-opus-5-5
npm run dev -- --model openai/gpt-6-astra
npm run dev -- --model google/gemini-helium
```

With a key set, the picker also lists that provider's models (shown as `cloud`), and `/model` can switch between local and hosted models mid-session. Hosted requests send your prompts, attached files, and tool results to that provider. Coral caps hosted context at 200,000 tokens and uses `high` reasoning effort unless you change `providers` in `~/.coral.json` (see [Configuration](configuration.md)). `/status` shows cached prompt tokens.

With a free-tier key, or a project in Google's invite-only Contributor Tier, Google may use prompts and replies to improve its products and people may read them.

On Linux, Coral also reads keys from the desktop keyring through `secret-tool`.
Store each key with `secret-tool store --label="Coral API key" application coral provider anthropic`
or the same command with `provider openai` or `provider google`. An environment variable takes precedence.

`coral models --json` lists the same reachable local and configured hosted chat
models for external model pickers. A hosted model that takes effort levels also
carries an `effort` object with those levels and, when there is one, the default.
This only discovers models; it does not run inference. `coral models --details
<names...>` prints sizing and capabilities as JSON for the first 32 distinct
names. Check `backends` for availability. Hosted models can return fallback limits even when the provider is unavailable. See [CLI](cli.md#list-models-coral-models).

The TUI footer shows estimated USD spent in the session, including tool rounds,
compaction, subagents, and automatic titles. `/status` breaks it down by provider
and model. Costs survive resume and undo; a new or forked session starts at zero.
`+` means the total is incomplete, such as an interrupted request with missing
usage or a model without bundled pricing. These estimates do not track your
account balance or included plan allowance.

For Google, `/status` assumes paid standard-tier rates even when your free-tier
key incurs no charge. Google reports no cache-write count, so Coral prices all
uncached input for Gemini 4 and Helium at the cache-write rate. This can make
the estimate a little high.

## Models larger than VRAM (optional)

When a model's weights leave no room in the memory budget, Coral picks an 8,192-token window, and the fixed prompt and tool schemas use more than half of it. If Ollama runs the model acceptably with some layers on the CPU, ask for a larger window in `~/.coral.json`:

```json
{ "ollama": { "minNumCtx": 32768 } }
```

`ollama.minNumCtx` is a positive integer that raises the memory-derived window for every local model, up to the model's native context. Other values are ignored, and so is the key in a project `.coral.json`. It does not affect hosted models. A lower `CORAL_NUM_CTX` or `context.maxNumCtx` (user or project) still caps the window. Coral also trims local windows to what the prompt limit can use, so values above roughly 65K have no effect unless you raise `context.maxPromptTokens`, which you can also set in `~/.coral.json`. Start a new session after changing it.

A window that does not fit in VRAM makes Ollama offload layers to the CPU, which slows generation. Check the split with `ollama ps` and lower the value if it is too slow. See [Context](context.md) for how the window is sized.

## Semantic search (optional)

```bash
ollama pull nomic-embed-text
```

Then `/index` in the TUI, or just use `search_code` — the first search also refreshes the index. Override the model with `CORAL_EMBEDDING_MODEL` or project `.coral.json` `retrieval.embeddingModel`.

## Project instructions

If the workspace contains `.coral.md` (or else `AGENTS.md`, or else `CLAUDE.md`), Coral injects the first one it finds into the system prompt as **Loaded Project Context**. That text cannot grant tools or permissions. See [Architecture](architecture.md) and [Configuration](configuration.md).

## What to read next

- Daily use: [TUI](tui.md)
- Flags and `coral exec`: [CLI](cli.md)
- `.coral.json` and `CORAL_HOME`: [Configuration](configuration.md)
- How the loop is built: [Architecture](architecture.md)
- Resume and session files: [Sessions](sessions.md)
- Reusable instruction packs: [Skills](skills.md)
