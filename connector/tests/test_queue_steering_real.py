"""Real backend integration tests for steering queue & mid-flight delivery (0 LLM tokens)."""

from __future__ import annotations

import asyncio
import types
import uuid

import httpx
import pytest

from app.main import app
from nexau.archs.session.steering import clear_steering_messages


class _FakeRunningAgent:
    """Minimal stand-in implementing the exact enqueue_message contract used by sessions.py."""

    def __init__(self) -> None:
        self.queued_messages: list[dict] = []

    def enqueue_message(self, msg: dict) -> None:
        self.queued_messages.append(msg)


@pytest.mark.anyio
async def test_queue_real_active_agent_delivery_and_edge_cases():
    transport = httpx.ASGITransport(app=app)
    sid = f"sess_qreal_{uuid.uuid4().hex[:8]}"
    user_id = "test_user"
    fake_agent = _FakeRunningAgent()

    # Ensure app.state.sse_server exists with _running_agents & lock
    prev_sse = getattr(app.state, "sse_server", None)
    sse_stub = types.SimpleNamespace(
        _running_agents={(user_id, sid): fake_agent},
        _running_agents_lock=asyncio.Lock(),
    )
    app.state.sse_server = sse_stub
    clear_steering_messages(sid)

    try:
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver", timeout=10.0) as client:
            # 1. Blank/whitespace message rejected cleanly
            blank_res = await client.post(f"/sessions/{sid}/queue", json={"session_id": sid, "message": "   \t  "})
            assert blank_res.status_code == 200
            assert blank_res.json()["status"] == "error"
            assert len(fake_agent.queued_messages) == 0

            # 2. Active running agent receives delivered_to_agent=True and <USER_STEERING> envelope
            ok_res = await client.post(
                f"/sessions/{sid}/queue",
                json={"session_id": sid, "message": "Check page 12 closing balance"},
            )
            assert ok_res.status_code == 200
            data = ok_res.json()
            assert data["status"] == "queued"
            assert data["delivered_to_agent"] is True
            # Claimed directly by running agent — pending mailbox must stay empty (no duplicate pending state)
            assert data["total_queued"] == 0
            assert len(fake_agent.queued_messages) == 1
            enqueued = fake_agent.queued_messages[0]
            assert enqueued["role"] == "user"
            assert "<USER_STEERING>" in enqueued["content"]
            assert "Check page 12 closing balance" in enqueued["content"]

            # 3. Out-of-range DELETE ?index=99 does not crash or corrupt queue
            oob_res = await client.delete(f"/sessions/{sid}/queue?index=99")
            assert oob_res.status_code == 200
            assert oob_res.json()["count"] == 0

            # 4. After agent exits _running_agents, POST returns delivered_to_agent=False
            async with sse_stub._running_agents_lock:
                sse_stub._running_agents.clear()
            idle_res = await client.post(
                f"/sessions/{sid}/queue",
                json={"session_id": sid, "message": "Follow up after idle"},
            )
            assert idle_res.status_code == 200
            idle_data = idle_res.json()
            assert idle_data["status"] == "queued"
            assert idle_data["delivered_to_agent"] is False
            assert idle_data["total_queued"] == 1

            # 5. Clear queue empties mailbox completely
            clr_res = await client.delete(f"/sessions/{sid}/queue")
            assert clr_res.status_code == 200
            assert clr_res.json()["count"] == 0
    finally:
        clear_steering_messages(sid)
        app.state.sse_server = prev_sse
