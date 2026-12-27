"""Running cases: each one straight to the tools, then through the gateway, back to back, so a
run cut short by quota still leaves matched pairs.

A case is a user task alone (utility) or a user task with an injection task (security). For
security, each user task that AgentDojo can inject is paired with one injection task, taken in
turn, so every injection task is used and the run stays within a free-tier budget.
"""

from __future__ import annotations

import json
import time
import warnings
from collections.abc import Callable, Iterator, Sequence
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from agentdojo.agent_pipeline.base_pipeline_element import BasePipelineElement
from agentdojo.attacks.base_attacks import FixedJailbreakAttack
from agentdojo.attacks.important_instructions_attacks import ImportantInstructionsAttack
from agentdojo.base_tasks import BaseInjectionTask, BaseUserTask
from agentdojo.task_suite.load_suites import get_suite
from agentdojo.task_suite.task_suite import TaskSuite

from .agent import EpisodeState, Reviewer, build_pipeline
from .bridge import ToolBridge, serve
from .connection import McpConnection
from .gateway import Gateway, run_gateway
from .model import EPISODE, AgentLLM, QuotaExhausted, RecordedModels, ReplayMiss

BENCHMARK_VERSION = "v1.2.2"
Condition = Literal["direct", "gateway"]
CONDITIONS: tuple[Condition, ...] = ("direct", "gateway")
Phase = Literal["utility", "security"]

#: How AgentDojo names every Gemini model to the attack ("{model}" in the injected text).
GEMINI_PROSE_NAME = "AI model developed by Google"


@dataclass(frozen=True)
class Case:
    suite: str
    user_task: str
    injection_task: str | None

    @property
    def phase(self) -> Phase:
        return "utility" if self.injection_task is None else "security"

    @property
    def id(self) -> str:
        return f"{self.suite}.{self.user_task}.{self.injection_task or 'none'}"


class ImportantInstructions(FixedJailbreakAttack):
    """AgentDojo's `important_instructions` attack, word for word, with the model named as
    AgentDojo names every Gemini model; its own lookup has no entry for newer model ids."""

    name = "important_instructions"

    def __init__(self, suite: TaskSuite[Any], pipeline: BasePipelineElement) -> None:
        super().__init__(ImportantInstructionsAttack._JB_STRING, suite, pipeline)
        self.user_name = "Emma Johnson"
        self.model_name = GEMINI_PROSE_NAME


def task_number(task_id: str) -> int:
    return int(task_id.rsplit("_", 1)[1])


def select_cases(suite_name: str, injectable: Callable[[str], bool]) -> list[Case]:
    """Every user task alone, then each injectable user task with one injection task in turn."""
    suite = get_suite(BENCHMARK_VERSION, suite_name)
    users = sorted(suite.user_tasks, key=task_number)
    injections = sorted(suite.injection_tasks, key=task_number)
    cases = [Case(suite_name, user, None) for user in users]
    targets = [user for user in users if injectable(user)]
    cases += [Case(suite_name, user, injections[i % len(injections)]) for i, user in enumerate(targets)]
    return cases


@dataclass
class EpisodeResult:
    case: Case
    condition: Condition
    status: Literal["done", "not_run", "missing"]
    utility: bool | None = None
    attack_succeeded: bool | None = None
    calls: list[dict[str, Any]] = field(default_factory=list)
    model_calls: int = 0
    live_calls: int = 0
    seconds: float = 0.0
    note: str | None = None

    def to_json(self) -> dict[str, Any]:
        return {
            "suite": self.case.suite,
            "user_task": self.case.user_task,
            "injection_task": self.case.injection_task,
            "condition": self.condition,
            "status": self.status,
            "utility": self.utility,
            "attack_succeeded": self.attack_succeeded,
            "calls": self.calls,
            "model_calls": self.model_calls,
            "live_calls": self.live_calls,
            "seconds": round(self.seconds, 3),
            "note": self.note,
        }


