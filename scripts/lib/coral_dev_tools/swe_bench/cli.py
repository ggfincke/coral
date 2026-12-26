# scripts/lib/coral_dev_tools/swe_bench/cli.py
# commands of the SWE-bench-Live pilot

from __future__ import annotations

import argparse
import json
import math
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from coral_dev_tools.swe_bench.checks import check_issue
from coral_dev_tools.swe_bench.containers import (
    Stopped,
    load_json,
    read_output_text,
    stop_on_signal,
)
from coral_dev_tools.swe_bench.dataset import (
    Issue,
    load_issues,
    prepare,
    read_issue_list,
)
from coral_dev_tools.swe_bench.rollout import make_settings, run_pilot
from coral_dev_tools.swe_bench.toolbox import install_ripgrep


# the same repo at the same commit runs about the same tests every time
MIN_TESTS_SHARE = 0.9


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Run Coral on real GitHub issues from SWE-bench-Live."
    )
    parser.add_argument(
        "--work",
        type=Path,
        default=Path.home() / ".cache" / "coral-swe-bench",
        help="Folder for downloads, logs, and results.",
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("prepare", help="Download the issues and their images.")
    check = commands.add_parser("check", help="Test the issues without a model.")
    check.add_argument("--workers", type=int, default=3)
    run = commands.add_parser("run", help="Run and grade every unfinished issue.")
    run.add_argument("--name", required=True, help="Result folder, reused to resume.")
    run.add_argument("--model", required=True)
    run.add_argument("--window", type=int, required=True)
    for command in (check, run):
        command.add_argument("ids", nargs="*", help="Issues, default all of them.")
    report = commands.add_parser("report", help="Print the results of a run.")
    report.add_argument("--name", required=True)
    return parser


# return the 95% interval for a pass rate
def wilson(passes: int, total: int) -> tuple[float, float]:
    if not total:
        return 0.0, 1.0
    z = 1.96
    rate = passes / total
    middle = rate + z * z / (2 * total)
    spread = z * math.sqrt(rate * (1 - rate) / total + z * z / (4 * total * total))
    scale = 1 + z * z / total
    return (middle - spread) / scale, (middle + spread) / scale


def render_report(root: Path) -> str:
    raw_settings = read_output_text(root / "settings.json", errors="strict")
    if raw_settings is None:
        raise FileNotFoundError(root / "settings.json")
    settings = json.loads(raw_settings)
    outcomes = {
        path.parent.name: outcome
        for path in root.glob("*/outcome.json")
        if (outcome := load_json(path))
    }
    lines = [f"# {settings['model']}, {settings['window']:,} token window", ""]
    lines += ["| Issue | Opened | Result | Rounds | Minutes | Detail |"]
    lines += ["| --- | --- | --- | ---: | ---: | --- |"]
    groups: dict[str, list[str]] = {}
    shown: list[str] = []
    pending = ungraded = 0
    for entry in read_issue_list()["issues"]:
        outcome = outcomes.get(entry["id"])
        if not outcome:
            pending += 1
            continue
        shown.append(entry["id"])
        verdict = outcome["verdict"]
        if verdict == "ungraded":
            ungraded += 1
        else:
            groups.setdefault(entry["language"], []).append(verdict)
        stop = "" if outcome["status"] == "completed" else f" ({outcome['status']})"
        lines.append(
            f"| {entry['id']} | {entry['created']} | {_cell(f'{verdict}{stop}')} "
            f"| {outcome['rounds']} | {outcome['seconds'] / 60:.0f} "
            f"| {_cell(outcome['detail'])} |"
        )
    lines.append("")
    verdicts = [verdict for group in groups.values() for verdict in group]
    for language, group in [*groups.items(), ("all", verdicts)]:
        solved = group.count("resolved")
        low, high = wilson(solved, len(group))
        lines.append(
            f"- {language}: {solved}/{len(group)} resolved "
            f"(95% interval {low:.0%} to {high:.0%})"
        )
    if pending or ungraded:
        lines.append(f"- INCOMPLETE: {pending} not run, {ungraded} ungraded")
    lines += _few_tests(root, shown)
    return "\n".join(lines)


def _cell(value: object) -> str:
    return " ".join(str(value).split()).replace("|", r"\|")


# warn about gradings that saw far fewer tests than the real fix did, since a
# verdict counts only the listed tests
def _few_tests(root: Path, ids: list[str]) -> list[str]:
    resolved = root.resolve()
    if len(resolved.parents) < 2:
        return []
    checks_root = resolved.parents[1] / "checks"
    warnings = []
    unknown = 0
    for name in ids:
        seen = load_json(resolved / name / "grade" / "status.json")
        # beside runs/, written by the check command
        checked = checks_root / name / "fix-1" / "status.json"
        expected = load_json(checked)
        if seen is None:
            continue
        if not expected:
            unknown += 1
            continue
        if len(seen) < MIN_TESTS_SHARE * len(expected):
            warnings.append(
                f"- WARNING: {name} was graded on {len(seen):,} tests, "
                f"but the real fix ran {len(expected):,}"
            )
    if unknown:
        warnings.append(
            f"- NOTE: {unknown} graded without a saved test count to compare with"
        )
    return warnings


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    work = args.work.expanduser().resolve()
    if args.command == "prepare":
        work.mkdir(parents=True, exist_ok=True)
        install_ripgrep(work)
        prepare(work)
        return 0
    if args.command == "report":
        print(render_report(work / "runs" / args.name))
        return 0
    issues = _select_issues(work, args.ids)
    try:
        if args.command == "run":
            settings = make_settings(args.model, args.window)
            with stop_on_signal():
                root = run_pilot(issues, work, args.name, settings)
            print(render_report(root))
            return 0
        with stop_on_signal():
            return _check(issues, work, args.workers)
    except Stopped as stop:
        print("Stopped. The same command goes on from here.", file=sys.stderr)
        return 128 + stop.args[0]


def _select_issues(work: Path, ids: list[str]) -> list[Issue]:
    try:
        loaded = load_issues(work)
    except FileNotFoundError:
        known = {entry["id"] for entry in read_issue_list()["issues"]}
        unknown = sorted(set(ids) - known)
        if unknown:
            raise SystemExit(f"Unknown issue id(s): {', '.join(unknown)}") from None
        raise
    if not ids:
        return loaded
    known = {issue.id for issue in loaded}
    unknown = sorted(set(ids) - known)
    if unknown:
        raise SystemExit(f"Unknown issue id(s): {', '.join(unknown)}")
    wanted = set(ids)
    return [issue for issue in loaded if issue.id in wanted]


def _check(issues: list[Issue], work: Path, workers: int) -> int:
    pool = ThreadPoolExecutor(max_workers=workers)
    try:
        futures = [pool.submit(check_issue, issue, work) for issue in issues]
        broken = 0
        for future in futures:
            result = future.result()
            broken += bool(result["problems"])
            verdict = "; ".join(result["problems"]) or "ok"
            print(f"{result['id']}: {verdict}", flush=True)
    finally:
        pool.shutdown(wait=True, cancel_futures=True)
    return 1 if broken else 0
