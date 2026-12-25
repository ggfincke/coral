# scripts/lib/coral_dev_tools/swe_bench/dataset.py
# load the pinned SWE-bench-Live issues the pilot uses

from __future__ import annotations

import json
import re
import subprocess
import urllib.request
from dataclasses import dataclass
from pathlib import Path

from coral_dev_tools.swe_bench.containers import ASSETS

ISSUES_FILE = ASSETS / "issues.json"
HUB = "https://huggingface.co"
DIFF_HEADER_RE = re.compile(r"^diff --git a/(.+?) b/(.+)$", re.MULTILINE)


@dataclass(frozen=True)
class Issue:
    id: str
    language: str
    # pull request date, for judging whether a model may have seen the fix
    created: str
    # digest-pinned image reference
    image: str
    # the full dataset row
    row: dict

    # return a list column that some splits store as JSON text
    def lines(self, key: str) -> list[str]:
        value = self.row.get(key)
        return json.loads(value) if isinstance(value, str) else list(value or [])


def read_issue_list() -> dict:
    return json.loads(ISSUES_FILE.read_text())


# return the selected issues with their dataset rows, in list order
def load_issues(work: Path) -> list[Issue]:
    rows = {
        row["instance_id"]: row
        for row in map(json.loads, (work / "rows.jsonl").read_text().splitlines())
    }
    return [
        Issue(
            entry["id"], entry["language"], entry["created"], entry["image"],
            rows[entry["id"]],
        )
        for entry in read_issue_list()["issues"]
    ]


# download the pinned rows and pull every image by digest
def prepare(work: Path) -> None:
    import pyarrow.parquet

    listing = read_issue_list()
    wanted = {entry["id"] for entry in listing["issues"]}
    rows = []
    for source in listing["sources"]:
        # every revision reuses the same file names
        dataset = source["dataset"].replace("/", "__")
        downloads = work / "downloads" / dataset / source["revision"]
        downloads.mkdir(parents=True, exist_ok=True)
        for path in _split_files(source):
            target = downloads / Path(path).name
            if not target.exists():
                url = f"{HUB}/datasets/{source['dataset']}/resolve"
                partial = target.with_suffix(".partial")
                urllib.request.urlretrieve(
                    f"{url}/{source['revision']}/{path}", partial
                )
                partial.rename(target)
            table = pyarrow.parquet.read_table(target).to_pylist()
            rows += [row for row in table if row["instance_id"] in wanted]
    missing = wanted - {row["instance_id"] for row in rows}
    if missing:
        raise SystemExit(f"Not in the pinned dataset: {', '.join(sorted(missing))}")
    (work / "rows.jsonl").write_text(
        "".join(json.dumps(row, default=str) + "\n" for row in rows)
    )
    for entry in listing["issues"]:
        print(f"pulling {entry['id']}", flush=True)
        subprocess.run(["docker", "pull", "-q", entry["image"]], check=True)


def _split_files(source: dict) -> list[str]:
    url = f"{HUB}/api/datasets/{source['dataset']}/tree/{source['revision']}/data"
    with urllib.request.urlopen(url) as reply:
        files = [entry["path"] for entry in json.load(reply)]
    return [path for path in files if path.startswith(f"data/{source['split']}-")]


def patch_paths(patch: str) -> set[str]:
    return {path for pair in DIFF_HEADER_RE.findall(patch) for path in pair}


# return a patch without the files that another patch owns
def without_paths(patch: str, dropped: set[str]) -> str:
    parts = re.split(r"(?m)^(?=diff --git )", patch)
    return "".join(
        part for part in parts if part and not patch_paths(part) & dropped
    )
