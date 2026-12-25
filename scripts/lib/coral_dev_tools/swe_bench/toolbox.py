# scripts/lib/coral_dev_tools/swe_bench/toolbox.py
# host files that let Coral run inside an issue's image & reach Ollama

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
from collections.abc import Iterator
from pathlib import Path

from coral_dev_tools.swe_bench.containers import ASSETS

CORAL_ROOT = ASSETS.parents[1]
OLLAMA = "127.0.0.1:11434"
# a static build, since a distribution's own ripgrep may need a newer glibc
RIPGREP_URL = (
    "https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/"
    "ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz"
)
RIPGREP_SHA256 = "54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0"


def install_ripgrep(work: Path) -> None:
    target = _ripgrep(work)
    if target.exists():
        return
    with urllib.request.urlopen(RIPGREP_URL) as reply:
        archive = reply.read()
    if hashlib.sha256(archive).hexdigest() != RIPGREP_SHA256:
        raise SystemExit("The ripgrep download does not match its checksum.")
    target.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(archive)) as files:
        member = next(m for m in files.getmembers() if Path(m.name).name == "rg")
        binary = files.extractfile(member)
        if not binary:
            raise SystemExit("The ripgrep download holds no program.")
        target.write_bytes(binary.read())
    target.chmod(0o755)


def _ripgrep(work: Path) -> Path:
    return work / "tools" / "bin" / "rg"


# return Coral's build folder. Docker would create a missing one, owned by root
def _built_coral() -> Path:
    dist = CORAL_ROOT / "dist"
    if not (dist / "cli" / "main.js").is_file():
        raise SystemExit("Coral is not built. Run npm run build first.")
    return dist


# return the mounts for Node, ripgrep, and Coral's own build
def tool_mounts(work: Path) -> dict[Path, str]:
    node = shutil.which("node")
    atomic = next(
        (p for p in Path("/usr/lib").glob("**/libatomic.so.1") if p.exists()), None
    )
    if not node or not atomic:
        raise SystemExit("The pilot needs Node and libatomic.so.1 on this machine.")
    if not _ripgrep(work).is_file():
        raise SystemExit("ripgrep is missing. Run the prepare command first.")
    if not (CORAL_ROOT / "node_modules").is_dir() or not (
        CORAL_ROOT / "package.json"
    ).is_file():
        raise SystemExit("Coral has no node_modules. Run npm ci first.")
    app = "/opt/coral/app"
    return {
        Path(node).resolve(): "/opt/coral/node",
        atomic.resolve(): "/opt/coral/libatomic.so.1",
        _ripgrep(work).parent: "/opt/coral/bin",
        _built_coral(): f"{app}/dist",
        CORAL_ROOT / "node_modules": f"{app}/node_modules",
        CORAL_ROOT / "package.json": f"{app}/package.json",
    }


# expose Ollama as a socket in the yielded folder, for one run & one model
@contextlib.contextmanager
def ollama_socket(model: str) -> Iterator[Path]:
    # socket paths are limited to about 100 bytes, so stay out of the work folder
    root = os.environ.get("XDG_RUNTIME_DIR") or None
    with tempfile.TemporaryDirectory(prefix="coral-swe-", dir=root) as folder:
        relay = subprocess.Popen(
            ["node", ASSETS / "relay.mjs", f"{folder}/ollama.sock", OLLAMA, model],
            stdout=subprocess.PIPE,
            # Ctrl+C must not cut Ollama off before the agent is stopped
            start_new_session=True,
        )
        try:
            if not relay.stdout or not relay.stdout.readline():
                raise SystemExit("The Ollama relay did not start.")
            yield Path(folder)
        finally:
            relay.terminate()
            try:
                relay.wait(timeout=5)
            except subprocess.TimeoutExpired:
                relay.kill()
                relay.wait()


def ollama_get(path: str) -> dict:
    with urllib.request.urlopen(f"http://{OLLAMA}{path}", timeout=30) as reply:
        return json.load(reply)


# return Coral's source tree, marked when it has changes, & a hash of the build
def coral_revision() -> str:
    build = _build_hash(_built_coral())

    def git(*args: str) -> str:
        done = subprocess.run(
            ["git", "-C", str(CORAL_ROOT), *args],
            capture_output=True,
            text=True,
            check=True,
        )
        return done.stdout.strip()

    dirty = git("status", "--porcelain", "--", "src", "package-lock.json")
    source = git("rev-parse", "HEAD:src") + ("+dirty" if dirty else "")
    return f"{source} dist:{build}"


# the containers run dist, which can be older than src or hold uncommitted work
def _build_hash(dist: Path) -> str:
    digest = hashlib.sha256()
    files = sorted(path for path in dist.rglob("*") if path.is_file())
    for path in [*files, CORAL_ROOT / "package.json", CORAL_ROOT / "package-lock.json"]:
        if not path.is_file():
            continue
        name = path.relative_to(CORAL_ROOT).as_posix()
        content = hashlib.sha256(path.read_bytes()).hexdigest()
        digest.update(f"{name}\0{content}\n".encode())
    return digest.hexdigest()[:16]
