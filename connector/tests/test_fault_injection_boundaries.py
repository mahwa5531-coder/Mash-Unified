"""Focused fault-injection tests for high-risk crash & persistence boundaries.

Covers matrix scenarios:
- F-20 / X-16: COMPACTION_FINISHED emitted, crash before REPLACE persisted.
- F-19 / X-15: Archive file written on disk, crash before REPLACE persisted.
- X-13 / D-13: Tool side effect written on disk, crash before result persisted.
- X-22 / H-10: DB write error while persisting a tool result (never falsely durable).
- X-19: Two sessions compacting concurrently in the same SQLite database.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest

from nexau.archs.session.agent_run_action_service import AgentRunActionKey, AgentRunActionService
from nexau.archs.session.models import AgentRunActionModel
from nexau.archs.session.orm import SQLDatabaseEngine
from nexau.core.messages import (
    MISSING_TOOL_RESULT_CONTENT,
    Message,
    Role,
    ToolResultBlock,
    ToolUseBlock,
)
from app.services.session_transcript import load_session_transcript


async def _open_db(db_path: Path) -> SQLDatabaseEngine:
    db = SQLDatabaseEngine.from_url(f"sqlite+aiosqlite:///{db_path.as_posix()}")
    await db.setup_models([AgentRunActionModel])
    return db


def test_f20_x16_compaction_event_without_persisted_replace_reopens_old_history(tmp_path: Path):
    """F-20/X-16: An emitted event alone must not replace durable SQLite history."""

    async def exercise():
        db_path = tmp_path / "f20.db"
        key = AgentRunActionKey(user_id="default_user", session_id="sess_f20", agent_id="root")
        fields = dict(user_id=key.user_id, session_id=key.session_id, agent_id=key.agent_id, root_run_id="run_f20")
        db = await _open_db(db_path)
        try:
            await db.create(AgentRunActionModel.create_run_start(run_id="run_f20", **fields))
            await db.create(
                AgentRunActionModel.create_append(
                    run_id="run_f20",
                    messages=[Message.user("Original request F20"), Message.assistant("Original answer F20")],
                    **fields,
                )
            )
            # Crash simulated AFTER COMPACTION_FINISHED was emitted in memory,
            # BEFORE any create_replace_compact_auto() or RUN_END was committed.
        finally:
            await db._engine.dispose()

        reopened = await _open_db(db_path)
        try:
            model_msgs = await AgentRunActionService(engine=reopened).load_messages(key=key)
            assert [m.get_text_content() for m in model_msgs] == ["Original request F20", "Original answer F20"]
            transcript = await load_session_transcript(reopened, session_id=key.session_id)
            assert [line["content"] for line in transcript["lines"]] == ["Original request F20", "Original answer F20"]
            assert all(line["status"] == "interrupted" for line in transcript["lines"])
        finally:
            await reopened._engine.dispose()

    asyncio.run(exercise())


def test_f19_x15_orphan_archive_before_replace_does_not_corrupt_history(tmp_path: Path):
    """F-19/X-15: An archive file written before REPLACE commit leaves old history authoritative."""

    async def exercise():
        db_path = tmp_path / "f19.db"
        archive_file = tmp_path / "archive_round_1.jsonl"
        archive_file.write_text('{"role":"user","content":"archived copy"}\n', encoding="utf-8")

        key = AgentRunActionKey(user_id="default_user", session_id="sess_f19", agent_id="root")
        fields = dict(user_id=key.user_id, session_id=key.session_id, agent_id=key.agent_id, root_run_id="run_f19")
        db = await _open_db(db_path)
        try:
            await db.create(AgentRunActionModel.create_run_start(run_id="run_f19", **fields))
            await db.create(
                AgentRunActionModel.create_append(
                    run_id="run_f19",
                    messages=[Message.user("Prompt before archive"), Message.assistant("Reply before archive")],
                    **fields,
                )
            )
        finally:
            await db._engine.dispose()

        reopened = await _open_db(db_path)
        try:
            model_msgs = await AgentRunActionService(engine=reopened).load_messages(key=key)
            assert [m.get_text_content() for m in model_msgs] == ["Prompt before archive", "Reply before archive"]
            assert archive_file.exists()
        finally:
            await reopened._engine.dispose()

    asyncio.run(exercise())


def test_x13_d13_side_effect_without_result_reopens_as_unknown(tmp_path: Path):
    """X-13/D-13: Committed disk marker with no stored ToolResultBlock must reopen as unknown."""

    async def exercise():
        db_path = tmp_path / "x13.db"
        marker = tmp_path / "RUN-TEST-X13.txt"
        marker.write_text("MARKER-X13-COMMITTED", encoding="utf-8")

        key = AgentRunActionKey(user_id="default_user", session_id="sess_x13", agent_id="root")
        fields = dict(user_id=key.user_id, session_id=key.session_id, agent_id=key.agent_id, root_run_id="run_x13")
        db = await _open_db(db_path)
        try:
            await db.create(AgentRunActionModel.create_run_start(run_id="run_x13", **fields))
            await db.create(
                AgentRunActionModel.create_append(
                    run_id="run_x13",
                    messages=[
                        Message.user("Write marker file"),
                        Message(
                            role=Role.ASSISTANT,
                            content=[ToolUseBlock(id="tc_x13", name="write_file", input={"path": marker.name})],
                        ),
                    ],
                    **fields,
                )
            )
        finally:
            await db._engine.dispose()

        reopened = await _open_db(db_path)
        try:
            assert marker.read_text(encoding="utf-8") == "MARKER-X13-COMMITTED"
            transcript = await load_session_transcript(reopened, session_id=key.session_id)
            tools = [t for line in transcript["lines"] for t in (line.get("tools") or [])]
            assert len(tools) == 1
            assert tools[0]["status"] == "unknown"
            assert "Verify current state" in (tools[0].get("toolSummary") or "")

            model_msgs = await AgentRunActionService(engine=reopened).load_messages(key=key)
            results = [b for m in model_msgs for b in m.content if isinstance(b, ToolResultBlock)]
            assert len(results) == 1
            assert results[0].outcome_unknown is True
            assert results[0].content == MISSING_TOOL_RESULT_CONTENT
        finally:
            await reopened._engine.dispose()

    asyncio.run(exercise())


def test_x22_h10_db_failure_on_tool_result_write_never_marks_result_durable(tmp_path: Path):
    """X-22/H-10: A failed DB write must raise and leave the tool call as unknown on reopen."""

    async def exercise():
        db_path = tmp_path / "x22.db"
        key = AgentRunActionKey(user_id="default_user", session_id="sess_x22", agent_id="root")
        fields = dict(user_id=key.user_id, session_id=key.session_id, agent_id=key.agent_id, root_run_id="run_x22")
        db = await _open_db(db_path)
        try:
            await db.create(AgentRunActionModel.create_run_start(run_id="run_x22", **fields))
            await db.create(
                AgentRunActionModel.create_append(
                    run_id="run_x22",
                    messages=[
                        Message.user("Run write"),
                        Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="tc_x22", name="bash", input={"cmd": "ok"})]),
                    ],
                    **fields,
                )
            )
            service = AgentRunActionService(engine=db)
            with patch.object(db, "create", new=AsyncMock(side_effect=OSError("disk full"))):
                with pytest.raises(OSError, match="disk full"):
                    await service.persist_append(
                        key=key,
                        run_id="run_x22",
                        root_run_id="run_x22",
                        parent_run_id=None,
                        agent_name="root",
                        messages=[Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id="tc_x22", content="ok")])],
                    )
        finally:
            await db._engine.dispose()

        reopened = await _open_db(db_path)
        try:
            transcript = await load_session_transcript(reopened, session_id=key.session_id)
            tools = [t for line in transcript["lines"] for t in (line.get("tools") or [])]
            assert len(tools) == 1
            assert tools[0]["status"] == "unknown"
        finally:
            await reopened._engine.dispose()

    asyncio.run(exercise())


def test_x19_concurrent_compaction_in_two_sessions_stays_isolated(tmp_path: Path):
    """X-19: Concurrent compactions in sessions A and B must never cross-contaminate."""

    async def exercise():
        db_path = tmp_path / "x19.db"
        db = await _open_db(db_path)
        try:
            async def write_and_compact(label: str):
                sid = f"sess_{label}"
                key = AgentRunActionKey(user_id="default_user", session_id=sid, agent_id="root")
                fields = dict(user_id=key.user_id, session_id=sid, agent_id=key.agent_id, root_run_id=f"run_{label}")
                await db.create(AgentRunActionModel.create_run_start(run_id=f"run_{label}", **fields))
                await db.create(
                    AgentRunActionModel.create_append(
                        run_id=f"run_{label}",
                        messages=[Message.user(f"User prompt {label}"), Message.assistant(f"Assistant reply {label}")],
                        **fields,
                    )
                )
                await db.create(AgentRunActionModel.create_run_end(run_id=f"run_{label}", status="ok", **fields))
                await db.create(
                    AgentRunActionModel.create_replace_compact_auto(
                        run_id=f"compact_{label}",
                        messages=[Message.user(f"SUMMARY_{label}_ONLY")],
                        **fields,
                    )
                )

            await asyncio.gather(write_and_compact("ALPHA"), write_and_compact("BETA"))
        finally:
            await db._engine.dispose()

        reopened = await _open_db(db_path)
        try:
            svc = AgentRunActionService(engine=reopened)
            for label, other in (("ALPHA", "BETA"), ("BETA", "ALPHA")):
                sid = f"sess_{label}"
                key = AgentRunActionKey(user_id="default_user", session_id=sid, agent_id="root")
                model_text = [m.get_text_content() for m in await svc.load_messages(key=key)]
                assert model_text == [f"SUMMARY_{label}_ONLY"]
                assert other not in " ".join(model_text)

                transcript = await load_session_transcript(reopened, session_id=sid)
                visible = [line["content"] for line in transcript["lines"]]
                assert visible == [f"User prompt {label}", f"Assistant reply {label}"]
                assert f"SUMMARY_{label}_ONLY" not in visible
                assert other not in " ".join(visible)
        finally:
            await reopened._engine.dispose()

    asyncio.run(exercise())
