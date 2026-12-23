"""Exercise real compaction and streaming against a local scripted model."""

import asyncio
import json
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from nexau.archs.llm.llm_config import LLMConfig
from nexau.archs.main_sub.config import AgentConfig
from nexau.archs.main_sub.execution.llm_caller import LLMCaller
from nexau.archs.main_sub.execution.middleware.context_compaction import ContextCompactionMiddleware
from nexau.archs.main_sub.execution.middleware.long_tool_output import LongToolOutputMiddleware
from nexau.archs.session import InMemoryDatabaseEngine, SQLDatabaseEngine
from nexau.archs.session.agent_run_action_service import AgentRunActionKey
from nexau.archs.tool.tool import Tool
from nexau.archs.transports.base import TransportBase


class LocalTransport(TransportBase[None]):
    async def start(self):
        pass

    async def stop(self):
        pass


def event_type(event):
    return getattr(event.type, "value", event.type)


def record_tool(implementation):
    return Tool(
        name="record_blob",
        description="Create a local test record.",
        input_schema={
            "type": "object", "properties": {"size": {"type": "integer"}}, "required": ["size"],
        },
        implementation=implementation,
    )


@contextmanager
def scripted_model(
    *, concurrent=False, fail_on_call=None, tool_scenario=False,
    interrupt_stream_on_call=None, hold_stream_on_call=None,
):
    requests = []
    summary_started = threading.Event()
    finish_summary = threading.Event()
    summary_barrier = threading.Barrier(2) if concurrent else None

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            messages = body["messages"]
            last = str(messages[-1].get("content", ""))
            prompt = str(messages)
            marker = "ALPHA_ONLY" if "ALPHA_ONLY" in prompt else "BETA_ONLY"
            is_summary = "Summarize the conversation above" in last
            requests.append((is_summary, body))
            if len(requests) == fail_on_call:
                self.send_response(503)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"error": {"message": "Temporarily unavailable"}}).encode())
                return
            tool_calls = None
            if is_summary:
                summary_started.set()
                if summary_barrier is not None:
                    summary_barrier.wait(timeout=10)
                if not finish_summary.wait(timeout=20):
                    self.send_error(504)
                    return
                content = (
                    f"Continuation summary for {marker}."
                    if concurrent else "The project uses a local desktop runtime. The first task was completed."
                )
            elif tool_scenario:
                if "Execute record" not in prompt:
                    content = "Completed prior work. " + "Project detail. " * 300
                elif any(message.get("role") == "tool" for message in messages):
                    content = "The record was created and verified."
                else:
                    content = ""
                    tool_calls = [{
                        "id": "call_record", "type": "function",
                        "function": {"name": "record_blob", "arguments": '{"size": 12000}'},
                    }]
            elif concurrent:
                content = (
                    f"Second task complete for {marker}."
                    if "Second task" in prompt else f"First task {marker} completed. " + "Project detail. " * 300
                )
            elif len(requests) == 1:
                content = "Completed the first task. " + "Project detail. " * 300
            else:
                content = "The second task is complete."
            self.send_response(200)
            if body.get("stream"):
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                delta = {"role": "assistant", "content": content}
                if tool_calls:
                    delta = {"role": "assistant", "tool_calls": [
                        {"index": index, **call} for index, call in enumerate(tool_calls)
                    ]}
                for delta, finish in ((delta, None), ({}, "tool_calls" if tool_calls else "stop")):
                    chunk = {
                        "id": "chatcmpl-local", "object": "chat.completion.chunk",
                        "created": 1, "model": "local-test",
                        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
                    }
                    self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
                    if len(requests) == hold_stream_on_call and finish is None:
                        summary_started.set()
                        finish_summary.wait(timeout=20)
                        return
                    if len(requests) == interrupt_stream_on_call and finish is None:
                        return
                self.wfile.write(b"data: [DONE]\n\n")
            else:
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                message = {"role": "assistant", "content": content}
                if tool_calls:
                    message["tool_calls"] = tool_calls
                self.wfile.write(json.dumps({
                    "id": "chatcmpl-local", "object": "chat.completion", "created": 1,
                    "model": "local-test",
                    "choices": [{"index": 0, "message": message, "finish_reason": "tool_calls" if tool_calls else "stop"}],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20},
                }).encode())

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/v1", requests, summary_started, finish_summary
    finally:
        finish_summary.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@pytest.mark.parametrize(
    ("window", "prior_turns"),
    [({"keep_user_rounds": 1}, 1), ({"keep_iterations": 3}, 4)],
)
def test_real_compaction_continues_after_stream_disconnect(window, prior_turns):
    with scripted_model() as (url, requests, summary_started, finish_summary):
        config = AgentConfig(
            name="replay_test",
            system_prompt="You are a helpful assistant.",
            llm_config=LLMConfig(model="local-test", base_url=url, api_key="local", max_retries=0, timeout=15),
            max_context_tokens=10000,
            retry_attempts=1,
            middlewares=[ContextCompactionMiddleware(
                compaction_strategy="llm_summary", threshold=0.01, save_history=False, **window,
            )],
        )
        transport = LocalTransport(engine=InMemoryDatabaseEngine(), config=None, default_agent_config=config)

        async def exercise():
            common = {"user_id": "local_user", "session_id": "local_session"}
            for index in range(prior_turns):
                prior = [event async for event in transport.handle_streaming_request(
                    **common, message=f"Prior task {index}", run_id=f"prior_run_{index}",
                )]
                assert any(event_type(event) == "RUN_FINISHED" for event in prior)
            stream = transport.handle_streaming_request(**common, message="Second task", run_id="second_run")
            cursor = 0
            while True:
                event = await asyncio.wait_for(anext(stream), timeout=20)
                cursor = event.stream_seq
                if event_type(event) == "COMPACTION_STARTED":
                    break
            assert await asyncio.to_thread(summary_started.wait, 5)
            await stream.aclose()
            finish_summary.set()
            resumed = [event async for event in transport.handle_streaming_request(
                **common, message=[], run_id="second_run", after_event_seq=cursor, reattach=True,
            )]
            assert any(event_type(event) == "COMPACTION_FINISHED" and event.success for event in resumed)
            assert any(event_type(event) == "TEXT_MESSAGE_CONTENT" and "second task" in event.delta.lower() for event in resumed)
            assert event_type(resumed[-1]) == "RUN_FINISHED"
            assert [event.stream_seq for event in resumed] == list(range(cursor + 1, cursor + 1 + len(resumed)))
            session = await transport._session_manager.get_session(**common)
            assert session is not None and session.root_agent_id
            history = await transport._session_manager.agent_run_action.load_messages(
                key=AgentRunActionKey(**common, agent_id=session.root_agent_id),
            )
            assert any("local desktop runtime" in message.get_text_content() for message in history)
            assert any("second task is complete" in message.get_text_content().lower() for message in history)

        asyncio.run(exercise())
        assert sum(is_summary for is_summary, _ in requests) == 1
        assert sum(not is_summary for is_summary, _ in requests) == prior_turns + 1
        final_messages = str(requests[-1][1]["messages"])
        assert "local desktop runtime" in final_messages


