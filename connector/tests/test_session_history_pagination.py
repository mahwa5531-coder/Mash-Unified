"""Tests for snapshot-aware cursor pagination and LRU cache invalidation."""

from __future__ import annotations

import asyncio
import time
from pathlib import Path

from nexau.archs.session.agent_run_action_service import AgentRunActionKey, AgentRunActionService
from nexau.archs.session.models import AgentRunActionModel
from nexau.archs.session.orm import SQLDatabaseEngine
from nexau.core.messages import Message, Role, ToolResultBlock, ToolUseBlock
from app.services.session_transcript import load_session_transcript
from app.services.session_transcript_store import get_projection_meta


async def _open_db(db_path: Path) -> SQLDatabaseEngine:
    db = SQLDatabaseEngine.from_url(f"sqlite+aiosqlite:///{db_path.as_posix()}")
    await db.setup_models([AgentRunActionModel])
    return db


def test_snapshot_cursor_pagination_stable_under_concurrent_append(tmp_path: Path):
    async def exercise():
        db = await _open_db(tmp_path / "snap.db")
        try:
            sid = "sess_snap"
            key = AgentRunActionKey(user_id="default_user", session_id=sid, agent_id="root")
            fields = dict(user_id=key.user_id, session_id=sid, agent_id=key.agent_id, root_run_id="r1")
            await db.create(AgentRunActionModel.create_run_start(run_id="r1", **fields))
            msgs = [Message.user(f"MSG_{i:02d}") if i % 2 == 0 else Message.assistant(f"MSG_{i:02d}") for i in range(10)]
            await db.create(AgentRunActionModel.create_append(run_id="r1", messages=msgs, **fields))
            await db.create(AgentRunActionModel.create_run_end(run_id="r1", status="ok", **fields))

            p1 = await load_session_transcript(db, session_id=sid, limit=4)
            assert [l["content"] for l in p1["lines"]] == ["MSG_06", "MSG_07", "MSG_08", "MSG_09"]
            assert p1["total"] == 10
            assert p1["snapshot_total"] == 10
            assert p1["next_before_seq"] == 6
            assert p1["has_more"] is True
            assert p1["projection_stale"] is False

            # Concurrent new turn appends 2 rows while client pages older history.
            await db.create(AgentRunActionModel.create_run_start(run_id="r2", user_id=key.user_id, session_id=sid, agent_id=key.agent_id, root_run_id="r2"))
            await db.create(AgentRunActionModel.create_append(
                run_id="r2", messages=[Message.user("MSG_10"), Message.assistant("MSG_11")],
                user_id=key.user_id, session_id=sid, agent_id=key.agent_id, root_run_id="r2",
            ))
            await db.create(AgentRunActionModel.create_run_end(run_id="r2", status="ok", user_id=key.user_id, session_id=sid, agent_id=key.agent_id, root_run_id="r2"))

            # Using original snapshot cursor returns exact non-overlapping MSG_02..MSG_05.
            # Append-only growth preserves structure_epoch so older snapshot stays VALID (projection_stale=False).
            p2 = await load_session_transcript(
                db, session_id=sid, limit=4,
                before_seq=p1["next_before_seq"],
                through_seq=p1["snapshot_total"],
                projection_version=p1["projection_version"],
            )
            assert [l["content"] for l in p2["lines"]] == ["MSG_02", "MSG_03", "MSG_04", "MSG_05"]
            assert p2["next_before_seq"] == 2
            assert p2["has_more"] is True
            assert p2["projection_stale"] is False
            assert p2["projection_version"] == p1["projection_version"]

            # Final page returns MSG_00..MSG_01 and terminates cleanly.
            p3 = await load_session_transcript(
                db, session_id=sid, limit=4,
                before_seq=p2["next_before_seq"],
                through_seq=p1["snapshot_total"],
            )
            assert [l["content"] for l in p3["lines"]] == ["MSG_00", "MSG_01"]
            assert p3["next_before_seq"] is None
            assert p3["has_more"] is False
        finally:
            await db._engine.dispose()

    asyncio.run(exercise())


def test_cache_invalidates_on_undo_and_preserves_display_on_compaction(tmp_path: Path):
    async def exercise():
        db = await _open_db(tmp_path / "inv.db")
        try:
            sid = "sess_inv"
            key = AgentRunActionKey(user_id="default_user", session_id=sid, agent_id="root")
            for idx in (1, 2):
                rid = f"run_{idx}"
                f = dict(user_id=key.user_id, session_id=sid, agent_id=key.agent_id, root_run_id=rid)
                await db.create(AgentRunActionModel.create_run_start(run_id=rid, **f))
                await db.create(AgentRunActionModel.create_append(
                    run_id=rid, messages=[Message.user(f"U{idx}"), Message.assistant(f"A{idx}")], **f
                ))
                await db.create(AgentRunActionModel.create_run_end(run_id=rid, status="ok", **f))

            v1 = await load_session_transcript(db, session_id=sid, limit=10)
            assert [l["content"] for l in v1["lines"]] == ["U1", "A1", "U2", "A2"]

            # Compaction REPLACE must NOT remove visible lines from transcript.
            await db.create(AgentRunActionModel.create_replace_compact_auto(
                run_id="compact_1", messages=[Message.user("INTERNAL_SUMMARY")],
                user_id=key.user_id, session_id=sid, agent_id=key.agent_id, root_run_id="compact_1",
            ))
            v2 = await load_session_transcript(db, session_id=sid, limit=10)
            assert [l["content"] for l in v2["lines"]] == ["U1", "A1", "U2", "A2"]
            # Compaction REPLACE does not mutate visible history -> structure_epoch stays stable.
            assert v2["projection_version"] == v1["projection_version"]

            # UNDO mutates visible history -> rebuilds and bumps structure_epoch (projection_stale=True).
            await AgentRunActionService(engine=db).persist_undo(
                key=key, run_id="undo_1", root_run_id="undo_1", undo_before_run_id="run_2"
            )
            v3 = await load_session_transcript(
                db, session_id=sid, limit=10, projection_version=v2["projection_version"]
            )
            assert [l["content"] for l in v3["lines"]] == ["U1", "A1"]
            assert v3["projection_version"] != v2["projection_version"]
            assert v3["projection_stale"] is True
        finally:
            await db._engine.dispose()

    asyncio.run(exercise())


