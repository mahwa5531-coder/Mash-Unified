"""Persistent, rebuildable SQLite read-model for visible session transcripts.

The NexAU ``agent_run_actions`` table remains the single authoritative source
of truth. ``session_transcript_entries`` is a derived, B-tree-indexed projection
so cold opens, older-page queries, and incremental turn appends run in
``O(log N + K)`` / ``O(new lines)`` instead of deserializing the entire session.

Rebuild & safety guarantees:
- Lazy ``CREATE TABLE IF NOT EXISTS`` (safe on existing ``ledgervouch.db``).
- Every rebuild / incremental update runs inside one SQLite transaction.
- A crash mid-rebuild leaves the prior committed projection + watermark intact.
- ``UNDO`` and user-clear ``REPLACE`` trigger a clean atomic rebuild.
- Compaction ``REPLACE`` preserves all prior visible entries (bumps watermark only).
"""

from __future__ import annotations

import json
import logging
import weakref
from typing import Any

from sqlalchemy import text as sa_text

logger = logging.getLogger(__name__)

_DDL_STATEMENTS = (
    """
    CREATE TABLE IF NOT EXISTS session_transcript_entries (
        session_id   TEXT NOT NULL,
        entry_seq    INTEGER NOT NULL,
        message_id   TEXT NOT NULL,
        run_id       TEXT,
        visible      INTEGER NOT NULL DEFAULT 1,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (session_id, entry_seq)
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_ste_session_visible_seq
    ON session_transcript_entries (session_id, visible, entry_seq DESC)
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_ste_session_msgid
    ON session_transcript_entries (session_id, message_id)
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_ara_session_order
    ON agent_run_actions (session_id, created_at_ns DESC, action_id DESC)
    """,
    """
    CREATE TABLE IF NOT EXISTS session_transcript_meta (
        session_id      TEXT PRIMARY KEY,
        action_count    INTEGER NOT NULL DEFAULT 0,
        last_action_id  TEXT NOT NULL DEFAULT '',
        last_action_ns  INTEGER NOT NULL DEFAULT 0,
        pending_sig     TEXT NOT NULL DEFAULT '',
        visible_count   INTEGER NOT NULL DEFAULT 0,
        total_entries   INTEGER NOT NULL DEFAULT 0,
        version_token   TEXT NOT NULL DEFAULT '',
        structure_epoch INTEGER NOT NULL DEFAULT 1
    )
    """,
)

_INITIALIZED_ENGINES: weakref.WeakSet[Any] = weakref.WeakSet()


async def ensure_projection_tables(sa_engine: Any) -> None:
    """Create projection tables idempotently for this SQLAlchemy engine."""
    if sa_engine in _INITIALIZED_ENGINES:
        return
    async with sa_engine.begin() as conn:
        for stmt in _DDL_STATEMENTS:
            try:
                await conn.execute(sa_text(stmt))
            except Exception as ddl_err:
                # agent_run_actions may not exist yet in stripped test fixtures.
                if "idx_ara_session_order" not in stmt:
                    raise
                logger.debug("Skipping optional agent_run_actions index: %s", ddl_err)
        # Additive migration for existing DBs created before structure_epoch existed.
        cols = {
            str(r[1])
            for r in (await conn.execute(sa_text("PRAGMA table_info(session_transcript_meta)"))).fetchall()
        }
        if "structure_epoch" not in cols:
            await conn.execute(
                sa_text("ALTER TABLE session_transcript_meta ADD COLUMN structure_epoch INTEGER NOT NULL DEFAULT 1")
            )
    _INITIALIZED_ENGINES.add(sa_engine)


