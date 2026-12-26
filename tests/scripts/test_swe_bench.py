# tests/scripts/test_swe_bench.py
# test SWE-bench-Live grading, patch filtering, rollout & reporting

from __future__ import annotations

import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "lib"))

from coral_dev_tools.swe_bench.checks import telling_lines
from coral_dev_tools.swe_bench.cli import _select_issues, render_report, wilson
from coral_dev_tools.swe_bench.dataset import (
    Issue,
    patch_paths,
    read_issue_list,
    without_paths,
)
from coral_dev_tools.swe_bench.grading import (
    _judge,
    _status,
    _statuses,
    _write_commands,
    parse_pytest,
)
from coral_dev_tools.swe_bench.rollout import _finish, _read_events


def _make_issue(
    *,
    fail_to_pass: list[str] | str | None = None,
    pass_to_pass: list[str] | str | None = None,
    log_parser: str = "pytest",
    extra_row: dict | None = None,
) -> Issue:
    row = {
        "FAIL_TO_PASS": (
            ["tests/t.py::test_fix"] if fail_to_pass is None else fail_to_pass
        ),
        "PASS_TO_PASS": (
            ["tests/t.py::test_keep"] if pass_to_pass is None else pass_to_pass
        ),
        "log_parser": log_parser,
        "test_patch": "",
        "rebuild_cmds": [],
        "test_cmds": ["pytest -rA tests/t.py"],
        "print_cmds": [],
        **(extra_row or {}),
    }
    return Issue(
        id="owner__repo-1",
        language="Python",
        created="2026-07-01",
        image="example/image@sha256:0000",
        row=row,
    )


def _seed_grade_out(
    out: Path,
    *,
    test_code: int | None = 0,
    model_code: int | None = 0,
    rebuild_code: int | None = 0,
    log: str | None = None,
) -> None:
    inner = out / "out"
    inner.mkdir(parents=True, exist_ok=True)
    if test_code is not None:
        (inner / "test-patch.code").write_text(f"{test_code}\n", encoding="utf-8")
    if model_code is not None:
        (inner / "model-patch.code").write_text(f"{model_code}\n", encoding="utf-8")
    if rebuild_code is not None:
        (inner / "rebuild.code").write_text(f"{rebuild_code}\n", encoding="utf-8")
    if log is not None:
        (inner / "log.txt").write_bytes(log.encode("utf-8"))


class PatchFilteringTest(unittest.TestCase):
    def test_without_paths_drops_direct_and_renamed_hidden_test_hunks(self) -> None:
        test_patch = (
            "diff --git a/tests/test_app.py b/tests/test_app.py\n"
            "--- a/tests/test_app.py\n"
            "+++ b/tests/test_app.py\n"
            "@@ -1 +1 @@\n"
            "-assert False\n"
            "+assert True\n"
        )
        src_hunk = (
            "diff --git a/src/app.py b/src/app.py\n"
            "--- a/src/app.py\n"
            "+++ b/src/app.py\n"
            "@@ -1 +1 @@\n"
            "-return 0\n"
            "+return 1\n"
        )
        direct_test_hunk = (
            "diff --git a/tests/test_app.py b/tests/test_app.py\n"
            "--- a/tests/test_app.py\n"
            "+++ b/tests/test_app.py\n"
            "@@ -1 +1 @@\n"
            "-assert False\n"
            "+pass\n"
        )
        rename_test_hunk = (
            "diff --git a/old.py b/tests/test_app.py\n"
            "similarity index 100%\n"
            "rename from old.py\n"
            "rename to tests/test_app.py\n"
        )

        dropped = patch_paths(test_patch)
        self.assertEqual(dropped, {"tests/test_app.py"})
        kept = without_paths(src_hunk + direct_test_hunk + rename_test_hunk, dropped)
        self.assertEqual(kept, src_hunk)

    def test_patch_paths_handles_quoted_mnemonic_spaces_and_ignores_hunk_bodies(
        self,
    ) -> None:
        # quoted non-ASCII, mnemonic c/i prefixes & " b/" inside paths must still filter
        quoted_hunk = (
            'diff --git "a/caf\\303\\251.test.ts" "b/caf\\303\\251.test.ts"\n'
            '--- "a/caf\\303\\251.test.ts"\n'
            '+++ "b/caf\\303\\251.test.ts"\n'
            "@@ -1 +1 @@\n"
            "--- a/fake/from_hunk.py\n"
            "+++ b/fake/from_hunk.py\n"
        )
        mnemonic_hunk = (
            "diff --git c/tests/mnemonic.py i/tests/mnemonic.py\n"
            "--- c/tests/mnemonic.py\n"
            "+++ i/tests/mnemonic.py\n"
            "@@ -1 +1 @@\n"
            "-old\n"
            "+new\n"
        )
        spaced_hunk = (
            "diff --git a/dir b/test_app.py b/dir b/test_app.py\n"
            "--- a/dir b/test_app.py\t\n"
            "+++ b/dir b/test_app.py\t\n"
            "@@ -1 +1 @@\n"
            "-old\n"
            "+new\n"
        )
        keep_hunk = (
            "diff --git a/src/keep.py b/src/keep.py\n"
            "--- a/src/keep.py\n"
            "+++ b/src/keep.py\n"
            "@@ -1 +1 @@\n"
            "-0\n"
            "+1\n"
        )

        hidden = patch_paths(quoted_hunk + mnemonic_hunk + spaced_hunk)
        self.assertEqual(
            hidden,
            {"café.test.ts", "tests/mnemonic.py", "dir b/test_app.py"},
        )
        filtered = without_paths(
            quoted_hunk + mnemonic_hunk + spaced_hunk + keep_hunk,
            hidden,
        )
        self.assertEqual(filtered, keep_hunk)


