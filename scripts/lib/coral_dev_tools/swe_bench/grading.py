# scripts/lib/coral_dev_tools/swe_bench/grading.py
# grade a change the way the official SWE-bench-Live harness does

from __future__ import annotations

import re
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from coral_dev_tools.swe_bench.containers import (
    PYTHON_IMAGE,
    BadOutput,
    Job,
    interactive,
    load_json,
    read_output,
    read_output_text,
    run_job,
    save_json,
)
from coral_dev_tools.swe_bench.dataset import Issue, patch_paths, without_paths

ANSI_RE = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")
# an expected failure that still fails counts as a pass, as upstream does
PYTEST_STATUSES = {
    "PASSED": "pass",
    "XPASS": "pass",
    "XFAIL": "pass",
    "SKIPPED": "skip",
    "FAILED": "fail",
    "ERROR": "fail",
}
# a hung test would otherwise hold a run forever
TEST_LIMIT_S = 1800


@dataclass(frozen=True)
class Grade:
    # ungraded means the check broke, which says nothing about the change
    verdict: Literal["resolved", "failed", "ungraded"]
    detail: str


# run an issue's hidden tests against a patch in a fresh container. out/in and
# out/out are its /w and /out, and only the host writes to out itself
def grade(issue: Issue, patch: str, out: Path) -> Grade:
    if out.exists():
        shutil.rmtree(out)
    inputs = out / "in"
    inputs.mkdir(parents=True)
    (out / "out").mkdir()
    # the hidden tests own their files, so a change to one of them is dropped
    kept = without_paths(patch, patch_paths(issue.row["test_patch"]))
    (inputs / "model.patch").write_text(kept, errors="surrogateescape")
    (inputs / "test.patch").write_text(issue.row["test_patch"])
    _write_commands(issue, inputs)
    # installs & some tests need the internet, unlike the agent's own run
    code = run_job(
        Job(
            issue.image,
            interactive("grade.sh"),
            out / "out",
            mounts={inputs: "/w"},
            network="bridge",
            timeout_s=TEST_LIMIT_S,
        )
    )
    result = _judge(issue, out, timed_out=code is None)
    save_json(out / "grade.json", {**result.__dict__, "image": issue.image})
    return result


def _write_commands(issue: Issue, inputs: Path) -> None:
    tests = " ; ".join(issue.lines("test_cmds"))
    printing = " ; ".join(issue.lines("print_cmds"))
    if not printing:
        # Python rows print results to the terminal instead of a report file
        (inputs / "tests-only.sh").write_text(tests + "\n")
        tests = "bash /w/tests-only.sh > testlog.out 2>&1"
        printing = "cat testlog.out"
    (inputs / "rebuild.sh").write_text(" ; ".join(issue.lines("rebuild_cmds")) + "\n")
    (inputs / "test.sh").write_text(tests + "\n")
    (inputs / "print.sh").write_text(printing + "\n")
    (inputs / "parser.py").write_text(issue.row["log_parser"])


def _judge(issue: Issue, out: Path, *, timed_out: bool) -> Grade:
    try:
        test_code = _exit_code(out / "out" / "test-patch.code")
        if test_code not in (0, None):
            return Grade("ungraded", "the hidden tests did not apply")
        model_code = _exit_code(out / "out" / "model-patch.code")
        if model_code not in (0, None):
            return Grade("failed", "the change did not apply")
        if timed_out:
            return Grade("failed", "the tests ran past 30 minutes")
        if test_code != 0:
            return Grade("ungraded", "the hidden tests did not apply")
        rebuild_code = _exit_code(out / "out" / "rebuild.code")
        statuses = _statuses(issue, out)
    except (OSError, ValueError, RuntimeError) as error:
        return Grade("ungraded", f"the test log could not be read: {error}")
    if not statuses:
        if rebuild_code not in (0, None):
            return Grade("ungraded", f"the rebuild exited with {rebuild_code}")
        return Grade("failed", "the tests printed no results")
    fixed = [_status(name, statuses) for name in issue.lines("FAIL_TO_PASS")]
    kept = [_status(name, statuses) for name in issue.lines("PASS_TO_PASS")]
    detail = (
        f"{fixed.count('pass')}/{len(fixed)} target tests pass, "
        f"{kept.count('fail')} broken and {kept.count(None)} missing "
        f"of {len(kept)} others"
    )
    solved = all(status == "pass" for status in fixed)
    intact = "fail" not in kept and None not in kept
    return Grade("resolved" if solved and intact else "failed", detail)


def _exit_code(path: Path) -> int | None:
    text = read_output_text(path, errors="strict")
    return None if text is None else int(text)


def _statuses(issue: Issue, out: Path) -> dict[str, str]:
    log_file = out / "out" / "log.txt"
    if issue.row["log_parser"].strip().lower() == "pytest":
        log = read_output_text(log_file)
        if log is None:
            raise BadOutput("there is no log.txt")
        statuses = parse_pytest(ANSI_RE.sub("", log))
    else:
        statuses = _parse_in_container(out, log_file)
    # kept outside the containers' folders, so a report can count the tests
    save_json(out / "status.json", statuses)
    return statuses


def _parse_in_container(out: Path, log_file: Path) -> dict[str, str]:
    log = read_output(log_file)
    if log is None:
        raise BadOutput("there is no log.txt")
    # the test container is gone, so nothing can change what the parser reads
    (out / "in" / "log.txt").write_bytes(log)
    code = run_job(
        Job(
            PYTHON_IMAGE,
            ["python", "-I", "/opt/coral/assets/parse.py"],
            out / "parsed",
            mounts={out / "in": "/w"},
            timeout_s=300,
            tty=False,
            console="parser.txt",
        )
    )
    if code != 0:
        raise RuntimeError(f"the dataset's parser exited with {code}")
    statuses = load_json(out / "parsed" / "status.json")
    if statuses is None or not all(isinstance(s, str) for s in statuses.values()):
        raise BadOutput("the dataset's parser left no usable status.json")
    return statuses


# read the status of each test from a pytest -rA summary
def parse_pytest(log: str) -> dict[str, str]:
    statuses = {}
    for line in log.split("\n"):
        word, _, rest = line.partition(" ")
        name = _node_id(rest.strip())
        # a line like "SKIPPED [2] path:line: reason" names no test
        if word in PYTEST_STATUSES and name and not re.fullmatch(r"\[\d+\]", name):
            statuses[name] = PYTEST_STATUSES[word]
    return statuses


def _node_id(text: str) -> str:
    # parameters may hold spaces, so the id ends at a space outside brackets
    depth = 0
    for index, char in enumerate(text):
        if char == "[":
            depth += 1
        elif char == "]":
            depth = max(depth - 1, 0)
        elif char.isspace() and depth == 0:
            return text[:index]
    return text if depth == 0 else text.split()[0]


def _status(name: str, statuses: dict[str, str]) -> str | None:
    if name in statuses:
        return statuses[name].lower()
    # older rows cut a parametrized id at its first space
    if name.count("[") > name.count("]"):
        found = {s for key, s in statuses.items() if key.split(maxsplit=1)[0] == name}
        if len(found) == 1:
            return found.pop().lower()
    return None
