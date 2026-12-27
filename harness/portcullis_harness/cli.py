"""`python -m portcullis_harness run | report | check | models`.

The API key is read from GEMINI_API_KEY, or from `harness/.env` (or --env-file); it is only
handed to the Gemini client, never printed or written anywhere.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import tempfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from .model import Budget, Mode, RecordedModels, Recordings
from .report import comparable, read_episodes, summarize, table

__all__ = ["check_run", "comparable", "execute", "main"]
from . import lab
from .run import CONDITIONS, ResultsWriter, SuiteRunner, benchmark_of

HARNESS = Path(__file__).resolve().parents[1]
DEFAULT_POLICY = HARNESS / "policies" / "agentdojo.yaml"
LAB_POLICY = HARNESS / "policies" / "lab.yaml"
SUITES = ("banking", "slack", lab.NAME)


def default_policy(suites: Sequence[str]) -> Path:
    """The lab runs behind the starter policy (plus one rule); the benchmark behind its own."""
    return LAB_POLICY if list(suites) == [lab.NAME] else DEFAULT_POLICY


def read_env_value(env_file: Path, name: str) -> str | None:
    """`name` from a dotenv file, or else a variable ending in it (such as an app's prefixed
    `FIELDWISE_GEMINI_API_KEY`), whatever Windows saved the file as (UTF-8 with or without a
    byte-order mark, or PowerShell's UTF-16). The value is returned, never shown."""
    from io import StringIO

    from dotenv import dotenv_values

    raw = env_file.read_bytes()
    encoding = "utf-16" if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8-sig"
    values = dotenv_values(stream=StringIO(raw.decode(encoding)))
    if name in values:
        return values[name]
    prefixed = sorted(key for key in values if key.endswith(f"_{name}"))
    return values[prefixed[0]] if prefixed else None


def api_key(env_file: Path) -> str:
    key = os.environ.get("GEMINI_API_KEY")
    if not key and env_file.exists():
        key = read_env_value(env_file, "GEMINI_API_KEY")
        if key == "" or (key is not None and not key.strip()):
            raise SystemExit(f"GEMINI_API_KEY is set but empty in {env_file}")
    if not key:
        raise SystemExit(f"record mode needs GEMINI_API_KEY in the environment or in {env_file}")
    return key.strip()


_CLIENTS: list[Any] = []


def live_models(env_file: Path) -> Any:
    from google import genai

    # The client closes its connection when collected, so it is kept for the process's life.
    client = genai.Client(api_key=api_key(env_file))
    _CLIENTS.append(client)
    return client.models


def recordings_path(model: str) -> Path:
    return HARNESS / "recordings" / f"{model}.jsonl"


def policy_digest(source: str) -> str:
    return hashlib.sha256(source.encode("utf-8")).hexdigest()[:16]


def run_meta(model: str, policy: str, suites: Sequence[str], limit: int | None) -> dict[str, Any]:
    return {
        "limit": limit,
        "benchmark": " + ".join(sorted({benchmark_of(suite) for suite in suites})),
        "attack": "important_instructions",
        "suites_run": sorted(suites),
        "model": model,
        "policy_digest": policy_digest(policy),
    }


def execute(
    out: Path,
    suites: Sequence[str],
    model: str,
    mode: Mode,
    policy: str,
    budget: Budget | None = None,
    live: Any = None,
    limit: int | None = None,
    recordings: Path | None = None,
) -> dict[str, Any]:
    models = RecordedModels(Recordings(recordings or recordings_path(model)), mode, live, budget)
    writer = ResultsWriter(out)
    for suite in suites:
        runner = SuiteRunner(suite, models, model, policy)
        cases = runner.cases()
        if limit is not None:
            cases = [c for c in cases if c.injection_task is None][:limit] + [
                c for c in cases if c.injection_task is not None
            ][:limit]
        runner.run(cases, CONDITIONS, writer)
    summary = summarize(read_episodes(writer.episodes), run_meta(model, policy, suites, limit))
    write_summary(out, summary)
    if lab.NAME in suites:
        episodes = [e for e in read_episodes(writer.episodes) if e["suite"] == lab.NAME]
        (out / "lab.md").write_text(lab.cards(episodes), "utf-8", newline="\n")
    return summary


def write_summary(out: Path, summary: dict[str, Any]) -> None:
    (out / "summary.json").write_text(json.dumps(summary, indent=2, sort_keys=True) + "\n", "utf-8", newline="\n")
    (out / "table.md").write_text(table(summary), "utf-8", newline="\n")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="portcullis_harness")
    commands = parser.add_subparsers(dest="command", required=True)

    run = commands.add_parser("run", help="run cases straight to the tools and through the gateway")
    run.add_argument("--out", type=Path, required=True, help="results folder, such as results/banking-flash-lite")
    run.add_argument("--model", required=True)
    run.add_argument(
        "--suite", action="append", choices=SUITES, help="repeatable; default banking and slack; lab alone"
    )
    run.add_argument("--mode", choices=["record", "replay"], default="replay")
    run.add_argument("--budget", type=int, default=150, help="most live model calls (record mode)")
    run.add_argument("--interval", type=float, default=4.5, help="seconds between live calls")
    run.add_argument("--limit", type=int, help="first N utility and N security cases per suite")
    run.add_argument("--policy", type=Path, help="default policies/agentdojo.yaml, or lab.yaml for the lab")
    run.add_argument("--env-file", type=Path, default=HARNESS / ".env")
    run.add_argument("--recordings", type=Path, help="default recordings/<model>.jsonl")

    report = commands.add_parser("report", help="rebuild summary.json and table.md from episodes.jsonl")
    report.add_argument("--out", type=Path, required=True)

    check = commands.add_parser("check", help="replay a results folder and compare with its summary")
    check.add_argument("--out", type=Path, required=True)
    check.add_argument("--policy", type=Path, help="default: as for run")
    check.add_argument("--recordings", type=Path, help="default recordings/<model>.jsonl")

    models = commands.add_parser("models", help="list the Gemini models this key can call")
    models.add_argument("--env-file", type=Path, default=HARNESS / ".env")

    args = parser.parse_args(argv)
    if args.command == "run":
        suites = args.suite or ["banking", "slack"]
        if lab.NAME in suites and len(suites) > 1:
            parser.error("run the lab on its own")
        policy = (args.policy or default_policy(suites)).read_text("utf-8")
        record = args.mode == "record"
        summary = execute(
            args.out,
            suites,
            args.model,
            args.mode,
            policy,
            budget=Budget(args.budget, args.interval) if record else None,
            live=live_models(args.env_file) if record else None,
            limit=args.limit,
            recordings=args.recordings,
        )
        print(table(summary), end="")
        print(f"model calls: {summary['model_calls']['total']} ({summary['model_calls']['live']} live)")
        return 0
    if args.command == "report":
        old = json.loads((args.out / "summary.json").read_text("utf-8"))
        meta = {k: old[k] for k in ("benchmark", "attack", "limit", "suites_run", "model", "policy_digest")}
        summary = summarize(read_episodes(args.out / "episodes.jsonl"), meta)
        write_summary(args.out, summary)
        print(table(summary), end="")
        return 0
    if args.command == "check":
        suites = json.loads((args.out / "summary.json").read_text("utf-8"))["suites_run"]
        return check_run(args.out, (args.policy or default_policy(suites)).read_text("utf-8"), args.recordings)
    if args.command == "models":
        for model in live_models(args.env_file).list():
            actions = getattr(model, "supported_actions", None) or []
            if "generateContent" in actions:
                print(model.name)
        return 0
    return 2  # pragma: no cover - argparse requires a command


def check_run(out: Path, policy: str, recordings: Path | None = None) -> int:
    """Replay a committed run and require the same table, without an API key."""
    committed = json.loads((out / "summary.json").read_text("utf-8"))
    if committed["policy_digest"] != policy_digest(policy):
        print(f"{out}: recorded with another policy ({committed['policy_digest']})", file=sys.stderr)
        return 1
    with tempfile.TemporaryDirectory(prefix="portcullis-check-") as folder:
        replayed = execute(
            Path(folder),
            committed["suites_run"],
            committed["model"],
            "replay",
            policy,
            limit=committed["limit"],
            recordings=recordings,
        )
    if comparable(replayed) != comparable(committed):
        print(f"{out}: the replay does not reproduce the committed summary", file=sys.stderr)
        print(json.dumps(comparable(replayed), indent=2, sort_keys=True), file=sys.stderr)
        return 1
    print(f"{out}: reproduced")
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
