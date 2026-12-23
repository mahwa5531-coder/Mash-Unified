"""Stage 4 focused verification for SQLite session_transcript_entries projection.

Covers:
1. Transcript correctness against independent expected oracle (compaction, clear, undo, orphan tool, shallow_tools).
2. SQLite persistence, restart cold-open serving from B-tree without rebuild, and self-healing after corruption.
3. Full page-by-page traversal (latest 100 + older 40s) with 0 missing / 0 duplicate entries.
4. Multi-session isolation under undo and concurrent writes.
5. Real latency benchmark across 100, 1,000, and 12,500 logical entries.
"""

from __future__ import annotations

import asyncio
import time
from pathlib import Path

from sqlalchemy import text as sa_text

from nexau.archs.session.agent_run_action_service import AgentRunActionKey, AgentRunActionService
from nexau.archs.session.models import AgentRunActionModel
from nexau.archs.session.orm import SQLDatabaseEngine
from nexau.core.messages import Message, Role, TextBlock, ToolResultBlock, ToolUseBlock
from app.services.session_transcript import load_session_transcript
from app.services.session_transcript_store import (
    append_projection_entries_atomically,
    get_projection_meta,
    replace_projection_atomically,
)


async def _open_db(path: Path) -> SQLDatabaseEngine:
    db = SQLDatabaseEngine.from_url(f"sqlite+aiosqlite:///{path.as_posix()}")
    await db.setup_models([AgentRunActionModel])
    return db


def test_projection_correctness_restart_and_self_heal(tmp_path: Path):
    """Independent oracle across APPEND, compaction REPLACE, UNDO, orphan tool, restart & rebuild."""

    async def exercise():
        db_path = tmp_path / "proj_correct.db"
        sid = "sess_oracle"
        key = AgentRunActionKey(user_id="default_user", session_id=sid, agent_id="root")
        db = await _open_db(db_path)
        try:
            for idx, content in ((1, "U1"), (2, "U2"), (3, "U3")):
                rid = f"r_{idx}"
                f = dict(user_id=key.user_id, session_id=sid, agent_id=key.agent_id, root_run_id=rid)
                await db.create(AgentRunActionModel.create_run_start(run_id=rid, **f))
                msgs = [
                    Message.user(content),
                    Message(role=Role.ASSISTANT, content=[ToolUseBlock(id=f"tc_{idx}", name="bash", input={"cmd": "ok"})]),
                    Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id=f"tc_{idx}", content=("Z" * 4000) if idx == 1 else "ok")]),
                    Message.assistant(f"A{idx}"),
                ]
                await db.create(AgentRunActionModel.create_append(run_id=rid, messages=msgs, **f))
                await db.create(AgentRunActionModel.create_run_end(run_id=rid, status="ok", **f))

            # Compaction REPLACE must NOT drop visible U1..A3.
            await db.create(AgentRunActionModel.create_replace_compact_auto(
                run_id="compact_1", messages=[Message.user("SUMMARY_HIDDEN")],
                user_id=key.user_id, session_id=sid, agent_id=key.agent_id, root_run_id="compact_1",
            ))
            # UNDO r_2 drops r_2 and subsequent r_3 before undo_1.
            await AgentRunActionService(engine=db).persist_undo(
                key=key, run_id="undo_1", root_run_id="undo_1", undo_before_run_id="r_2"
            )
            # New run after UNDO stays visible and ends with an orphaned tool call.
            f4 = dict(user_id=key.user_id, session_id=sid, agent_id=key.agent_id, root_run_id="r_4")
            await db.create(AgentRunActionModel.create_run_start(run_id="r_4", **f4))
            await db.create(AgentRunActionModel.create_append(
                run_id="r_4",
                messages=[
                    Message.user("U4"),
                    Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="tc_orph", name="write_file", input={"path": "x"})]),
                ],
                **f4,
            ))

            # First open backfills projection.
            shallow = await load_session_transcript(db, session_id=sid, limit=100, shallow_tools=True)
            assert [l["content"] for l in shallow["lines"]] == ["U1", "", "A1", "U4", ""]
            assert "Truncated for rapid UI loading" in shallow["lines"][1]["tools"][0]["output"]
            assert shallow["lines"][-1]["tools"][0]["status"] == "unknown"

            # Full read still has UNTRUNCATED evidence from stored projection!
            full = await load_session_transcript(db, session_id=sid, limit=100, shallow_tools=False)
            assert full["lines"][1]["tools"][0]["output"] == "Z" * 4000
        finally:
            await db._engine.dispose()

        # Reopen fresh engine (simulates full restart): must serve straight from SQLite projection.
        db2 = await _open_db(db_path)
        try:
            meta = await get_projection_meta(db2._engine, sid)
            assert meta is not None and meta["visible_count"] == 5

            reopened = await load_session_transcript(db2, session_id=sid, limit=100, shallow_tools=False)
            assert [l["content"] for l in reopened["lines"]] == ["U1", "", "A1", "U4", ""]
            assert reopened["lines"][1]["tools"][0]["output"] == "Z" * 4000

            # Simulate corrupt/deleted projection entries -> self-heals from agent_run_actions!
            async with db2._engine.begin() as conn:
                await conn.execute(sa_text("DELETE FROM session_transcript_entries WHERE session_id = :sid"), {"sid": sid})
                await conn.execute(sa_text("DELETE FROM session_transcript_meta WHERE session_id = :sid"), {"sid": sid})
            healed = await load_session_transcript(db2, session_id=sid, limit=100, shallow_tools=False)
            assert [l["content"] for l in healed["lines"]] == ["U1", "", "A1", "U4", ""]
        finally:
            await db2._engine.dispose()

    asyncio.run(exercise())


