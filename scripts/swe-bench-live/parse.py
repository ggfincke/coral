# scripts/swe-bench-live/parse.py
# run a dataset log parser on one test log, inside a container w/o a network

import json
import re
from pathlib import Path

ANSI = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")

namespace: dict = {}
exec(Path("/w/parser.py").read_text(), namespace)
log = Path("/out/log.txt").read_text(errors="ignore")
statuses = namespace["parser"](ANSI.sub("", log).replace("\r", ""))
Path("/out/status.json").write_text(json.dumps(statuses or {}))
