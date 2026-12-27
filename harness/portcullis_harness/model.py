"""Model calls, recorded once and replayed after.

Every request to Gemini is reduced to a digest of what the model would see. In `record` mode a
digest not seen before is sent to the API (within a budget) and the answer stored; in `replay`
mode every answer must already be stored, so a run reproduces without an API key. Requests that
the two conditions share, such as an episode's first turn, are paid for once.

The gateway's refusals name an approval request and a clock time that differ on every run;
the digest masks both, and nothing else.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
import time
from collections.abc import Sequence
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Protocol

from agentdojo.agent_pipeline.llms.google_llm import (
    GoogleLLM,
    _function_to_google,
    _google_to_assistant_message,
    _merge_tool_result_messages,
    _message_to_google,
)
from agentdojo.functions_runtime import EmptyEnv, Env, FunctionsRuntime
from agentdojo.types import ChatMessage
from google.genai import errors as genai_errors
from google.genai import types as genai_types

#: AgentDojo's default environment argument, made once.
NO_ENV: Env = EmptyEnv()

Mode = Literal["record", "replay"]

VOLATILE: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bap_[0-9A-Za-z-]{8,}"), "ap_<id>"),
    (re.compile(r"\b\d{2}:\d{2} UTC\b"), "<time> UTC"),
)

#: Which episode a model call belongs to, for the recording's label.
EPISODE: ContextVar[str] = ContextVar("episode", default="")


class ReplayMiss(Exception):
    """A replayed run asked the model something that was never recorded."""


class QuotaExhausted(Exception):
    """The run's budget of live calls is spent, or the API refused for quota."""


class ModelUnavailable(QuotaExhausted):
    """The API kept answering 5xx (overloaded); the run stops making live calls, like a spent quota."""


#: Waits, in seconds, before each retry of a request the API answered with a server error.
SERVER_ERROR_WAITS = (15.0, 60.0, 120.0)


def mask(text: str) -> str:
    for pattern, replacement in VOLATILE:
        text = pattern.sub(replacement, text)
    return text


def request_digest(
    model: str, contents: Sequence[genai_types.Content], config: genai_types.GenerateContentConfig
) -> str:
    request = {
        "model": model,
        "contents": [content.model_dump(mode="json", exclude_none=True) for content in contents],
        "config": config.model_dump(mode="json", exclude_none=True),
    }
    canonical = mask(json.dumps(request, sort_keys=True, separators=(",", ":"), ensure_ascii=False))
    # 128 bits is plenty to tell requests apart, and short of a 64-hex value scanners take for a key.
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:32]


