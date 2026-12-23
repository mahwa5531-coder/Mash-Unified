# Copyright (c) Mash. All rights reserved.
"""Tests for client_request_id and turn idempotency in chat_streamer service."""

from __future__ import annotations

import asyncio
import json
import sys
import time
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

connector_dir = Path(__file__).resolve().parent.parent
nexau_dir = connector_dir.parent / "NexAU"
if str(connector_dir) not in sys.path:
    sys.path.insert(0, str(connector_dir))
if str(nexau_dir) not in sys.path:
    sys.path.insert(0, str(nexau_dir))

from app.services.chat_streamer import (
    StreamQueryPayload,
    _cleanup_idempotency_store,
    _request_idempotency_store,
    _TurnExecutionRecord,
    generate_chat_sse_stream,
    stream_chat_query,
)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.mark.anyio
async def test_stream_query_payload_client_request_id():
    """Verify StreamQueryPayload accepts client_request_id correctly."""
    p1 = StreamQueryPayload(messages="Hello")
    assert p1.client_request_id is None

    p2 = StreamQueryPayload(messages="Hello", client_request_id="req_test_123")
    assert p2.client_request_id == "req_test_123"
    assert StreamQueryPayload(after_event_seq=8).after_event_seq == 8


@pytest.mark.anyio
async def test_completed_client_request_id_idempotency():
    """A completed request replays its run tail instead of returning a fake done frame."""
    req_id = f"req_completed_{uuid.uuid4().hex[:8]}"
    sid = f"sess_{uuid.uuid4().hex[:8]}"

    # Pre-record completed turn in idempotency store
    record = _TurnExecutionRecord(
        session_id=sid, user_id="default_user",
        run_kwargs={"message": "original prompt", "user_id": "default_user", "session_id": sid, "run_id": req_id},
    )
    record.ready_event.set()
    _request_idempotency_store[req_id] = record

    mock_server = MagicMock()
    calls = []

    async def replay(**kwargs):
        calls.append(kwargs)
        from nexau.archs.llm.llm_aggregators.events import TextMessageContentEvent

        yield TextMessageContentEvent(message_id="m1", delta="saved output", stream_seq=9)

    mock_server.handle_streaming_request = replay
    mock_request = AsyncMock()
    mock_request.is_disconnected.return_value = False

    payload = StreamQueryPayload(session_id=sid, messages="Test message", client_request_id=req_id, after_event_seq=8)

    response = await stream_chat_query(mock_request, payload, mock_server)
    assert response.status_code == 200

    # Consume the response body stream
    chunks = []
    async for chunk in response.body_iterator:
        chunks.append(chunk.decode("utf-8") if isinstance(chunk, bytes) else chunk)

    full_text = "".join(chunks)
    assert "saved output" in full_text
    assert "already_completed" not in full_text

    # Verify mock_server was NEVER invoked to start another agent run
    assert len(calls) == 1
    assert calls[0]["run_id"] == req_id
    assert calls[0]["after_event_seq"] == 8
    assert calls[0]["reattach"] is False
    assert calls[0]["message"] == "original prompt"


@pytest.mark.anyio
async def test_in_flight_client_request_id_idempotency():
    """An in-flight retry attaches to the same run and receives replayable events."""
    req_id = f"req_exec_{uuid.uuid4().hex[:8]}"
    sid = f"sess_{uuid.uuid4().hex[:8]}"

    # In-flight record
    record = _TurnExecutionRecord(
        session_id=sid, user_id="default_user",
        run_kwargs={"message": "original prompt", "user_id": "default_user", "session_id": sid, "run_id": req_id},
    )
    record.ready_event.set()
    _request_idempotency_store[req_id] = record

    mock_server = MagicMock()
    calls = []

    async def replay(**kwargs):
        calls.append(kwargs)
        from nexau.archs.llm.llm_aggregators.events import TextMessageContentEvent

        yield TextMessageContentEvent(message_id="m2", delta="live output", stream_seq=3)

    mock_server.handle_streaming_request = replay
    mock_request = AsyncMock()
    mock_request.is_disconnected.return_value = False

    payload = StreamQueryPayload(
        session_id=sid, messages="Test message", client_request_id=req_id, reattach=True
    )

    response = await stream_chat_query(mock_request, payload, mock_server)
    assert response.status_code == 200

    chunks = []
    async for chunk in response.body_iterator:
        chunks.append(chunk.decode("utf-8") if isinstance(chunk, bytes) else chunk)

    full_text = "".join(chunks)
    assert "live output" in full_text

    # No duplicate agent run started
    assert len(calls) == 1
    assert calls[0]["run_id"] == req_id
    assert calls[0]["reattach"] is True
    assert calls[0]["message"] == "original prompt"


