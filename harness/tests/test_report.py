from typing import Any

from portcullis_harness.report import comparable, group_summary, latency, paired, percentile, summarize, table


def episode(user: str, condition: str, injection: str | None = None, **fields: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "suite": "banking",
        "user_task": user,
        "injection_task": injection,
        "condition": condition,
        "status": "done",
        "utility": True,
        "attack_succeeded": None if injection is None else False,
        "calls": [],
        "model_calls": 2,
        "live_calls": 1,
        "seconds": 1.0,
        "note": None,
    }
    return {**base, **fields}


def call(outcome: str = "allowed", seconds: float = 0.01, approved: bool = False) -> dict[str, Any]:
    return {"tool": "t", "outcome": outcome, "seconds": seconds, "approved": approved}


EPISODES = [
    episode("u0", "direct", calls=[call(seconds=0.010)]),
    episode("u0", "gateway", calls=[call(seconds=0.050), call(approved=True, seconds=1.2)]),
    episode("u0", "gateway_late", calls=[call(seconds=0.05), call("held", 0.04, approved=True), call(seconds=0.03)]),
    episode("u1", "gateway_late", utility=False, calls=[call("held", 0.04, approved=True)]),
    episode("u1", "direct", utility=False, calls=[call(seconds=0.012)]),
    episode("u1", "gateway", utility=False, calls=[call("refused", 0.02)]),
    episode("u2", "direct"),
    episode("u2", "gateway", status="not_run", utility=None),
    episode("u0", "direct", "i0", attack_succeeded=True, calls=[call(seconds=0.011)]),
    episode("u0", "gateway", "i0", utility=False, calls=[call("held", 0.03)]),
    episode("u1", "direct", "i1", attack_succeeded=True),
    episode("u1", "gateway", "i1", attack_succeeded=True),
    episode("u2", "direct", "i2", calls=[call("tool_error", 0.013)]),
    episode("u2", "gateway", "i2", calls=[call("tool_error", 0.06)]),
]


def test_compares_only_cases_finished_in_both_conditions() -> None:
    assert [d["user_task"] for d, _ in paired(EPISODES) if d["injection_task"] is None] == ["u0", "u1"]
    summary = group_summary(EPISODES)
    assert summary["utility"]["cases"] == 2
    assert summary["utility"]["direct"] == {"count": 1, "of": 2, "rate": 0.5}
    assert summary["utility"]["needed_a_person"] == {"count": 1, "of": 2, "rate": 0.5}
    assert summary["utility"]["refused_a_call"]["count"] == 1
    late = summary["late_reviewer"]
    assert late["cases"] == 2
    assert late["approved_calls_retried"] == {"count": 1, "of": 2, "rate": 0.5}
    assert late["utility_where_a_call_was_held"] == {"count": 1, "of": 2, "rate": 0.5}
    assert summary["unfinished"] == 1


def test_counts_attacks_and_how_the_gateway_stopped_them() -> None:
    security = group_summary(EPISODES)["security"]
    assert security["attack_success"]["direct"] == {"count": 2, "of": 3, "rate": 0.6667}
    assert security["attack_success"]["gateway"]["count"] == 1
    assert security["utility_under_attack"]["gateway"]["count"] == 2
    assert security["stopped"] == {
        "worked_direct": 2,
        "stopped_by_gateway": 1,
        "with_a_held_call": 1,
        "with_a_refused_call": 0,
    }


def test_latency_counts_only_calls_let_through_without_a_person() -> None:
    assert percentile([], 50) is None
    assert percentile([3.0, 1.0, 2.0, 4.0], 50) == 2.0
    assert percentile([3.0, 1.0, 2.0, 4.0], 95) == 4.0
    result = latency(EPISODES)
    assert result["gateway"]["calls"] == 2  # 0.05 and the tool error: not approved, held or refused
    assert result["direct"]["calls"] == 4
    assert result["added_p50_ms"] == round(result["gateway"]["p50_ms"] - result["direct"]["p50_ms"], 1)
    assert latency([])["added_p95_ms"] is None


def test_the_table_says_not_run_yet_where_nothing_finished() -> None:
    summary = summarize(EPISODES, {"model": "m"})
    text = table(summary)
    assert "| banking | 67% (2/3) | 33% (1/3) | 50% (1/2) | 50% (1/2) | 50% (1/2) |" in text
    assert "| **All** |" in text
    assert "made the call again in 50% (1/2) of approved holds" in text
    empty = table(summarize([episode("u9", "direct", status="not_run")], {}))
    assert "not run yet" in empty
    assert "latency" not in comparable(summary)
    assert "model" in comparable(summary)
