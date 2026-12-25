# scripts/lib/coral_dev_tools/swe_bench/containers.py
# run pilot scripts inside an issue's Docker image & read back what they leave

from __future__ import annotations

import contextlib
import json
import os
import signal
import stat
import subprocess
import threading
import time
import uuid
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

ASSETS = Path(__file__).resolve().parents[3] / "swe-bench-live"
# also runs dataset log parsers, which are untrusted code. pinned like the issue
# images, so a pilot can be repeated
PYTHON_IMAGE = (
    "public.ecr.aws/docker/library/python:3.14-slim"
    "@sha256:f57c4c23b985d95deea5bc5249e2f9c8a512b4cc9d5d3fd31900cbd2f5f0a604"
)
# finds leftovers by hand after a crash: docker ps --filter label=...
LABEL = "coral-swe-bench-pilot"
# far above the largest log a pilot has kept, 19 MB
MAX_OUTPUT_BYTES = 256 * 1024 * 1024
POLL_S = 0.5
# one signal can end the docker command before this process sees it
SIGNAL_GRACE_S = 1
KILL_TRIES = 10

# signals received since stop_on_signal began
_signals: list[int] = []


class Stopped(Exception):
    """The user stopped the pilot, so a job has no result.

    It is no OSError or RuntimeError, which grading turns into a result.
    """


class BadOutput(RuntimeError):
    """A container left something other than a plain file of a sane size."""


@dataclass(frozen=True)
class Job:
    image: str
    # what the container runs, with the assets folder at /opt/coral/assets
    command: list[str]
    # new folder, mounted at /out and handed back to the caller's user afterwards.
    # keep host files out of it, because a container can swap them for links
    out: Path
    # read-only mounts, host path -> container path
    mounts: dict[Path, str] = field(default_factory=dict)
    env: dict[str, str] = field(default_factory=dict)
    # docker network, off unless the job must reach the internet
    network: str = "none"
    cpus: int = 4
    memory: str = "16g"
    timeout_s: int = 3600
    tty: bool = True
    # file in out that keeps what the container printed
    console: str = "console.txt"


def interactive(script: str) -> list[str]:
    # the images set up nvm & virtualenvs in .bashrc, which only -i loads
    return ["bash", "-i", f"/opt/coral/assets/{script}"]


# note Ctrl+C & service stops, and let every job end its own container.
# raising instead would let a second Ctrl+C cut that cleanup short
@contextlib.contextmanager
def stop_on_signal() -> Iterator[None]:
    _signals.clear()
    previous = {}
    if threading.current_thread() is threading.main_thread():
        for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            # nohup & background shells ignore some of these on purpose
            if signal.getsignal(number) is not signal.SIG_IGN:
                previous[number] = signal.signal(
                    number, lambda received, _frame: _signals.append(received)
                )
    try:
        yield
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)


def raise_if_stopped() -> None:
    if _signals:
        raise Stopped(_signals[0])


