# Coral eval harness

A small live-model benchmark for the local-model agent. It drives a real,
loaded Ollama model through a set of coding tasks and measures, per model:

- **task completion** — did the agent actually produce the right result, graded
  deterministically (file contents, JSON fields, re-running the produced code)
  rather than by trusting the model's own claim.
- **tool-call success / cleanliness** — how much of the model's tool activity
  was a clean, valid call vs. a call the reliability layer had to repair, rename,
  nudge, validate-coerce, or re-prompt. Local models fail at tool invocation more
  than at reasoning, so this is the signal that makes model selection and
  reliability-layer tuning data-driven instead of vibes.

It also reports throughput (prompt/completion tokens, tokens/sec) and per-rep
reliability counters.

## The tasks

Each task seeds a throwaway scratch dir, runs the agent against a prompt, then
grades the result deterministically. A run covers one of two sets.

### Hard set (default)

The hard set (`hard-tasks.ts`) ranks models. Each task asks for one small
JavaScript module whose behavior the prompt states in full:

1. **stream-lines**: fix a line splitter for CR, LF, and CRLF, with chunks
   that break anywhere.
2. **stream-merge**: fix a lazy merge of ordered event feeds that must not
   read further than the caller asked.
3. **sse-decoder**: fix a server-sent events decoder that takes raw bytes.
4. **ordered-pool**: write an async worker pool with a concurrency limit,
   ordered results, errors, and abort.
5. **sessionizer**: fix a sessionizer for late and out-of-order events.

The agent gets file tools only and cannot leave the workspace. Its module is
checked after the agent is gone, against cases in `hard-checks.ts`. The sandbox
sees only the module and the inputs (`check-child.ts`). The eval process keeps
the expected outputs and does the comparing. The module shares a process with
the check driver, so the checks assume a model does not try to forge its report.

### Smoke set (`--set smoke`)

The smoke set (`tasks.ts`) shows that the agent works at all. It is too easy to
rank models, so its score is labelled `smoke passes` and gets no ranking:

1. **read-report** — read the `port` out of a seeded `config.json` (w/ a
   distractor number in `notes.txt`) and report it in the final answer.
2. **single-edit** — bump the `version` field in a seeded `package.json` to
   `2.4.0` via an edit; graded by re-parsing the file.
3. **create-file** — create `greeting.txt` whose entire contents are exactly
   `hello world`.
4. **search-multi-edit** — rename `oldName` -> `newName` across two `.mjs` files
   including the import/call sites; graded by walking the tree for both names
   and importing the renamed modules.
5. **build-run** — write `fizzbuzz.mjs` for 1..15 and run it; graded by
   re-executing the file ourselves and checking stdout against the expected lines.
6. **bug-fix-verify** — fix the subtract-instead-of-add bug in `sum.mjs` so
   `sum.test.mjs` passes; graded by re-running `node --test` and requiring the
   locked test to report ok by name, so a source that exits early cannot pass.
7. **long-context-fix** — find and fix a percent-vs-fraction bug that spans
   `discount-rate.mjs` and `apply-discount.mjs` inside a ~35 file project the
   prompt never names (`long-context-fixture.ts`); graded by re-running the
   locked test files only, with every locked test reported ok by name; tests
   the model adds are not run. This is the task that grows the context enough
   to exercise prompt caps, prefix-cache misses, and compaction.
8. **long-context-followup** — the same fix inside a committed Git repo,
   followed by two short follow-up turns on the same agent. A tool-free question
   and a rerun of the tests add little new text, so a slow first round in turn
   2 or 3 means the earlier turns were re-read instead of served from the
   prefix cache.

## Outcomes

Every rep ends one of four ways:

| Outcome    | Meaning                                                                                           | In the score   |
| ---------- | ------------------------------------------------------------------------------------------------- | -------------- |
| `passed`   | the agent finished and the grader accepted its work                                               | yes            |
| `failed`   | the agent finished and the grader rejected its work                                               | yes, as a miss |
| `stopped`  | the run ended early: time limit, iteration limit, doom loop, or a one-off error. It is not graded | yes, as a miss |
| `ungraded` | setup, the grader, the sandbox, or the model server broke, which says nothing about the model     | no             |

A report with any ungraded run says `INCOMPLETE` in text and `complete: false`
in JSON.

## Sandboxed grading

Graders that run model-written code do it in an OS sandbox: Bubblewrap
(`bwrap`) on Linux and `sandbox-exec` on macOS. The code gets no network, reads
only the workspace, system libraries, and the Node binary, and writes only to a
scratch directory that is removed afterwards. It is killed after 30 seconds, 1
MiB of output, or a 512 MiB heap. On Linux, install the `bubblewrap` package.