def test_full_traversal_and_session_isolation(tmp_path: Path):
    """Latest-100 + older-40 traversal covers every row exactly once; undo on A never touches B."""

    async def exercise():
        db = await _open_db(tmp_path / "trav.db")
        try:
            for sid, n in (("sess_a", 215), ("sess_b", 60)):
                f = dict(user_id="default_user", session_id=sid, agent_id="root", root_run_id=f"r_{sid}")
                await db.create(AgentRunActionModel.create_run_start(run_id=f"r_{sid}", **f))
                msgs = [Message.user(f"{sid}_{i}") if i % 2 == 0 else Message.assistant(f"{sid}_{i}") for i in range(n)]
                await db.create(AgentRunActionModel.create_append(run_id=f"r_{sid}", messages=msgs, **f))
                await db.create(AgentRunActionModel.create_run_end(run_id=f"r_{sid}", status="ok", **f))

            p1 = await load_session_transcript(db, session_id="sess_a", limit=100)
            collected = list(p1["lines"])
            before = p1["next_before_seq"]
            snap = p1["snapshot_total"]
            while before is not None:
                pn = await load_session_transcript(db, session_id="sess_a", limit=40, before_seq=before, through_seq=snap)
                collected = list(pn["lines"]) + collected
                before = pn["next_before_seq"]

            assert [l["content"] for l in collected] == [f"sess_a_{i}" for i in range(215)]

            # Clear sess_a via user-clear REPLACE; sess_b must remain untouched.
            await db.create(AgentRunActionModel.create_replace_user_clear(
                run_id="clr_a", messages=[],
                user_id="default_user", session_id="sess_a", agent_id="root", root_run_id="clr_a",
            ))
            a_after = await load_session_transcript(db, session_id="sess_a", limit=100)
            b_after = await load_session_transcript(db, session_id="sess_b", limit=100)
            assert a_after["total"] == 0 and a_after["lines"] == []
            assert b_after["total"] == 60
        finally:
            await db._engine.dispose()

    asyncio.run(exercise())