@pytest.mark.parametrize("storage", ["memory", "sqlite"])
def test_concurrent_sessions_compact_independently(storage, tmp_path):
    with scripted_model(concurrent=True) as (url, requests, _, finish_summary):
        finish_summary.set()
        config = AgentConfig(
            name="concurrent_test",
            system_prompt="You are a helpful assistant.",
            llm_config=LLMConfig(model="local-test", base_url=url, api_key="local", max_retries=0, timeout=15),
            max_context_tokens=10000,
            retry_attempts=1,
            middlewares=[ContextCompactionMiddleware(
                compaction_strategy="llm_summary", threshold=0.04, keep_user_rounds=1, save_history=False,
            )],
        )
        engine = (
            InMemoryDatabaseEngine() if storage == "memory"
            else SQLDatabaseEngine.from_url(f"sqlite+aiosqlite:///{(tmp_path / 'sessions.sqlite').as_posix()}")
        )
        transport = LocalTransport(engine=engine, config=None, default_agent_config=config)

        async def run_turn(session_id, message, run_id):
            return [event async for event in transport.handle_streaming_request(
                user_id="local_user", session_id=session_id, message=message, run_id=run_id,
            )]

        async def exercise():
            sessions = [("alpha", "ALPHA_ONLY"), ("beta", "BETA_ONLY")]
            for sid, marker in sessions:
                events = await run_turn(sid, f"First task {marker}", f"{sid}-first")
                assert event_type(events[-1]) == "RUN_FINISHED"
            results = await asyncio.gather(*(
                run_turn(sid, f"Second task {marker}", f"{sid}-second") for sid, marker in sessions
            ))
            for (sid, marker), events in zip(sessions, results):
                assert event_type(events[-1]) == "RUN_FINISHED"
                assert any(event_type(event) == "COMPACTION_FINISHED" and event.success for event in events)
                answer = "".join(event.delta for event in events if event_type(event) == "TEXT_MESSAGE_CONTENT")
                assert marker in answer
                session = await transport._session_manager.get_session(user_id="local_user", session_id=sid)
                history = await transport._session_manager.agent_run_action.load_messages(
                    key=AgentRunActionKey(user_id="local_user", session_id=sid, agent_id=session.root_agent_id),
                )
                contents = " ".join(message.get_text_content() for message in history)
                assert marker in contents
                assert ("BETA_ONLY" if sid == "alpha" else "ALPHA_ONLY") not in contents

        async def exercise_and_close():
            try:
                await exercise()
            finally:
                await engine.dispose()

        asyncio.run(exercise_and_close())
        summaries = [body for is_summary, body in requests if is_summary]
        assert len(summaries) == 2
        assert any("ALPHA_ONLY" in str(body["messages"]) for body in summaries)
        assert any("BETA_ONLY" in str(body["messages"]) for body in summaries)


