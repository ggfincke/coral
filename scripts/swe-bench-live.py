#!/usr/bin/env python3
# scripts/swe-bench-live.py
# run Coral on real GitHub issues from SWE-bench-Live

from pathlib import Path
import sys


sys.path.insert(0, str(Path(__file__).resolve().parent / "lib"))

from coral_dev_tools.swe_bench.cli import main


if __name__ == "__main__":
    raise SystemExit(main())
