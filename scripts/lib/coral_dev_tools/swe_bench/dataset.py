# scripts/lib/coral_dev_tools/swe_bench/dataset.py
# load the pinned SWE-bench-Live issues the pilot uses

from __future__ import annotations

import json
import posixpath
import re
import subprocess
import urllib.request
from dataclasses import dataclass
from pathlib import Path

from coral_dev_tools.swe_bench.containers import ASSETS, PYTHON_IMAGE

ISSUES_FILE = ASSETS / "issues.json"
HUB = "https://huggingface.co"
C_ESCAPES = {
    "\\": b"\\",
    '"': b'"',
    "a": b"\a",
    "b": b"\b",
    "f": b"\f",
    "n": b"\n",
    "r": b"\r",
    "t": b"\t",
    "v": b"\v",
}
# extended header prefixes: (literal prefix, whether to strip one leading path segment)
HEADER_PREFIXES = (
    ("rename from ", False),
    ("rename to ", False),
    ("copy from ", False),
    ("copy to ", False),
    ("--- ", True),
    ("+++ ", True),
)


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
    print("pulling python helper", flush=True)
    subprocess.run(["docker", "pull", "-q", PYTHON_IMAGE], check=True)
    for entry in listing["issues"]:
        print(f"pulling {entry['id']}", flush=True)
        subprocess.run(["docker", "pull", "-q", entry["image"]], check=True)


def _split_files(source: dict) -> list[str]:
    url = f"{HUB}/api/datasets/{source['dataset']}/tree/{source['revision']}/data"
    with urllib.request.urlopen(url) as reply:
        files = [entry["path"] for entry in json.load(reply)]
    return [path for path in files if path.startswith(f"data/{source['split']}-")]


def patch_paths(patch: str) -> set[str]:
    paths: set[str] = set()
    for part in re.split(r"(?m)^(?=diff --git )", patch):
        if part:
            paths |= _section_paths(part)
    return paths


# return a patch without the files that another patch owns
def without_paths(patch: str, dropped: set[str]) -> str:
    parts = re.split(r"(?m)^(?=diff --git )", patch)
    return "".join(
        part for part in parts if part and not _section_paths(part) & dropped
    )


def _section_paths(section: str) -> set[str]:
    # git leaves other line separators in a path as they are
    lines = section.split("\n")
    explicit: set[str] = set()
    has_git_header = lines[0].startswith("diff --git ")
    for line in lines[1 if has_git_header else 0 :]:
        # stop before hunk bodies so deleted "--" or added "++" lines never match
        if line.startswith(("@@ ", "GIT binary patch", "Binary files ")):
            break
        for prefix, strip_prefix in HEADER_PREFIXES:
            if line.startswith(prefix):
                path = _unquote_path(line[len(prefix) :], strip_prefix=strip_prefix)
                if path:
                    explicit.add(path)
                break
    if not has_git_header:
        return explicit
    header = lines[0][len("diff --git ") :]
    return explicit | _git_header_paths(header, allow_fallback=not explicit)


def _git_header_paths(header: str, *, allow_fallback: bool) -> set[str]:
    if header.startswith('"'):
        parsed = _read_quoted(header)
        if parsed and parsed[1].startswith(" "):
            left = _normalize_path(parsed[0], strip_prefix=True)
            right = _unquote_path(parsed[1][1:], strip_prefix=True)
            return {path for path in (left, right) if path}
        return set()
    if header.endswith('"') and ' "' in header:
        # unquoted git paths cannot hold quotes, so the first ' "' splits the pair
        raw_left, _, raw_right = header.partition(' "')
        left = _unquote_path(raw_left, strip_prefix=True)
        right = _unquote_path('"' + raw_right, strip_prefix=True)
        return {path for path in (left, right) if path}
    idx = header.find(" ")
    while idx != -1:
        left = _unquote_path(header[:idx], strip_prefix=True)
        right = _unquote_path(header[idx + 1 :], strip_prefix=True)
        if left and left == right:
            return {left}
        idx = header.find(" ", idx + 1)
    if allow_fallback:
        match = re.match(r"^[^/\s]+/(.+?) [^/\s]+/(.+)$", header)
        if match:
            return {
                path
                for path in (
                    _normalize_path(match.group(1), strip_prefix=False),
                    _normalize_path(match.group(2), strip_prefix=False),
                )
                if path
            }
    return set()


def _unquote_path(raw: str, *, strip_prefix: bool) -> str | None:
    if raw.startswith('"'):
        parsed = _read_quoted(raw)
        if parsed is None:
            return None
        path = parsed[0]
    else:
        # git adds a trailing tab on unquoted ---/+++ lines for paths w/ spaces
        path = raw.split("\t", 1)[0]
    return _normalize_path(path, strip_prefix=strip_prefix)


def _normalize_path(path: str, *, strip_prefix: bool) -> str | None:
    if not path or path == "/dev/null":
        return None
    if strip_prefix:
        _, sep, rest = path.partition("/")
        path = rest if sep else path
    norm = posixpath.normpath(path)
    return None if not path or norm in ("", ".") else norm


def _read_quoted(text: str) -> tuple[str, str] | None:
    buf = bytearray()
    index = 1
    while index < len(text):
        char = text[index]
        if char == '"':
            return buf.decode("utf-8", errors="surrogateescape"), text[index + 1 :]
        if char == "\\":
            if index + 1 >= len(text):
                return None
            nxt = text[index + 1]
            if nxt in C_ESCAPES:
                buf.extend(C_ESCAPES[nxt])
                index += 2
            elif index + 3 < len(text) and all(
                digit in "01234567" for digit in text[index + 1 : index + 4]
            ):
                buf.append(int(text[index + 1 : index + 4], 8))
                index += 4
            else:
                buf.extend(nxt.encode("utf-8", errors="surrogateescape"))
                index += 2
        else:
            buf.extend(char.encode("utf-8", errors="surrogateescape"))
            index += 1
    return None