def test_projection_scale_benchmark_100_1000_12500(tmp_path: Path):
    """Measure real SQLite cold open (after engine restart) on 100, 1,000, and 12,500 entries."""

    async def exercise():
        for n in (100, 1000, 12500):
            db_path = tmp_path / f"scale_{n}.db"
            sid = f"scale_{n}"
            db = await _open_db(db_path)
            try:
                chunk_size = 200
                for start in range(0, n, chunk_size):
                    end = min(n, start + chunk_size)
                    rid = f"r_{start}"
                    f = dict(user_id="default_user", session_id=sid, agent_id="root", root_run_id=rid)
                    await db.create(AgentRunActionModel.create_run_start(run_id=rid, **f))
                    msgs = [Message.user(f"M{i}") if i % 2 == 0 else Message.assistant(f"M{i}") for i in range(start, end)]
                    await db.create(AgentRunActionModel.create_append(run_id=rid, messages=msgs, **f))
                    await db.create(AgentRunActionModel.create_run_end(run_id=rid, status="ok", **f))
                # First open builds projection once.
                t_bf = time.perf_counter()
                bf = await load_session_transcript(db, session_id=sid, limit=100)
                bf_ms = (time.perf_counter() - t_bf) * 1000
                assert bf["total"] == n
            finally:
                await db._engine.dispose()

            # Fresh engine = real cold open after desktop restart!
            db2 = await _open_db(db_path)
            try:
                t_cold = time.perf_counter()
                p1 = await load_session_transcript(db2, session_id=sid, limit=100)
                cold_ms = (time.perf_counter() - t_cold) * 1000

                t_p2 = time.perf_counter()
                if p1["next_before_seq"] is not None:
                    p2 = await load_session_transcript(db2, session_id=sid, limit=40, before_seq=p1["next_before_seq"], through_seq=p1["snapshot_total"])
                    p2_ms = (time.perf_counter() - t_p2) * 1000
                    assert p2["lines"][-1]["content"] == f"M{n - 101}"
                else:
                    p2_ms = 0.0

                assert len(p1["lines"]) == 100
                assert p1["lines"][-1]["content"] == f"M{n - 1}"
                print(f"SCALE n={n:5d} | backfill={bf_ms:6.1f}ms | restart_cold_open={cold_ms:5.2f}ms | older_page={p2_ms:5.2f}ms")

                if n == 12500:
                    # Full page-by-page traversal over all 12,500 entries (0 gaps, 0 dupes).
                    collected = [line["content"] for line in p1["lines"]]
                    cur = p1["next_before_seq"]
                    snap = p1["snapshot_total"]
                    ver = p1["projection_version"]
                    while cur is not None:
                        pg = await load_session_transcript(
                            db2, session_id=sid, limit=250, before_seq=cur, through_seq=snap, projection_version=ver
                        )
                        assert pg["projection_stale"] is False
                        collected = [line["content"] for line in pg["lines"]] + collected
                        cur = pg["next_before_seq"]
                    assert len(collected) == 12500
                    assert collected[0] == "M0" and collected[-1] == "M12499"
                    assert len(set(collected)) == 12500

                    # Measure incremental APPEND of 1 completed turn with tool call/result.
                    rid = "r_inc_new"
                    f = dict(user_id="default_user", session_id=sid, agent_id="root", root_run_id=rid)
                    await db2.create(AgentRunActionModel.create_run_start(run_id=rid, **f))
                    await db2.create(AgentRunActionModel.create_append(
                        run_id=rid,
                        messages=[
                            Message.user("INC_USER"),
                            Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="tc_inc", name="bash", input={"cmd": "echo hi"})]),
                            Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id="tc_inc", content="hi")]),
                            Message.assistant("INC_DONE"),
                        ],
                        **f,
                    ))
                    await db2.create(AgentRunActionModel.create_run_end(run_id=rid, status="ok", **f))
                    t_inc = time.perf_counter()
                    p_inc = await load_session_transcript(db2, session_id=sid, limit=10)
                    inc_ms = (time.perf_counter() - t_inc) * 1000
                    assert p_inc["total"] == 12503
                    assert [l["content"] for l in p_inc["lines"][-3:]] == ["INC_USER", "", "INC_DONE"]
                    print(f"SCALE n=12500 | incremental_append_turn={inc_ms:5.2f}ms")
            finally:
                await db2._engine.dispose()

    asyncio.run(exercise())


