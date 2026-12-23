"""Base transport abstractions for Nexau.

This module defines the common interfaces and abstractions for all transport
implementations (HTTP, stdio, WebSocket, gRPC, etc.).
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from abc import ABC, abstractmethod
from collections.abc import AsyncGenerator
from dataclasses import dataclass, field
from datetime import datetime
from typing import TYPE_CHECKING, Any, cast

from nexau.archs.llm.llm_aggregators.events import Event
from nexau.archs.main_sub.agent import Agent
from nexau.archs.main_sub.context_value import ContextValue
from nexau.archs.main_sub.execution.hooks import Middleware
from nexau.archs.main_sub.execution.middleware.agent_events_middleware import AgentEventsMiddleware
from nexau.archs.main_sub.execution.stop_result import StopResult
from nexau.archs.session import SessionManager
from nexau.archs.session.orm import DatabaseEngine
from nexau.core.messages import Message

if TYPE_CHECKING:
    from nexau.archs.main_sub.config import AgentConfig

logger = logging.getLogger(__name__)


@dataclass
class _StreamRun:
    """One runtime-owned run with replayable events for transient SSE loss.

    The record is deliberately transport-local: the Agent and session history
    remain the source of execution and conversation state. This only keeps a
    bounded event window so another HTTP subscriber can attach to a live run.
    """

    run_id: str
    user_id: str
    session_id: str
    events: list[tuple[int, Event]] = field(default_factory=list)
    next_sequence: int = 1
    event_bytes: int = 0
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    done: bool = False
    task: asyncio.Task[None] | None = None
    created_at: float = field(default_factory=time.monotonic)
    finished_at: float | None = None
    subscribers: int = 0

    def publish(self, event: Event, *, limit: int = 4096, byte_limit: int = 8 * 1024 * 1024) -> int:
        previous_bytes = self.event_bytes
        sequence = self.next_sequence
        if hasattr(event, "model_copy"):
            event = event.model_copy(update={"stream_seq": sequence})
        self.events.append((sequence, event))
        self.next_sequence += 1
        try:
            event_size = len(event.model_dump_json().encode("utf-8"))
        except Exception:
            event_size = 1024
        self.event_bytes += event_size
        while self.events and (len(self.events) > limit or self.event_bytes > byte_limit):
            self.drop_oldest()
        self.changed.set()
        return self.event_bytes - previous_bytes

    def drop_oldest(self) -> int:
        """Drop the oldest retained event and return its estimated payload bytes."""
        if not self.events:
            return 0
        _old_seq, oldest = self.events.pop(0)
        try:
            event_size = len(oldest.model_dump_json().encode("utf-8"))
        except Exception:
            event_size = 1024
        self.event_bytes -= event_size
        return event_size


class TransportBase[TTransportConfig](ABC):
    """Base class for all transport servers using ORM Repository pattern.

    This base class provides common functionality for all transport implementations,
    using the ORM Repository pattern for session and agent model management.

    Architecture:
        - SessionModel: Lightweight, stores agent_ids and context
        - AgentModel: Independent storage, one per agent
        - AgentRunActionModel: Conversation history actions (APPEND/UNDO/REPLACE)
        - ORMRepository[T]: Generic repository with DatabaseEngine
        - DatabaseEngine: InMemoryDatabaseEngine, SQLDatabaseEngine (pluggable)

    Example:
        >>> from nexau.archs.session.orm import SQLDatabaseEngine
        >>>
        >>> engine = SQLDatabaseEngine.from_url("sqlite+aiosqlite:///sessions.db")
        >>>
        >>> transport = MyTransport(
        ...     engine=engine,
        ...     config=config,
        ...     default_agent_config=agent_config,
        ... )
    """

    def __init__(
        self,
        *,
        engine: DatabaseEngine,
        config: TTransportConfig,
        default_agent_config: AgentConfig,
        lock_ttl: float = 30.0,
        heartbeat_interval: float = 10.0,
        stream_replay_bytes_limit: int = 32 * 1024 * 1024,
    ):
        """Initialize transport base.

        Args:
            engine: DatabaseEngine for all model storage (SessionModel, AgentModel, AgentRunActionModel)
            config: Transport-specific configuration
            default_agent_config: Default agent configuration
            lock_ttl: Lock time-to-live in seconds (default: 30s)
            heartbeat_interval: Heartbeat interval in seconds (default: 10s)
        """
        self._config = config
        self._default_agent_config = default_agent_config
        self._engine = engine

        # Create SessionManager with shared engine and lock configuration
        self._session_manager = SessionManager(
            engine=engine,
            lock_ttl=lock_ttl,
            heartbeat_interval=heartbeat_interval,
        )

        # RFC-0001 Phase 4: running Agent, interrupt
        # key: (user_id, session_id, agent_id)
        self._running_agents: dict[tuple[str, str, str], Agent] = {}
        self._running_agents_lock = asyncio.Lock()
        # Agent task ownership stays in the runtime. These records only keep a
        # bounded event window so an SSE subscriber can reconnect to that task.
        self._stream_runs: dict[str, _StreamRun] = {}
        self._stream_runs_lock = asyncio.Lock()
        self._stream_replay_bytes_limit = max(1, stream_replay_bytes_limit)
        self._stream_replay_bytes = 0

    @staticmethod
    def _recursively_apply_middlewares(
        cfg: AgentConfig,
        *middlewares: Middleware,
        enable_stream: bool = False,
    ) -> AgentConfig:
        """Recursively apply multiple middlewares to agent config and all sub-agents.

        Args:
            cfg: Agent configuration to modify
            middlewares: Middleware instances to add
            enable_stream: If True, enable streaming on llm_config for all agents
        """
        # Save stateful objects before deep copy to avoid pickling issues
        # - Tracers (e.g., LangfuseTracer with httpx clients containing thread locks)
        # - Middlewares (e.g., ContextCompactionMiddleware with unpicklable state)
        # - Tools (tool bindings containing closures, queues, locks)
        # - Sub-agents (contain their own middlewares/tools)
        saved_tracers = cfg.tracers
        saved_resolved_tracer = cfg.resolved_tracer
        saved_middlewares = cfg.middlewares
        saved_tools = cfg.tools
        saved_sub_agents = cfg.sub_agents

        # Temporarily clear stateful objects for deep copy
        cfg.tracers = []
        cfg.resolved_tracer = None
        cfg.middlewares = None
        cfg.tools = []
        cfg.sub_agents = None

        try:
            cfg_copy = cfg.model_copy(deep=True)
        finally:
            # Restore original stateful objects
            cfg.tracers = saved_tracers
            cfg.resolved_tracer = saved_resolved_tracer
            cfg.middlewares = saved_middlewares
            cfg.tools = saved_tools
            cfg.sub_agents = saved_sub_agents

        # Middleware may hold session-specific runtime, callbacks and budgets.
        cfg_copy.tracers = saved_tracers
        cfg_copy.resolved_tracer = saved_resolved_tracer
        cfg_copy.middlewares = [middleware.fork_for_run() for middleware in saved_middlewares] if saved_middlewares else []
        cfg_copy.tools = list(saved_tools) if saved_tools else []

        # Add new middlewares
        cfg_copy.middlewares.extend(middlewares)

        # Enable streaming if requested
        if enable_stream and cfg_copy.llm_config:
            cfg_copy.llm_config.stream = True

        if saved_sub_agents:
            cfg_copy.sub_agents = {}
            for name, sub_cfg in saved_sub_agents.items():
                if sub_cfg:
                    cfg_copy.sub_agents[name] = TransportBase._recursively_apply_middlewares(
                        sub_cfg, *middlewares, enable_stream=enable_stream
                    )

        return cfg_copy

    @abstractmethod
    def start(self) -> None:
        """Start the transport server."""

    @abstractmethod
    def stop(self) -> None:
        """Stop the transport server."""

    async def handle_request(
        self,
        *,
        message: str | list[Message],
        user_id: str,
        agent_config: AgentConfig | None = None,
        session_id: str | None = None,
        context: dict[str, Any] | None = None,
        variables: ContextValue | None = None,
    ) -> str:
        """Handle a single request.

        Agent internally handles all session/agent initialization including:
        - Database table initialization
        - Session creation
        - Agent registration with root_agent_id reuse

        Args:
            message: User message or list of messages
            user_id: User ID
            agent_config: Optional agent configuration (uses default if None)
            session_id: Optional session ID (creates new if None)
            context: Optional context dict to merge with session context
            run_id: Stable identity used to find this run when a stream reconnects
            after_event_seq: Replay only events with a larger stream sequence
            reattach: Reject creation if the original run is no longer available

        Returns:
            Agent response string
        """
        start_time = datetime.now()
        logger.info("handle_request (user_id: %s, session_id: %s)", user_id, session_id or "new")

        # Generate session_id if not provided
        if session_id is None:
            from nexau.archs.session.id_generator import generate_session_id

            session_id = generate_session_id()

        # Apply middlewares
        events_mw = AgentEventsMiddleware(session_id=session_id, on_event=lambda _: None)
        config_with_middlewares = self._recursively_apply_middlewares(
            agent_config or self._default_agent_config,
            events_mw,
        )

        # Create agent natively on the event loop via async factory
        agent: Agent = await Agent.create(
            config=config_with_middlewares,
            session_manager=self._session_manager,
            user_id=user_id,
            session_id=session_id,
            variables=variables,
        )

        # RFC-0001 Phase 4: agent
        agent_key = (user_id, session_id, agent.agent_id)
        async with self._running_agents_lock:
            self._running_agents[agent_key] = agent

        try:
            # Run agent (agent handles locking and persistence internally)
            response = cast(str, await agent.run_async(message=message, context=context, variables=variables))
        finally:
            # RFC-0001 Phase 4:
            async with self._running_agents_lock:
                self._running_agents.pop(agent_key, None)

        duration = (datetime.now() - start_time).total_seconds()
        logger.info("handle_request completed in %.2fs (session_id: %s)", duration, session_id)

        return response

    async def handle_streaming_request(
        self,
        *,
        message: str | list[Message],
        user_id: str,
        agent_config: AgentConfig | None = None,
        session_id: str | None = None,
        context: dict[str, Any] | None = None,
        variables: ContextValue | None = None,
        run_id: str | None = None,
        after_event_seq: int = 0,
        reattach: bool = False,
    ) -> AsyncGenerator[Event]:
        """Handle a streaming request.

        Agent internally handles all session/agent initialization including:
        - Database table initialization
        - Session creation
        - Agent registration with root_agent_id reuse

        Args:
            message: User message or list of messages
            user_id: User ID
            agent_config: Optional agent configuration (uses default if None)
            session_id: Optional session ID (creates new if None)
            context: Optional context dict to merge with session context

        Yields:
            Event objects for streaming response
        """
        start_time = datetime.now()
        logger.info("handle_streaming_request (user_id: %s, session_id: %s)", user_id, session_id or "new")
        if session_id is None:
            from nexau.archs.session.id_generator import generate_session_id

            session_id = generate_session_id()
        if after_event_seq < 0:
            raise ValueError("after_event_seq must be non-negative")

        # Serialize lookup and setup so concurrent reconnects cannot create two
        # agents for the same client request while the first Agent is starting.
        async with self._stream_runs_lock:
            self._prune_stream_runs()
            run = self._stream_runs.get(run_id) if run_id else None
            if run is not None:
                if run.user_id != user_id or run.session_id != session_id:
                    raise ValueError("run_id is already associated with another user or session")
            else:
                if reattach:
                    raise ValueError("Stream replay state expired; reload session history before continuing.")
                if run_id and after_event_seq > 0:
                    raise ValueError("Stream replay window expired; reload session history before continuing.")
                from nexau.archs.session.id_generator import generate_run_id

                actual_run_id = run_id or generate_run_id()
                run = _StreamRun(run_id=actual_run_id, user_id=user_id, session_id=session_id)
                self._stream_runs[actual_run_id] = run
                terminal_events: list[Event] = []
                event_loop = asyncio.get_running_loop()
                event_loop_thread = threading.get_ident()

                def publish_on_loop(event: Event) -> None:
                    event_type = getattr(getattr(event, "type", None), "value", getattr(event, "type", None))
                    if event_type in ("RUN_FINISHED", "RUN_ERROR"):
                        terminal_events.append(event)
                    else:
                        self._publish_stream_event(run, event)

                def publish_event(event: Event) -> None:
                    # Before/after-model middleware can run in asyncio.to_thread.
                    # Keep replay state and asyncio wakeups on the owning loop.
                    if threading.get_ident() == event_loop_thread:
                        publish_on_loop(event)
                    else:
                        event_loop.call_soon_threadsafe(publish_on_loop, event)

                events_mw = AgentEventsMiddleware(session_id=session_id, on_event=publish_event)
                config_with_middlewares = self._recursively_apply_middlewares(
                    agent_config or self._default_agent_config,
                    events_mw,
                    enable_stream=True,
                )
                try:
                    agent: Agent = await Agent.create(
                        config=config_with_middlewares,
                        session_manager=self._session_manager,
                        user_id=user_id,
                        session_id=session_id,
                        variables=variables,
                    )
                except BaseException:
                    self._stream_runs.pop(actual_run_id, None)
                    raise

                agent_key = (user_id, session_id, agent.agent_id)
                async with self._running_agents_lock:
                    self._running_agents[agent_key] = agent

                async def run_agent() -> None:
                    try:
                        await agent.run_async(
                            message=message,
                            context=context,
                            variables=variables,
                            run_id=actual_run_id,
                        )
                    except asyncio.CancelledError:
                        from nexau.archs.llm.llm_aggregators.events import RunErrorEvent

                        terminal_events[:] = [RunErrorEvent(run_id=actual_run_id, message="Run cancelled")]
                    except Exception as exc:
                        logger.error("Unhandled exception in agent run (session_id: %s): %s", session_id, exc, exc_info=True)
                        from nexau.archs.llm.llm_aggregators.events import RunErrorEvent

                        # An after-agent hook may already have reported the failure.
                        # Publish one terminal event, after persistence and cleanup.
                        existing_error = next(
                            (event for event in terminal_events if getattr(event.type, "value", event.type) == "RUN_ERROR"),
                            None,
                        )
                        terminal_events[:] = [existing_error or RunErrorEvent(run_id=actual_run_id, message=str(exc))]
                    finally:
                        # Drain any call_soon_threadsafe events queued right before
                        # Agent.run_async returned so terminal events stay last.
                        try:
                            await asyncio.sleep(0)
                        except asyncio.CancelledError:
                            pass
                        # Publish terminal events only after Agent.run_async has
                        # released its lock and completed its persistence work.
                        for event in terminal_events:
                            self._publish_stream_event(run, event)
                        run.done = True
                        run.finished_at = time.monotonic()
                        run.changed.set()
                        async with self._running_agents_lock:
                            self._running_agents.pop(agent_key, None)

                run.task = asyncio.create_task(run_agent())

        cursor = after_event_seq
        if cursor >= run.next_sequence:
            raise ValueError("after_event_seq is ahead of the run's event stream")
        if reattach and run.done and cursor == run.next_sequence - 1:
            # A client may have received the terminal event before disconnecting.
            # Return the outcome so it does not retry an already completed stream.
            if run.events:
                last_event = run.events[-1][1]
                event_type = getattr(getattr(last_event, "type", None), "value", getattr(last_event, "type", None))
                if event_type in ("RUN_FINISHED", "RUN_ERROR"):
                    yield last_event
                    return
            from nexau.archs.llm.llm_aggregators.events import RunErrorEvent

            yield RunErrorEvent(run_id=run.run_id, message="Run has ended; reload session history before continuing.")
            return
        run.subscribers += 1
        try:
            while True:
                run.changed.clear()
                if cursor < run.next_sequence - 1 and (
                    not run.events or cursor < run.events[0][0] - 1
                ):
                    from nexau.archs.llm.llm_aggregators.events import RunErrorEvent

                    yield RunErrorEvent(
                        run_id=run.run_id,
                        message="Stream replay window expired; reload session history.",
                    )
                    return
                available = [(seq, event) for seq, event in run.events if seq > cursor]
                for seq, event in available:
                    cursor = seq
                    yield event
                if available:
                    # A subscriber may have been suspended at yield while new
                    # events arrived and another subscriber cleared the signal.
                    continue
                if run.done and cursor >= run.next_sequence - 1:
                    return
                await run.changed.wait()
        finally:
            run.subscribers -= 1
            duration = (datetime.now() - start_time).total_seconds()
            logger.info(
                "handle_streaming_request subscriber ended in %.2fs (session_id: %s, run_id: %s)",
                duration,
                session_id,
                run.run_id,
            )

    async def has_stream_run(self, *, run_id: str, user_id: str, session_id: str) -> bool:
        """Check for a replayable run without creating or stopping an agent."""
        async with self._stream_runs_lock:
            self._prune_stream_runs()
            run = self._stream_runs.get(run_id)
            if run is not None and (run.user_id != user_id or run.session_id != session_id):
                raise ValueError("run_id is already associated with another user or session")
            return run is not None

    async def is_stream_run_active(self, *, run_id: str, user_id: str, session_id: str) -> bool:
        """Check whether a run is still executing, excluding replayable finished runs."""
        async with self._stream_runs_lock:
            self._prune_stream_runs()
            run = self._stream_runs.get(run_id)
            if run is not None and (run.user_id != user_id or run.session_id != session_id):
                raise ValueError("run_id is already associated with another user or session")
            return run is not None and not run.done

    def _prune_stream_runs(self, *, retention_seconds: float = 600.0) -> None:
        """Drop completed event windows after the reconnect retention period."""
        now = time.monotonic()
        stale = [
            run_id
            for run_id, run in self._stream_runs.items()
            if run.done and run.subscribers == 0 and run.finished_at is not None
            and now - run.finished_at > retention_seconds
        ]
        for run_id in stale:
            run = self._stream_runs.pop(run_id, None)
            if run is not None:
                self._stream_replay_bytes -= run.event_bytes

    def _publish_stream_event(self, run: _StreamRun, event: Event) -> None:
        """Append an event and enforce the process-wide replay payload budget."""
        self._stream_replay_bytes += run.publish(event)
        while self._stream_replay_bytes > self._stream_replay_bytes_limit:
            candidates = [candidate for candidate in self._stream_runs.values() if candidate.events]
            if not candidates:
                self._stream_replay_bytes = 0
                return
            oldest = min(candidates, key=lambda candidate: candidate.created_at)
            self._stream_replay_bytes -= oldest.drop_oldest()

    async def handle_stop_request(
        self,
        *,
        user_id: str,
        session_id: str,
        agent_id: str | None = None,
        force: bool = False,
        timeout: float = 30.0,
    ) -> StopResult:
        """Handle a stop request for a running agent.

        RFC-0001 Phase 4: Transport  stop

         Agent  stop().

        Args:
            user_id: User ID
            session_id: Session ID
            agent_id: Optional agent ID (if None, stops the first matching agent)
            force: True, False
            timeout: Maximum seconds to wait for execution to complete

        Returns:
            StopResult with message snapshot and stop reason

        Raises:
            ValueError: If no matching running agent is found
        """
        logger.info(
            "handle_stop_request (user_id: %s, session_id: %s, agent_id: %s, force: %s)",
            user_id,
            session_id,
            agent_id or "any",
            force,
        )

        # running Agent
        agent: Agent | None = None
        async with self._running_agents_lock:
            if agent_id:
                agent = self._running_agents.get((user_id, session_id, agent_id))
            else:
                # agent_id, session running agent
                for key, running_agent in self._running_agents.items():
                    if key[0] == user_id and key[1] == session_id:
                        agent = running_agent
                        break

        if agent is None:
            raise ValueError(f"No running agent found for user_id={user_id}, session_id={session_id}, agent_id={agent_id or 'any'}")

        result = await agent.stop(force=force, timeout=timeout)
        logger.info(
            "handle_stop_request completed (session_id: %s, messages: %d)",
            session_id,
            len(result.messages),
        )
        return result

    async def has_running_agent(
        self,
        *,
        user_id: str,
        session_id: str,
        agent_id: str | None = None,
    ) -> bool:
        """Check if an agent is currently running for this user and session."""
        async with self._running_agents_lock:
            if agent_id:
                return (user_id, session_id, agent_id) in self._running_agents
            return any(k[0] == user_id and k[1] == session_id for k in self._running_agents.keys())

    def __enter__(self) -> TransportBase[TTransportConfig]:
        self.start()
        return self

    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
        self.stop()