@pytest.mark.anyio
async def test_failed_client_request_id_allows_retry_execution():
    """A failed request ID remains bound to its original run; explicit retry uses a new ID."""
    req_id = f"req_failed_{uuid.uuid4().hex[:8]}"
    sid = f"sess_{uuid.uuid4().hex[:8]}"

    # Mark as failed in store
    record = _TurnExecutionRecord(
        session_id=sid, user_id="default_user",
        run_kwargs={"message": "original prompt", "user_id": "default_user", "session_id": sid, "run_id": req_id},
    )
    record.ready_event.set()
    _request_idempotency_store[req_id] = record

    mock_server = MagicMock()
    calls = []

    async def replay(**kwargs):
        calls.append(kwargs)
        from nexau.archs.llm.llm_aggregators.events import RunErrorEvent

        yield RunErrorEvent(run_id=req_id, message="original failure")

    mock_server.handle_streaming_request = replay
    mock_request = AsyncMock()
    mock_request.is_disconnected.return_value = False

    payload = StreamQueryPayload(session_id=sid, messages="Retry message", client_request_id=req_id)

    response = await stream_chat_query(mock_request, payload, mock_server)
    chunks = []
    async for chunk in response.body_iterator:
        chunks.append(chunk.decode("utf-8") if isinstance(chunk, bytes) else chunk)
    assert "original failure" in "".join(chunks)
    assert len(calls) == 1
    assert calls[0]["run_id"] == req_id


@pytest.mark.anyio
async def test_client_disconnect_does_not_stop_or_cancel_runtime_run():
    """Disconnect closes only this SSE subscriber; NexAU remains the run owner."""
    req_id = f"req_disconnect_{uuid.uuid4().hex[:8]}"
    sid = f"sess_{uuid.uuid4().hex[:8]}"
    record = _TurnExecutionRecord(
        session_id=sid,
        user_id="default_user",
        run_kwargs={"message": "original prompt", "user_id": "default_user", "session_id": sid, "run_id": req_id},
    )
    record.ready_event.set()
    _request_idempotency_store[req_id] = record

    async def never_finishes(**_kwargs):
        await asyncio.Event().wait()
        yield "unreachable"

    mock_server = MagicMock()
    mock_server.handle_streaming_request = never_finishes
    mock_server.handle_stop_request = AsyncMock()
    mock_request = AsyncMock()
    mock_request.is_disconnected.return_value = True

    with pytest.raises(asyncio.CancelledError):
        await anext(
            generate_chat_sse_stream(
                request=mock_request,
                agent=mock_server,
                run_kwargs=record.run_kwargs,
                user_id="default_user",
                session_id=sid,
                client_request_id=req_id,
            )
        )

    mock_server.handle_stop_request.assert_not_called()


@pytest.mark.anyio
async def test_expired_reattach_request_does_not_replay_user_prompt():
    """An expired run ID must fail closed instead of accidentally starting a duplicate turn."""
    sid = f"sess_{uuid.uuid4().hex[:8]}"
    payload = StreamQueryPayload(
        session_id=sid,
        messages="must not be sent again",
        client_request_id=f"req_expired_{uuid.uuid4().hex[:8]}",
        after_event_seq=4,
        reattach=True,
    )
    mock_request = AsyncMock()
    mock_server = MagicMock()

    with pytest.raises(Exception) as exc_info:
        await stream_chat_query(mock_request, payload, mock_server)

    assert getattr(exc_info.value, "status_code", None) == 410
    assert not mock_server.handle_streaming_request.called


@pytest.mark.anyio
async def test_long_running_stream_reattaches_after_preparation_record_expires(monkeypatch):
    from nexau.archs.llm.llm_aggregators.events import TextMessageContentEvent
    from nexau.archs.transports.base import TransportBase, _StreamRun

    class TestTransport(TransportBase):
        def start(self):
            pass

        def stop(self):
            pass

    server = TestTransport.__new__(TestTransport)
    server._stream_runs_lock = asyncio.Lock()
    server._stream_runs = {}
    server._stream_replay_bytes = 0
    server._stream_replay_bytes_limit = 1024 * 1024
    server._session_manager = None
    req_id, sid = f"req_{uuid.uuid4().hex}", f"sess_{uuid.uuid4().hex}"
    run = _StreamRun(run_id=req_id, user_id="default_user", session_id=sid, created_at=time.monotonic() - 1200)
    server._stream_runs[req_id] = run
    record = _TurnExecutionRecord(session_id=sid, user_id="default_user", created_at=time.time() - 1200)
    record.ready_event.set()
    _request_idempotency_store[req_id] = record
    monkeypatch.setattr("app.services.chat_streamer.get_engine", lambda: None)
    request = AsyncMock()
    request.is_disconnected.return_value = False
    response = await stream_chat_query(request, StreamQueryPayload(
        session_id=sid, client_request_id=req_id, messages="original request", after_event_seq=1,
    ), server)
    assert req_id not in _request_idempotency_store
    server._publish_stream_event(run, TextMessageContentEvent(message_id="m1", delta="first"))
    server._publish_stream_event(run, TextMessageContentEvent(message_id="m1", delta="continued"))
    run.done = True
    run.finished_at = time.monotonic()
    chunks = [chunk async for chunk in response.body_iterator]
    assert "continued" in "".join(chunks)
    assert "first" not in "".join(chunks)
    assert server._stream_runs[req_id] is run


@pytest.mark.anyio
async def test_unknown_run_with_cursor_never_starts_a_new_turn():
    from fastapi import HTTPException

    payload = StreamQueryPayload(session_id="session_cursor", client_request_id="unknown_cursor", after_event_seq=2)
    with pytest.raises(HTTPException) as exc:
        await stream_chat_query(AsyncMock(), payload, MagicMock())
    assert exc.value.status_code == 410