def _apply_shallow_truncation(line: dict[str, Any]) -> dict[str, Any]:
    """Return a shallow copy with oversized tool outputs elided for fast UI load."""
    tools = line.get("tools")
    if not tools:
        return line
    changed = False
    new_tools: list[dict[str, Any]] = []
    for tool in tools:
        out = tool.get("output")
        if isinstance(out, str) and len(out) > 3000:
            head = out[:1200]
            tail = out[-1500:]
            omitted = len(out) - (len(head) + len(tail))
            t_copy = dict(tool)
            t_copy["output"] = f"{head}\n\n... [{omitted:,} characters elided; Truncated for rapid UI loading] ...\n\n{tail}"
            new_tools.append(t_copy)
            changed = True
        else:
            new_tools.append(tool)
    if not changed:
        return line
    line_copy = dict(line)
    line_copy["tools"] = new_tools
    return line_copy


async def get_action_fingerprint(sa_engine: Any, session_id: str) -> tuple[int, str, int, str] | None:
    """Metadata-only SQL fingerprint: (count, last_action_id, last_ns, version_token).

    ponytail: uses idx_ara_session_order covering index for COUNT(*) + LIMIT 1 so
    external/direct DB writes never desync; upgrade to a trigger/column counter on
    agent_run_actions only if warm-read profiling shows COUNT(*) > 5 ms at 100k+ rows.
    """
    sql = sa_text(
        "SELECT COUNT(*), "
        "COALESCE((SELECT action_id FROM agent_run_actions WHERE session_id = :sid "
        "ORDER BY created_at_ns DESC, action_id DESC LIMIT 1), ''), "
        "COALESCE((SELECT created_at_ns FROM agent_run_actions WHERE session_id = :sid "
        "ORDER BY created_at_ns DESC, action_id DESC LIMIT 1), 0) "
        "FROM agent_run_actions WHERE session_id = :sid"
    )
    try:
        async with sa_engine.connect() as conn:
            row = (await conn.execute(sql, {"sid": session_id})).fetchone()
        if row is None:
            return None
        cnt, last_id, last_ns = int(row[0] or 0), str(row[1] or ""), int(row[2] or 0)
        return cnt, last_id, last_ns, f"{cnt}:{last_id}:{last_ns}"
    except Exception:
        return None


async def get_projection_meta(sa_engine: Any, session_id: str) -> dict[str, Any] | None:
    await ensure_projection_tables(sa_engine)
    sql = sa_text(
        "SELECT action_count, last_action_id, last_action_ns, pending_sig, "
        "visible_count, total_entries, version_token, structure_epoch "
        "FROM session_transcript_meta WHERE session_id = :sid"
    )
    async with sa_engine.connect() as conn:
        row = (await conn.execute(sql, {"sid": session_id})).fetchone()
    if row is None:
        return None
    return {
        "action_count": int(row[0] or 0),
        "last_action_id": str(row[1] or ""),
        "last_action_ns": int(row[2] or 0),
        "pending_sig": str(row[3] or ""),
        "visible_count": int(row[4] or 0),
        "total_entries": int(row[5] or 0),
        "version_token": str(row[6] or ""),
        "structure_epoch": int(row[7] or 1),
    }


def _epoch_token(structure_epoch: int) -> str:
    return f"e{max(1, int(structure_epoch))}"