class GradingTest(unittest.TestCase):
    def test_statuses_and_pytest_parsing_preserve_ids_and_skip_summaries(self) -> None:
        raw_log = (
            "\x1b[32mPASSED\x1b[0m tests/t.py::test_fn[a b] - extra info\r\n"
            "\x1b[33mXFAIL\x1b[0m tests/t.py::test_xfail - known\r\n"
            "XPASS tests/t.py::test_xpass\r\n"
            "SKIPPED [2] tests/t.py:10: optional dep missing\r\n"
            "SKIPPED tests/t.py::test_skipped - reason\r\n"
            "\x1b[31mFAILED\x1b[0m tests/t.py::test_bad - AssertionError\r\n"
            "ERROR tests/t.py::test_err - fixture failure\r\n"
        )
        with tempfile.TemporaryDirectory(prefix="coral-swe-parse-") as raw:
            out = Path(raw)
            _seed_grade_out(out, log=raw_log)
            statuses = _statuses(_make_issue(), out)
            saved = json.loads((out / "status.json").read_text(encoding="utf-8"))

        expected = {
            "tests/t.py::test_fn[a b]": "pass",
            "tests/t.py::test_xfail": "pass",
            "tests/t.py::test_xpass": "pass",
            "tests/t.py::test_skipped": "skip",
            "tests/t.py::test_bad": "fail",
            "tests/t.py::test_err": "fail",
        }
        self.assertEqual(statuses, expected)
        self.assertEqual(saved, expected)
        self.assertNotIn("[2]", statuses)
        self.assertEqual(parse_pytest("SKIPPED [12] tests/t.py:5: reason\n"), {})

    def test_status_resolves_unique_truncated_ids_and_rejects_ambiguous_ones(
        self,
    ) -> None:
        statuses = {
            "tests/t.py::test_fn[a b]": "PASS",
            "tests/t.py::test_ambig[x 1]": "pass",
            "tests/t.py::test_ambig[x 2]": "fail",
        }
        self.assertEqual(_status("tests/t.py::test_fn[a b]", statuses), "pass")
        self.assertEqual(_status("tests/t.py::test_fn[a", statuses), "pass")
        self.assertIsNone(_status("tests/t.py::test_ambig[x", statuses))
        self.assertIsNone(_status("tests/t.py::test_missing", statuses))

    def test_judge_handles_patch_timeout_and_rebuild_failures(self) -> None:
        issue = _make_issue()
        cases = [
            (
                "test_patch_failed_even_on_timeout",
                dict(test_code=1, model_code=0, rebuild_code=0, log=""),
                True,
                "ungraded",
                "hidden tests did not apply",
            ),
            (
                "missing_test_patch_code",
                dict(test_code=None, model_code=0, rebuild_code=0, log=""),
                False,
                "ungraded",
                "hidden tests did not apply",
            ),
            (
                "model_patch_failed",
                dict(test_code=0, model_code=1, rebuild_code=0, log=""),
                False,
                "failed",
                "change did not apply",
            ),
            (
                "timed_out",
                dict(test_code=0, model_code=0, rebuild_code=0, log=""),
                True,
                "failed",
                "30 minutes",
            ),
            (
                "empty_log_clean_rebuild",
                dict(test_code=0, model_code=0, rebuild_code=0, log=""),
                False,
                "failed",
                "no results",
            ),
            (
                "empty_log_failed_rebuild",
                dict(test_code=0, model_code=0, rebuild_code=2, log=""),
                False,
                "ungraded",
                "rebuild exited with 2",
            ),
            (
                "missing_log_file",
                dict(test_code=0, model_code=0, rebuild_code=0, log=None),
                False,
                "ungraded",
                "could not be read",
            ),
        ]
        with tempfile.TemporaryDirectory(prefix="coral-swe-judge-err-") as raw:
            root = Path(raw)
            for name, seed_kwargs, timed_out, verdict, detail_part in cases:
                with self.subTest(case=name):
                    out = root / name
                    _seed_grade_out(out, **seed_kwargs)
                    grade = _judge(issue, out, timed_out=timed_out)
                    self.assertEqual(grade.verdict, verdict)
                    self.assertIn(detail_part, grade.detail)

    def test_judge_scores_target_and_preservation_outcomes(self) -> None:
        issue = _make_issue()
        cases = [
            (
                "all_pass_resolved",
                "PASSED tests/t.py::test_fix\nPASSED tests/t.py::test_keep\n",
                "resolved",
                "1/1 target tests pass, 0 broken and 0 missing of 1 others",
            ),
            (
                "failing_target_with_preservation_passing",
                "FAILED tests/t.py::test_fix\nPASSED tests/t.py::test_keep\n",
                "failed",
                "0/1 target tests pass, 0 broken and 0 missing of 1 others",
            ),
            (
                "broken_preservation_test",
                "PASSED tests/t.py::test_fix\nFAILED tests/t.py::test_keep\n",
                "failed",
                "1/1 target tests pass, 1 broken and 0 missing of 1 others",
            ),
            (
                "missing_preservation_test",
                "PASSED tests/t.py::test_fix\n",
                "failed",
                "1/1 target tests pass, 0 broken and 1 missing of 1 others",
            ),
        ]
        with tempfile.TemporaryDirectory(prefix="coral-swe-judge-ok-") as raw:
            root = Path(raw)
            for name, log, verdict, detail in cases:
                with self.subTest(case=name):
                    out = root / name
                    _seed_grade_out(out, log=log)
                    grade = _judge(issue, out, timed_out=False)
                    self.assertEqual(grade.verdict, verdict)
                    self.assertEqual(grade.detail, detail)

    def test_write_commands_outputs_python_and_custom_print_scripts(self) -> None:
        py_issue = _make_issue(
            extra_row={
                "rebuild_cmds": ["pip install -e ."],
                "test_cmds": ["pytest -rA tests/t.py"],
                "print_cmds": [],
            }
        )
        js_issue = _make_issue(
            log_parser="def parse(log): return {}\n",
            extra_row={
                "rebuild_cmds": json.dumps(["npm ci", "npm run build"]),
                "test_cmds": ["npm test -- --reporter=json > report.json"],
                "print_cmds": ["cat report.json"],
            },
        )
        with tempfile.TemporaryDirectory(prefix="coral-swe-cmds-") as raw:
            py_dir = Path(raw) / "py"
            js_dir = Path(raw) / "js"
            py_dir.mkdir()
            js_dir.mkdir()

            _write_commands(py_issue, py_dir)
            self.assertEqual(
                (py_dir / "tests-only.sh").read_text(encoding="utf-8"),
                "pytest -rA tests/t.py\n",
            )
            self.assertEqual(
                (py_dir / "test.sh").read_text(encoding="utf-8"),
                "bash /w/tests-only.sh > testlog.out 2>&1\n",
            )
            self.assertEqual(
                (py_dir / "print.sh").read_text(encoding="utf-8"),
                "cat testlog.out\n",
            )
            self.assertEqual(
                (py_dir / "rebuild.sh").read_text(encoding="utf-8"),
                "pip install -e .\n",
            )
            self.assertEqual(
                (py_dir / "parser.py").read_text(encoding="utf-8"),
                "pytest",
            )

            _write_commands(js_issue, js_dir)
            self.assertFalse((js_dir / "tests-only.sh").exists())
            self.assertEqual(
                (js_dir / "rebuild.sh").read_text(encoding="utf-8"),
                "npm ci ; npm run build\n",
            )
            self.assertEqual(
                (js_dir / "test.sh").read_text(encoding="utf-8"),
                "npm test -- --reporter=json > report.json\n",
            )
            self.assertEqual(
                (js_dir / "print.sh").read_text(encoding="utf-8"),
                "cat report.json\n",
            )
            self.assertEqual(
                (js_dir / "parser.py").read_text(encoding="utf-8"),
                "def parse(log): return {}\n",
            )


