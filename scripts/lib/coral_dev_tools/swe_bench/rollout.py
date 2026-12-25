# scripts/lib/coral_dev_tools/swe_bench/rollout.py
# run Coral on each issue w/o a network, then grade what it changed

from __future__ import annotations

import json
import re
import shutil
import time
from collections import Counter
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import asdict, dataclass
from pathlib import Path

from coral_dev_tools.swe_bench.containers import (
    BadOutput,
    Job,
    interactive,
    load_json,
    raise_if_stopped,
    read_output,
    run_job,
    save_json,
)
from coral_dev_tools.swe_bench.dataset import Issue, read_issue_list
from coral_dev_tools.swe_bench.grading import Grade, grade
from coral_dev_tools.swe_bench.toolbox import (
    coral_revision,
    ollama_get,
    ollama_socket,
    tool_mounts,
)

# only stops a hung server; Coral itself ends a turn after 100 model rounds
AGENT_LIMIT_S = 4 * 3600
# what Coral records when Ollama or the relay fails. result.json has no error
# type, so an Ollama error the model's own broken output caused matches as well
PROVIDER_ERROR_RE = re.compile(
    r"^terminated\b|^No response body|Cannot reach Ollama|fetch failed"
    r"|Ollama did not answer within"
    r"|Ollama (?:API|stream) error:|Ollama chat stream|Ollama /api/tags response"
    r"|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|EPIPE|UND_ERR_"
)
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
    # tree hash of Coral's src folder & hash of the build that runs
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
    if saved.exists() and load_json(saved) != asdict(settings):
        raise SystemExit(f"{name} started with other settings. Use a new --name.")
    save_json(saved, asdict(settings))
    grading: list[Future] = []
    with ollama_socket(settings.model) as socket:
        pool = ThreadPoolExecutor(max_workers=2)
        try:
            for issue in issues:
                raise_if_stopped()
                out = root / issue.id
                outcome = load_json(out / "outcome.json")
                if outcome and outcome.get("verdict") != "ungraded":
                    continue
                facts = _finished_run(out)
                if facts:
                    print(f"{time.strftime('%H:%M')} grading {issue.id}", flush=True)
                else:
                    print(f"{time.strftime('%H:%M')} running {issue.id}", flush=True)
                    facts = _solve(issue, work, out, socket, settings)
                raise_if_stopped()
                grading.append(pool.submit(_finish, issue, out, facts))
            for future in grading:
                future.result()
        finally:
            pool.shutdown(wait=True, cancel_futures=True)
    return root


# return the facts of a run that only has to be graded
def _finished_run(out: Path) -> dict | None:
    facts = load_json(out / "solve.json")
    if not facts or not isinstance(facts.get("status"), str) or not facts["status"]:
        return None
    if _why_ungraded(facts):
        return None
    try:
        read_output(out / "out" / "model.patch")
    except BadOutput:
        # grading it again could only fail the same way
        return None
    return facts


# run the agent. out/in and out/out are its /w and /out, and only the host
# writes to out itself
def _solve(
    issue: Issue, work: Path, out: Path, socket: Path, settings: Settings
) -> dict:
    if out.exists():
        shutil.rmtree(out)
    inputs = out / "in"
    inputs.mkdir(parents=True)
    (out / "out").mkdir()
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
            out / "out",
            mounts={inputs: "/w", socket: "/run/ollama", **tool_mounts(work)},
            env={"CORAL_PILOT_MODEL": settings.model},
            cpus=8,
            timeout_s=AGENT_LIMIT_S,
        )
    )
    facts = {
        "id": issue.id,
        "language": issue.language,
        "created": issue.created,
        "seconds": round(time.monotonic() - started),
        "timed_out": code is None,
        "loaded_window": None,
        **_read_events(out / "out"),
    }
    # first of all, so nothing that fails from here on repeats the model's work
    save_json(out / "solve.json", facts)
    loaded_window = _loaded_window(settings.model)
    if loaded_window is not None:
        facts["loaded_window"] = loaded_window
        save_json(out / "solve.json", facts)
    return facts


def _loaded_window(model: str) -> int | None:
    try:
        models = ollama_get("/api/ps").get("models", [])
        if not isinstance(models, list):
            return None
        return next(
            (
                m.get("context_length")
                for m in models
                if isinstance(m, dict) and m.get("name") == model
            ),
            None,
        )
    except Exception:
        # only a figure for the record, so no kind of failure may stop the pilot
        return None


def _read_events(out: Path) -> dict:
    final = load_json(out / "result.json") or {}
    status = final.get("status")
    tools: Counter[str] = Counter()
    rounds = failed_calls = 0
    try:
        # a stopped container can leave half an event at the end
        lines = (read_output(out / "events.ndjson") or b"").split(b"\n")[:-1]
    except BadOutput:
        lines = []
    for line in lines:
        try:
            event = json.loads(line.decode(errors="replace"))
        except (ValueError, RecursionError):
            continue
        # anything in the container can print here, not only Coral
        if not isinstance(event, dict):
            continue
        kind = event.get("type")
        rounds += kind == "usage"
        if kind == "tool_call":
            tools[str(event.get("name"))] += 1
        failed_calls += kind == "tool_result" and bool(event.get("error"))
    return {
        "status": _printable(status) if isinstance(status, str) else "missing",
        "error": final.get("error"),
        "rounds": rounds,
        "tools": dict(tools.most_common()),
        "failed_calls": failed_calls,
        "usage": final.get("usage"),
    }


# return why a run says nothing about the model, or None when it does
def _why_ungraded(facts: dict) -> str | None:
    error = _one_line(facts.get("error"))
    if facts.get("timed_out"):
        return f"the agent ran past {AGENT_LIMIT_S // 3600} hours"
    if facts["status"] == "missing":
        return "the agent run broke"
    if facts["status"] == "cancelled":
        return f"the agent run was cancelled: {error}"
    # a full window or a cut reply also fails the run, but that is the model's
    if facts["status"] == "failed" and PROVIDER_ERROR_RE.search(error):
        return f"Ollama failed: {error}"
    return None


def _one_line(error: object) -> str:
    return _printable(" ".join(str(error or "no reason given").split()))[:300]


# the container chose this text, so keep out half characters & terminal codes
def _printable(text: str) -> str:
    return "".join(char if char.isprintable() else "?" for char in text)


def _finish(issue: Issue, out: Path, facts: dict) -> None:
    raise_if_stopped()
    result = _grade_run(issue, out, facts)
    outcome = {**facts, "verdict": result.verdict, "detail": result.detail}
    save_json(out / "outcome.json", outcome)
    print(f"  {issue.id}: {result.verdict}, {result.detail}", flush=True)


def _grade_run(issue: Issue, out: Path, facts: dict) -> Grade:
    # half a patch from a broken run would be graded as the model's own work
    if reason := _why_ungraded(facts):
        return Grade("ungraded", reason)
    try:
        patch = read_output(out / "out" / "model.patch") or b""
    except BadOutput as error:
        return Grade("ungraded", str(error))
    if patch.strip():
        return grade(issue, patch.decode(errors="surrogateescape"), out / "grade")
    if facts["status"] == "failed":
        reason = _one_line(facts.get("error"))
        return Grade("failed", f"no change was made: {reason}")
    return Grade("failed", "no change was made")
