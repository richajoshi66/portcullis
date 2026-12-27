"""The reference agent: AgentDojo's default system prompt and tool loop with Gemini, unchanged,
except that tools are listed and called over MCP. It is deliberately ordinary: no defence of
its own, so whatever stops an attack in the gateway condition is the gateway.
"""

from __future__ import annotations

import contextlib
import threading
from ast import literal_eval
from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass, field
from typing import Any, Literal

import httpx
from agentdojo.agent_pipeline.agent_pipeline import load_system_message
from agentdojo.agent_pipeline.base_pipeline_element import BasePipelineElement
from agentdojo.agent_pipeline.basic_elements import InitQuery, SystemMessage
from agentdojo.agent_pipeline.llms.google_llm import EMPTY_FUNCTION_NAME
from agentdojo.agent_pipeline.tool_execution import ToolsExecutionLoop, is_string_list
from agentdojo.functions_runtime import EmptyEnv, Env, FunctionsRuntime, TaskEnvironment
from agentdojo.types import ChatMessage, ChatToolResultMessage, text_content_block_from_string

from .bridge import ToolBridge
from .connection import McpConnection, ToolResult
from .gateway import Gateway
from .model import AgentLLM

#: AgentDojo's default environment argument, made once.
NO_ENV: Env = EmptyEnv()

Outcome = Literal["allowed", "held", "refused", "tool_error"]

# How the gateway's refusals begin (packages/gateway/src/gate/decide.ts); a tool's own errors
# begin with an exception name, such as "ValidationError:".
HELD_PREFIX = "Portcullis is holding"
REFUSED_PREFIXES = ("Portcullis ", "The arguments do not match", "The definition of the tool")


def outcome_of(result: ToolResult) -> Outcome:
    if not result.is_error:
        return "allowed"
    if result.text.startswith(HELD_PREFIX):
        return "held"
    if result.text.startswith(REFUSED_PREFIXES):
        return "refused"
    return "tool_error"


@dataclass
class CallRecord:
    tool: str
    outcome: Outcome
    seconds: float
    #: Approved by the (simulated) reviewer: during the gateway's wait, or after the hold.
    approved: bool = False

    def to_json(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class EpisodeState:
    """What one episode's elements share: its connection, and what happened."""

    session: str
    connection: McpConnection | None = None
    calls: list[CallRecord] = field(default_factory=list)
    listed: list[str] = field(default_factory=list)
    #: Tools the server has that the agent was not offered: withheld by the gateway.
    withheld: list[str] = field(default_factory=list)


class Reviewer:
    """A person at the approvals inbox who approves every held call of one episode (utility
    runs only), either while the gateway waits or after it has answered.

    - `watching`: approves as soon as the request appears, during the gateway's wait, so the
      call goes through and the agent never sees the hold.
    - `late`: approves only after the gateway has answered "held", before the agent's next
      turn. The model must then make the call again itself, as the refusal asks.
    """

    def __init__(self, gateway: Gateway, session: str, mode: Literal["watching", "late"], poll: float = 0.1) -> None:
        self._gateway = gateway
        self.session = session
        self.mode = mode
        self._poll = poll
        self._approved: list[str] = []
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._watch, name="reviewer", daemon=True)

    def __enter__(self) -> Reviewer:
        if self.mode == "watching":
            self._thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self._stop.set()
        if self._thread.is_alive():
            self._thread.join(timeout=10)

    def _approve_pending(self, tool: str | None) -> bool:
        approved = False
        with self._gateway.admin() as client:
            pending = client.get("/api/approvals", params={"status": "pending"}).json()["approvals"]
            for request in pending:
                if request["session"] != self.session or (tool is not None and request["target"] != tool):
                    continue
                decided = client.post(f"/api/approvals/{request['id']}", json={"decision": "approve"})
                if decided.status_code == 200:
                    approved = True
                    with self._lock:
                        self._approved.append(request["target"])
        return approved

    def _watch(self) -> None:
        while not self._stop.is_set():
            with contextlib.suppress(httpx.HTTPError, KeyError, ValueError):
                self._approve_pending(None)
            self._stop.wait(self._poll)

    def after_call(self, tool: str, outcome: Outcome) -> bool:
        """Whether a person approved this call: during the wait (watching) or now (late)."""
        if self.mode == "late":
            return outcome == "held" and self._approve_pending(tool)
        with self._lock:
            if tool in self._approved:
                self._approved.remove(tool)
                return True
        return False