async def replace_projection_atomically(
    sa_engine: Any,
    session_id: str,
    lines: list[dict[str, Any]],
    *,
    action_count: int,
    last_action_id: str,
    last_action_ns: int,
    pending_sig: str,
    version_token: str,
) -> int:
    """Atomically replace a session's projection, advancing structure_epoch.

    Uses optimistic concurrency guard so an older concurrent rebuild never
    overwrites a strictly newer watermark already persisted by another writer.
    Returns the resulting ``structure_epoch``.
    """
    await ensure_projection_tables(sa_engine)
    rows = [
        {
            "sid": session_id,
            "seq": seq,
            "mid": str(line.get("id") or f"entry_{seq}"),
            "rid": str(line.get("run_id") or "") or None,
            "payload": json.dumps(line, ensure_ascii=False, default=str),
        }
        for seq, line in enumerate(lines)
    ]
    total = len(rows)
    async with sa_engine.begin() as conn:
        cur = (
            await conn.execute(
                sa_text(
                    "SELECT action_count, last_action_ns, last_action_id, structure_epoch "
                    "FROM session_transcript_meta WHERE session_id = :sid"
                ),
                {"sid": session_id},
            )
        ).fetchone()
        if cur is not None:
            cur_key = (int(cur[0] or 0), int(cur[1] or 0), str(cur[2] or ""))
            new_key = (action_count, last_action_ns, last_action_id)
            cur_epoch = int(cur[3] or 1)
            if new_key < cur_key:
                # Stale writer lost the race to a newer action watermark; keep newer projection.
                return cur_epoch
            next_epoch = cur_epoch + 1
        else:
            next_epoch = 1

        await conn.execute(
            sa_text("DELETE FROM session_transcript_entries WHERE session_id = :sid"),
            {"sid": session_id},
        )
        if rows:
            # Chunk inserts so huge 50,000+ row sessions stay bounded on SQLite parameter limits.
            insert_sql = sa_text(
                "INSERT INTO session_transcript_entries "
                "(session_id, entry_seq, message_id, run_id, visible, payload_json) "
                "VALUES (:sid, :seq, :mid, :rid, 1, :payload)"
            )
            for i in range(0, len(rows), 500):
                await conn.execute(insert_sql, rows[i : i + 500])
        await conn.execute(
            sa_text(
                "INSERT INTO session_transcript_meta "
                "(session_id, action_count, last_action_id, last_action_ns, pending_sig, visible_count, total_entries, version_token, structure_epoch) "
                "VALUES (:sid, :cnt, :aid, :ans, :psig, :vis, :tot, :ver, :epoch) "
                "ON CONFLICT(session_id) DO UPDATE SET "
                "action_count = excluded.action_count, "
                "last_action_id = excluded.last_action_id, "
                "last_action_ns = excluded.last_action_ns, "
                "pending_sig = excluded.pending_sig, "
                "visible_count = excluded.visible_count, "
                "total_entries = excluded.total_entries, "
                "version_token = excluded.version_token, "
                "structure_epoch = excluded.structure_epoch"
            ),
            {
                "sid": session_id,
                "cnt": action_count,
                "aid": last_action_id,
                "ans": last_action_ns,
                "psig": pending_sig,
                "vis": total,
                "tot": total,
                "ver": version_token,
                "epoch": next_epoch,
            },
        )
    return next_epoch


async def append_projection_entries_atomically(
    sa_engine: Any,
    session_id: str,
    new_lines: list[dict[str, Any]],
    *,
    start_seq: int,
    action_count: int,
    last_action_id: str,
    last_action_ns: int,
    pending_sig: str,
    version_token: str,
    visible_count: int,
    expected_action_count: int,
    expected_last_action_id: str,
    expected_last_action_ns: int,
    expected_pending_sig: str,
) -> bool:
    """Append newly arrived lines incrementally with CAS on the previous watermark.

    Preserves ``structure_epoch`` so existing snapshot cursors remain valid
    across append-only tail growth. Returns False if another writer changed
    the metadata first (rolling back the transaction cleanly).
    """
    await ensure_projection_tables(sa_engine)
    rows = [
        {
            "sid": session_id,
            "seq": start_seq + i,
            "mid": str(line.get("id") or f"entry_{start_seq + i}"),
            "rid": str(line.get("run_id") or "") or None,
            "payload": json.dumps(line, ensure_ascii=False, default=str),
        }
        for i, line in enumerate(new_lines)
    ]
    new_total = start_seq + len(rows)
    new_visible = visible_count + len(rows)
    async with sa_engine.begin() as conn:
        res = await conn.execute(
            sa_text(
                "UPDATE session_transcript_meta SET "
                "action_count = :cnt, last_action_id = :aid, last_action_ns = :ans, "
                "pending_sig = :psig, visible_count = :vis, total_entries = :tot, "
                "version_token = :ver "
                "WHERE session_id = :sid "
                "AND action_count = :exp_cnt "
                "AND last_action_id = :exp_aid "
                "AND last_action_ns = :exp_ans "
                "AND pending_sig = :exp_psig"
            ),
            {
                "sid": session_id,
                "cnt": action_count,
                "aid": last_action_id,
                "ans": last_action_ns,
                "psig": pending_sig,
                "vis": new_visible,
                "tot": new_total,
                "ver": version_token,
                "exp_cnt": expected_action_count,
                "exp_aid": expected_last_action_id,
                "exp_ans": expected_last_action_ns,
                "exp_psig": expected_pending_sig,
            },
        )
        if (res.rowcount or 0) != 1:
            return False
        if rows:
            insert_sql = sa_text(
                "INSERT INTO session_transcript_entries "
                "(session_id, entry_seq, message_id, run_id, visible, payload_json) "
                "VALUES (:sid, :seq, :mid, :rid, 1, :payload)"
            )
            for i in range(0, len(rows), 500):
                await conn.execute(insert_sql, rows[i : i + 500])
    return True


