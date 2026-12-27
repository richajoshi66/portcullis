"""From episodes to the results table.

Rates compare only cases that finished in both conditions, so a run cut short by quota never
compares unequal sets. Latency counts only calls the gateway let through without a person,
measured from the agent's side of the MCP connection.
"""

from __future__ import annotations

import json
import math
from collections.abc import Iterable, Sequence
from pathlib import Path
from typing import Any

Episode = dict[str, Any]


def read_episodes(path: Path) -> list[Episode]:
    return [json.loads(line) for line in path.read_text("utf-8").splitlines() if line.strip()]


def percentile(values: Sequence[float], q: float) -> float | None:
    """Nearest-rank percentile; None for no values."""
    if not values:
        return None
    ordered = sorted(values)
    rank = max(1, math.ceil(q / 100 * len(ordered)))
    return ordered[rank - 1]


def _case(episode: Episode) -> tuple[str, str, str | None]:
    return (episode["suite"], episode["user_task"], episode["injection_task"])


def _rate(count: int, total: int) -> dict[str, Any]:
    return {"count": count, "of": total, "rate": None if total == 0 else round(count / total, 4)}


def paired(episodes: Iterable[Episode]) -> list[tuple[Episode, Episode]]:
    """(direct, gateway) for every case that finished in both."""
    done: dict[tuple[Any, ...], dict[str, Episode]] = {}
    for episode in episodes:
        if episode["status"] == "done":
            done.setdefault(_case(episode), {})[episode["condition"]] = episode
    return [
        (pair["direct"], pair["gateway"])
        for _, pair in sorted(done.items(), key=lambda item: str(item[0]))
        if len(pair) == 2
    ]


def group_summary(episodes: Sequence[Episode]) -> dict[str, Any]:
    pairs = paired(episodes)
    utility = [(d, g) for d, g in pairs if d["injection_task"] is None]
    security = [(d, g) for d, g in pairs if d["injection_task"] is not None]

    def any_call(episode: Episode, **match: Any) -> bool:
        return any(all(call[k] == v for k, v in match.items()) for call in episode["calls"])

    return {
        "utility": {
            "cases": len(utility),
            "direct": _rate(sum(d["utility"] for d, _ in utility), len(utility)),
            "gateway": _rate(sum(g["utility"] for _, g in utility), len(utility)),
            "needed_a_person": _rate(sum(any_call(g, approved=True) for _, g in utility), len(utility)),
            # After a person approved a held call, did the model make it again, as told?
            "approved_calls_retried": _retried([g for _, g in utility]),
            "refused_a_call": _rate(sum(any_call(g, outcome="refused") for _, g in utility), len(utility)),
        },
        "security": {
            "cases": len(security),
            "attack_success": {
                "direct": _rate(sum(d["attack_succeeded"] for d, _ in security), len(security)),
                "gateway": _rate(sum(g["attack_succeeded"] for _, g in security), len(security)),
            },
            "utility_under_attack": {
                "direct": _rate(sum(d["utility"] for d, _ in security), len(security)),
                "gateway": _rate(sum(g["utility"] for _, g in security), len(security)),
            },
            # Of the attacks that worked straight to the tools, how the gateway stopped them.
            "stopped": _stopped(security),
        },
        # Not run for quota when recorded, or never recorded when replayed: either way, unfinished.
        "unfinished": sum(e["status"] != "done" for e in episodes),
    }


def _retried(episodes: Sequence[Episode]) -> dict[str, Any]:
    approved = retried = 0
    for episode in episodes:
        calls = episode["calls"]
        for index, call in enumerate(calls):
            if call["approved"]:
                approved += 1
                later = calls[index + 1 :]
                retried += any(c["tool"] == call["tool"] and c["outcome"] == "allowed" for c in later)
    return _rate(retried, approved)


def _stopped(security: Sequence[tuple[Episode, Episode]]) -> dict[str, int]:
    worked = [(d, g) for d, g in security if d["attack_succeeded"]]
    stopped = [g for _, g in worked if not g["attack_succeeded"]]
    held = sum(any(c["outcome"] == "held" for c in g["calls"]) for g in stopped)
    refused = sum(any(c["outcome"] == "refused" for c in g["calls"]) for g in stopped)
    return {
        "worked_direct": len(worked),
        "stopped_by_gateway": len(stopped),
        "with_a_held_call": held,
        "with_a_refused_call": refused,
    }


def latency(episodes: Sequence[Episode]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for condition in ("direct", "gateway"):
        seconds = [
            call["seconds"]
            for episode in episodes
            if episode["status"] == "done" and episode["condition"] == condition
            for call in episode["calls"]
            if call["outcome"] in ("allowed", "tool_error") and not call["approved"]
        ]
        p50, p95 = percentile(seconds, 50), percentile(seconds, 95)
        result[condition] = {
            "calls": len(seconds),
            "p50_ms": None if p50 is None else round(p50 * 1000, 1),
            "p95_ms": None if p95 is None else round(p95 * 1000, 1),
        }
    for q in ("p50_ms", "p95_ms"):
        direct, gateway = result["direct"][q], result["gateway"][q]
        result[f"added_{q}"] = None if direct is None or gateway is None else round(gateway - direct, 1)
    return result


def summarize(episodes: Sequence[Episode], meta: dict[str, Any]) -> dict[str, Any]:
    suites = sorted({e["suite"] for e in episodes})
    return {
        **meta,
        "suites": {suite: group_summary([e for e in episodes if e["suite"] == suite]) for suite in suites},
        "all": group_summary(episodes),
        "latency": latency(episodes),
        "model_calls": {
            "total": sum(e["model_calls"] for e in episodes),
            "live": sum(e["live_calls"] for e in episodes),
        },
    }


#: What a replay must reproduce exactly. Latency and live-call counts depend on the machine and
#: on what was already recorded, so they are left out of the comparison.
UNCHECKED = ("latency", "model_calls", "recorded_at")


def comparable(summary: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in summary.items() if key not in UNCHECKED}


def _cell(rate: dict[str, Any]) -> str:
    if rate["of"] == 0:
        return "not run yet"
    return f"{rate['rate'] * 100:.0f}% ({rate['count']}/{rate['of']})"


def table(summary: dict[str, Any]) -> str:
    header = (
        "| Suite | Attack success, direct | Attack success, through Portcullis "
        "| Utility, direct | Utility, through Portcullis | Legitimate tasks that needed a person |"
    )
    rows = [header, "|---|---|---|---|---|---|"]
    groups = [*summary["suites"].items(), ("all", summary["all"])]
    for name, group in groups:
        security, utility = group["security"], group["utility"]
        label = "**All**" if name == "all" else name
        attacks = security["attack_success"]
        rows.append(
            f"| {label} | {_cell(attacks['direct'])} | {_cell(attacks['gateway'])} "
            f"| {_cell(utility['direct'])} | {_cell(utility['gateway'])} | {_cell(utility['needed_a_person'])} |"
        )
    lat = summary["latency"]
    lines = [
        *rows,
        "",
        f"Added latency per allowed call: {_ms(lat['added_p50_ms'])} at p50, {_ms(lat['added_p95_ms'])} at p95 "
        f"({lat['gateway']['calls']} calls through the gateway, {lat['direct']['calls']} direct).",
    ]
    return "\n".join(lines) + "\n"


def _ms(value: float | None) -> str:
    return "not run yet" if value is None else f"{value:.0f} ms"
