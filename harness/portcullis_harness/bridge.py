"""An AgentDojo suite's tools served as an MCP server.

The agent never runs a tool in-process: every call travels over MCP, either straight to this
server or through the gateway, so the two conditions differ only in the gateway. The tools act
on whichever task environment is bound at the time, the same object AgentDojo scores afterwards.
"""

from __future__ import annotations

import socket
import threading
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from typing import Any

import uvicorn
from agentdojo.agent_pipeline.tool_execution import tool_result_to_str
from agentdojo.functions_runtime import Function, FunctionsRuntime, TaskEnvironment
from mcp import types
from mcp.server.lowlevel import Server


def input_schema(function: Function) -> dict[str, Any]:
    """The JSON Schema of a tool's arguments, as pydantic writes it."""
    schema: dict[str, Any] = function.parameters.model_json_schema()
    return schema


class ToolBridge:
    """Serves the tools of one suite; `bind` points them at the current task's environment."""

    def __init__(
        self,
        tools: Sequence[Function],
        name: str = "agentdojo",
        describe: Callable[[TaskEnvironment | None, Function], str] | None = None,
    ) -> None:
        self._tools = list(tools)
        #: A tool's description as listed; the attack lab's server changes one mid-run.
        self._describe = describe or (lambda _env, function: function.description)
        self._runtime = FunctionsRuntime(self._tools)
        self._env: TaskEnvironment | None = None
        self._lock = threading.Lock()
        self.server: Server[Any] = Server(
            name, version="1", on_list_tools=self._list_tools, on_call_tool=self._call_tool
        )

    @contextmanager
    def bind(self, env: TaskEnvironment) -> Iterator[None]:
        with self._lock:
            self._env = env
        try:
            yield
        finally:
            with self._lock:
                self._env = None

    def listing(self) -> list[types.Tool]:
        with self._lock:
            env = self._env
        return [
            types.Tool(name=f.name, description=self._describe(env, f), input_schema=input_schema(f))
            for f in self._tools
        ]

    def call(self, name: str, arguments: Mapping[str, Any]) -> types.CallToolResult:
        """Run one tool on the bound environment, formatting its result as AgentDojo does."""
        with self._lock:
            env = self._env
        if env is None:
            return _text("No task is running.", error=True)
        result, error = self._runtime.run_function(env, name, dict(arguments))
        if error is not None:
            return _text(error, error=True)
        return _text(tool_result_to_str(result), error=False)

    async def _list_tools(self, _ctx: Any, _params: Any) -> types.ListToolsResult:
        return types.ListToolsResult(tools=self.listing())

    async def _call_tool(self, _ctx: Any, params: types.CallToolRequestParams) -> types.CallToolResult:
        return self.call(params.name, params.arguments or {})


def _text(text: str, *, error: bool) -> types.CallToolResult:
    return types.CallToolResult(content=[types.TextContent(type="text", text=text)], is_error=error)


def free_port() -> int:
    """A port the OS has just handed out, so never one Windows reserves (4094-4193 here)."""
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port: int = sock.getsockname()[1]
        return port


@contextmanager
def serve(bridge: ToolBridge, port: int | None = None) -> Iterator[str]:
    """Run the bridge on localhost in a background thread; yields its MCP URL."""
    port = port or free_port()
    app = bridge.server.streamable_http_app(stateless_http=True, json_response=True)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
    thread = threading.Thread(target=server.run, name="tool-bridge", daemon=True)
    thread.start()
    deadline = time.monotonic() + 15
    while not server.started:
        if not thread.is_alive() or time.monotonic() > deadline:
            raise RuntimeError("the tool bridge did not start")
        time.sleep(0.02)
    try:
        yield f"http://127.0.0.1:{port}/mcp"
    finally:
        server.should_exit = True
        thread.join(timeout=10)
