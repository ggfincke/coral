# scripts

Repo maintenance and research tooling for Coral.

## Toolchain

Coral requires Node.js 24 or newer. Its build and typecheck scripts explicitly
run TypeScript 7. TypeScript 6 is a runtime dependency for the bundled
TypeScript language server and remains compatible with `typescript-eslint`.

## Dev tools

These scripts are dev-only. Python maintenance tools run through `uv` with
Python 3.14 from `.python-version`; repository gates use Node. Shared script
code lives under `scripts/lib/`; it does not participate in the shipped runtime.

```bash
npm run check:dev-tools
npm run check:architecture
npm run typecheck:tests
npm run sessions:analyze
npm run reference:inventory
```

`check:dev-tools` compiles the Python dev-tool sources, runs focused dev-tool
regressions, and checks analyzer constants against runtime policy defaults.
`check:architecture` resolves local TypeScript imports and enforces Coral's
runtime-cycle, application-entry, subsystem-direction, I/O-free Agent state,
App-only TUI adapter composition, ranked/pure session layers, lazy MCP ingress
and SDK/AJV containment, and ambient-cwd boundaries.
`typecheck:tests` typechecks every TypeScript file under `tests/`, including
the eval entrypoints.

Direct invocations are also supported:

```bash
uv run python scripts/analyze-sessions.py --format md --top 12
uv run python scripts/analyze-sessions.py --show-prompts
uv run python scripts/mine-reference.py reference --format md
```

`analyze-sessions.py` is read-only. It scans `CORAL_HOME` or `~/.coral` for
authoritative eight-character session JSON files and `history.jsonl`, then
reports aggregate usage, tool-call counts, largest tool outputs, repeated
prompts, and session-file consistency checks. Legacy `sessions/index.json`
files are ignored because the runtime no longer treats them as authoritative.
Its text-token estimate counts selected stored text fields using a character
heuristic. It is not the runtime request budget, which estimates serialized
UTF-8 payloads; the JSON field remains `estimatedTokens`.

`mine-reference.py` scans the git-excluded `reference/` tree for design-research
candidates: prompt/instruction files, tool-related files, permission/policy
files, slash-command candidates, and tool-name candidates. Treat its matches as
research leads, not proof.

## SWE-bench-Live pilot

`swe-bench-live.py` runs Coral's headless mode on real GitHub issues from
[SWE-bench-Live](https://github.com/microsoft/SWE-bench-Live) and grades each
change with that repo's own tests. It needs an x86-64 Linux machine with Docker
and Ollama. `swe-bench-live/issues.json` pins the dataset revisions, the issues,
and each image by digest.

```bash
npm run build
uv run --with pyarrow==27.0.0 python scripts/swe-bench-live.py prepare
uv run python scripts/swe-bench-live.py check
uv run python scripts/swe-bench-live.py run --name muse \
  --model muse-glimmer-1.5:30b-q4_K --window 327680
uv run python scripts/swe-bench-live.py report --name muse
```

- `prepare` downloads the issues and their Docker images.
- `check` spends no model time. An issue is usable only when the real fix passes
  three times out of three, the unchanged repo fails, and no trace of the fix is
  left in the image or its Git history.
- `run` handles one issue at a time and skips finished ones, so the same command
  resumes a stopped run. Changed settings need a new `--name`.

Coral runs inside the issue's container with no network. A socket reaches the
tested model in Ollama on the host and nothing else. The agent sees the issue
text, never the hints or the hidden tests. Hidden tests run afterwards in a fresh
container that does have a network, because most repos reinstall packages first.

The official harness is not used. It prunes unused images across the whole
machine, runs dataset code on the host, and in practice never times out a hung
test. `grading.py` follows its order of steps and its rule for a solved issue,
with two differences: a change that does not apply fails, and an issue whose
rebuild fails without any test output stays ungraded.

Files go to `~/.cache/coral-swe-bench` unless `--work` says otherwise. Images
stay until you remove them with `docker rmi`.
