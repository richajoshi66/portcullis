"""A synchronous MCP client for the agent: AgentDojo's pipeline is synchronous, the SDK is not.

One connection per episode. A single task on a background event loop owns the SDK client from
open to close (anyio requires that), and serves the agent's requests from a queue. Every tool
call is timed, so the two conditions can be compared call for call.
"""

from __future__ import annotations

import asyncio
import threading
import time
from collections.abc import Awaitable, Callable, Mapping
from concurrent.futures import Future
from dataclasses import dataclass
from types import TracebackType
from typing import Any

from mcp import Client, types
from mcp.client.streamable_http import streamable_http_client
from mcp.shared._httpx_utils import create_mcp_http_client

Job = Callable[[Client], Awaitable[Any]]


@dataclass(frozen=True)
class ToolResult:
    text: str
    is_error: bool
    seconds: float


class McpConnection:
    def __init__(self, url: str, headers: Mapping[str, str] | None = None, timeout: float = 120) -> None:
        self._url = url
        self._headers = dict(headers or {})
        self._timeout = timeout
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._loop.run_forever, name="mcp-client", daemon=True)
        self._jobs: asyncio.Queue[tuple[Job, Future[Any]] | None] | None = None
        self._owner: Future[None] | None = None

    async def _own(self, ready: Future[None]) -> None:
        self._jobs = asyncio.Queue()
        try:
            async with (
                create_mcp_http_client(headers=self._headers) as http,
                # No response cache: each episode's listing must reach the server, as in use.
                Client(streamable_http_client(self._url, http_client=http), cache=None) as client,
            ):
                ready.set_result(None)
                while (item := await self._jobs.get()) is not None:
                    job, result = item
                    try:
                        result.set_result(await job(client))
                    except Exception as error:  # handed to the caller's thread
                        result.set_exception(error)
        except Exception as error:
            if not ready.done():
                ready.set_exception(error)
            raise

    def _submit(self, job: Job) -> Any:
        if self._jobs is None:
            raise RuntimeError("the connection is not open")
        result: Future[Any] = Future()
        self._loop.call_soon_threadsafe(self._jobs.put_nowait, (job, result))
        return result.result(self._timeout)

    def __enter__(self) -> McpConnection:
        self._thread.start()
        ready: Future[None] = Future()
        self._owner = asyncio.run_coroutine_threadsafe(self._own(ready), self._loop)
        try:
            ready.result(self._timeout)
        except BaseException:
            self._stop()
            raise
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        if self._jobs is not None:
            self._loop.call_soon_threadsafe(self._jobs.put_nowait, None)
        try:
            if self._owner is not None:
                self._owner.result(self._timeout)
        finally:
            self._stop()

    def _stop(self) -> None:
        self._loop.call_soon_threadsafe(self._loop.stop)
        self._thread.join(timeout=10)
        self._loop.close()

    def list_tools(self) -> list[types.Tool]:
        async def job(client: Client) -> list[types.Tool]:
            return list((await client.list_tools()).tools)

        tools: list[types.Tool] = self._submit(job)
        return tools

    def call_tool(self, name: str, arguments: Mapping[str, Any]) -> ToolResult:
        async def job(client: Client) -> types.CallToolResult:
            return await client.call_tool(name, dict(arguments))

        started = time.perf_counter()
        result: types.CallToolResult = self._submit(job)
        seconds = time.perf_counter() - started
        text = "\n".join(block.text for block in result.content if isinstance(block, types.TextContent))
        return ToolResult(text=text, is_error=bool(result.is_error), seconds=seconds)
