# Copyright (c) Nex-AGI. All rights reserved.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Unit tests for transport base class."""

import asyncio
import time
from dataclasses import dataclass
from unittest.mock import AsyncMock, Mock, patch

import pytest

from nexau.archs.llm.llm_config import LLMConfig
from nexau.archs.main_sub.agent import Agent
from nexau.archs.main_sub.config import AgentConfig
from nexau.archs.session import InMemoryDatabaseEngine, SessionManager
from nexau.archs.transports.base import TransportBase


@dataclass
class _TestConfig:
    """Test transport configuration."""

    host: str = "localhost"
    port: int = 8080


class ConcreteTransport(TransportBase[_TestConfig]):
    """Concrete implementation for testing."""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._started = False

    def start(self) -> None:
        self._started = True

    def stop(self) -> None:
        self._started = False


class TestTransportBase:
    """Test cases for TransportBase class."""

    @pytest.fixture
    def engine(self):
        """Create in-memory engine."""
        return InMemoryDatabaseEngine()

    @pytest.fixture
    def agent_config(self):
        """Create default agent config."""
        return AgentConfig(
            name="test_agent",
            system_prompt="You are a helpful assistant.",
            llm_config=LLMConfig(model="gpt-4o-mini"),
        )

    @pytest.fixture
    def transport(self, engine, agent_config):
        """Create transport instance."""
        return ConcreteTransport(
            engine=engine,
            config=_TestConfig(),
            default_agent_config=agent_config,
        )

    def test_initialization(self, transport):
        """Test transport initialization."""
        assert transport._config.host == "localhost"
        assert transport._config.port == 8080
        assert transport._session_manager is not None

    def test_start_stop(self, transport):
        """Test start and stop methods."""
        assert not transport._started

        transport.start()
        assert transport._started

        transport.stop()
        assert not transport._started

    def test_context_manager(self, transport):
        """Test context manager protocol."""
        with transport as t:
            assert t._started
            assert t is transport

        assert not transport._started

    def test_recursively_apply_middlewares(self, agent_config):
        """Test _recursively_apply_middlewares method."""
        middleware = Mock()

        result = TransportBase._recursively_apply_middlewares(
            agent_config,
            middleware,
            enable_stream=True,
        )

        assert middleware in result.middlewares
        assert result.llm_config.stream is True

    def test_compaction_runtime_is_isolated_between_sessions(self):
        from types import SimpleNamespace

        from nexau.archs.main_sub.execution.middleware.context_compaction import ContextCompactionMiddleware
        from nexau.archs.main_sub.execution.middleware.round_and_token_reminder import RoundAndTokenReminderMiddleware

        compaction = ContextCompactionMiddleware(compaction_strategy="llm_summary", auto_compact=True)
        reminder = RoundAndTokenReminderMiddleware()
        config = AgentConfig(
            name="test", system_prompt="Test",
            llm_config=LLMConfig(model="test", api_key="test", base_url="http://localhost/v1"),
            middlewares=[compaction, reminder],
        )
        first = TransportBase._recursively_apply_middlewares(config)
        second = TransportBase._recursively_apply_middlewares(config)
        first_compaction, first_reminder = first.middlewares
        second_compaction, second_reminder = second.middlewares
        assert first_compaction is not second_compaction
        assert first_reminder is not second_reminder
        first_compaction.set_llm_runtime(config.llm_config, object(), session_id="first", max_context_tokens=8192)
        second_compaction.set_llm_runtime(config.llm_config, object(), session_id="second", max_context_tokens=32768)
        first_reminder.set_llm_runtime(config.llm_config, max_context_tokens=8192)
        second_reminder.set_llm_runtime(config.llm_config, max_context_tokens=32768)
        assert first_compaction.max_context_tokens == first_reminder.max_context_tokens == 8192
        assert second_compaction.max_context_tokens == second_reminder.max_context_tokens == 32768
        assert first_compaction._session_id == "first"
        assert second_compaction._session_id == "second"
        assert first_compaction.compaction_strategy is not second_compaction.compaction_strategy
        first_events, second_events = [], []
        first_compaction.set_event_emitter(first_events.append)
        second_compaction.set_event_emitter(second_events.append)
        first_compaction._emit_compaction_started(
            agent_state=SimpleNamespace(run_id="first-run"),
            phase="before_model", mode="regular", trigger_reason="threshold",
            original_message_count=2, original_token_count=6144,
        )
        assert [event.run_id for event in first_events] == ["first-run"]
        assert second_events == []

    def test_recursively_apply_middlewares_with_sub_agents(self):
        """Test _recursively_apply_middlewares applies to sub-agents."""
        sub_config = AgentConfig(
            name="sub_agent",
            llm_config=LLMConfig(model="gpt-4o-mini"),
        )
        parent_config = AgentConfig(
            name="parent_agent",
            llm_config=LLMConfig(model="gpt-4o-mini"),
            sub_agents={"sub": sub_config},
        )
        middleware = Mock()

        result = TransportBase._recursively_apply_middlewares(
            parent_config,
            middleware,
            enable_stream=True,
        )

        assert middleware in result.middlewares
        assert middleware in result.sub_agents["sub"].middlewares
        assert result.sub_agents["sub"].llm_config.stream is True

    def test_handle_request(self, transport):
        """Test handle_request method."""
        with patch("nexau.archs.transports.base.Agent") as mock_agent_cls:
            mock_agent = Mock()
            mock_agent.run_async = AsyncMock(return_value="Test response")
            mock_agent_cls.create = AsyncMock(return_value=mock_agent)

            response = asyncio.run(
                transport.handle_request(
                    message="Hello",
                    user_id="user_123",
                )
            )

            assert response == "Test response"
            mock_agent.run_async.assert_called_once()

    def test_handle_request_with_session_id(self, transport):
        """Test handle_request with existing session_id."""
        with patch("nexau.archs.transports.base.Agent") as mock_agent_cls:
            mock_agent = Mock()
            mock_agent.run_async = AsyncMock(return_value="Test response")
            mock_agent_cls.create = AsyncMock(return_value=mock_agent)

            response = asyncio.run(
                transport.handle_request(
                    message="Hello",
                    user_id="user_123",
                    session_id="existing_session",
                )
            )

            assert response == "Test response"

    def test_handle_request_with_context(self, transport):
        """Test handle_request with context."""
        with patch("nexau.archs.transports.base.Agent") as mock_agent_cls:
            mock_agent = Mock()
            mock_agent.run_async = AsyncMock(return_value="Test response")
            mock_agent_cls.create = AsyncMock(return_value=mock_agent)

            response = asyncio.run(
                transport.handle_request(
                    message="Hello",
                    user_id="user_123",
                    context={"key": "value"},
                )
            )

            assert response == "Test response"
            call_kwargs = mock_agent.run_async.call_args[1]
            assert call_kwargs["context"] == {"key": "value"}

    def test_handle_streaming_request(self, transport):
        """Test handle_streaming_request method."""
        with patch("nexau.archs.transports.base.Agent") as mock_agent_cls:
            mock_agent = Mock()
            mock_agent.run_async = AsyncMock(return_value="Test response")
            mock_agent_cls.create = AsyncMock(return_value=mock_agent)

            async def run_test():
                collected = []
                async for event in transport.handle_streaming_request(
                    message="Hello",
                    user_id="user_123",
                ):
                    collected.append(event)
                return collected

            asyncio.run(run_test())

            # Agent should have been called
            mock_agent.run_async.assert_called_once()

    def test_async_agent_create_in_async_context(self, engine, agent_config):
        """Creating Agent via Agent.create() in async context works natively."""
        session_manager = SessionManager(engine=engine)

        async def create_agent_in_async_context():
            return await Agent.create(
                config=agent_config,
                session_manager=session_manager,
                user_id="user_1",
                session_id="session_1",
            )

        agent = asyncio.run(create_agent_in_async_context())
        assert agent is not None
        assert agent.agent_id
        assert agent.global_storage is not None
        assert agent._session_id == "session_1"

    def test_async_loop_nesting_fix_via_to_thread(self, engine, agent_config):
        """Verify the fix: creating Agent via asyncio.to_thread from async context completes.

        Transport creates agent in a worker thread via to_thread(create_agent); in that
        thread there is no running loop, so syncify() creates a new loop and runs
        session init there, no deadlock.
        """
        session_manager = SessionManager(engine=engine)

        def create_agent_sync():
            return Agent(
                config=agent_config,
                session_manager=session_manager,
                user_id="user_1",
                session_id="session_1",
            )

        async def create_via_to_thread():
            return await asyncio.to_thread(create_agent_sync)

        agent = asyncio.run(asyncio.wait_for(create_via_to_thread(), timeout=10.0))
        assert agent is not None
        assert agent.agent_id
        assert agent.global_storage is not None
        assert agent._session_id == "session_1"

    def test_handle_streaming_request_defers_terminal_event_until_agent_exit(self, transport):
        """RUN_FINISHED must only yield after agent.run_async finishes teardown and lock release."""
        from nexau.archs.llm.llm_aggregators.events import RunFinishedEvent, TextMessageContentEvent
        from nexau.archs.main_sub.execution.middleware.agent_events_middleware import AgentEventsMiddleware

        captured_on_event = None
        lock_released = False
        yielded: list[tuple[str, bool, int]] = []

        async def fake_create(*, config, **_kwargs):
            nonlocal captured_on_event
            for mw in config.middlewares:
                if isinstance(mw, AgentEventsMiddleware):
                    captured_on_event = mw.on_event
            mock_agent = Mock()
            mock_agent.agent_id = "agent_deferred_test"

            async def fake_run_async(**_run_kwargs):
                try:
                    captured_on_event(TextMessageContentEvent(message_id="m1", delta="hello"))
                    captured_on_event(RunFinishedEvent(thread_id="s_defer", run_id="r_defer"))
                    # Hold lock/teardown briefly after emitting RunFinishedEvent
                    await asyncio.sleep(0.05)
                    return "done"
                finally:
                    nonlocal lock_released
                    lock_released = True

            mock_agent.run_async = AsyncMock(side_effect=fake_run_async)
            return mock_agent

        with patch("nexau.archs.transports.base.Agent") as mock_agent_cls:
            mock_agent_cls.create = fake_create

            async def run_test():
                async for ev in transport.handle_streaming_request(
                    message="Hello",
                    user_id="user_1",
                    session_id="s_defer",
                ):
                    ev_type = getattr(getattr(ev, "type", None), "value", getattr(ev, "type", None))
                    yielded.append((str(ev_type), lock_released, len(transport._running_agents)))

            asyncio.run(run_test())

        assert len(yielded) == 2
        assert yielded[0][0] == "TEXT_MESSAGE_CONTENT"
        assert yielded[0][1] is False  # Content streams immediately before teardown completes
        assert yielded[1] == ("RUN_FINISHED", True, 0)

    def test_stream_disconnect_keeps_run_alive_and_replays_from_cursor(self, transport):
        """A dropped subscriber must not cancel the run; reattach replays its tail once."""
        from nexau.archs.llm.llm_aggregators.events import RunFinishedEvent, TextMessageContentEvent
        from nexau.archs.main_sub.execution.middleware.agent_events_middleware import AgentEventsMiddleware

        gate = asyncio.Event()
        captured_on_event = None
        calls = 0

        async def fake_create(*, config, **_kwargs):
            nonlocal captured_on_event
            for mw in config.middlewares:
                if isinstance(mw, AgentEventsMiddleware):
                    captured_on_event = mw.on_event
            mock_agent = Mock()
            mock_agent.agent_id = "agent_replay_test"

            async def fake_run_async(**_run_kwargs):
                nonlocal calls
                calls += 1
                captured_on_event(TextMessageContentEvent(message_id="m_replay", delta="before disconnect"))
                await gate.wait()
                captured_on_event(TextMessageContentEvent(message_id="m_replay", delta="after reconnect"))
                captured_on_event(RunFinishedEvent(thread_id="s_replay", run_id="run_replay"))
                return "done"

            mock_agent.run_async = AsyncMock(side_effect=fake_run_async)
            return mock_agent

        with patch("nexau.archs.transports.base.Agent") as mock_agent_cls:
            mock_agent_cls.create = fake_create

            async def run_test():
                first_stream = transport.handle_streaming_request(
                    message="Task", user_id="user_replay", session_id="s_replay", run_id="run_replay"
                )
                first = await anext(first_stream)
                assert first.delta == "before disconnect"
                assert first.stream_seq == 1
                await first_stream.aclose()

                run = transport._stream_runs["run_replay"]
                assert not run.done
                assert not run.task.cancelled()

                gate.set()
                resumed = [
                    event
                    async for event in transport.handle_streaming_request(
                        message=[],
                        user_id="user_replay",
                        session_id="s_replay",
                        run_id="run_replay",
                        after_event_seq=1,
                    )
                ]
                assert [event.stream_seq for event in resumed] == [2, 3]
                assert resumed[0].delta == "after reconnect"
                assert resumed[1].type.value == "RUN_FINISHED"
                assert calls == 1

            asyncio.run(run_test())

    def test_stream_run_id_is_scoped_to_user_and_session(self, transport):
        """A reconnect cannot attach to another user's run."""
        from nexau.archs.transports.base import _StreamRun

        async def run_test():
            transport._stream_runs["run_scoped"] = _StreamRun(
                run_id="run_scoped", user_id="owner", session_id="session_owner", done=True
            )
            with pytest.raises(ValueError, match="another user or session"):
                async for _ in transport.handle_streaming_request(
                    message=[], user_id="intruder", session_id="session_owner", run_id="run_scoped"
                ):
                    pass

        asyncio.run(run_test())

    def test_active_stream_query_excludes_finished_replayable_run(self, transport):
        """Transcript reload distinguishes a live run from a finished replay window."""
        from nexau.archs.transports.base import _StreamRun

        run = _StreamRun(run_id="run_status", user_id="owner", session_id="session_status", done=False)
        transport._stream_runs[run.run_id] = run

        async def run_test():
            assert await transport.is_stream_run_active(
                run_id=run.run_id, user_id=run.user_id, session_id=run.session_id,
            )
            run.done = True
            run.finished_at = time.monotonic()
            assert not await transport.is_stream_run_active(
                run_id=run.run_id, user_id=run.user_id, session_id=run.session_id,
            )

        asyncio.run(run_test())

    def test_replay_window_gap_returns_recovery_error(self, transport):
        """A cursor older than the bounded event window receives an explicit recovery error."""
        from nexau.archs.llm.llm_aggregators.events import TextMessageContentEvent
        from nexau.archs.transports.base import _StreamRun

        run = _StreamRun(run_id="run_window", user_id="owner", session_id="session_window", done=True)
        for delta in ("one", "two", "three"):
            run.publish(TextMessageContentEvent(message_id="m_window", delta=delta), limit=2)
        transport._stream_runs[run.run_id] = run

        async def run_test():
            replay = [
                event
                async for event in transport.handle_streaming_request(
                    message=[], user_id="owner", session_id="session_window",
                    run_id="run_window", after_event_seq=0,
                )
            ]
            assert len(replay) == 1
            assert "replay window expired" in replay[0].message

        asyncio.run(run_test())

    def test_explicit_reattach_never_starts_an_unknown_run(self, transport):
        """Continue is attach-only, even when the last delivered cursor is zero."""
        async def run_test():
            with pytest.raises(ValueError, match="replay state expired"):
                async for _ in transport.handle_streaming_request(
                    message="must not run again", user_id="owner", session_id="missing_session",
                    run_id="missing_run", after_event_seq=0, reattach=True,
                ):
                    pass

        asyncio.run(run_test())

    def test_process_replay_budget_drops_oldest_events_across_runs(self, transport):
        """Replay payload storage has a process-wide bound, not only a per-run bound."""
        import time

        from nexau.archs.llm.llm_aggregators.events import TextMessageContentEvent
        from nexau.archs.transports.base import _StreamRun

        first = _StreamRun(
            run_id="run_budget_first", user_id="owner", session_id="session_first",
            created_at=time.monotonic() - 1,
        )
        second = _StreamRun(run_id="run_budget_second", user_id="owner", session_id="session_second")
        sample = TextMessageContentEvent(message_id="m_budget", delta="x")
        event_bytes = len(sample.model_copy(update={"stream_seq": 1}).model_dump_json().encode("utf-8"))
        transport._stream_replay_bytes_limit = event_bytes * 2
        transport._stream_runs.update({first.run_id: first, second.run_id: second})

        for run in (first, second, second):
            transport._publish_stream_event(run, sample)

        assert transport._stream_replay_bytes <= transport._stream_replay_bytes_limit
        assert first.events == []
        assert len(second.events) == 2
        assert transport._stream_replay_bytes == second.event_bytes

    def test_slow_subscriber_catches_up_after_another_subscriber_wakes(self, transport):
        """A subscriber paused at yield must recheck events before waiting again."""
        from nexau.archs.llm.llm_aggregators.events import TextMessageContentEvent
        from nexau.archs.transports.base import _StreamRun

        async def run_test():
            run = _StreamRun(run_id="run_slow", user_id="owner", session_id="session_slow")
            transport._stream_runs[run.run_id] = run
            transport._publish_stream_event(run, TextMessageContentEvent(message_id="m", delta="first"))
            kwargs = {"message": [], "user_id": "owner", "session_id": "session_slow", "run_id": "run_slow"}
            slow = transport.handle_streaming_request(**kwargs)
            assert (await anext(slow)).stream_seq == 1
            transport._publish_stream_event(run, TextMessageContentEvent(message_id="m", delta="second"))
            other = transport.handle_streaming_request(**kwargs, after_event_seq=1, reattach=True)
            assert (await anext(other)).stream_seq == 2
            assert (await asyncio.wait_for(anext(slow), timeout=1)).stream_seq == 2
            await slow.aclose()
            await other.aclose()

        asyncio.run(run_test(), debug=True)

    def test_replay_retention_starts_when_run_finishes(self, transport):
        import time

        from nexau.archs.transports.base import _StreamRun

        now = time.monotonic()
        run = _StreamRun(
            run_id="long_run", user_id="owner", session_id="session",
            created_at=now - 1200, finished_at=now - 10, done=True,
        )
        transport._stream_runs[run.run_id] = run
        transport._prune_stream_runs(retention_seconds=600)
        assert run.run_id in transport._stream_runs
        run.finished_at = now - 601
        transport._prune_stream_runs(retention_seconds=600)
        assert run.run_id not in transport._stream_runs

    def test_reattach_after_terminal_returns_the_outcome(self, transport):
        from nexau.archs.llm.llm_aggregators.events import RunErrorEvent
        from nexau.archs.transports.base import _StreamRun

        async def run_test():
            run = _StreamRun(run_id="finished", user_id="owner", session_id="session", done=True)
            transport._stream_runs[run.run_id] = run
            transport._publish_stream_event(run, RunErrorEvent(run_id=run.run_id, message="Model connection failed"))
            events = [
                event async for event in transport.handle_streaming_request(
                    message=[], user_id="owner", session_id="session",
                    run_id="finished", after_event_seq=1, reattach=True,
                )
            ]
            assert len(events) == 1
            assert events[0].message == "Model connection failed"

        asyncio.run(run_test())

    def test_disconnect_during_compaction_replays_summary_completion_and_answer(self, transport):
        """Compaction remains part of the same run while its SSE client is offline."""
        from nexau.archs.llm.llm_aggregators.events import (
            CompactionFinishedEvent,
            CompactionStartedEvent,
            RunFinishedEvent,
            TextMessageContentEvent,
        )
        from nexau.archs.main_sub.execution.middleware.agent_events_middleware import AgentEventsMiddleware

        compacted = asyncio.Event()
        captured_on_event = None
        calls = 0

        async def fake_create(*, config, **_kwargs):
            nonlocal captured_on_event
            for mw in config.middlewares:
                if isinstance(mw, AgentEventsMiddleware):
                    captured_on_event = mw.on_event
            mock_agent = Mock()
            mock_agent.agent_id = "agent_compaction_replay"

            async def fake_run_async(**_run_kwargs):
                nonlocal calls
                calls += 1
                await asyncio.to_thread(captured_on_event, CompactionStartedEvent(
                    run_id="run_compaction_replay", phase="before_model", mode="regular",
                    original_message_count=12,
                ))
                await compacted.wait()
                await asyncio.to_thread(captured_on_event, CompactionFinishedEvent(
                    run_id="run_compaction_replay", phase="before_model", mode="regular",
                    success=True, original_message_count=12, compacted_message_count=5,
                ))
                await asyncio.to_thread(captured_on_event, TextMessageContentEvent(message_id="m_compact", delta="answer after compaction"))
                await asyncio.to_thread(captured_on_event, RunFinishedEvent(thread_id="s_compact", run_id="run_compaction_replay"))
                return "done"

            mock_agent.run_async = AsyncMock(side_effect=fake_run_async)
            return mock_agent

        with patch("nexau.archs.transports.base.Agent") as mock_agent_cls:
            mock_agent_cls.create = fake_create

            async def run_test():
                first_stream = transport.handle_streaming_request(
                    message="Question", user_id="user_compact", session_id="s_compact",
                    run_id="run_compaction_replay",
                )
                started = await anext(first_stream)
                assert getattr(started.type, "value", started.type) == "COMPACTION_STARTED"
                await first_stream.aclose()

                compacted.set()
                resumed = [
                    event
                    async for event in transport.handle_streaming_request(
                        message=[], user_id="user_compact", session_id="s_compact",
                        run_id="run_compaction_replay", after_event_seq=1,
                    )
                ]
                assert [getattr(event.type, "value", event.type) for event in resumed] == [
                    "COMPACTION_FINISHED", "TEXT_MESSAGE_CONTENT", "RUN_FINISHED"
                ]
                assert resumed[0].success is True
                assert resumed[1].delta == "answer after compaction"
                assert calls == 1

            asyncio.run(run_test(), debug=True)