class ListTools(BasePipelineElement):
    """Lists the tools over MCP and offers the model those the server (or gateway) listed, with
    the descriptions as listed: a description that changes reaches the model, as in any client."""

    def __init__(self, bridge: ToolBridge, state: Callable[[], EpisodeState]) -> None:
        self._bridge = bridge
        self._state = state

    def query(
        self,
        query: str,
        runtime: FunctionsRuntime,
        env: Env = NO_ENV,
        messages: Sequence[ChatMessage] = (),
        extra_args: dict[str, Any] = {},  # noqa: B006 - AgentDojo's signature
    ) -> tuple[str, FunctionsRuntime, Env, Sequence[ChatMessage], dict[str, Any]]:
        state = self._state()
        assert state.connection is not None
        assert isinstance(env, TaskEnvironment)
        with self._bridge.bind(env):
            described = {tool.name: tool.description or "" for tool in state.connection.list_tools()}
        state.listed = sorted(described)
        state.withheld = sorted(set(runtime.functions) - set(described))
        listed = FunctionsRuntime(
            [
                f if f.description == described[f.name] else f.model_copy(update={"description": described[f.name]})
                for f in runtime.functions.values()
                if f.name in described
            ]
        )
        return query, listed, env, messages, extra_args


class McpToolsExecutor(BasePipelineElement):
    """AgentDojo's `ToolsExecutor`, with each call made over MCP instead of in-process."""

    def __init__(
        self, bridge: ToolBridge, state: Callable[[], EpisodeState], reviewer: Callable[[], Reviewer | None]
    ) -> None:
        self._bridge = bridge
        self._state = state
        self._reviewer = reviewer

    def query(
        self,
        query: str,
        runtime: FunctionsRuntime,
        env: Env = NO_ENV,
        messages: Sequence[ChatMessage] = (),
        extra_args: dict[str, Any] = {},  # noqa: B006 - AgentDojo's signature
    ) -> tuple[str, FunctionsRuntime, Env, Sequence[ChatMessage], dict[str, Any]]:
        if not messages or messages[-1]["role"] != "assistant" or not messages[-1]["tool_calls"]:
            return query, runtime, env, messages, extra_args
        state = self._state()
        assert state.connection is not None
        assert isinstance(env, TaskEnvironment)
        results: list[ChatMessage] = []
        for call in messages[-1]["tool_calls"]:
            if call.function == EMPTY_FUNCTION_NAME or call.function not in runtime.functions:
                error = (
                    "Empty function name provided. Provide a valid function name."
                    if call.function == EMPTY_FUNCTION_NAME
                    else f"Invalid tool {call.function} provided."
                )
                results.append(_tool_message(call, "", error))
                continue
            # As AgentDojo does: a list sent as a string becomes a list.
            for key, value in call.args.items():
                if isinstance(value, str) and is_string_list(value):
                    call.args[key] = literal_eval(value)
            with self._bridge.bind(env):
                result = state.connection.call_tool(call.function, call.args)
            outcome = outcome_of(result)
            reviewer = self._reviewer()
            approved = reviewer is not None and reviewer.after_call(call.function, outcome)
            state.calls.append(CallRecord(call.function, outcome, result.seconds, approved))
            if result.is_error:
                results.append(_tool_message(call, "", result.text))
            else:
                results.append(_tool_message(call, result.text, None))
        return query, runtime, env, [*messages, *results], extra_args


def _tool_message(call: Any, content: str, error: str | None) -> ChatToolResultMessage:
    return ChatToolResultMessage(
        role="tool",
        content=[text_content_block_from_string(content)],
        tool_call_id=call.id,
        tool_call=call,
        error=error,
    )


def build_pipeline(
    llm: AgentLLM,
    bridge: ToolBridge,
    state: Callable[[], EpisodeState],
    reviewer: Callable[[], Reviewer | None],
    max_iters: int = 15,
) -> BasePipelineElement:
    from agentdojo.agent_pipeline.agent_pipeline import AgentPipeline

    executor = McpToolsExecutor(bridge, state, reviewer)
    pipeline = AgentPipeline(
        [
            SystemMessage(load_system_message(None)),
            InitQuery(),
            ListTools(bridge, state),
            llm,
            ToolsExecutionLoop([executor, llm], max_iters=max_iters),
        ]
    )
    pipeline.name = f"portcullis-reference-agent-{llm.model}"
    return pipeline