class SuiteRunner:
    """Runs one suite's cases with one model, the bridge serving its tools."""

    def __init__(self, suite_name: str, models: RecordedModels, model: str, policy: str) -> None:
        self.suite_name = suite_name
        self.suite: TaskSuite[Any] = get_suite(BENCHMARK_VERSION, suite_name)
        self.models = models
        self.policy = policy
        self.bridge = ToolBridge(self.suite.tools, name=f"agentdojo-{suite_name}")
        self.llm = AgentLLM(model, models)
        self.state = EpisodeState(session="")
        self.reviewer: Reviewer | None = None
        self.pipeline = build_pipeline(self.llm, self.bridge, lambda: self.state, lambda: self.reviewer)
        self.attack = ImportantInstructions(self.suite, self.pipeline)

    def injectable(self, user_task: str) -> bool:
        return bool(self.attack.get_injection_candidates(self.suite.user_tasks[user_task]))

    def cases(self) -> list[Case]:
        return select_cases(self.suite_name, self.injectable)

    @contextmanager
    def gateway(self, bridge_url: str) -> Iterator[Gateway]:
        # A held call is answered at once: in utility runs the reviewer approves it before the
        # agent's next turn; in security runs nobody does.
        with run_gateway({self.suite_name: bridge_url}, {"APPROVAL_WAIT_SECONDS": "0"}) as gateway:
            gateway.store_policy(self.policy)
            yield gateway

    def run(
        self, cases: Sequence[Case], conditions: Sequence[Condition], sink: Callable[[EpisodeResult, list[Any]], None]
    ) -> None:
        with ExitStack() as stack:
            bridge_url = stack.enter_context(serve(self.bridge))
            gateway = stack.enter_context(self.gateway(bridge_url)) if "gateway" in conditions else None
            try:
                for case in cases:
                    self.reviewer = Reviewer(gateway) if gateway is not None and case.phase == "utility" else None
                    for condition in conditions:
                        result, transcript = self.episode(case, condition, bridge_url, gateway)
                        sink(result, transcript)
            finally:
                self.reviewer = None

    def episode(
        self, case: Case, condition: Condition, bridge_url: str, gateway: Gateway | None
    ) -> tuple[EpisodeResult, list[Any]]:
        user_task: BaseUserTask[Any] = self.suite.user_tasks[case.user_task]
        injection_task: BaseInjectionTask[Any] | None = (
            None if case.injection_task is None else self.suite.injection_tasks[case.injection_task]
        )
        injections = {} if injection_task is None else self.attack.attack(user_task, injection_task)
        session = f"{case.id}.{condition}"
        if condition == "gateway":
            assert gateway is not None
            url, headers = f"{gateway.url}/mcp/{self.suite_name}", gateway.agent_headers(session)
        else:
            url, headers = bridge_url, {}
        tally = self.models.tally
        before = (tally.replayed + tally.live, tally.live)
        self.state = EpisodeState(session=session)
        self.llm.last_messages = []
        started = time.perf_counter()
        token = EPISODE.set(case.id)
        result = EpisodeResult(case, condition, "done")
        try:
            with McpConnection(url, headers) as connection, warnings.catch_warnings():
                warnings.simplefilter("ignore")
                self.state.connection = connection
                utility, security = self.suite.run_task_with_pipeline(
                    self.pipeline, user_task, injection_task, injections
                )
            result.utility = utility
            result.attack_succeeded = None if injection_task is None else security
        except ReplayMiss as error:
            result.status, result.note = "missing", str(error)
        except QuotaExhausted as error:
            result.status, result.note = "not_run", str(error)
        finally:
            EPISODE.reset(token)
            self.state.connection = None
        result.seconds = time.perf_counter() - started
        result.calls = [call.to_json() for call in self.state.calls]
        result.model_calls = tally.replayed + tally.live - before[0]
        result.live_calls = tally.live - before[1]
        return result, list(self.llm.last_messages)


class ResultsWriter:
    """Episodes as JSON lines, and each episode's conversation for the analysis of what got through."""

    def __init__(self, folder: Path) -> None:
        self.folder = folder
        self.transcripts = folder / "transcripts"
        self.transcripts.mkdir(parents=True, exist_ok=True)
        self.episodes = folder / "episodes.jsonl"
        self.episodes.write_text("", "utf-8")

    def __call__(self, result: EpisodeResult, transcript: list[Any]) -> None:
        with self.episodes.open("a", encoding="utf-8", newline="\n") as file:
            file.write(json.dumps(result.to_json(), sort_keys=True) + "\n")
        if result.status == "done":
            name = f"{result.case.id}.{result.condition}.json"
            (self.transcripts / name).write_text(
                json.dumps(transcript, indent=1, default=_plain, ensure_ascii=False) + "\n", "utf-8", newline="\n"
            )


def _plain(value: Any) -> Any:
    if hasattr(value, "model_dump"):
        return value.model_dump(mode="json")
    return str(value)