# run one container and return its exit code, or None when it timed out
def run_job(job: Job) -> int | None:
    raise_if_stopped()
    if job.out.is_symlink():
        raise BadOutput(f"{job.out.name} is not a directory")
    job.out.mkdir(parents=True, exist_ok=True)
    name = f"coral-swe-{uuid.uuid4().hex[:12]}"
    args = ["docker", "run", "--rm", "--name", name, "--label", LABEL]
    args += ["--network", job.network, "--cpus", str(job.cpus)]
    args += ["--memory", job.memory, "-e", "TERM=xterm-mono"]
    if job.tty:
        args.append("-t")
    for key, value in job.env.items():
        args += ["-e", f"{key}={value}"]
    for host, target in {ASSETS: "/opt/coral/assets", **job.mounts}.items():
        args += ["-v", f"{host}:{target}:ro"]
    args += ["-v", f"{job.out}:/out", job.image, *job.command]
    with (job.out / job.console).open("xb") as console:
        # its own session, so Ctrl+C reaches the container only through _kill
        docker = subprocess.Popen(
            args,
            stdin=subprocess.DEVNULL,
            stdout=console,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    try:
        code = _wait(docker, job.timeout_s)
    except BaseException:
        _kill(name, docker)
        _reclaim_best_effort(job.out)
        raise
    if code and not _signals:
        time.sleep(SIGNAL_GRACE_S)
    # a job that ended well before the stop keeps its result
    stopped = code != 0 and bool(_signals)
    if code is None or stopped:
        _kill(name, docker)
    if stopped:
        _reclaim_best_effort(job.out)
        raise_if_stopped()
    _reclaim(job.out)
    return code


def _reclaim_best_effort(out: Path) -> None:
    try:
        _reclaim(out)
    except (OSError, subprocess.SubprocessError) as error:
        print(f"could not take back {out}: {error}", flush=True)


# return the exit code, or None when the time is up or the pilot is stopping
def _wait(docker: subprocess.Popen, limit_s: float) -> int | None:
    deadline = time.monotonic() + limit_s
    while not _signals and time.monotonic() < deadline:
        with contextlib.suppress(subprocess.TimeoutExpired):
            return docker.wait(timeout=POLL_S)
    return docker.poll()


def _kill(name: str, docker: subprocess.Popen) -> None:
    # a container that is still starting cannot be killed yet, so ask again
    for _ in range(KILL_TRIES):
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            subprocess.run(
                ["docker", "kill", name],
                capture_output=True,
                timeout=15,
                start_new_session=True,
            )
        with contextlib.suppress(subprocess.TimeoutExpired):
            docker.wait(timeout=2)
            return
    docker.kill()
    docker.wait()
    print(f"{name} may still run, check docker ps", flush=True)


def _reclaim(out: Path) -> None:
    # containers write as root, which would leave files the caller cannot edit
    owner = f"{os.getuid()}:{os.getgid()}"
    args = ["docker", "run", "--rm", "--network", "none", "-v", f"{out}:/out"]
    args += [PYTHON_IMAGE, "chown", "-R", owner, "/out"]
    # a service stop signals this command too, and must not cost a finished run
    for last_try in (False, True):
        done = subprocess.run(
            args,
            capture_output=True,
            check=last_try,
            timeout=300,
            start_new_session=True,
        )
        if done.returncode == 0:
            return


# read a file a container could have replaced, or None when there is none
def read_output(path: Path) -> bytes | None:
    try:
        # a plain open would follow a link to a host file, or hang on a pipe
        file = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise BadOutput(f"{path.name} is not a readable file") from error
    try:
        found = os.fstat(file)
        if not stat.S_ISREG(found.st_mode):
            raise BadOutput(f"{path.name} is not a plain file")
        if found.st_size > MAX_OUTPUT_BYTES:
            raise BadOutput(f"{path.name} is too large, {found.st_size:,} bytes")
        with os.fdopen(file, "rb", closefd=False) as reader:
            data = reader.read(MAX_OUTPUT_BYTES + 1)
        if len(data) > MAX_OUTPUT_BYTES:
            raise BadOutput(f"{path.name} is too large, over {MAX_OUTPUT_BYTES:,} bytes")
        return data
    finally:
        os.close(file)


# read_output as text, with the newlines Path.read_text would return
def read_output_text(path: Path, errors: str = "ignore") -> str | None:
    data = read_output(path)
    if data is None:
        return None
    text = data.decode(errors=errors)
    return text.replace("\r\n", "\n").replace("\r", "\n")


# read a saved JSON object. one that is damaged counts as not there
def load_json(path: Path) -> dict | None:
    try:
        value = json.loads(read_output(path) or b"")
    except (BadOutput, ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


# write whole or not at all without following links at the temp or target path
def save_json(path: Path, value: Any) -> None:
    partial = path.with_name(
        f".{path.name}.partial.{os.getpid()}.{threading.get_ident()}"
    )
    partial.unlink(missing_ok=True)
    fd = os.open(
        partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as writer:
            writer.write(json.dumps(value, indent=2))
        partial.replace(path)
    except BaseException:
        partial.unlink(missing_ok=True)
        raise
