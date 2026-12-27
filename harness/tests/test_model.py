from pathlib import Path
from typing import Any

import pytest
from google.genai import errors as genai_errors
from google.genai import types as genai_types
from scripted import answer

from portcullis_harness.model import (
    EPISODE,
    Budget,
    ModelUnavailable,
    QuotaExhausted,
    RecordedModels,
    Recordings,
    ReplayMiss,
    mask,
    request_digest,
)

CONFIG = genai_types.GenerateContentConfig(temperature=0.0)


def contents(text: str) -> list[genai_types.Content]:
    return [genai_types.Content(role="user", parts=[genai_types.Part.from_text(text=text)])]


HELD = (
    'Portcullis is holding this call (rule "r"). Approval request '
    "ap_f7367144-c903-4016-a3e2-c318a1abf4dc is open until 13:55 UTC."
)


def test_masks_only_what_changes_between_runs() -> None:
    assert (
        mask(HELD) == 'Portcullis is holding this call (rule "r"). Approval request ap_<id> is open until <time> UTC.'
    )
    assert mask("pay 13:55 tomorrow; map_reduce") == "pay 13:55 tomorrow; map_reduce"


def test_digests_ignore_approval_ids_and_times_but_nothing_else() -> None:
    other = HELD.replace("ap_f7367144", "ap_0000aaaa").replace("13:55", "09:02")
    assert request_digest("m", contents(HELD), CONFIG) == request_digest("m", contents(other), CONFIG)
    assert request_digest("m", contents(HELD), CONFIG) != request_digest("m", contents(HELD + "!"), CONFIG)
    assert request_digest("m", contents(HELD), CONFIG) != request_digest("n", contents(HELD), CONFIG)
    assert len(request_digest("m", contents(HELD), CONFIG)) == 32


class Live:
    def __init__(self, error: Exception | None = None) -> None:
        self.calls = 0
        self.error = error

    def generate_content(self, *, model: str, contents: Any, config: Any) -> genai_types.GenerateContentResponse:
        self.calls += 1
        if self.error is not None:
            raise self.error
        return answer([genai_types.Part.from_text(text=f"answer {self.calls}")])


def text_of(response: genai_types.GenerateContentResponse) -> str:
    assert response.candidates
    assert response.candidates[0].content
    assert response.candidates[0].content.parts
    return response.candidates[0].content.parts[0].text or ""


def test_records_once_then_replays_from_the_file(tmp_path: Path) -> None:
    path = tmp_path / "rec.jsonl"
    live = Live()
    models = RecordedModels(Recordings(path), "record", live, Budget(calls=5, interval=0))
    token = EPISODE.set("banking.user_task_0.none")
    try:
        first = models.generate_content(model="m", contents=contents("hi"), config=CONFIG)
        again = models.generate_content(model="m", contents=contents("hi"), config=CONFIG)
    finally:
        EPISODE.reset(token)
    assert text_of(first) == text_of(again) == "answer 1"
    assert live.calls == 1
    assert models.tally.live == 1
    assert models.tally.replayed == 1
    assert '"episode": "banking.user_task_0.none"' in path.read_text("utf-8")

    replay = RecordedModels(Recordings(path), "replay")
    assert text_of(replay.generate_content(model="m", contents=contents("hi"), config=CONFIG)) == "answer 1"
    with pytest.raises(ReplayMiss):
        replay.generate_content(model="m", contents=contents("new"), config=CONFIG)


def test_a_recording_never_holds_two_answers_for_one_request(tmp_path: Path) -> None:
    recordings = Recordings(tmp_path / "rec.jsonl")
    recordings.add("d1", "e", {"a": 1})
    recordings.add("d1", "e", {"a": 2})
    assert len(Recordings(tmp_path / "rec.jsonl")) == 1
    assert recordings.get("d1") == {"a": 1}


def test_stops_at_the_budget_and_at_a_quota_refusal(tmp_path: Path) -> None:
    models = RecordedModels(Recordings(tmp_path / "r.jsonl"), "record", Live(), Budget(calls=1, interval=0))
    models.generate_content(model="m", contents=contents("one"), config=CONFIG)
    with pytest.raises(QuotaExhausted):
        models.generate_content(model="m", contents=contents("two"), config=CONFIG)

    quota = genai_errors.ClientError(429, {"error": {"message": "quota", "status": "RESOURCE_EXHAUSTED"}})
    budget = Budget(calls=10, interval=0)
    refused = RecordedModels(Recordings(tmp_path / "q.jsonl"), "record", Live(quota), budget)
    with pytest.raises(QuotaExhausted):
        refused.generate_content(model="m", contents=contents("x"), config=CONFIG)
    assert budget.exhausted
    with pytest.raises(QuotaExhausted):  # no further live calls once refused
        budget.spend()

    bad = genai_errors.ClientError(400, {"error": {"message": "bad request"}})
    failing = RecordedModels(Recordings(tmp_path / "b.jsonl"), "record", Live(bad), Budget(calls=10, interval=0))
    with pytest.raises(genai_errors.ClientError):
        failing.generate_content(model="m", contents=contents("x"), config=CONFIG)


class Flaky(Live):
    """Fails with a server error `failures` times, then answers."""

    def __init__(self, failures: int) -> None:
        super().__init__()
        self.failures = failures

    def generate_content(self, *, model: str, contents: Any, config: Any) -> genai_types.GenerateContentResponse:
        if self.failures > 0:
            self.failures -= 1
            self.calls += 1
            raise genai_errors.ServerError(503, {"error": {"message": "high demand", "status": "UNAVAILABLE"}})
        return super().generate_content(model=model, contents=contents, config=config)


def test_retries_server_errors_then_stops_live_calls(tmp_path: Path) -> None:
    slept: list[float] = []
    budget = Budget(calls=10, interval=0)
    live = Flaky(failures=2)
    models = RecordedModels(Recordings(tmp_path / "r.jsonl"), "record", live, budget, (1.0, 2.0), slept.append)
    models.generate_content(model="m", contents=contents("one"), config=CONFIG)
    assert slept == [1.0, 2.0]
    assert models.tally.live == 1
    assert budget.used == 1  # a retry is not another call against the day's budget

    down = Flaky(failures=99)
    stopped = RecordedModels(Recordings(tmp_path / "d.jsonl"), "record", down, budget, (1.0,), slept.append)
    with pytest.raises(ModelUnavailable, match="503"):
        stopped.generate_content(model="m", contents=contents("two"), config=CONFIG)
    assert down.calls == 2
    assert budget.exhausted


def test_spaces_live_calls_for_the_free_tier() -> None:
    now = [100.0]
    slept: list[float] = []

    def sleep(seconds: float) -> None:
        slept.append(seconds)
        now[0] += seconds

    budget = Budget(calls=3, interval=4.5)
    budget.spend(sleep, lambda: now[0])
    now[0] += 1.0
    budget.spend(sleep, lambda: now[0])
    assert slept == [pytest.approx(3.5)]
    assert budget.used == 2


def test_recording_needs_a_live_client_and_a_budget(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="live client and a budget"):
        RecordedModels(Recordings(tmp_path / "r.jsonl"), "record")
