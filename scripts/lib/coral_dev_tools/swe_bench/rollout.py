# scripts/lib/coral_dev_tools/swe_bench/rollout.py
# run Coral on each issue w/o a network, then grade what it changed

from __future__ import annotations

import json
import shutil
import time
from collections import Counter
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import asdict, dataclass
from pathlib import Path

from coral_dev_tools.swe_bench.containers import Job, interactive, run_job
from coral_dev_tools.swe_bench.dataset import Issue, read_issue_list
from coral_dev_tools.swe_bench.grading import grade
from coral_dev_tools.swe_bench.toolbox import (
    coral_revision,
    ollama_get,
    ollama_socket,
    tool_mounts,
)

# only stops a hung server; Coral itself ends a turn after 100 model rounds
AGENT_LIMIT_S = 4 * 3600
PROMPT = """\
The repository in /testbed has the issue below. Fix it.

- Change the source code. Hidden tests check the behavior the issue describes, \
so keep to the names and output it gives.
- Dependencies are installed. There is no internet access.
- Leave your changes in the working tree, without committing them.

<issue>
{issue}
</issue>
"""


@dataclass(frozen=True)
class Settings:
    model: str
    window: int
    model_digest: str
    ollama: str
    # tree hash of Coral's src folder
    coral: str
    sources: list


def make_settings(model: str, window: int) -> Settings:
    models = ollama_get("/api/tags")["models"]
    digest = next((m["digest"] for m in models if m["name"] == model), None)
    if not digest:
        raise SystemExit(f"{model} is not installed in Ollama.")
    return Settings(
        model,
        window,
        digest,
        ollama_get("/api/version")["version"],
        coral_revision(),
        read_issue_list()["sources"],
    )


# run every unfinished issue, one agent at a time, and grade alongside
def run_pilot(issues: list[Issue], work: Path, name: str, settings: Settings) -> Path:
    root = work / "runs" / name
    root.mkdir(parents=True, exist_ok=True)
    saved = root / "settings.json"
    if saved.exists() and json.loads(saved.read_text()) != asdict(settings):
        raise SystemExit(f"{name} started with other settings. Use a new --name.")
    saved.write_text(json.dumps(asdict(settings), indent=2))
    grading: list[Future] = []
    with ollama_socket() as socket, ThreadPoolExecutor(max_workers=2) as pool:
        for issue in issues:
            out = root / issue.id
            if (out / "outcome.json").exists():
                continue
            print(f"{time.strftime('%H:%M')} running {issue.id}", flush=True)
            facts = _solve(issue, work, out, socket, settings)
            grading.append(pool.submit(_finish, issue, out, facts))
        for future in grading:
            future.result()
    return root


def _solve(
    issue: Issue, work: Path, out: Path, socket: Path, settings: Settings
) -> dict:
    if out.exists():
        shutil.rmtree(out)
    inputs = out / "in"
    inputs.mkdir(parents=True)
    # hints come from the fix's own discussion, so the agent never sees them
    prompt = PROMPT.format(issue=issue.row["problem_statement"].strip())
    (inputs / "prompt.txt").write_text(prompt)
    # the container cannot see the GPU, so state what this machine measured
    (inputs / "coral.json").write_text(
        json.dumps(
            {
                "ollama": {"minNumCtx": settings.window},
                "context": {
                    "maxNumCtx": settings.window,
                    "maxPromptTokens": settings.window,
                },
                "tools": {"disabled": ["search_code"]},
            }
        )
    )
    started = time.monotonic()
    code = run_job(
        Job(
            issue.image,
            interactive("agent.sh"),
            out,
            mounts={inputs: "/w", socket: "/run/ollama", **tool_mounts(work)},
            env={"CORAL_PILOT_MODEL": settings.model},
            cpus=8,
            timeout_s=AGENT_LIMIT_S,
        )
    )
    loaded = {m["name"]: m["context_length"] for m in ollama_get("/api/ps")["models"]}
    return {
        "id": issue.id,
        "language": issue.language,
        "created": issue.created,
        "seconds": round(time.monotonic() - started),
        "timed_out": code is None,
        "loaded_window": loaded.get(settings.model),
        **_read_events(out),
    }


def _read_events(out: Path) -> dict:
    result = out / "result.json"
    final = json.loads(result.read_text()) if result.exists() else {}
    tools: Counter[str] = Counter()
    rounds = failed_calls = 0
    events = out / "events.ndjson"
    for line in events.open() if events.exists() else []:
        # a stopped container can leave half an event at the end
        if not line.endswith("\n"):
            break
        event = json.loads(line)
        rounds += event["type"] == "usage"
        if event["type"] == "tool_call":
            tools[event["name"]] += 1
        failed_calls += event["type"] == "tool_result" and bool(event.get("error"))
    return {
        "status": final.get("status", "missing"),
        "error": final.get("error"),
        "rounds": rounds,
        "tools": dict(tools.most_common()),
        "failed_calls": failed_calls,
        "usage": final.get("usage"),
    }


def _finish(issue: Issue, out: Path, facts: dict) -> None:
    patch_file = out / "model.patch"
    patch = ""
    if patch_file.exists():
        patch = patch_file.read_bytes().decode(errors="surrogateescape")
    if patch.strip():
        result = grade(issue, patch, out / "grade")
        facts |= {"verdict": result.verdict, "detail": result.detail}
    elif facts["status"] == "missing":
        # Coral never reported back, so this says nothing about the model
        facts |= {"verdict": "ungraded", "detail": "the agent run broke"}
    else:
        facts |= {"verdict": "failed", "detail": "no change was made"}
    (out / "outcome.json").write_text(json.dumps(facts, indent=2))
    print(f"  {issue.id}: {facts['verdict']}, {facts['detail']}", flush=True)
