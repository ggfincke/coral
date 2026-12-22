# scripts/lib/coral_dev_tools/swe_bench/containers.py
# run pilot scripts inside an issue's Docker image

from __future__ import annotations

import os
import subprocess
import uuid
from dataclasses import dataclass, field
from pathlib import Path

ASSETS = Path(__file__).resolve().parents[3] / "swe-bench-live"
# also runs dataset log parsers, which are untrusted code
PYTHON_IMAGE = "public.ecr.aws/docker/library/python:3.14-slim"
# lets a stopped pilot find its own containers
LABEL = "coral-swe-bench-pilot"


@dataclass(frozen=True)
class Job:
    image: str
    # what the container runs, with the assets folder at /opt/coral/assets
    command: list[str]
    # mounted at /out and handed back to the caller's user afterwards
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


# run one container and return its exit code, or None when it timed out
def run_job(job: Job) -> int | None:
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
    with (job.out / job.console).open("wb") as console:
        try:
            return subprocess.run(
                args,
                stdin=subprocess.DEVNULL,
                stdout=console,
                stderr=subprocess.STDOUT,
                timeout=job.timeout_s,
                check=False,
            ).returncode
        except subprocess.TimeoutExpired:
            subprocess.run(["docker", "kill", name], capture_output=True)
            return None
        finally:
            _reclaim(job.out)


def _reclaim(out: Path) -> None:
    # containers write as root, which would leave files the caller cannot edit
    owner = f"{os.getuid()}:{os.getgid()}"
    subprocess.run(
        ["docker", "run", "--rm", "--network", "none", "-v", f"{out}:/out"]
        + [PYTHON_IMAGE, "chown", "-R", owner, "/out"],
        capture_output=True,
        check=True,
    )