def test_provider_failure_requires_a_new_run_to_continue():
    with scripted_model(fail_on_call=2) as (url, requests, _, _):
        config = AgentConfig(
            name="provider_recovery_test",
            system_prompt="You are a helpful assistant.",
            llm_config=LLMConfig(model="local-test", base_url=url, api_key="local", max_retries=0, timeout=15),
            retry_attempts=1,
        )
        engine = InMemoryDatabaseEngine()
        transport = LocalTransport(engine=engine, config=None, default_agent_config=config)

        async def exercise():
            common = {"user_id": "local_user", "session_id": "provider-session"}
            try:
                first = [event async for event in transport.handle_streaming_request(
                    **common, message="First task", run_id="provider-first",
                )]
                assert event_type(first[-1]) == "RUN_FINISHED"
                failed = [event async for event in transport.handle_streaming_request(
                    **common, message="Second task", run_id="provider-failed",
                )]
                assert event_type(failed[-1]) == "RUN_ERROR", [
                    (event_type(event), getattr(event, "message", None), getattr(event, "result", None))
                    for event in failed
                ]
                assert sum(event_type(event) in {"RUN_ERROR", "RUN_FINISHED"} for event in failed) == 1
                cursor = failed[-1].stream_seq
                replay = [event async for event in transport.handle_streaming_request(
                    **common, message=[], run_id="provider-failed", after_event_seq=cursor, reattach=True,
                )]
                assert event_type(replay[-1]) == "RUN_ERROR"
                assert len(requests) == 2
                resumed = [event async for event in transport.handle_streaming_request(
                    **common, message=[], run_id="provider-resumed",
                )]
                assert event_type(resumed[-1]) == "RUN_FINISHED"
                assert len(requests) == 3
                assert "Second task" in str(requests[-1][1]["messages"])
            finally:
                await engine.dispose()

        asyncio.run(exercise())


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("storage", ["memory", "sqlite"])
def test_tool_result_survives_compaction_and_reconnect(stream, storage, tmp_path):
    calls = []
    output = tmp_path / "record.txt"

    def record_blob(size):
        calls.append(size)
        output.write_text("record created", encoding="utf-8")
        return "BEGIN_RECORD " + "X" * size + " END_RECORD"

    tool = record_tool(record_blob)
    with scripted_model(tool_scenario=True) as (url, requests, summary_started, finish_summary):
        config = AgentConfig(
            name="tool_reconnect_test",
            system_prompt="Complete the user's task using the available tools.",
            llm_config=LLMConfig(
                model="local-test", base_url=url, api_key="local", stream=stream, max_retries=0, timeout=15,
            ),
            tools=[tool],
            tool_call_mode="openai",
            max_context_tokens=10000,
            retry_attempts=1,
            middlewares=[
                ContextCompactionMiddleware(
                    compaction_strategy="llm_summary", threshold=0.01, keep_user_rounds=2, save_history=False,
                ),
                LongToolOutputMiddleware(
                    max_output_chars=2000, head_chars=500, tail_chars=500,
                    head_lines=0, tail_lines=0, temp_dir=None,
                ),
            ],
        )
        engine = (
            InMemoryDatabaseEngine() if storage == "memory"
            else SQLDatabaseEngine.from_url(f"sqlite+aiosqlite:///{(tmp_path / 'sessions.sqlite').as_posix()}")
        )
        transport = LocalTransport(engine=engine, config=None, default_agent_config=config)

        async def exercise():
            common = {"user_id": "local_user", "session_id": "tool_session"}
            try:
                for index in range(2):
                    prior = [event async for event in transport.handle_streaming_request(
                        **common, message=f"Prior work {index}", run_id=f"prior_{index}",
                    )]
                    assert event_type(prior[-1]) == "RUN_FINISHED"
                events = transport.handle_streaming_request(
                    **common, message="Execute record", run_id="record_run",
                )
                cursor = 0
                while True:
                    event = await asyncio.wait_for(anext(events), timeout=20)
                    cursor = event.stream_seq
                    if event_type(event) == "COMPACTION_STARTED":
                        break
                assert await asyncio.to_thread(summary_started.wait, 5)
                await events.aclose()
                finish_summary.set()
                resumed = [event async for event in transport.handle_streaming_request(
                    **common, message=[], run_id="record_run", after_event_seq=cursor, reattach=True,
                )]
                assert event_type(resumed[-1]) == "RUN_FINISHED", [
                    (event_type(event), getattr(event, "message", None)) for event in resumed
                ]
                assert any(event_type(event) == "COMPACTION_FINISHED" and event.success for event in resumed)
                assert [event.stream_seq for event in resumed] == list(range(cursor + 1, cursor + 1 + len(resumed)))
                assert calls == [12000]
                assert output.read_text(encoding="utf-8") == "record created"
                answer = "".join(event.delta for event in resumed if event_type(event) == "TEXT_MESSAGE_CONTENT")
                assert "record was created" in answer
            finally:
                finish_summary.set()
                await engine.dispose()

        asyncio.run(exercise())
        assert sum(is_summary for is_summary, _ in requests) == 1
        tool_messages = [
            message for _, body in requests for message in body["messages"] if message.get("role") == "tool"
        ]
        assert len(tool_messages) == 1
        result = str(tool_messages[0]["content"])
        assert "BEGIN_RECORD" in result and "END_RECORD" in result
        assert "chars omitted" in result and len(result) < 2000