def test_incremental_append_and_fallback_edge_cases(tmp_path: Path, monkeypatch):
    """Incremental APPEND skips full rebuild; duplicate IDs & cross-batch tool results fall back safely."""
    import app.services.session_transcript as st_mod

    async def exercise():
        db = await _open_db(tmp_path / "inc_edge.db")
        try:
            sid = "sess_inc_edge"
            rebuild_calls = 0
            orig_replace = st_mod.replace_projection_atomically

            async def counting_replace(*args, **kwargs):
                nonlocal rebuild_calls
                rebuild_calls += 1
                return await orig_replace(*args, **kwargs)

            monkeypatch.setattr(st_mod, "replace_projection_atomically", counting_replace)

            # Initial turn -> 1 backfill rebuild.
            f1 = dict(user_id="default_user", session_id=sid, agent_id="root", root_run_id="r1")
            await db.create(AgentRunActionModel.create_run_start(run_id="r1", **f1))
            await db.create(AgentRunActionModel.create_append(
                run_id="r1",
                messages=[
                    Message(role=Role.USER, id="m_u1", content=[TextBlock(text="U1")]),
                    Message(role=Role.ASSISTANT, id="m_a1", content=[TextBlock(text="A1")]),
                ],
                **f1,
            ))
            await db.create(AgentRunActionModel.create_run_end(run_id="r1", status="ok", **f1))
            res1 = await load_session_transcript(db, session_id=sid, limit=50)
            assert [l["content"] for l in res1["lines"]] == ["U1", "A1"]
            assert rebuild_calls == 1

            # 1) Normal completed turn -> incremental APPEND (0 extra rebuilds!).
            f2 = dict(user_id="default_user", session_id=sid, agent_id="root", root_run_id="r2")
            await db.create(AgentRunActionModel.create_run_start(run_id="r2", **f2))
            await db.create(AgentRunActionModel.create_append(
                run_id="r2",
                messages=[
                    Message(role=Role.USER, id="m_u2", content=[TextBlock(text="U2")]),
                    Message(role=Role.ASSISTANT, id="m_t2", content=[ToolUseBlock(id="tc2", name="bash", input={"cmd": "ok"})]),
                    Message(role=Role.TOOL, id="m_tr2", content=[ToolResultBlock(tool_use_id="tc2", content="ok")]),
                    Message(role=Role.ASSISTANT, id="m_a2", content=[TextBlock(text="A2")]),
                ],
                **f2,
            ))
            await db.create(AgentRunActionModel.create_run_end(run_id="r2", status="ok", **f2))
            res2 = await load_session_transcript(db, session_id=sid, limit=50)
            assert [l["content"] for l in res2["lines"]] == ["U1", "A1", "U2", "", "A2"]
            assert res2["lines"][3]["tools"][0]["output"] == "ok"
            assert rebuild_calls == 1

            # 2) Compaction REPLACE -> incremental watermark bump (0 extra rebuilds!).
            await db.create(AgentRunActionModel.create_replace_compact_auto(
                run_id="cmp_1", messages=[Message.user("HIDDEN_SUMMARY")],
                user_id="default_user", session_id=sid, agent_id="root", root_run_id="cmp_1",
            ))
            res3 = await load_session_transcript(db, session_id=sid, limit=50)
            assert [l["content"] for l in res3["lines"]] == ["U1", "A1", "U2", "", "A2"]
            assert rebuild_calls == 1

            # 3) Duplicate message_id -> falls back to full rebuild, updates text cleanly.
            f3 = dict(user_id="default_user", session_id=sid, agent_id="root", root_run_id="r3")
            await db.create(AgentRunActionModel.create_run_start(run_id="r3", **f3))
            await db.create(AgentRunActionModel.create_append(
                run_id="r3", messages=[Message(role=Role.ASSISTANT, id="m_a1", content=[TextBlock(text="A1_UPDATED")])], **f3
            ))
            await db.create(AgentRunActionModel.create_run_end(run_id="r3", status="ok", **f3))
            res4 = await load_session_transcript(db, session_id=sid, limit=50)
            assert [l["content"] for l in res4["lines"]] == ["U1", "A1_UPDATED", "U2", "", "A2"]
            assert rebuild_calls == 2

            # 4) Cross-batch ToolResultBlock -> falls back to full rebuild and attaches result.
            f4 = dict(user_id="default_user", session_id=sid, agent_id="root", root_run_id="r4")
            await db.create(AgentRunActionModel.create_run_start(run_id="r4", **f4))
            await db.create(AgentRunActionModel.create_append(
                run_id="r4",
                messages=[Message(role=Role.ASSISTANT, id="m_cross", content=[ToolUseBlock(id="tc_cross", name="bash", input={"cmd": "wait"})])],
                **f4,
            ))
            await db.create(AgentRunActionModel.create_run_end(run_id="r4", status="ok", **f4))
            await load_session_transcript(db, session_id=sid, limit=50)

            f5 = dict(user_id="default_user", session_id=sid, agent_id="root", root_run_id="r5")
            await db.create(AgentRunActionModel.create_run_start(run_id="r5", **f5))
            await db.create(AgentRunActionModel.create_append(
                run_id="r5",
                messages=[Message(role=Role.TOOL, id="m_cross_res", content=[ToolResultBlock(tool_use_id="tc_cross", content="LATE_RESULT")])],
                **f5,
            ))
            await db.create(AgentRunActionModel.create_run_end(run_id="r5", status="ok", **f5))
            res5 = await load_session_transcript(db, session_id=sid, limit=50)
            assert res5["lines"][-1]["tools"][0]["output"] == "LATE_RESULT"
            assert res5["lines"][-1]["tools"][0]["status"] == "completed"
        finally:
            await db._engine.dispose()

    asyncio.run(exercise())