class RolloutAndReportTest(unittest.TestCase):
    def test_telling_lines_falls_back_on_short_fixes_and_unwraps_nested_patches(
        self,
    ) -> None:
        # fewer than 3 lines >= 40 chars forces fallback to the 16-char threshold
        short_patch = (
            "+++ b/src/app.py\n"
            "+first added line long enough for forty characters\n"
            "+second added line long enough for forty characters\n"
            "+medium line >= 16\n"
            "+another medium one\n"
            "+tiny\n"
            "-removed line long enough to exceed forty characters\n"
        )
        self.assertEqual(
            telling_lines(short_patch),
            sorted(
                [
                    "first added line long enough for forty characters",
                    "second added line long enough for forty characters",
                    "medium line >= 16",
                    "another medium one",
                ]
            ),
        )

        # nested .patch context lines start w/ single "+" and must not leak-match
        nested_patch = (
            "+++ b/patches/fix.patch\n"
            "+ context line from untouched upstream code that is over forty chars\n"
            "+-removed nested line from upstream code that is over forty chars\n"
            "++nested addition alpha that is definitely over forty characters\n"
            "++nested addition beta that is definitely over forty characters\n"
            "+++ b/src/follow.py\n"
            "+regular addition gamma that is definitely over forty characters\n"
        )
        self.assertEqual(
            telling_lines(nested_patch),
            sorted(
                [
                    "nested addition alpha that is definitely over forty characters",
                    "nested addition beta that is definitely over forty characters",
                    "regular addition gamma that is definitely over forty characters",
                ]
            ),
        )

    def test_read_events_handles_valid_noise_unterminated_and_missing_result(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="coral-swe-events-") as raw:
            out = Path(raw) / "ok"
            out.mkdir()
            (out / "result.json").write_text(
                json.dumps(
                    {
                        "status": "completed",
                        "error": None,
                        "usage": {"inputTokens": 120, "outputTokens": 45},
                    }
                ),
                encoding="utf-8",
            )
            # trailing partial event without newline mimics a killed container
            (out / "events.ndjson").write_text(
                "\n".join(
                    [
                        json.dumps({"type": "usage", "tokens": 100}),
                        json.dumps({"type": "tool_call", "name": "read_file"}),
                        json.dumps({"type": "tool_call", "name": "edit_file"}),
                        json.dumps({"type": "tool_call", "name": "read_file"}),
                        json.dumps({"type": "tool_result", "error": ""}),
                        json.dumps({"type": "tool_result", "error": "boom"}),
                        "non-json container warning",
                        "[1, 2, 3]",
                        json.dumps({"type": "usage", "tokens": 80}),
                    ]
                )
                + '\n{"type":"usage","tokens":81}',
                encoding="utf-8",
            )
            parsed = _read_events(out)
            self.assertEqual(parsed["status"], "completed")
            self.assertEqual(parsed["rounds"], 2)
            self.assertEqual(parsed["tools"], {"read_file": 2, "edit_file": 1})
            self.assertEqual(parsed["failed_calls"], 1)
            self.assertEqual(
                parsed["usage"], {"inputTokens": 120, "outputTokens": 45}
            )

            missing = Path(raw) / "missing"
            missing.mkdir()
            (missing / "result.json").write_text("{corrupt", encoding="utf-8")
            fallback = _read_events(missing)
            self.assertEqual(fallback["status"], "missing")
            self.assertEqual(fallback["rounds"], 0)
            self.assertEqual(fallback["tools"], {})
            self.assertEqual(fallback["failed_calls"], 0)
            self.assertIsNone(fallback["usage"])

    def test_finish_verdict_accounting_for_missing_empty_timeout_and_errors(
        self,
    ) -> None:
        issue = _make_issue()
        cases = [
            (
                "missing_result_empty_patch",
                {"status": "missing", "error": None, "timed_out": False},
                "",
                "ungraded",
                "agent run broke",
            ),
            (
                "completed_empty_patch",
                {"status": "completed", "error": None, "timed_out": False},
                "",
                "failed",
                "no change was made",
            ),
            (
                "timed_out_ignores_partial_patch",
                {"status": "completed", "error": None, "timed_out": True},
                "diff --git a/x.py b/x.py\n",
                "ungraded",
                "4 hours",
            ),
            (
                "provider_error_is_ungraded",
                {
                    "status": "failed",
                    "error": "Ollama API error: 500",
                    "timed_out": False,
                },
                "",
                "ungraded",
                "Ollama failed: Ollama API error: 500",
            ),
            (
                "model_error_empty_patch_is_failed",
                {
                    "status": "failed",
                    "error": "length_limit",
                    "timed_out": False,
                },
                "",
                "failed",
                "no change was made: length_limit",
            ),
        ]

        with tempfile.TemporaryDirectory(prefix="coral-swe-finish-") as raw:
            root = Path(raw)
            for name, facts, patch_text, verdict, detail_part in cases:
                with self.subTest(case=name):
                    out = root / name
                    (out / "out").mkdir(parents=True)
                    (out / "out" / "model.patch").write_text(
                        patch_text, encoding="utf-8"
                    )
                    with (
                        patch("coral_dev_tools.swe_bench.rollout.grade") as grade,
                        contextlib.redirect_stdout(io.StringIO()),
                    ):
                        _finish(issue, out, facts)
                    grade.assert_not_called()
                    outcome = json.loads(
                        (out / "outcome.json").read_text(encoding="utf-8")
                    )
                    self.assertEqual(outcome["verdict"], verdict)
                    self.assertIn(detail_part, outcome["detail"])

    def test_wilson_and_unknown_issue_selection(self) -> None:
        self.assertEqual(wilson(0, 0), (0.0, 1.0))
        low, high = wilson(5, 10)
        self.assertAlmostEqual(low + high, 1.0, places=6)
        self.assertGreater(low, 0.2)
        self.assertLess(low, 0.25)

        with tempfile.TemporaryDirectory(prefix="coral-swe-select-") as raw:
            with self.assertRaises(SystemExit) as ctx:
                _select_issues(Path(raw), ["nonexistent__issue-999"])
            self.assertIn("nonexistent__issue-999", str(ctx.exception))

    def test_render_report_excludes_ungraded_dropped_and_warns_on_few_tests(
        self,
    ) -> None:
        listing = read_issue_list()["issues"]
        js_issues = [entry for entry in listing if entry["language"] == "JavaScript"]
        py_issues = [entry for entry in listing if entry["language"] == "Python"]
        resolved_id, failed_id, ungraded_id = (
            js_issues[0]["id"],
            js_issues[1]["id"],
            py_issues[0]["id"],
        )
        seeded = {
            resolved_id: {
                "verdict": "resolved",
                "status": "completed",
                "rounds": 4,
                "seconds": 120,
                "detail": "1/1 target tests pass",
            },
            failed_id: {
                "verdict": "failed",
                "status": "iteration_limited",
                "rounds": 100,
                "seconds": 600,
                "detail": "err | line1\nline2",
            },
            ungraded_id: {
                "verdict": "ungraded",
                "status": "missing",
                "rounds": 1,
                "seconds": 30,
                "detail": "the agent run broke",
            },
            # dropped or unlisted issue on disk must not inflate ungraded
            "dropped__issue-0": {
                "verdict": "resolved",
                "status": "completed",
                "rounds": 2,
                "seconds": 60,
                "detail": "ignored",
            },
        }
        with tempfile.TemporaryDirectory(prefix="coral-swe-report-") as raw:
            work = Path(raw)
            run_root = work / "runs" / "pilot-1"
            run_root.mkdir(parents=True)
            (run_root / "settings.json").write_text(
                json.dumps({"model": "test-model", "window": 32768}),
                encoding="utf-8",
            )
            for issue_id, payload in seeded.items():
                folder = run_root / issue_id
                folder.mkdir()
                (folder / "outcome.json").write_text(
                    json.dumps(payload), encoding="utf-8"
                )
            grade_dir = run_root / resolved_id / "grade"
            grade_dir.mkdir()
            (grade_dir / "status.json").write_text(
                json.dumps({f"t{i}": "pass" for i in range(50)}), encoding="utf-8"
            )
            ref_dir = work / "checks" / resolved_id / "fix-1"
            ref_dir.mkdir(parents=True)
            (ref_dir / "status.json").write_text(
                json.dumps({f"t{i}": "pass" for i in range(100)}), encoding="utf-8"
            )

            report = render_report(run_root)
            pending = len(listing) - 3
            self.assertIn("# test-model, 32,768 token window", report)
            self.assertIn("- JavaScript: 1/2 resolved", report)
            self.assertIn("- all: 1/2 resolved", report)
            self.assertNotIn("- Python:", report)
            self.assertIn(f"- INCOMPLETE: {pending} not run, 1 ungraded", report)
            self.assertIn(r"err \| line1 line2", report)
            self.assertIn("failed (iteration_limited)", report)
            self.assertNotIn("dropped__issue-0", report)
            self.assertIn(
                f"- WARNING: {resolved_id} was graded on 50 tests, "
                "but the real fix ran 100",
                report,
            )


if __name__ == "__main__":
    unittest.main()