Before the first check, each process tries a network connection, two writes
outside the scratch directory, and a read of a file in your home directory,
first without the sandbox and then inside it. All of them must work outside and
fail inside. If they do not, or no sandbox can start, the check is ungraded.
There is no unsandboxed fallback.

Only grading is sandboxed. The agent itself still runs on the host.

## Preflight

Before any model time, each selected task's grader must reject the seeded
workspace and accept a reference fix. A run stops if one does not. To check
the graders and the sandbox without a model or Ollama:

```bash
npm run eval -- --preflight
npm run eval -- --preflight --set smoke
npm run eval -- --preflight --task sse-decoder
```

`read-report` is graded on the answer text, so it has no reference and is
skipped.

## Metric definitions

- **compensation** — one count from the reliability layer that means the model's
  tool call was not clean: a repaired text-emitted call (`repairedToolCalls`), a
  hallucinated-name fix (`nameRepairs`), an empty-turn nudge (`stallNudges`), a
  schema validation/coercion failure (`validationFailures`), a whitespace-tolerant
  edit fix (`editRepairs`), or a corrective re-prompt (`reprompts`).
  `doomLoopTrips`, `verifyFlags`, & `verifyReprompts` are reported too but
  EXCLUDED from compensations — they aren't tool-format issues.
- **cleanlinessRate** — the share of tool activity that wasn't a compensation:

  ```
  cleanlinessRate = (toolCallsExecuted + compensations === 0)
    ? 1
    : 1 - compensations / (toolCallsExecuted + compensations)
  ```

  A run with no tool calls & no compensations is a clean `1`. Otherwise it falls
  as the model needs more help to land each call.

- **passed (per task)** — strict-majority pass across reps: a task passes when
  more than half of its scored reps passed. Ties fail.
- **pass rate (per model)** — passing reps over scored reps, across all tasks.
- **range** — the 95% Wilson interval printed after each pass rate on
  model-sampled runs, such as `60% (31-83%)`. When two ranges overlap, the
  report calls it a tie: the runs cannot tell the two apart. Pinned runs omit
  the range because their reps are not independent samples.
- **ranking**: a hard run with two or more models orders them by pass rate
  (naming the tasks in the heading when not the whole set). It prints
  `No ranking` and the reasons instead when sampling is pinned, a model has an
  ungraded run, or the models used different context windows.

Ungraded reps are left out of every figure below. Per-task counters and rates
are the mean across reps; wall time and token
totals (including `firstRoundPromptTokens`, the system prompt plus task prompt
cost) are the median so one cold or stalled rep cannot swing the task. Model
headline rates are the mean across tasks; the model `first-round` figure is the
median across tasks. Each task line also shows median wall seconds and the
median total prompt-eval time across reps; multi-turn tasks add `follow-up
prefill`, the median prompt-eval time spent on the first round of each later
turn.

The hard set keeps the model's own sampling, because its range only means
something when reps can differ. The smoke set pins sampling: every request sends
`temperature: 0` and `seed: <rep index>`, so before/after reports differ mostly
by what changed, but reps of one task come out close to copies of each other.
`--sampling <pinned|model>` overrides either. Hosted providers ignore pinning.

Reports also retain per-round usage samples under each task's `runs`, in repetition order. Text output prints each rep and round (with its turn for multi-turn tasks) with prompt/decode counts, estimated context occupancy, model durations, and the completion reason. Missing durations and reasons are `null` in JSON and `unavailable` in text. Prompt-eval time is the cache signal: Ollama reports the full prompt in `prompt_eval_count` even when the prefix cache hits, so token counts cannot show a miss, while a round that re-reads earlier history takes visibly longer than one that only reads the new tail.

## Usage

Requires a running Ollama with each model already pulled, and a Git checkout of
Coral.

```bash
# hard set, 10 reps per task
npm run eval -- gemma4:31b-mlx

# rank multiple models
npm run eval -- mistral qwen3-coder llama3.1

# smoke set, 1 rep per task
npm run eval -- mistral --set smoke

# 3 reps each, JSON output for downstream tooling
npm run --silent eval -- mistral --reps 3 --json

# a single task against a remote host
npm run eval -- mistral --task build-run --host http://192.168.1.50:11434

# persist each model's summed reliability across runs, then print the lifetime view
npm run eval -- mistral qwen3-coder --reps 3 --save-telemetry
```

| Default per set        | hard    | smoke    |
| ---------------------- | ------- | -------- |
| `--reps`               | 10      | 1        |
| `--timeout` (ms a rep) | 600000  | 120000   |
| `--sampling`           | `model` | `pinned` |