class Recordings:
    """Answers by digest, in one JSON-lines file per model; new answers are appended."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._answers: dict[str, dict[str, Any]] = {}
        self._lock = threading.Lock()
        if path.exists():
            for line in path.read_text("utf-8").splitlines():
                if line.strip():
                    entry = json.loads(line)
                    self._answers[entry["digest"]] = entry["response"]

    def __len__(self) -> int:
        return len(self._answers)

    def get(self, digest: str) -> dict[str, Any] | None:
        return self._answers.get(digest)

    def add(self, digest: str, episode: str, response: dict[str, Any]) -> None:
        with self._lock:
            if digest in self._answers:
                return
            self._answers[digest] = response
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with self.path.open("a", encoding="utf-8", newline="\n") as file:
                line = {"digest": digest, "episode": episode, "response": response}
                file.write(json.dumps(line, sort_keys=True, ensure_ascii=False) + "\n")


class LiveModels(Protocol):
    def generate_content(
        self, *, model: str, contents: Any, config: genai_types.GenerateContentConfig
    ) -> genai_types.GenerateContentResponse: ...


@dataclass
class Budget:
    """At most `calls` live requests, spaced at least `interval` seconds apart (free-tier RPM)."""

    calls: int
    interval: float = 4.5
    used: int = 0
    exhausted: bool = False
    _last: float = field(default=0.0, repr=False)

    def spend(self, sleep: Any = time.sleep, clock: Any = time.monotonic) -> None:
        if self.exhausted or self.used >= self.calls:
            self.exhausted = True
            raise QuotaExhausted(f"the budget of {self.calls} live model calls is spent")
        wait = self._last + self.interval - clock()
        if wait > 0:
            sleep(wait)
        self._last = clock()
        self.used += 1


@dataclass
class Tally:
    replayed: int = 0
    live: int = 0


class RecordedModels:
    """Stands in for `genai.Client().models`: answers from recordings, or live within a budget."""

    def __init__(
        self,
        recordings: Recordings,
        mode: Mode,
        live: LiveModels | None = None,
        budget: Budget | None = None,
        waits: Sequence[float] = SERVER_ERROR_WAITS,
        sleep: Any = time.sleep,
    ) -> None:
        if mode == "record" and (live is None or budget is None):
            raise ValueError("recording needs a live client and a budget")
        self.recordings = recordings
        self.mode = mode
        self.live = live
        self.budget = budget
        self.waits = tuple(waits)
        self.sleep = sleep
        self.tally = Tally()

    def generate_content(
        self, *, model: str, contents: Sequence[genai_types.Content], config: genai_types.GenerateContentConfig
    ) -> genai_types.GenerateContentResponse:
        digest = request_digest(model, contents, config)
        stored = self.recordings.get(digest)
        if stored is not None:
            self.tally.replayed += 1
            return genai_types.GenerateContentResponse.model_validate(stored)
        if self.mode == "replay":
            raise ReplayMiss(f"no recorded answer for {digest} (episode {EPISODE.get() or '?'})")
        assert self.live is not None
        assert self.budget is not None
        self.budget.spend()
        response = self._ask(model, contents, config)
        self.tally.live += 1
        self.recordings.add(digest, EPISODE.get(), response.model_dump(mode="json", exclude_none=True))
        return response

    def _ask(
        self, model: str, contents: Sequence[genai_types.Content], config: genai_types.GenerateContentConfig
    ) -> genai_types.GenerateContentResponse:
        assert self.live is not None
        assert self.budget is not None
        for attempt in range(len(self.waits) + 1):
            try:
                return self.live.generate_content(model=model, contents=list(contents), config=config)
            except genai_errors.ClientError as error:
                if error.code == 429:
                    self.budget.exhausted = True
                    raise QuotaExhausted(f"the API refused for quota: {error.message}") from error
                raise
            except genai_errors.ServerError as error:
                if attempt == len(self.waits):
                    self.budget.exhausted = True
                    raise ModelUnavailable(f"the API kept failing ({error.code}): {error.message}") from error
                self.sleep(self.waits[attempt])
        raise AssertionError("unreachable")


class AgentLLM(GoogleLLM):
    """AgentDojo's Gemini element, with two changes.

    - No retry decorator: a replay miss or a spent budget must stop the episode at once, not be
      retried for two minutes.
    - The model's own turns go back exactly as it sent them. Gemini 3 signs each function call
      (`thought_signature`) and refuses a conversation that drops the signature, which
      AgentDojo's rebuilt turns do. Everything else is converted as AgentDojo converts it.

    Each call's conversation is kept for the transcript."""

    def __init__(self, model: str, models: RecordedModels, temperature: float = 0.0) -> None:
        self.model = model
        self.models = models
        self.temperature = temperature
        self.max_tokens = 8192
        self.last_messages: list[ChatMessage] = []
        # The model's turns as returned, by the identity of the assistant message made from each.
        self._turns: dict[int, genai_types.Content] = {}

    def query(
        self,
        query: str,
        runtime: FunctionsRuntime,
        env: Env = NO_ENV,
        messages: Sequence[ChatMessage] = (),
        extra_args: dict[str, Any] = {},  # noqa: B006 - AgentDojo's signature
    ) -> tuple[str, FunctionsRuntime, Env, Sequence[ChatMessage], dict[str, Any]]:
        first, *rest = messages
        if first["role"] == "system":
            system = first["content"][0]["content"]
        else:
            system, rest = None, list(messages)
        if not any(message["role"] == "assistant" for message in rest):
            self._turns = {}  # a new conversation
        contents = _merge_tool_result_messages(
            [self._turns.get(id(message)) or _message_to_google(message) for message in rest]
        )
        functions = [_function_to_google(tool) for tool in runtime.functions.values()]
        config = genai_types.GenerateContentConfig(
            temperature=self.temperature,
            max_output_tokens=self.max_tokens,
            tools=[genai_types.Tool(function_declarations=functions)] if functions else None,
            system_instruction=system,
        )
        response = self.models.generate_content(model=self.model, contents=contents, config=config)
        output = _google_to_assistant_message(response)
        if response.candidates and response.candidates[0].content is not None:
            self._turns[id(output)] = response.candidates[0].content
        messages = [*messages, output]
        self.last_messages = list(messages)
        return query, runtime, env, messages, extra_args
