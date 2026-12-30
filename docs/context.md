# Context, compaction, and undo

Coral pins one context window per Agent+model, keeps conversation history in `ConversationState`, and exposes `/compact`, automatic compaction, `/undo`, and `/redo`.

---

## Pinned context window

On first need (and again after `/model`), Coral chooses `num_ctx` and sends it as Ollama `options.num_ctx`. The value is stable for that Agent so the host does not reload the runner between turns. It is **not** saved in the session file. Subagents inherit the parent's pin and prompt cap.

### How the size is chosen

Constants in `src/config/context.ts`:

- Memory pool (`src/config/memory-budget.ts`, probed once per process, and again in the next session if the probe failed): on Linux and Windows, total VRAM summed across GPUs from `nvidia-smi`; otherwise (macOS, no NVIDIA GPU, or the probe fails) `os.totalmem()`. When `nvidia-smi` does not answer in 2 seconds, Coral tries once more for 8. AMD and Intel discrete GPUs fall back to RAM, so set `CORAL_NUM_CTX` there. The probe runs on the Coral machine, so a remote `--host` is sized by local memory, and `/status` says the estimate comes from this machine
- Unified memory: **75%** of RAM, minus a **6 GiB** reserve and model weight bytes (from `/api/tags` `size`; asked once more when the listing fails; still missing → 0, and the reason says the model size is unknown)
- Discrete GPU: all of VRAM, minus a **4 GiB** reserve and model weight bytes. The reserve covers the CUDA context, the compute graph, hybrid recurrent state, and a desktop sharing the card; with 2 GiB, qwen3.8:27b on a 24 GiB card was sized past 160K and spilled to the CPU at 131,072. When the weights are at most **1.1×** VRAM and the KV estimate is known, the KV budget never drops below **256 MiB** (partial offload), so tiny-KV hybrids such as a 25 GB Nemotron-H on a 24 GiB card keep a large window while heavy-KV dense models still land at the minimum. Larger weights fall to the minimum window unless `ollama.minNumCtx` raises it; an unknown KV estimate skips the partial-offload floor (so weights plus reserve must fit in memory), and when they fit it pins the model's **native** context window
- Ollama cloud models (`remote_host` in `/api/tags`) skip the memory math and use their native window. Ceilings and the prompt cap still apply
- Weights kept off the GPU: llama.cpp leaves the per-layer lookup table of `qwen4exp` models (Qwen4) in system RAM, so on a discrete GPU Coral subtracts it from the weight bytes. It reads the table size from the verbose `/api/show` listing, for that architecture only. The smaller figure counts only when it leaves at least **3 GiB** of VRAM free. A 33.1 GB build with an 11.5 GB table gets 24,576 tokens on a 24 GiB card with a q8_0 K/V cache, while a 37 GB build of the same model stays at the minimum. Unified memory holds the table too, so nothing changes there
- Minimum window: **8,192** tokens
- Full-attention KV estimate: f16 (2 bytes/element) × attention layers × KV heads × (key + value length); a missing key/value length falls back to `embedding_length / head_count`. Hybrids that publish `<arch>.full_attention_interval` (Qwen 3.5/3.8 DeltaNet hybrids publish 4) count only `floor(block_count / interval)` attention layers, and a per-layer `<arch>.attention.head_count_kv` array (Nemotron-H) is summed, so SSM layers with 0 KV heads cost nothing. User `~/.coral.json` `ollama.kvCacheType` of `q8_0` or `q4_0` shrinks the element to 34/32 or 18/32 of a byte when the Ollama server runs a quantized K/V cache; see [Configuration](configuration.md#user-coraljson)
- Sliding-window architectures **`gemma` / `gemma2` / `gemma3` / `gemma4`**: treated as KV-light → pin **native** context after the weight check (no 1024 rounding from KV math)
- Full-attention: `floor(remainingBytes / kvBytesPerToken)`, clamp to native and minimum, round down to **1024**
- User ceiling: `CORAL_NUM_CTX` if it parses as an integer `> 0`, else `context.maxNumCtx` (JSON **number** only) from `~/.coral.json` or the project file, the smaller when both set it
- Measured window (`src/config/calibration.ts`): a [calibration record](configuration.md#measured-windows) for this exact model digest, server, and machine replaces the memory estimate. `ollama.contextProfile` picks `safe`, `default`, or `aggressive`. The records are read only for a local server, and Coral reads the Ollama version and the Mac chip only when one exists
- User minimum: `~/.coral.json` `ollama.minNumCtx` (positive integer, user file only) raises the memory cap for local models
- Final: `min(native, max(8192, min(max(memoryCap, minNumCtx), ceiling)))`, then trimmed to the smallest 1,024-aligned window whose prompt limit reaches the local prompt cap (65,536 at the default 57,344), never below 8,192. If native is smaller than 8192, the pin is native.
- Local prompt cap: `CORAL_MAX_PROMPT_TOKENS`, else `context.maxPromptTokens` from `~/.coral.json`, else **57,344** or the measured window when that is larger; a project `context.maxPromptTokens` can only lower it

If `showModel` fails, the turn fails with that error, history is kept, and the next turn looks again. Coral falls back to **8192** only when the lookup works but reports no length, or when the server has no `/api/show`. Compaction uses **32,768** as a conservative window when the live pin is still unknown.

`context.maxNumCtx` / `CORAL_NUM_CTX` are ceilings, not a promise you get that many tokens. A tiny override (for example 512) is still floored at 8192 unless native is smaller. To go above the memory estimate, set `ollama.minNumCtx`; a ceiling below it still wins, the prompt-cap trim still applies, and a window that does not fit in VRAM makes Ollama offload layers to the CPU. See [Configuration](configuration.md#user-coraljson).

The pin is what Ollama allocates for KV. **Each request is then budgeted more tightly** (`src/agent/request/budget.ts`): response reserve ≈ 1/8 of the window (cap **16,384**), and with thinking on at least `min(4,096, 25% of the window)`, so an 8,192 window with thinking reserves 2,048 and leaves a 6,144 prompt limit; prompt limit = `window − reserve`, then capped at the local prompt cap (`context.maxPromptTokens`, default **57,344**). Estimates are about 4 bytes per token, so for local models Coral divides that limit by how far Ollama's `prompt_eval_count` exceeds the estimate. The ratio follows the latest count, rises at once, and eases back down; it resets on `/model`. If that ratio alone makes a request not fit, Coral retries once with the lowest ratio it has seen. Agent requests to Ollama set `truncate: false` and `shift: false`, so a prompt larger than the window is refused instead of losing its system prompt or older turns. Coral takes the ratio from the size in the refusal, compacts, shortens the newest tool results if that is not enough, and retries once. Some Ollama versions refuse without a size; Coral then assumes a prompt 10% over the window and retries up to three times. A reply cut off by the window before any visible text is replanned the same way when the prompt turned out larger than planned; otherwise the turn ends saying that the context window filled up. Compaction summary and session-title requests also send `num_ctx` with `truncate: false` and `shift: false`, so they never reload the runner or cut a prompt silently, and a summary cut off by its output limit (`done_reason: "length"`) is rejected as a failed summary instead of being committed. `coral jobs` planning also pins the local `num_ctx`. A large native pin does not mean Coral sends a prompt above the local prompt cap. Attachments may use up to half of the remaining flexible budget, capped at **25,000 tokens** (**100,000 characters**), with an aggregate capture cap of `min(1 MiB + 4 × rendered char budget, 4 MiB)` (at most **1,448,576 bytes**, ~1.38 MiB, in `Agent`).

A local reply can use more than its reserve. When the prompt leaves room, `num_predict` grows to **8,192** tokens or whatever the window has left after the calibrated prompt estimate, and never drops below the reserve. The prompt limit and the compaction point do not change. An 8,192 window with thinking and a 1,000-token prompt allows a 7,192-token reply instead of 2,048. Summary requests keep their own response reserve (capped at **8,192** tokens, within the model's output limit; hosted summaries request `low` effort where supported, and local summaries run with thinking off).

A local reply that still hits the limit after visible text, with no tool call in it, is continued at most twice per turn. Coral holds the text so far, sends it at the end of the next request with thinking off, and saves the joined text as one message. For models on Ollama's `qwen3.8` and `qwen4` renderers the held text is the last message, and the model writes straight on from it. Other models may start over, so they also get a short continue instruction, which is never saved and can cost a space or a few characters where the pieces meet. The held text counts against the prompt limit, so older history may be compacted to make room. If it still cannot fit, if a continuation adds nothing, or if the second one is cut too, Coral saves the joined text and the turn ends with the output-limit error. A cut tool call never runs and still ends the turn. Hosted replies are not continued.

Before receiving the first response byte, Coral can retry a transient Ollama connection failure twice, after 500 ms and 1,500 ms. Once streaming starts it never replays the request.

Ollama chat requests have no idle time limit, since a large uncached prompt can take many minutes before the first token. This covers agent turns, compaction summaries, session titles, and `coral jobs` planning, which keeps its own 10-minute cap. Cancelling still ends a request at once, and a host that disappears is caught by TCP keepalive after several minutes. An Ollama server that is reachable but stuck waits until you cancel. Model discovery, embeddings, and hosted requests keep their own timeouts.

Coral uses reported hosted prompt counts, including cached tokens, to correct underestimates on later turns. Switching models resets the estimate.

Hosted models (`anthropic/<id>`, `openai/<id>`, `google/<id>`) skip the memory math. Their window is the model's input limit capped by `providers.<name>.maxContextTokens` (default **200,000**) and then by `CORAL_NUM_CTX`; `context.maxNumCtx` does not apply. The local prompt cap does not apply either, the whole window is prompt budget, and the response reserve (up to **64,000**, within the model's output limit) is requested on top of it.

`/status` shows estimated tokens (history + tool defs + framing) and, when Ollama has reported them, prompt/decode counts and average speeds. For a local model pinned below its native context it also shows `Context: <window> cap (model allows <native>; <reason>)`, where the reason is `CORAL_MAX_PROMPT_TOKENS`, `context.maxPromptTokens` (the prompt-cap trim, default included), `CORAL_NUM_CTX`, `context.maxNumCtx`, `memory estimate`, `memory estimate from this machine` (a remote server), either one with `, model size unknown` when Ollama did not list the model, `ollama.minNumCtx`, or `measured, <profile> profile`. Hosted models capped below their native limit show the same `Context: <window> cap (model allows <native>; <reason>)` line with `providers.<name>.maxContextTokens` or `CORAL_NUM_CTX`. A measured window or an unknown size is shown even at the native limit. The line adds `stale: <reason>` when a measurement may be out of date and `measurement ignored: <reason>` when one no longer applies. It adds `sized from system RAM: <reason>` when `nvidia-smi` is installed but failed.

---

## What competes for the window

Each model request is budgeted (`src/agent/request/budget.ts`): a response reserve (about 1/8 of the window, cap 16,384), then system prompt, tool schemas, history, the turn's Git snapshot, and `@` attachments, with the prompt itself capped at the local prompt cap (57,344 tokens by default).

If it does not fit, `RequestPlanner` degrades in order: compact Git → drop Git (one line says the repository changed if an older snapshot is still in history) → compact history if allowed (see [Hard-fit compaction](#hard-fit-compaction)) → strip project files from the system prompt → fit attachments. Project instruction files are dropped only after history compaction cannot make the request fit. If protected history or fixed cost still overflow, `RequestBudgetError` (`onError`) distinguishes:

- `fixed_cost_overflow` — shorten the turn, disable optional MCP tools, or raise the context limit
- `history_overflow` — start a new session, compact earlier, or raise the context limit
- `tool_round_overflow` — the pending tool calls and minimum results cannot fit (no tools ran in this round); shorten the request or raise the context limit

Git context is a turn-start snapshot (`## Git Context`) appended to your message: branch, status lists (max 12 each), `--stat`, last 5 oneline commits, truncated at 6,000 characters. Absent if cwd is not a git work tree, in the `/verify` self-check, and while a resumed task is inspected, since those prompts already hold the diff.

Coral stores the snapshot with its turn (session field `gitContext`, never shown in the transcript) and resends it unchanged on every later request, so earlier turns stay byte-identical and a prompt cache can reuse them. A new turn gets a snapshot only when it differs from the newest one still in history, so no snapshot on a turn means nothing changed. Older snapshots are cleared when old tool results are pruned. When a trim or summary drops the turn holding the newest snapshot, Coral moves it onto the oldest kept turn. If a request is over budget, the active turn's snapshot shrinks to its header lines or is dropped, and stays that way for the rest of the turn. If an older snapshot is still in history, one line saying that the repository changed takes its place.

`@` attachments: up to 64 files, 1 MiB text each, mention order, rendered cap of half the remaining flexible budget up to **25,000 tokens** (**100,000 characters**), aggregate capture cap `min(1 MiB + 4 × rendered char budget, 4 MiB)` (at most ~1.38 MiB in `Agent`), skip reasons `not found` | `too large` | `binary` | `directory` | `unreadable` | `outside workspace` | `over budget`. The committed user message can include a `Referenced files (from @-mentions):` block; `displayContent` keeps your typed text for the UI.

---

## Automatic compaction

Before each request, Coral measures these thresholds against the calibrated prompt limit after reserving space for the reply.

1. **Prune** old tool results if there are at least **10** messages and estimated tokens exceed **75%** of that limit. One prune works down toward **50%** so the next one waits for real growth instead of rewriting history every round: the newest **6** tool results are kept when that is enough, otherwise older ones go first, never fewer than the newest **2** and never a result from the round that just ran. A prune runs only when it frees at least **5%** of the prompt limit. It can prune older reasoning and provider replay items while protecting the newest reasoning block. A shorter result or reasoning block stays when a marker would take more space. Every `skill` result loaded in the active turn is also kept; after finalization, the newest completed skill result remains protected. Others become markers like `[tool result pruned — toolName: preview, ~N tokens]`. The same pass clears every stored Git snapshot except the newest. Prune does **not** clear undo. TUI: `Auto-pruned N old tool results (~… tokens freed)`.
2. **Summarize** if at least **20** messages and tokens exceed **90%**. Newest **10** messages stay verbatim. The summarizer is a tool-free call to the active model (a local Ollama call with thinking off, or a billed hosted API call at `low` effort where supported, with a summary response reserve capped at **8,192** tokens) using a structured handoff prompt (Goal, Decisions, Work completed, Work remaining, Relevant files). Thinking is replaced with `[reasoning was used]`. TUI first line: `Context auto-compacted`, then `Undo history cleared`. A summary that is not shorter than what it replaces is not stored and counts as a failed one.
3. If summarization fails **2** times in a row, automatic summaries pause until the turn ends or history grows by **5%** of the prompt limit. Nothing is dropped.
4. Before each request, if stored messages exceed 100 (300 while the request uses at most half of the prompt limit), Coral trims once to at most **70** (`HISTORY_TRIM_WATERMARK`), cutting at the oldest turn start whose tail fits, so long turns can leave fewer, and never into the active turn, so history is rewritten only at that crossing. TUI: `Context trimmed to recent history (message limit reached)`. That guard is independent of whether prune/summarize ran.

### Room for tool results

Before a tool round runs, Coral wants room for all of its results in full, up to a quarter of what history may use. When less is free, Coral first tries omitting the pending reply’s local reasoning. If it still needs space, it prunes, then summarizes older turns, then summarizes the older rounds of the active turn. A step is skipped when it would free too little to be worth the cache it breaks. This never drops history: if a summary fails, the results are shortened to fit instead, and Coral does not try again in that turn.

### Hard-fit compaction

When a request or tool-result reservation still does not fit, Coral shrinks stored history until it does:

1. Prune old tool results.
2. Summarize the live history before the active turn. If the summary is not
   shorter, that history stays and is dropped only when nothing else is left.
3. Summarize the older rounds of the active turn, aiming for about half the room that fixed cost leaves. The request and at least the newest two rounds stay verbatim while the request fits, and a tool call is never split from its results. The summary is a user message right after your request, starts with `[Earlier steps of this turn were compacted`, shows in the transcript as `Earlier steps of this turn were compacted`, lists skills to reload, and is ordinary history after restore.
4. A lone earlier handoff is redone last, and only if the request still does not fit.

If the server cannot be reached for the summary, the turn fails and history stays. If no summary can be generated for another reason, Coral drops the oldest whole turns or rounds until about half of the room for history is free, and keeps earlier handoffs until nothing else is left to drop. A summary that was cut by its output limit stands in for what was dropped when it fits; otherwise a transcript excerpt of at most **256** tokens does. TUI: `Context trimmed to recent history (summarization unavailable)`, or `(summary would not fit)` when the summarizer worked. Summarizing or dropping history before the active turn **clears undo/redo**; doing the same to older rounds inside the active turn does not. A request whose fixed cost alone is too large still fails, and a message refused that way before the first request is not kept in history.

Automatic summaries freeze a user message starting with `[Conversation handoff`. At most **4** frozen summaries; extra ones are consolidated. Frozen prefix is Coral bookkeeping — sliding-window/MLX models may still re-prefill the prompt.

Summarize, `/compact`, and `/clear` **clear undo/redo** (see above for hard-fit). Prune does not, and a trim drops undo only for the turns it removes. Run stage during a summarization call: `compacting context`.

---

## `/compact`

Manual summarize. The TUI refuses with `Conversation too short to compact` when **non-system** messages are fewer than 4 (`agent.getMessageCount() < 4`). `Agent.forceCompact` and `prepareSummary('manual')` refuse when **total** messages, including system, are fewer than 4. Progress: `Compacting conversation...`.

- Success: `Context compacted` and `Undo history cleared`; session saved
- Not enough to summarize: `Compaction skipped — not enough context to summarize`
- Summary request failed: `Compaction failed: <error>`; history is unchanged
- Interrupt: `Compaction interrupted`

Manual compact uses a frozen prefix of **system only** (then the new handoff), unlike automatic which can keep prior frozen summaries.

---

## `/undo` and `/redo`

Last **10** finalized turns can be undone. Each turn records the message slice, in-workspace file `before`/`after`, and optional todo snapshot.

Fail-closed file rules (`src/agent/effects/file-replay.ts`):

- Undo expects the file still equals recorded `after`; redo expects `before`
- Missing file: `Cannot {undo|redo} path: file is missing`
- Drift: `file changed outside Coral`
- Something else, including a command Coral ran, changed the file between two edits of the turn: `file changed outside Coral or by a command between two edits in this turn`
- Workspace/symlink failures as in [Permissions](permissions.md)
- Apply errors roll back already-written files, except one that was saved again in the meantime; rollback failure is appended to the message

Other messages:

- `Nothing to undo` / `Nothing to redo`
- `Cannot undo after compaction or history changes` (same for redo)
- `Cannot undo after concurrent history changes` (stale revision; optional `; rollback failed: …`)
- Success: `Undid last turn` / `Redid last turn`

`/clear` drops history (keeps system) and clears undo/redo. Restore-from-session also clears live undo unless the file contained stacks.

Outside-workspace writes are not in the undo log.

---

## Request repairs that use context

- Stalled or unfinished model turn: up to **2** stall nudges (_Your last turn was empty…_) for an empty turn on any model or a reasoning-only turn with no visible text on a local Ollama model; and for local models with tools, up to **1** unfinished-action nudge (_Your last response ended by announcing an action without calling a tool…_, counted under `nudge`) when a reply ends a paragraph with a first-person action announcement followed by a colon. Completing a tool round resets the stall-nudge, unfinished-action, and reprompt counters
- Tool call written as text: runs when it ends the reply and every call in it is valid, otherwise **1** reprompt on local models with tools (reset after a completed tool round). Quoted examples, tool schemas and lists of tool names count as an answer
- Doom loop: **3** identical calls or errors in a window of **12** → TUI continue/stop; exec stops. A successful call that changes the workspace resets other calls' streaks the first time it appears in the window, so edits that keep undoing each other are still caught. A `bash` command counts as changing the workspace when it plainly writes files or changes Git state. A call that succeeds after failing clears its earlier failures, and errors count as the same only when their tool output matches too. A command that fails with only an exit code, or a call that was denied, counts only against the same call
- `/verify on`: after edits, a read-only subagent must emit `VERDICT: PASS` or `VERDICT: FAIL`; one model retry on FAIL, checked again only after a new edit or a `bash` call

`/status` `Repairs:` appears when **any** reliability counter is nonzero. Then `tool-call` (includes name repairs), `nudge`, and `invalid-args` always print (zeros included). `edit-fix`, `reprompt`, `loop`, `verify-flag`, and `verify-fix` print only when nonzero. `/telemetry` aggregates those counters **per model** across Agent lifetimes (local files only).

---

## Related

[Configuration](configuration.md) · [TUI](tui.md) · [Sessions](sessions.md) · [Architecture](architecture.md) · [Troubleshooting](troubleshooting.md)