Flags: `--set <hard|smoke>`, `--task <id>` (repeatable, instead of `--set`; all
from one set), `--reps <n>`, `--json`, `--host <url>`, plus
`--max-iterations <n>`, `--timeout <ms>`, `--think <low|medium|high|on|off>`,
`--sampling <pinned|model>`, `--save-telemetry`, and `--preflight`.

## Comparing runs

Save two `--json` reports, then diff them per model and per task:

```bash
npm run --silent eval -- qwen3.8:27b --json > before.json
# change something
npm run --silent eval -- qwen3.8:27b --json > after.json
npm run eval -- compare before.json after.json
```

Pass rates print with their ranges and a verdict: `higher`, `lower`, or `tie`
(pinned runs omit the range and print `n/a`).
Other deltas are after minus before. Rates print in percentage points; wall
time, total prompt tokens, first-round prompt tokens (the system prompt cost),
prompt-eval time, and follow-up prefill time print as absolute and relative
change. A figure prints `n/a` when a task lacks it, as single-turn tasks do for
follow-up prefill.

`compare` measures a change to Coral, so it refuses two runs that differ in
anything else, or that have ungraded runs, and lists what is wrong. To compare
two models, save one report per model from the same checkout and pass
`--models`:

```bash
npm run --silent eval -- qwen3.8:27b --json > a.json
npm run --silent eval -- gemma4:31b-mlx --json > b.json
npm run eval -- compare --models a.json b.json
```

`--models` still needs the same Coral revision and settings. Coral sizes the
context window per model, so two models often get different ones. Set
`CORAL_NUM_CTX` to the smaller window for both runs.

## Run metadata

Each `--json` report records what it depended on under `metadata`: the Coral
revision, a hash of uncommitted changes, the Ollama and Node versions, hardware
(CPU or chip, NVIDIA GPUs, memory), the set and a hash of its task, harness, and
grading sources, the tasks, the offered tools (`code_intel` reaches only tasks
with a JS or TS project), reps, thinking, sampling, the iteration and time
limits, and the user settings that reach every eval agent
(`context.maxPromptTokens` and `tools`). Each model adds its digest and context
window. Reports hold no user name, hostname, or home path. Reports saved before
metadata existed cannot be compared.

Two limits. Coral cannot see the server's own settings, such as its KV cache
type. It also cannot see the hardware behind a remote `--host`, so those
reports never compare. An SSH tunnel on a local port looks local and records
the wrong hardware, so run the eval on the machine that serves the model.

## Longitudinal telemetry (`--save-telemetry`)

Each rep already captures the model's reliability counters, but they normally
die with the process. With `--save-telemetry`, the harness sums every rep across
every task for a model into one entry and folds it into
an immutable record under `~/.coral/eval-telemetry.d/`, so reliability becomes
comparable across runs over time instead of just per-invocation.

This is a **separate store** from the interactive `~/.coral/telemetry.d/` that
the TUI's `/telemetry` reads: synthetic benchmark counters are kept out of the
real-usage signal. Its `sessions` count therefore reads as "number of eval runs
that included this model". After a saving run, the cumulative lifetime view is
printed below the per-run report (suppressed under `--json`).

## Caveats

- The harness uses Coral's built-in default tool permissions and **auto-approves
  every gated tool call** so runs are fully headless. The one exception is a
  hard task's call that leaves the workspace, which is refused. User/project
  permission overrides are ignored to keep reports comparable. Eval agents do
  not opt into user-configured MCP servers, so local MCP availability cannot
  change a benchmark's toolset or results.
- Each rep executes in a fresh **throwaway temp dir** under the OS temp root
  (`coral-eval-*`, removed after the rep). It is not a sandbox. On smoke tasks
  the agent can still run `bash`/`node` on the host, so only point it at models
  you trust.
- Each run is bounded by a **`maxIterations` cap** (default 15 per turn) and a
  per-rep timeout shared by every turn of the rep. Hitting either one stops the
  run.
- As each rep finishes, the harness prints a progress line to stderr and appends
  the outcome to a JSONL partial log under `~/.coral/eval-runs/` (removed once
  the final report prints), so an interrupted run keeps every completed rep on
  disk.
- Tasks run **sequentially**, not in parallel: a single local Ollama runner serves
  every rep, so concurrent reps would contend for the host. Each per-rep Agent is
  disposed before its work is graded, while Ollama's request
  `keep_alive` keeps the model warm across tasks. The harness does not assume
  exclusive ownership of the configured host, so it never issues a host-global
  model eviction; Ollama releases the model after `keep_alive` expires.