@pytest.mark.parametrize("storage", ["memory", "sqlite"])
def test_provider_failure_after_tool_does_not_repeat_completed_tool(storage, tmp_path):
    calls = []

    def record_blob(size):
        calls.append(size)
        (tmp_path / "record.txt").write_text("record created", encoding="utf-8")
        return {"record": "created"}

    tool = record_tool(record_blob)
    with scripted_model(tool_scenario=True, fail_on_call=2) as (url, requests, _, _):
        config = AgentConfig(
            name="tool_failure_test",
            system_prompt="Complete the user's task using the available tools.",
            llm_config=LLMConfig(model="local-test", base_url=url, api_key="local", max_retries=0, timeout=15),
            tools=[tool], tool_call_mode="openai", retry_attempts=1,
        )
        engine = (
            InMemoryDatabaseEngine() if storage == "memory"
            else SQLDatabaseEngine.from_url(f"sqlite+aiosqlite:///{(tmp_path / 'sessions.sqlite').as_posix()}")
        )
        transport = LocalTransport(engine=engine, config=None, default_agent_config=config)

        async def exercise():
            common = {"user_id": "local_user", "session_id": "tool_failure_session"}
            try:
                failed = [event async for event in transport.handle_streaming_request(
                    **common, message="Execute record", run_id="failed_run",
                )]
                assert event_type(failed[-1]) == "RUN_ERROR"
                assert calls == [12000]
                resumed = [event async for event in transport.handle_streaming_request(
                    **common, message=[], run_id="continue_run",
                )]
                assert event_type(resumed[-1]) == "RUN_FINISHED"
                assert calls == [12000]
                assert (tmp_path / "record.txt").read_text(encoding="utf-8") == "record created"
            finally:
                await engine.dispose()

        asyncio.run(exercise())
        assert len(requests) == 3
        assert any(message.get("role") == "tool" for message in requests[-1][1]["messages"])