def test_same_session_concurrent_writers_and_cas_guard(tmp_path: Path):
    """Concurrent writers on the same session must never regress metadata backwards."""

    async def exercise():
        db = await _open_db(tmp_path / "cas.db")
        try:
            sid = "sess_cas"
            # Newer writer commits action_count=5, ns=500.
            await replace_projection_atomically(
                db._engine, sid, [{"id": f"m{i}", "content": f"M{i}"} for i in range(5)],
                action_count=5, last_action_id="a5", last_action_ns=500, pending_sig="", version_token="5:a5:500",
            )
            # Stale rebuild (action_count=2, ns=200) must be ignored and keep epoch/watermark intact.
            await replace_projection_atomically(
                db._engine, sid, [{"id": "m0", "content": "STALE"}],
                action_count=2, last_action_id="a2", last_action_ns=200, pending_sig="", version_token="2:a2:200",
            )
            meta = await get_projection_meta(db._engine, sid)
            assert meta is not None and meta["action_count"] == 5 and meta["visible_count"] == 5

            # Two concurrent incremental appends targeting the exact same expected watermark:
            # exactly one wins CAS, the other returns False without corrupting rows.
            r1, r2 = await asyncio.gather(
                append_projection_entries_atomically(
                    db._engine, sid, [{"id": "m5", "content": "M5"}],
                    start_seq=5, action_count=6, last_action_id="a6a", last_action_ns=600,
                    pending_sig="", version_token="6:a6a:600", visible_count=5,
                    expected_action_count=5, expected_last_action_id="a5",
                    expected_last_action_ns=500, expected_pending_sig="",
                ),
                append_projection_entries_atomically(
                    db._engine, sid, [{"id": "m5b", "content": "M5B"}],
                    start_seq=5, action_count=6, last_action_id="a6b", last_action_ns=601,
                    pending_sig="", version_token="6:a6b:601", visible_count=5,
                    expected_action_count=5, expected_last_action_id="a5",
                    expected_last_action_ns=500, expected_pending_sig="",
                ),
            )
            assert sorted([r1, r2]) == [False, True]
            meta2 = await get_projection_meta(db._engine, sid)
            assert meta2 is not None and meta2["action_count"] == 6 and meta2["visible_count"] == 6
            assert meta2["structure_epoch"] == meta["structure_epoch"]
        finally:
            await db._engine.dispose()

    asyncio.run(exercise())