def test_lru_cache_speedup_and_orphan_tool_unknown(tmp_path: Path):
    async def exercise():
        db = await _open_db(tmp_path / "perf.db")
        try:
            sid = "sess_perf"
            f = dict(user_id="default_user", session_id=sid, agent_id="root")
            for turn in range(60):
                rid = f"r_{turn}"
                await db.create(AgentRunActionModel.create_run_start(run_id=rid, root_run_id=rid, **f))
                msgs = [
                    Message.user(f"Turn {turn}"),
                    Message(role=Role.ASSISTANT, content=[ToolUseBlock(id=f"t_{turn}", name="bash", input={"cmd": "ls"})]),
                    Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id=f"t_{turn}", content="x" * 2000)]),
                    Message.assistant(f"Done {turn}"),
                ]
                await db.create(AgentRunActionModel.create_append(run_id=rid, messages=msgs, root_run_id=rid, **f))
                await db.create(AgentRunActionModel.create_run_end(run_id=rid, status="ok", root_run_id=rid, **f))

            # Add an orphaned tool call at the tail.
            await db.create(AgentRunActionModel.create_run_start(run_id="r_orph", root_run_id="r_orph", **f))
            await db.create(AgentRunActionModel.create_append(
                run_id="r_orph",
                messages=[Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="t_orph", name="write_file", input={"path": "a"})])],
                root_run_id="r_orph", **f,
            ))

            t0 = time.perf_counter()
            cold = await load_session_transcript(db, session_id=sid, limit=40)
            cold_ms = (time.perf_counter() - t0) * 1000

            t1 = time.perf_counter()
            warm = await load_session_transcript(db, session_id=sid, limit=40, before_seq=cold["next_before_seq"], through_seq=cold["snapshot_total"])
            warm_ms = (time.perf_counter() - t1) * 1000

            assert cold["lines"][-1]["tools"][0]["status"] == "unknown"
            assert warm["has_more"] is True
            assert len(warm["lines"]) == 40
            meta = await get_projection_meta(db._engine, sid)
            assert meta is not None and meta["visible_count"] == cold["total"]
            print(f"BENCHMARK backfill_ms={cold_ms:.1f} indexed_page_ms={warm_ms:.1f}")
        finally:
            await db._engine.dispose()

    asyncio.run(exercise())


def test_undo_matches_synthetic_turn_id_and_rejects_unmatched_turn_id(tmp_path: Path):
    """Paginated undo must match turn_<run_id> and return 404 instead of using window-relative from_turn."""
    import pytest
    from fastapi import HTTPException
    from app.services.session_lifecycle import undo_session_turn
    from nexau.archs.session.models import SessionModel

    async def exercise():
        db = await _open_db(tmp_path / "undo_guard.db")
        await db.setup_models([SessionModel])
        try:
            sid = "sess_undo_guard"
            await db.create(SessionModel(session_id=sid, user_id="default_user", root_agent_id="root"))
            for idx in (1, 2, 3):
                rid = f"run_{idx}"
                f = dict(user_id="default_user", session_id=sid, agent_id="root", root_run_id=rid)
                await db.create(AgentRunActionModel.create_run_start(run_id=rid, **f))
                await db.create(AgentRunActionModel.create_append(
                    run_id=rid, messages=[Message.user(f"U{idx}"), Message.assistant(f"A{idx}")], **f
                ))
                await db.create(AgentRunActionModel.create_run_end(run_id=rid, status="ok", **f))

            # Unmatched explicit turn_id must raise 404, NOT undo run_1 (from_turn=0).
            with pytest.raises(HTTPException) as exc_info:
                await undo_session_turn(db, session_id=sid, from_turn=0, turn_id="turn_nonexistent")
            assert exc_info.value.status_code == 404
            still_all = await load_session_transcript(db, session_id=sid, limit=10)
            assert [l["content"] for l in still_all["lines"]] == ["U1", "A1", "U2", "A2", "U3", "A3"]

            # Synthetic turn_id ("turn_<run_id>") matches run_2 accurately even with wrong from_turn=0.
            res = await undo_session_turn(db, session_id=sid, from_turn=0, turn_id="turn_run_2")
            assert res["undone_run_id"] == "run_2"
            after = await load_session_transcript(db, session_id=sid, limit=10)
            assert [l["content"] for l in after["lines"]] == ["U1", "A1"]
        finally:
            await db._engine.dispose()

    asyncio.run(exercise())