def test_manual_continue_after_runtime_reopen_starts_new_run_without_repeating_tool(tmp_path):
    calls = []

    def record_blob(size):
        calls.append(size)
        (tmp_path / "record.txt").write_text("record created", encoding="utf-8")
        return {"record": "created"}

    tool = record_tool(record_blob)
    with scripted_model(tool_scenario=True, fail_on_call=2) as (url, requests, _, _):
        config = AgentConfig(
            name="manual_continue_reopen_test",
            system_prompt="Complete the user's task using the available tools.",
            llm_config=LLMConfig(model="local-test", base_url=url, api_key="local", max_retries=0, timeout=15),
            tools=[tool], tool_call_mode="openai", retry_attempts=1,
        )
        database_url = f"sqlite+aiosqlite:///{(tmp_path / 'restart.sqlite').as_posix()}"
        common = {"user_id": "local_user", "session_id": "manual_continue_session"}

        async def exercise():
            first_engine = SQLDatabaseEngine.from_url(database_url)
            first_transport = LocalTransport(engine=first_engine, config=None, default_agent_config=config)
            try:
                failed = [event async for event in first_transport.handle_streaming_request(
                    **common, message="Execute record", run_id="interrupted_run",
                )]
                assert event_type(failed[-1]) == "RUN_ERROR"
                assert calls == [12000]
            finally:
                await first_engine.dispose()

            # A replacement runtime loads the persisted session, and Continue
            # supplies a fresh run ID instead of replaying the old execution.
            second_engine = SQLDatabaseEngine.from_url(database_url)
            second_transport = LocalTransport(engine=second_engine, config=None, default_agent_config=config)
            try:
                continued = [event async for event in second_transport.handle_streaming_request(
                    **common, message=[], run_id="manual_continue_run",
                )]
                assert event_type(continued[-1]) == "RUN_FINISHED"
                assert calls == [12000]
                assert (tmp_path / "record.txt").read_text(encoding="utf-8") == "record created"
            finally:
                await second_engine.dispose()

        asyncio.run(exercise())
        assert len(requests) == 3
        assert any(message.get("role") == "tool" for message in requests[-1][1]["messages"])


def test_failed_summary_preserves_original_history_when_it_fits():
    with scripted_model(fail_on_call=3) as (url, requests, _, finish_summary):
        finish_summary.set()
        config = AgentConfig(
            name="summary_failure_test",
            system_prompt="You are a helpful assistant.",
            llm_config=LLMConfig(model="local-test", base_url=url, api_key="local", max_retries=0, timeout=15),
            max_context_tokens=10000, retry_attempts=1,
            middlewares=[ContextCompactionMiddleware(
                compaction_strategy="llm_summary", threshold=0.01, keep_user_rounds=2,
                retry_attempts=1, save_history=False,
            )],
        )
        engine = InMemoryDatabaseEngine()
        transport = LocalTransport(engine=engine, config=None, default_agent_config=config)

        async def exercise():
            all_events = []
            try:
                for index in range(3):
                    events = [event async for event in transport.handle_streaming_request(
                        user_id="local_user", session_id="summary_session",
                        message=f"Work item {index}", run_id=f"summary_run_{index}",
                    )]
                    assert event_type(events[-1]) == "RUN_FINISHED"
                    all_events.extend(events)
                failures = [
                    event for event in all_events
                    if event_type(event) == "COMPACTION_FINISHED" and not event.success
                ]
                assert any(event.fallback and event.phase == "before_model" for event in failures), [
                    (event.phase, event.success, event.fallback, event.error)
                    for event in all_events if event_type(event) == "COMPACTION_FINISHED"
                ]
            finally:
                await engine.dispose()

        asyncio.run(exercise())
        assert requests[2][0] and not requests[3][0]
        final_prompt = str(requests[3][1]["messages"])
        assert all(f"Work item {index}" in final_prompt for index in range(3))


