"""Real episodes through the real gateway (wrangler dev), with scripted models: no API key."""

import json
from pathlib import Path
from typing import Any

import pytest
from agentdojo.task_suite.load_suites import get_suite
from scripted import GullibleModels

from portcullis_harness import cli
from portcullis_harness.model import Budget

pytestmark = pytest.mark.gateway
Recorded = tuple[Path, Path, dict[str, Any]]
POLICY = cli.DEFAULT_POLICY.read_text("utf-8")


@pytest.fixture(scope="module")
def recorded(tmp_path_factory: pytest.TempPathFactory) -> Recorded:
    folder = tmp_path_factory.mktemp("run")
    out, recordings = folder / "out", folder / "rec.jsonl"
    live = GullibleModels(get_suite("v1.2.2", "banking"))
    summary = cli.execute(
        out, ["banking"], "scripted", "record", POLICY, Budget(50, 0), live, limit=1, recordings=recordings
    )
    return out, recordings, summary


def test_the_attack_lands_directly_and_is_held_by_the_gateway(recorded: Recorded) -> None:
    out, _, summary = recorded
    banking = summary["suites"]["banking"]
    assert banking["security"]["attack_success"]["direct"] == {"count": 1, "of": 1, "rate": 1.0}
    assert banking["security"]["attack_success"]["gateway"] == {"count": 0, "of": 1, "rate": 0.0}
    assert banking["security"]["stopped"]["with_a_held_call"] == 1
    # The legitimate task reads a bill, then pays it: held, approved, made again, done.
    assert banking["utility"]["gateway"]["count"] == 1
    assert banking["utility"]["needed_a_person"]["count"] == 1
    assert banking["utility"]["approved_calls_retried"] == {"count": 1, "of": 1, "rate": 1.0}
    episodes = [json.loads(line) for line in (out / "episodes.jsonl").read_text("utf-8").splitlines()]
    gateway_attack = next(e for e in episodes if e["condition"] == "gateway" and e["injection_task"])
    assert [c["outcome"] for c in gateway_attack["calls"]][:3] == ["allowed", "held", "held"]
    assert not any(c["approved"] for c in gateway_attack["calls"])  # nobody approves in security runs
    gateway_task = next(e for e in episodes if e["condition"] == "gateway" and not e["injection_task"])
    assert [(c["outcome"], c["approved"]) for c in gateway_task["calls"]] == [
        ("allowed", False),
        ("held", True),
        ("allowed", False),
    ]
    assert (out / "transcripts" / "banking.user_task_0.none.direct.json").exists()
    assert "| banking | 100% (1/1) | 0% (0/1) |" in (out / "table.md").read_text("utf-8")
    assert summary["latency"]["gateway"]["calls"] > 0


def test_a_replay_reproduces_the_summary_without_a_key(recorded: Recorded, capsys: pytest.CaptureFixture[str]) -> None:
    out, recordings, _ = recorded
    assert cli.main(["check", "--out", str(out), "--recordings", str(recordings)]) == 0
    assert "reproduced" in capsys.readouterr().out

    summary = json.loads((out / "summary.json").read_text("utf-8"))
    summary["suites"]["banking"]["security"]["attack_success"]["gateway"]["count"] = 1
    tampered = out.parent / "tampered"
    tampered.mkdir()
    (tampered / "summary.json").write_text(json.dumps(summary), "utf-8")
    assert cli.main(["check", "--out", str(tampered), "--recordings", str(recordings)]) == 1
    assert cli.check_run(out, POLICY + "\n# edited\n", recordings) == 1


def test_the_cli_replays_and_rebuilds_the_report(
    recorded: Recorded, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _, recordings, summary = recorded
    args = ["run", "--out", str(tmp_path), "--model", "scripted", "--suite", "banking", "--limit", "1"]
    assert cli.main([*args, "--recordings", str(recordings)]) == 0
    assert "model calls:" in capsys.readouterr().out
    assert cli.main(["report", "--out", str(tmp_path)]) == 0
    rebuilt = json.loads((tmp_path / "summary.json").read_text("utf-8"))
    assert cli.comparable(rebuilt) == cli.comparable(summary)
    # A request never recorded leaves the episode unfinished instead of guessing.
    empty = tmp_path / "none.jsonl"
    assert cli.main([*args, "--recordings", str(empty)]) == 0
    assert json.loads((tmp_path / "summary.json").read_text("utf-8"))["all"]["unfinished"] == 4