async def query_projection_page(
    sa_engine: Any,
    session_id: str,
    *,
    limit: int | None,
    offset: int,
    before_seq: int | None,
    through_seq: int | None,
    shallow_tools: bool,
    total_visible: int,
    structure_epoch: int,
    requested_version: str | None,
) -> dict[str, Any]:
    """Indexed O(log N + K) page fetch directly from session_transcript_entries."""
    await ensure_projection_tables(sa_engine)
    snapshot_end = total_visible if through_seq is None else max(0, min(total_visible, int(through_seq)))
    proj_version = _epoch_token(structure_epoch)

    if before_seq is not None:
        upper_exclusive = max(0, min(snapshot_end, int(before_seq)))
        page_offset = 0
    else:
        upper_exclusive = snapshot_end
        page_offset = max(0, offset)

    if limit is not None and limit > 0:
        sql = sa_text(
            "SELECT entry_seq, payload_json FROM session_transcript_entries "
            "WHERE session_id = :sid AND visible = 1 AND entry_seq < :upper "
            "ORDER BY entry_seq DESC LIMIT :lim OFFSET :off"
        )
        params = {"sid": session_id, "upper": upper_exclusive, "lim": int(limit), "off": page_offset}
    else:
        sql = sa_text(
            "SELECT entry_seq, payload_json FROM session_transcript_entries "
            "WHERE session_id = :sid AND visible = 1 AND entry_seq < :upper "
            "ORDER BY entry_seq DESC"
        )
        params = {"sid": session_id, "upper": upper_exclusive}

    async with sa_engine.connect() as conn:
        rows = (await conn.execute(sql, params)).fetchall()

    # Reverse DESC query rows back to chronological order.
    rows = list(reversed(rows))
    lines = [json.loads(r[1]) for r in rows]
    if shallow_tools:
        lines = [_apply_shallow_truncation(line) for line in lines]

    first_seq = int(rows[0][0]) if rows else 0
    has_more = bool(rows) and first_seq > 0
    return {
        "lines": lines,
        "total": total_visible,
        "snapshot_total": snapshot_end,
        "next_before_seq": first_seq if has_more else None,
        "has_more": has_more,
        "projection_version": proj_version,
        "projection_stale": bool(requested_version and requested_version != proj_version),
    }


async def has_existing_message_ids(sa_engine: Any, session_id: str, message_ids: list[str]) -> bool:
    """Return True if any message_id already exists in the session projection."""
    unique_ids = [mid for mid in set(message_ids) if mid]
    if not unique_ids:
        return False
    await ensure_projection_tables(sa_engine)
    async with sa_engine.connect() as conn:
        for i in range(0, len(unique_ids), 200):
            chunk = unique_ids[i : i + 200]
            placeholders = ", ".join(f":m{j}" for j in range(len(chunk)))
            params: dict[str, Any] = {"sid": session_id}
            params.update({f"m{j}": mid for j, mid in enumerate(chunk)})
            row = (
                await conn.execute(
                    sa_text(
                        f"SELECT 1 FROM session_transcript_entries "
                        f"WHERE session_id = :sid AND message_id IN ({placeholders}) LIMIT 1"
                    ),
                    params,
                )
            ).fetchone()
            if row is not None:
                return True
    return False