def test_completed_history_compacts_after_sqlite_reopen(tmp_path):
    with scripted_model() as (url, requests, _, finish_summary):
        finish_summary.set()
        config = AgentConfig(
            name="reopen_test",
            system_prompt="You are a helpful assistant.",
            llm_config=LLMConfig(model="local-test", base_url=url, api_key="local", max_retries=0, timeout=15),
            max_context_tokens=10000, retry_attempts=1,
            middlewares=[ContextCompactionMiddleware(
                compaction_strategy="llm_summary", threshold=0.01, keep_user_rounds=2,
                retry_attempts=1, save_history=False,
            )],
        )
        database_url = f"sqlite+aiosqlite:///{(tmp_path / 'sessions.sqlite').as_posix()}"
        common = {"user_id": "local_user", "session_id": "reopened_session"}

        async def exercise():
            for turns in ((0, 1), (2,)):
                engine = SQLDatabaseEngine.from_url(database_url)
                transport = LocalTransport(engine=engine, config=None, default_agent_config=config)
                try:
                    for index in turns:
                        events = [event async for event in transport.handle_streaming_request(
                            **common, message=f"Work item {index}", run_id=f"reopen_run_{index}",
                        )]
                        assert event_type(events[-1]) == "RUN_FINISHED"
                        if index == 2:
                            assert any(event_type(event) == "COMPACTION_FINISHED" and event.success for event in events)
                    session = await transport._session_manager.get_session(**common)
                    assert session is not None and session.root_agent_id
                    history = await transport._session_manager.agent_run_action.load_messages(
                        key=AgentRunActionKey(**common, agent_id=session.root_agent_id),
                    )
                    assert any("Work item 1" in message.get_text_content() for message in history)
                finally:
                    await engine.dispose()

        asyncio.run(exercise())
        assert sum(is_summary for is_summary, _ in requests) == 1
        assert "Work item 0" in str(requests[2][1]["messages"])
        assert "local desktop runtime" in str(requests[3][1]["messages"])
        assert "Work item 2" in str(requests[3][1]["messages"])


@pytest.mark.parametrize("force", [False, True])
def test_stop_during_compaction_does_not_start_next_model_call(force):
    with scripted_model() as (url, requests, summary_started, finish_summary):
        config = AgentConfig(
            name="stop_compaction_test",
            system_prompt="You are a helpful assistant.",
            llm_config=LLMConfig(model="local-test", base_url=url, api_key="local", max_retries=0, timeout=15),
            max_context_tokens=10000, retry_attempts=1,
            middlewares=[ContextCompactionMiddleware(
                compaction_strategy="llm_summary", threshold=0.01, keep_user_rounds=1,
                retry_attempts=1, save_history=False,
            )],
        )
        engine = InMemoryDatabaseEngine()
        transport = LocalTransport(engine=engine, config=None, default_agent_config=config)

        async def exercise():
            common = {"user_id": "local_user", "session_id": "stop_session"}
            try:
                prior = [event async for event in transport.handle_streaming_request(
                    **common, message="Prior task", run_id="prior_run",
                )]
                assert event_type(prior[-1]) == "RUN_FINISHED"
                stream = transport.handle_streaming_request(**common, message="Next task", run_id="stopped_run")
                while True:
                    event = await asyncio.wait_for(anext(stream), 20)
                    if event_type(event) == "COMPACTION_STARTED":
                        break
                assert await asyncio.to_thread(summary_started.wait, 5)
                agent = next(
                    agent for (user, session, _), agent in transport._running_agents.items()
                    if user == common["user_id"] and session == common["session_id"]
                )
                stopping = asyncio.create_task(transport.handle_stop_request(**common, force=force, timeout=10))
                assert await asyncio.to_thread(agent.executor.shutdown_event.wait, 5)
                finish_summary.set()
                await asyncio.wait_for(stopping, 20)
                remaining = [event async for event in stream]
                assert sum(event_type(event) in {"RUN_FINISHED", "RUN_ERROR"} for event in remaining) == 1
                assert [is_summary for is_summary, _ in requests] == [False, True]
                continued = [event async for event in transport.handle_streaming_request(
                    **common, message=[], run_id="continued_run",
                )]
                assert event_type(continued[-1]) == "RUN_FINISHED"
                assert "Next task" in str(requests[-1][1]["messages"])
            finally:
                finish_summary.set()
                await engine.dispose()

        asyncio.run(exercise())


