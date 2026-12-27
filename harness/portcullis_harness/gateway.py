"""The real gateway, run locally under `wrangler dev` (workerd, with local D1, Queues and
Durable Objects), for one suite at a time.

The harness writes its own wrangler config into a fresh folder: the gateway's config with the
harness's variables, and state persisted only there. So every run starts from an empty
database, and a developer's `.dev.vars` is never loaded.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import jwt

from .bridge import free_port

REPO = Path(__file__).resolve().parents[2]
GATEWAY = REPO / "packages" / "gateway"
ISSUER = "https://issuer.harness.local"
AGENT = "harness-agent"
REVIEWER = "harness-reviewer"


def strip_jsonc(text: str) -> str:
    """JSON from JSON-with-comments: drops // and /* */ comments outside strings, and trailing commas."""
    out: list[str] = []
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if ch == '"':
            j = i + 1
            while j < n and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
            out.append(text[i : j + 1])
            i = j + 1
        elif text.startswith("//", i):
            while i < n and text[i] != "\n":
                i += 1
        elif text.startswith("/*", i):
            end = text.find("*/", i + 2)
            i = n if end < 0 else end + 2
        else:
            out.append(ch)
            i += 1
    return re.sub(r",(\s*[}\]])", r"\1", "".join(out))


def harness_config(
    port: int, upstreams: Mapping[str, str], secret: str, extra_vars: Mapping[str, str]
) -> dict[str, Any]:
    config: dict[str, Any] = json.loads(strip_jsonc((GATEWAY / "wrangler.jsonc").read_text("utf-8")))
    config.pop("$schema", None)
    config["main"] = str(GATEWAY / config["main"])
    for database in config.get("d1_databases", []):
        database["migrations_dir"] = str(GATEWAY / database["migrations_dir"])
    config.pop("triggers", None)  # no daily anchor during a run
    config["vars"] = {
        "APP_ENV": "local",
        "PUBLIC_URL": f"http://127.0.0.1:{port}",
        "JWT_ISSUER": ISSUER,
        "JWT_SECRET": secret,
        "UPSTREAMS": json.dumps(dict(upstreams)),
        "CACHE_SECONDS": "0",
        **extra_vars,
    }
    return config


@dataclass(frozen=True)
class Gateway:
    url: str
    secret: str

    def token(self, subject: str, roles: list[str]) -> str:
        now = int(time.time())
        claims = {"iss": ISSUER, "aud": self.url, "sub": subject, "roles": roles, "iat": now, "exp": now + 6 * 3600}
        return jwt.encode(claims, self.secret, algorithm="HS256")

    def agent_headers(self, session: str) -> dict[str, str]:
        return {"authorization": f"Bearer {self.token(AGENT, ['agent'])}", "portcullis-session": session}

    def admin(self) -> httpx.Client:
        token = self.token(REVIEWER, ["portcullis:admin"])
        return httpx.Client(base_url=self.url, headers={"authorization": f"Bearer {token}"}, timeout=30)

    def store_policy(self, source: str) -> int:
        with self.admin() as client:
            response = client.put("/api/policies", content=source, headers={"content-type": "application/yaml"})
        if response.status_code != 201:
            raise RuntimeError(f"the gateway refused the policy: {response.status_code} {response.text}")
        version: int = response.json()["version"]
        return version


def _wrangler(*args: str) -> list[str]:
    script = GATEWAY / "node_modules" / "wrangler" / "bin" / "wrangler.js"
    if not script.exists():
        raise RuntimeError("wrangler is not installed: run `pnpm install` at the repository root")
    return [shutil.which("node") or "node", str(script), *args]


def _stop(process: subprocess.Popen[bytes]) -> None:
    if process.poll() is not None:
        return
    if sys.platform == "win32":
        # wrangler starts workerd as a child; stop the whole tree.
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(process.pid)], capture_output=True, check=False)
    else:
        os.killpg(process.pid, signal.SIGTERM)
    try:
        process.wait(timeout=15)
    except subprocess.TimeoutExpired:
        process.kill()


@contextmanager
def run_gateway(
    upstreams: Mapping[str, str],
    extra_vars: Mapping[str, str] | None = None,
    startup_seconds: float = 90,
) -> Iterator[Gateway]:
    """Start a fresh gateway in front of `upstreams`; yields it once it answers."""
    port = free_port()
    secret = secrets.token_urlsafe(48)
    # workerd may hold its files for a moment after it stops; cleanup retries, then gives up quietly.
    with tempfile.TemporaryDirectory(prefix="portcullis-harness-", ignore_cleanup_errors=True) as folder:
        work = Path(folder)
        config = work / "wrangler.json"
        config.write_text(json.dumps(harness_config(port, upstreams, secret, extra_vars or {}), indent=2), "utf-8")
        state = work / "state"
        env = {**os.environ, "WRANGLER_SEND_METRICS": "false", "CI": "1"}
        subprocess.run(
            _wrangler(
                "d1",
                "migrations",
                "apply",
                "portcullis",
                "--local",
                "--config",
                str(config),
                "--persist-to",
                str(state),
            ),
            cwd=work,
            env=env,
            check=True,
            capture_output=True,
        )
        log = (work / "wrangler.log").open("wb")
        process = subprocess.Popen(
            _wrangler(
                "dev",
                "--config",
                str(config),
                "--persist-to",
                str(state),
                "--ip",
                "127.0.0.1",
                "--port",
                str(port),
                "--inspector-port",
                str(free_port()),
                "--show-interactive-dev-session=false",
            ),
            cwd=work,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=sys.platform != "win32",
        )
        gateway = Gateway(url=f"http://127.0.0.1:{port}", secret=secret)
        try:
            _wait_until_up(gateway, process, startup_seconds, work / "wrangler.log")
            yield gateway
        finally:
            _stop(process)
            log.close()
            _remove(state)


def _remove(path: Path, seconds: float = 10) -> None:
    deadline = time.monotonic() + seconds
    while path.exists() and time.monotonic() < deadline:
        shutil.rmtree(path, ignore_errors=True)
        if path.exists():
            time.sleep(0.25)


def _wait_until_up(gateway: Gateway, process: subprocess.Popen[bytes], seconds: float, log: Path) -> None:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"wrangler dev exited:\n{log.read_text('utf-8', errors='replace')[-4000:]}")
        try:
            response = httpx.get(f"{gateway.url}/health", timeout=2)
            if response.status_code == 200:
                return
        except httpx.HTTPError:
            pass
        time.sleep(0.5)
    raise RuntimeError(f"the gateway did not start:\n{log.read_text('utf-8', errors='replace')[-4000:]}")
