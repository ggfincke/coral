# scripts/lib/coral_dev_tools/swe_bench/checks.py
# decide which issues are fair to run before any model time is spent

from __future__ import annotations

import re
import shutil
from pathlib import Path

from coral_dev_tools.swe_bench.containers import (
    BadOutput,
    Job,
    interactive,
    load_json,
    raise_if_stopped,
    read_output_text,
    run_job,
    save_json,
)
from coral_dev_tools.swe_bench.dataset import Issue
from coral_dev_tools.swe_bench.grading import Grade, grade
from coral_dev_tools.swe_bench.toolbox import tool_mounts

# upstream asks for repeated runs, because some rows are flaky
GOLD_RUNS = 3
# shorter lines, such as a closing brace, appear everywhere. a small fix may
# have none this long, so it falls back to the second length
TELLING_CHARS = (40, 16)
MIN_TELLING_LINES = 3
# a few shared lines are normal, while a leaked fix brings most of them
MAX_LEAKED_SHARE = 0.2


# return why an issue cannot be used, with the evidence for it
def check_issue(issue: Issue, work: Path) -> dict:
    raise_if_stopped()
    out = work / "checks" / issue.id
    done = out / "check.json"
    saved = load_json(done)
    if (
        saved
        and saved.get("id") == issue.id
        and _same_image(saved, issue)
        and saved.get("problems") == []
        and isinstance(saved.get("evidence"), dict)
    ):
        return saved
    problems, evidence = _probe(issue, work, out / "probe")
    # the slow part, so each step runs only while the issue still looks usable
    if not problems:
        evidence["fix"] = []
        for number in range(1, GOLD_RUNS + 1):
            fixed = _graded(
                issue, issue.row["patch"], out / f"fix-{number}", want="resolved"
            )
            evidence["fix"].append(f"{fixed.verdict}: {fixed.detail}")
            if fixed.verdict != "resolved":
                problems.append("the real fix does not pass every time")
                break
    if not problems:
        untouched = _graded(issue, "", out / "no-change", want="failed")
        evidence["no change"] = f"{untouched.verdict}: {untouched.detail}"
        if untouched.verdict != "failed":
            problems.append(f"the unchanged repo is {untouched.verdict}")
    result = {
        "id": issue.id,
        "image": issue.image,
        "problems": problems,
        "evidence": evidence,
    }
    # a failed check runs again in full, so a flaky fix never passes in pieces.
    # its result stays on disk as evidence
    if problems:
        for graded in out.glob("*/grade.json"):
            graded.unlink()
    save_json(done, result)
    return result


# older results name no image; the pinned ones have not changed since
def _same_image(saved: dict, issue: Issue) -> bool:
    return saved.get("image", issue.image) == issue.image


# return added lines long enough to identify a patch
def telling_lines(patch: str) -> list[str]:
    added = set()
    nested = False
    for line in patch.splitlines():
        if line.startswith("+++ "):
            nested = line.endswith((".patch", ".diff"))
        elif line.startswith("+"):
            text = line[1:]
            # a patch inside a patch quotes old code, so keep only what it adds
            if nested:
                text = text[1:] if text.startswith("+") else ""
            added.add(text.strip())
    lines: list[str] = []
    for length in TELLING_CHARS:
        lines = sorted(line for line in added if len(line) >= length)
        if len(lines) >= MIN_TELLING_LINES:
            break
    return lines


# grade a patch, or return the result an interrupted check already has
def _graded(issue: Issue, patch: str, out: Path, *, want: str) -> Grade:
    saved = load_json(out / "grade.json")
    if (
        saved
        and _same_image(saved, issue)
        and saved.get("verdict") == want
        and isinstance(saved.get("detail"), str)
    ):
        return Grade(saved["verdict"], saved["detail"])
    return grade(issue, patch, out)


def _probe(issue: Issue, work: Path, out: Path) -> tuple[list[str], dict]:
    if out.exists():
        shutil.rmtree(out)
    inputs = out / "in"
    inputs.mkdir(parents=True)
    (out / "out").mkdir()
    row = issue.row
    commits = re.findall(r"[0-9a-f]{40}", " ".join(issue.lines("commit_urls")))
    lines = telling_lines(row["patch"]) + telling_lines(row["test_patch"])
    (inputs / "fix-commits.txt").write_text("".join(f"{c}\n" for c in commits))
    (inputs / "fix-lines.txt").write_text("".join(f"{line}\n" for line in lines))
    mounts = {inputs: "/w", **tool_mounts(work)}
    code = run_job(
        Job(issue.image, interactive("probe.sh"), out / "out", mounts=mounts)
    )
    problems = []

    def saved(name: str) -> str:
        try:
            return (read_output_text(out / "out" / name) or "").strip()
        except BadOutput as error:
            problems.append(str(error))
            return ""

    if code != 0:
        problems.append(f"the probe exited with {code}")
    if not saved("node.txt").startswith("v"):
        problems.append("Node does not run in the image")
    if not saved("rg.txt").startswith("ripgrep"):
        problems.append("ripgrep does not run in the image")
    head = saved("head.txt")
    if head != row["base_commit"]:
        problems.append("the image is not at the issue's base commit")
    if saved("surviving-commits.txt"):
        problems.append("the fix is still in the Git history")
    in_base = set(saved("lines-in-base.txt").splitlines())
    # rg ends each path w/ a NUL, so a file name never counts as a leaked line
    elsewhere = {
        line.partition("\0")[2] for line in saved("lines-found.txt").split("\n")
    }
    leaked = {}
    # judged apart, because a long test file would hide a short leaked fix
    for part in ("patch", "test_patch"):
        new = [n for n in telling_lines(row[part]) if n not in in_base]
        found = [n for n in new if n in elsewhere]
        leaked[part] = f"{len(found)}/{len(new)}"
        if new and len(found) / len(new) > MAX_LEAKED_SHARE:
            problems.append(f"the image already holds text from the {part}")
    evidence = {
        "head": head,
        "leaked lines": leaked,
    }
    return problems, evidence