@pytest.mark.parametrize("tool_scenario", [False, True])
@pytest.mark.parametrize("attempts", [1, 2])
def test_premature_provider_stream_end_is_not_a_completed_response(tool_scenario, attempts, monkeypatch):
    monkeypatch.setattr(LLMCaller, "initial_backoff_seconds", 0, raising=False)
    calls = []
    tool = record_tool(lambda size: calls.append(size) or {"record": "created"})
    with scripted_model(tool_scenario=tool_scenario, interrupt_stream_on_call=1) as (url, requests, _, _):
        config = AgentConfig(
            name="partial_stream_test",
            system_prompt="Complete the user's task.",
            llm_config=LLMConfig(
                model="local-test", base_url=url, api_key="local", stream=True, max_retries=0, timeout=15,
            ),
            tools=[tool] if tool_scenario else [],
            tool_call_mode="structured", retry_attempts=attempts,
        )
        engine = InMemoryDatabaseEngine()
        transport = LocalTransport(engine=engine, config=None, default_agent_config=config)

        async def exercise():
            try:
                events = [event async for event in transport.handle_streaming_request(
                    user_id="local_user", session_id="partial_session",
                    message="Execute record" if tool_scenario else "First task", run_id="partial_run",
                )]
                assert event_type(events[-1]) == ("RUN_ERROR" if attempts == 1 else "RUN_FINISHED")
                assert calls == ([12000] if tool_scenario and attempts == 2 else [])
            finally:
                await engine.dispose()

        asyncio.run(exercise())
        assert len(requests) == attempts + int(tool_scenario and attempts == 2)


@pytest.mark.parametrize("force", [False, True])
def test_stop_during_partial_tool_stream_never_executes_tool(force):
    calls = []
    tool = record_tool(lambda size: calls.append(size) or {"record": "created"})
    with scripted_model(tool_scenario=True, hold_stream_on_call=1) as (url, requests, stream_started, release):
        config = AgentConfig(
            name="stop_stream_test", system_prompt="Complete the user's task.",
            llm_config=LLMConfig(model="local-test", base_url=url, api_key="local", stream=True, max_retries=0, timeout=15),
            tools=[tool], tool_call_mode="structured", retry_attempts=1,
        )
        engine = InMemoryDatabaseEngine()
        transport = LocalTransport(engine=engine, config=None, default_agent_config=config)

        async def exercise():
            common = {"user_id": "local_user", "session_id": "stop_stream_session"}
            stream = transport.handle_streaming_request(**common, message="Execute record", run_id="stop_stream_run")
            consumer = asyncio.create_task(collect_events(stream))
            try:
                assert await asyncio.to_thread(stream_started.wait, 5)
                agent = next(iter(transport._running_agents.values()))
                stopping = asyncio.create_task(transport.handle_stop_request(**common, force=force, timeout=10))
                assert await asyncio.to_thread(agent.executor.shutdown_event.wait, 5)
                release.set()
                await asyncio.wait_for(stopping, 20)
                events = await asyncio.wait_for(consumer, 20)
                assert sum(event_type(event) in {"RUN_FINISHED", "RUN_ERROR"} for event in events) == 1
                assert calls == []
            finally:
                release.set()
                await engine.dispose()

        async def collect_events(stream):
            return [event async for event in stream]

        asyncio.run(exercise())
        assert len(requests) == 1
