from __future__ import annotations

import json
import logging
import re
from datetime import UTC, datetime
from typing import Any

from fastapi import HTTPException
from nexau.archs.session import AgentRunActionKey, AgentRunActionService
from nexau.archs.session.agent_run_action_service import _fold_message_actions
from nexau.archs.session.models import AgentRunActionModel, SessionModel
from nexau.archs.session.orm import AndFilter, ComparisonFilter, OrFilter
from nexau.core.messages import Message, Role, TextBlock, ToolResultBlock, ToolUseBlock

from app.dependencies import resolve_engine as _get_engine
from app.paths import validate_safe_id
from app.services.session_transcript_store import (
    append_projection_entries_atomically,
    get_action_fingerprint,
    get_projection_meta,
    has_existing_message_ids,
    query_projection_page,
    replace_projection_atomically,
)

logger = logging.getLogger(__name__)


def clean_user_steering_envelope(text: str) -> str:
    """Strip internal mid-flight steering protocol envelope from user prompt text."""
    if not text or not isinstance(text, str):
        return text or ""
    if "<USER_STEERING>" in text or "[USER MID-FLIGHT INSTRUCTION]:" in text or "</USER_STEERING>" in text:
        steering_pat = (
            r"<USER_STEERING>\s*(?:\[USER MID-FLIGHT INSTRUCTION\]:)?\s*([\s\S]*?)"
            r"(?:\s*Adapt your current plan and respond to this instruction immediately\.?)?\s*</USER_STEERING>"
        )
        m = re.search(steering_pat, text, re.IGNORECASE)
        if m and m.group(1).strip():
            return m.group(1).strip()
        cleaned = re.sub(r"</?USER_STEERING>", "", text, flags=re.IGNORECASE)
        cleaned = re.sub(r"\[USER MID-FLIGHT INSTRUCTION\]:\s*", "", cleaned, flags=re.IGNORECASE)
        return re.sub(r"Adapt your current plan and respond to this instruction immediately\.?", "", cleaned, flags=re.IGNORECASE).strip()
    return text


def clean_protocol_sentinels(text: str) -> str:
    """strip protocol sentinels, prompt tags, and section wrappers."""
    if not text or not isinstance(text, str):
        return text or ""
    tag_pat = (
        r"</?(?:user[\s_]+message|assistant[\s_]+message|attachments|file|task_result|user_rules|user_information|"
        r"identity|system_prompt|session_mode|file_storage_and_discipline|tool_execution_discipline|"
        r"ui_presentation_format|runtime_context|skills|Skill[A-Za-z0-9_-]+|scratchpad|thought|thinking|"
        r"tool_use|tool_result|tool_name|tool_output|use_parallel_tool_calls|parallel_tool|summary_data_json|empty)>\s*"
    )
    cleaned = re.sub(tag_pat, "", text, flags=re.IGNORECASE)
    cleaned = re.sub(r"\[(?:sub_agent_id|SYSTEM NOTICE):[^\]]*\]\s*", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"^(?:#+\s*)?(?:User|Assistant)\s+Message\s*:\s*$", "", cleaned, flags=re.IGNORECASE | re.MULTILINE)
    cleaned = re.sub(r"\[empty\]\s*", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"(?:^|\n)\s*\[(?:DONE|END|done|end)\]\s*(?=\n|$)", "", cleaned, flags=re.IGNORECASE)
    return re.sub(r"(\s*\[(?:DONE|END|done|end)\]\s*)+$", "", cleaned, flags=re.IGNORECASE).strip()


def generate_clean_session_title(raw_text: str, sid: str = "") -> str:
    """concise session title generator without tag or bracket leakage."""
    fallback = "New Conversation"
    if not raw_text or not isinstance(raw_text, str) or not raw_text.strip():
        return fallback
    t = clean_protocol_sentinels(clean_user_steering_envelope(raw_text.strip().strip("\"'` \t\n\r")))
    t = re.sub(r"\[VERIFIED\]\s*", "", t, flags=re.I).strip()
    att_m = re.search(r"\[Attached (?:file|files):\s*([^\]]+)\]", t, re.I)
    att_base = [p for p in re.split(r"[\\/]", att_m.group(1).strip()) if p][-1].strip("\"'` \t\n\r,:;-\\]") if att_m else ""
    t = re.sub(r"\[Attached (?:file|files)[^\]]*\]", "", t, flags=re.I).strip()
    filler = r"^(?:please\s+|can you\s+|could you\s+|kindly\s+|help me\s+(?:to\s+)?|i want to\s+|i need to\s+|tell me about\s+|what is\s+|how to\s+|inspect and analyze the attached audit documents:?)+"
    t = re.sub(r"[?!.:;\-\]\)]+$", "", re.sub(filler, "", t.split("\n")[0].strip(), flags=re.I).strip()).strip()
    t = t or att_base
    if not t:
        return fallback
    if re.match(r"^([a-zA-Z]:[\\/]|/)", t) or ("\\" in t and " " not in t):
        parts = [p for p in re.split(r"[\\/]", t) if p]
        t = parts[-1].strip("\"'` \t\n\r,:;-\\]") if parts else t
    if len(t) > 32:
        sp = t[:32].rfind(" ")
        t = (t[:sp] if sp > 12 else t[:32]).rstrip() + "..."
    return t[:1].upper() + t[1:]


def _parse_epoch_seconds(val: Any) -> float:
    if not val:
        return 0.0
    now = datetime.now(UTC).timestamp()
    try:
        if isinstance(val, (int, float)):
            p = float(val) / (1e9 if val > 1e16 else (1e6 if val > 1e13 else (1e3 if val > 1e10 else 1.0))) if val > 1e8 else 0.0
        elif isinstance(val, datetime):
            p = val.timestamp() if val.tzinfo else val.astimezone(UTC).timestamp()
        else:
            dt = datetime.fromisoformat(str(val).strip().replace(" ", "T"))
            p = dt.timestamp() if dt.tzinfo else dt.astimezone(UTC).timestamp()
        return now if p > (now + 60.0) else p
    except Exception:
        try:
            return _parse_epoch_seconds(float(val))
        except Exception:
            return 0.0


def get_tool_action_type(t_name: str) -> str:
    t = t_name.lower()
    for cat, keys in (("read", ("view", "read", "list", "fetch", "cat")), ("edit", ("write", "replace", "edit", "patch")), ("search", ("search", "find", "grep", "glob")), ("command", ("shell", "command", "bash", "terminal", "run"))):
        if any(k in t for k in keys):
            return cat
    return "action"


def messages_to_transcript_lines(
    messages: list[Message],
    pending_map: dict | None = None,
    shallow_tools: bool = False,
    session_id: str | None = None,
) -> list[dict]:
    # 1. Index all tool results by tool_use_id
    tool_results: dict[str, str] = {}
    tool_errors: dict[str, bool] = {}
    tool_unknown_outcomes: set[str] = set()
    tool_compacted: dict[str, bool] = {}
    for m in messages:
        for b in m.content:
            if isinstance(b, ToolResultBlock):
                content_str = b.content if isinstance(b.content, str) else str(b.content)
                is_comp = (content_str == "Tool call result has been compacted")
                if is_comp and getattr(b, "raw_output", None):
                    raw = b.raw_output
                    if isinstance(raw, dict) and "result" in raw and isinstance(raw["result"], str):
                        content_str = raw["result"]
                    elif isinstance(raw, str):
                        content_str = raw
                    elif isinstance(raw, (dict, list)):
                        import json
                        content_str = json.dumps(raw, indent=2, ensure_ascii=False)
                if shallow_tools and len(content_str) > 3000:
                    head = content_str[:1200]
                    tail = content_str[-1500:]
                    omitted = len(content_str) - (len(head) + len(tail))
                    content_str = f"{head}\n\n... [{omitted:,} characters elided; Truncated for rapid UI loading] ...\n\n{tail}"
                tool_results[str(b.tool_use_id)] = content_str
                tool_errors[str(b.tool_use_id)] = bool(getattr(b, "is_error", False))
                if getattr(b, "outcome_unknown", False):
                    tool_unknown_outcomes.add(str(b.tool_use_id))
                tool_compacted[str(b.tool_use_id)] = is_comp

    lines = []
    for msg_idx, msg in enumerate(messages):
        role_str = msg.role.value if hasattr(msg.role, "value") else str(msg.role).lower()
        if role_str in ("system", "tool"):
            continue

        text_parts, thoughts, tools, steps = [], [], [], []
        step_idx = 0

        for b in msg.content:
            if isinstance(b, TextBlock):
                c_text = clean_protocol_sentinels(clean_user_steering_envelope(b.text) if role_str == "user" else b.text)
                text_parts.append(c_text)
                steps.append({"id": f"step_{msg_idx}_{step_idx}", "step_index": step_idx, "type": "text", "content": c_text, "status": "completed"})
                step_idx += 1
            elif hasattr(b, "thinking") and b.thinking:
                th = re.sub(r"</?(?:thought|thinking)>", "", str(b.thinking), flags=re.I).strip()
                thoughts.append(th)
                steps.append({"id": f"step_{msg_idx}_{step_idx}", "step_index": step_idx, "type": "thinking", "content": th, "status": "completed"})
                step_idx += 1
            elif getattr(b, "type", "") in ("thinking", "reasoning"):
                t_text = getattr(b, "text", "") or getattr(b, "thinking", "")
                if t_text:
                    th = re.sub(r"</?(?:thought|thinking)>", "", str(t_text), flags=re.I).strip()
                    thoughts.append(th)
                    steps.append({"id": f"step_{msg_idx}_{step_idx}", "step_index": step_idx, "type": "thinking", "content": th, "status": "completed"})
                    step_idx += 1
            elif isinstance(b, ToolUseBlock):
                tc_id, tc_name = str(b.id), str(b.name)
                t_args = b.input if isinstance(b.input, dict) else {}
                tool_action = get_tool_action_type(tc_name)

                output_val = tool_results.get(tc_id, "")
                is_pending = bool(pending_map and tc_id in pending_map and not pending_map[tc_id].get("decision"))
                decision_val = pending_map.get(tc_id, {}).get("decision") if pending_map else None
                # Preserve audit trail of denied tool calls on reload even after pending_tool_calls is cleared
                is_denied = (decision_val == "deny") or ("Permission denied" in str(output_val))
                if is_denied:
                    decision_val = "deny"
                is_failed = tool_errors.get(tc_id, False)
                # An unapproved call has no result because permission is still
                # pending, not because execution stopped mid-flight.
                is_unknown = tc_id in tool_unknown_outcomes and not is_pending and not is_denied
                if tc_id in tool_unknown_outcomes and (is_pending or is_denied):
                    output_val = ""
                tool_status = (
                    "pending_approval" if is_pending else
                    "denied" if is_denied else
                    "unknown" if is_unknown else
                    "failed" if is_failed else
                    "completed"
                )
                # Schema normalization boundary - extract canonical tool properties
                summary_raw = (
                    t_args.get("toolSummary")
                    or t_args.get("tool_summary")
                    or t_args.get("summary")
                    or t_args.get("description")
                    or (pending_map.get(tc_id, {}).get("prompt") if pending_map else None)
                )
                summary_str = (
                    "Outcome unknown. Verify current state before retrying."
                    if is_unknown else str(summary_raw) if summary_raw else None
                )
                action_str = t_args.get("toolAction") or t_args.get("tool_action")
                cmd_raw = (
                    t_args.get("CommandLine")
                    or t_args.get("command")
                    or t_args.get("cmd")
                    or t_args.get("code")
                    or t_args.get("source_code")
                )
                path_raw = (
                    t_args.get("TargetFile")
                    or t_args.get("AbsolutePath")
                    or t_args.get("file_path")
                    or t_args.get("path")
                    or t_args.get("Path")
                    or t_args.get("target_file")
                    or t_args.get("filepath")
                    or t_args.get("DirectoryPath")
                    or t_args.get("dir_path")
                )

                tool_dict = {
                    "id": tc_id, "name": tc_name, "args": t_args, "output": output_val,
                    "status": tool_status, "decision": decision_val,
                    "toolSummary": summary_str,
                    "toolAction": action_str, "action_type": tool_action,
                    "is_compacted": tool_compacted.get(tc_id, False),
                }
                if cmd_raw:
                    tool_dict["command"] = str(cmd_raw)
                if path_raw:
                    tool_dict["path"] = str(path_raw)

                tools.append(tool_dict)
                steps.append({
                    "id": f"step_{msg_idx}_{step_idx}", "step_index": step_idx, "type": "tool",
                    "tool_call_id": tc_id, "name": tc_name, "args": t_args, "output": output_val,
                    "status": tool_status, "decision": decision_val, "action_type": tool_action,
                    "toolSummary": summary_str, "toolAction": action_str,
                    "is_compacted": tool_compacted.get(tc_id, False),
                    **({"command": str(cmd_raw)} if cmd_raw else {}),
                    **({"path": str(path_raw)} if path_raw else {}),
                })
                step_idx += 1

        combined_text = "\n\n".join(text_parts).strip()
        if not combined_text and not tools and not thoughts:
            continue

        meta = getattr(msg, "metadata", None) or {}
        ts = getattr(msg, "created_at", None) or (meta.get("created_at") if isinstance(meta, dict) else None)
        ts_str = ts.isoformat() if isinstance(ts, datetime) else (str(ts) if ts else "")

        msg_id = str(getattr(msg, "id", None) or f"msg_{session_id or 'sid'}_{msg_idx}")
        meta = getattr(msg, "metadata", None) or {}
        turn_id = meta.get("turn_id") if isinstance(meta, dict) else None
        if not turn_id:
            turn_id = f"turn_{session_id or 'sid'}_{msg_idx}"

        line_item = {
            "id": msg_id,
            "session_id": session_id or "",
            "turn_id": str(turn_id),
            "role": role_str, "content": combined_text, "thoughts": thoughts,
            "tools": tools, "steps": steps, "created_at": ts_str, "timestamp": ts_str,
        }
        if isinstance(meta, dict):
            if meta.get("status"):
                line_item["status"] = meta["status"]
            if meta.get("error") or meta.get("reason"):
                line_item["error"] = meta.get("error") or meta.get("reason")
            if meta.get("thinking_duration_seconds") is not None:
                line_item["thinking_duration_seconds"] = meta["thinking_duration_seconds"]
            if meta.get("total_duration_seconds") is not None:
                line_item["total_duration_seconds"] = meta["total_duration_seconds"]
        lines.append(line_item)
    return lines


def _pending_signature(pending_map: dict[str, Any]) -> str:
    if not pending_map:
        return ""
    try:
        return json.dumps(pending_map, sort_keys=True, default=str)
    except Exception:
        return str(len(pending_map))


def _slice_transcript_lines(
    lines: list[dict[str, Any]],
    *,
    limit: int | None,
    offset: int,
    before_seq: int | None,
    through_seq: int | None,
    proj_version: str,
    requested_version: str | None,
) -> dict[str, Any]:
    total_lines = len(lines)
    snapshot_end = total_lines
    if through_seq is not None:
        snapshot_end = max(0, min(total_lines, int(through_seq)))

    if before_seq is not None:
        end_idx = max(0, min(snapshot_end, int(before_seq)))
        start_idx = max(0, end_idx - limit) if (limit is not None and limit > 0) else 0
        page_lines = lines[start_idx:end_idx]
    elif limit is not None and limit > 0:
        end_idx = max(0, snapshot_end - max(0, offset))
        start_idx = max(0, end_idx - limit)
        page_lines = lines[start_idx:end_idx]
    else:
        start_idx = 0
        page_lines = lines[:snapshot_end]

    return {
        "lines": page_lines,
        "total": total_lines,
        "snapshot_total": snapshot_end,
        "next_before_seq": start_idx if start_idx > 0 else None,
        "has_more": start_idx > 0,
        "projection_version": proj_version,
        "projection_stale": bool(requested_version and requested_version != proj_version),
    }


async def _hydrate_run_metadata(
    actions: list[AgentRunActionModel],
    messages: list[Message],
    user_id: str,
    session_id: str,
) -> bool:
    """Hydrate run durations/status onto messages; return True if any run is live."""
    has_active_run = False
    if not actions:
        return False

    run_meta: dict[str, dict[str, Any]] = {}
    msg_to_run: dict[str, str] = {}
    msg_to_created_at: dict[str, Any] = {}

    for a in actions:
        rid = getattr(a, "run_id", None)
        if not rid:
            continue
        if rid not in run_meta:
            run_meta[rid] = {
                "start_ns": None,
                "end_ns": None,
                "status": None,
                "reason": None,
                "first_asst_ns": None,
                "timestamps": [],
            }
        rm = run_meta[rid]
        ans = getattr(a, "created_at_ns", 0) or 0
        if ans > 0:
            rm["timestamps"].append(ans)

        atype = str(getattr(getattr(a, "action_type", ""), "value", getattr(a, "action_type", "")))
        extra = getattr(a, "extra", None) or {}
        if isinstance(extra, str):
            try:
                extra = json.loads(extra)
            except Exception:
                extra = {}

        if atype == "run_start":
            rm["start_ns"] = ans
        elif atype == "run_end":
            rm["end_ns"] = extra.get("finished_at_ns") or ans
            rm["status"] = extra.get("status") or "ok"
            rm["reason"] = extra.get("reason")
        elif atype in ("append", "replace"):
            app_msgs = getattr(a, "append_messages", None) or getattr(a, "replace_messages", None) or []
            for m in app_msgs:
                mid = str(getattr(m, "id", "") or "")
                if mid and (atype != "replace" or mid not in msg_to_run):
                    msg_to_run[mid] = rid
                    m_ts = getattr(m, "created_at", None) or getattr(a, "created_at", None)
                    if m_ts:
                        msg_to_created_at[mid] = m_ts
                m_role = getattr(m, "role", None)
                if (m_role in ("assistant", Role.ASSISTANT)) and rm["first_asst_ns"] is None and ans > 0:
                    rm["first_asst_ns"] = ans

    try:
        from app.routers.chat import get_sse_server

        runtime = get_sse_server()
        for rid, rm in run_meta.items():
            if rm["start_ns"] and not rm["end_ns"]:
                rm["active"] = await runtime.is_stream_run_active(
                    run_id=rid, user_id=user_id, session_id=session_id,
                )
                if rm["active"]:
                    has_active_run = True
    except Exception as runtime_err:
        logger.debug("Could not query active runtime for session %s: %s", session_id, runtime_err)

    for m in messages:
        mid = str(getattr(m, "id", "") or "")
        rid = msg_to_run.get(mid)
        if not isinstance(getattr(m, "metadata", None), dict):
            m.metadata = {}
        if mid in msg_to_created_at and not getattr(m, "created_at", None):
            m.created_at = msg_to_created_at[mid]

        if rid and rid in run_meta:
            rm = run_meta[rid]
            start = rm["start_ns"] or (rm["timestamps"][0] if rm["timestamps"] else None)
            end = rm["end_ns"] or (rm["timestamps"][-1] if rm["timestamps"] else None)
            if start and end and end >= start:
                m.metadata["total_duration_seconds"] = round((end - start) / 1e9, 2)
            first_asst = rm["first_asst_ns"]
            if start and first_asst and first_asst >= start and not rm.get("first_asst_hydrated"):
                m.metadata["thinking_duration_seconds"] = round((first_asst - start) / 1e9, 2)
                rm["first_asst_hydrated"] = True
            if rm.get("status"):
                raw_st = str(rm["status"]).lower()
                norm_st = "aborted" if raw_st in ("cancelled", "abort", "aborted") else ("error" if raw_st in ("error", "failed") else "completed")
                m.metadata["status"] = norm_st
            elif rm.get("start_ns") and not rm.get("end_ns"):
                if rm.get("active"):
                    m.metadata["status"] = "running"
                else:
                    m.metadata["status"] = "interrupted"
                    m.metadata["error"] = "The runtime stopped before this run finished. Review completed tool actions before continuing."
            else:
                m.metadata["status"] = "completed"
            if rm.get("reason"):
                m.metadata["reason"] = rm["reason"]
            m.metadata["run_id"] = rid
            m.metadata["turn_id"] = f"turn_{rid}"
    return has_active_run


async def _try_incremental_projection_append(
    eng: Any,
    sa_engine: Any,
    session_id: str,
    user_id: str,
    pending_map: dict[str, Any],
    pending_sig: str,
    meta: dict[str, Any],
    *,
    fp_cnt: int,
    fp_last_id: str,
    fp_last_ns: int,
    fp_token: str,
) -> bool:
    """Fast O(new_actions) projection update for append-only / compaction deltas.

    Returns True when the SQLite projection was updated atomically in place;
    returns False when a full atomic rebuild is required (UNDO, user clear,
    cross-batch tool results, duplicate message IDs, or active/open runs).
    """
    delta_count = fp_cnt - meta["action_count"]
    if delta_count <= 0 or meta["action_count"] <= 0:
        return False

    try:
        # Strictly after (last_action_ns, last_action_id) using ORM comparison filters.
        tail_filter = AndFilter(
            filters=[
                ComparisonFilter.eq("session_id", session_id),
                OrFilter(
                    filters=[
                        ComparisonFilter.gt("created_at_ns", meta["last_action_ns"]),
                        AndFilter(
                            filters=[
                                ComparisonFilter.eq("created_at_ns", meta["last_action_ns"]),
                                ComparisonFilter.gt("action_id", meta["last_action_id"]),
                            ]
                        ),
                    ]
                ),
            ]
        )
        new_actions = sorted(
            await eng.find_many(AgentRunActionModel, filters=tail_filter),
            key=lambda a: (int(getattr(a, "created_at_ns", 0) or 0), str(getattr(a, "action_id", "") or "")),
        )
    except Exception as delta_err:
        logger.debug("Incremental delta query failed for %s: %s", session_id, delta_err)
        return False

    if len(new_actions) != delta_count:
        return False

    # Require self-contained completed runs (or standalone compaction REPLACEs).
    started_runs: set[str] = set()
    ended_runs: set[str] = set()
    for a in new_actions:
        atype = str(getattr(getattr(a, "action_type", ""), "value", getattr(a, "action_type", "")))
        rid = str(getattr(a, "run_id", "") or "")
        if atype == "undo":
            return False
        if atype == "replace":
            extra = a.extra if isinstance(a.extra, dict) else {}
            if not str(extra.get("reason") or "").startswith("compact_"):
                return False
        elif atype == "run_start" and rid:
            started_runs.add(rid)
        elif atype == "run_end" and rid:
            ended_runs.add(rid)
        elif atype == "append" and rid and rid not in started_runs:
            # Appending to a run started in an earlier batch -> rebuild to preserve duration/status.
            return False

    if started_runs != ended_runs:
        return False

    new_messages = _fold_message_actions(new_actions, ignore_compaction_replaces=True)
    if new_messages:
        # Cross-batch tool result would mutate an earlier assistant message's tool row.
        use_ids = {str(b.id) for m in new_messages for b in m.content if isinstance(b, ToolUseBlock)}
        for m in new_messages:
            for b in m.content:
                if isinstance(b, ToolResultBlock) and str(b.tool_use_id) not in use_ids:
                    return False

        await _hydrate_run_metadata(new_actions, new_messages, user_id, session_id)
        new_lines = messages_to_transcript_lines(
            new_messages, pending_map=pending_map, shallow_tools=False, session_id=session_id
        )
        new_mids = [str(line.get("id") or "") for line in new_lines]
        if await has_existing_message_ids(sa_engine, session_id, new_mids):
            return False
    else:
        new_lines = []

    appended = await append_projection_entries_atomically(
        sa_engine,
        session_id,
        new_lines,
        start_seq=meta["total_entries"],
        action_count=fp_cnt,
        last_action_id=fp_last_id,
        last_action_ns=fp_last_ns,
        pending_sig=pending_sig,
        version_token=fp_token,
        visible_count=meta["visible_count"],
        expected_action_count=meta["action_count"],
        expected_last_action_id=meta["last_action_id"],
        expected_last_action_ns=meta["last_action_ns"],
        expected_pending_sig=meta["pending_sig"],
    )
    return appended


async def load_session_transcript(
    engine: Any,
    session_id: str,
    limit: int | None = None,
    offset: int = 0,
    shallow_tools: bool = False,
    before_seq: int | None = None,
    through_seq: int | None = None,
    projection_version: str | None = None,
) -> dict[str, Any]:
    try:
        validate_safe_id(session_id, "session_id")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    eng = _get_engine(engine)
    if not eng:
        return {
            "lines": [], "total": 0, "snapshot_total": 0,
            "next_before_seq": None, "has_more": False,
            "projection_version": None, "projection_stale": False,
        }
    try:
        session_obj = await eng.find_first(SessionModel, filters=ComparisonFilter.eq("session_id", session_id))
        pending_map = (getattr(session_obj, "pending_tool_calls", None) or {}) if session_obj else {}
        user_id = session_obj.user_id if (session_obj and session_obj.user_id) else "default_user"

        pending_sig = _pending_signature(pending_map)
        sa_engine = getattr(eng, "_engine", None)
        fp_tuple = await get_action_fingerprint(sa_engine, session_id) if sa_engine is not None else None
        if sa_engine is not None and fp_tuple is not None:
            fp_cnt, fp_last_id, fp_last_ns, fp_token = fp_tuple
            meta = await get_projection_meta(sa_engine, session_id)
            if (
                meta is not None
                and meta["version_token"] == fp_token
                and meta["pending_sig"] == pending_sig
            ):
                return await query_projection_page(
                    sa_engine,
                    session_id,
                    limit=limit,
                    offset=offset,
                    before_seq=before_seq,
                    through_seq=through_seq,
                    shallow_tools=shallow_tools,
                    total_visible=meta["visible_count"],
                    structure_epoch=meta["structure_epoch"],
                    requested_version=projection_version,
                )
            if (
                meta is not None
                and meta["pending_sig"] == pending_sig
                and fp_cnt > meta["action_count"]
            ):
                appended = await _try_incremental_projection_append(
                    eng,
                    sa_engine,
                    session_id,
                    user_id,
                    pending_map,
                    pending_sig,
                    meta,
                    fp_cnt=fp_cnt,
                    fp_last_id=fp_last_id,
                    fp_last_ns=fp_last_ns,
                    fp_token=fp_token,
                )
                if appended:
                    refreshed_meta = await get_projection_meta(sa_engine, session_id)
                    if refreshed_meta is not None:
                        return await query_projection_page(
                            sa_engine,
                            session_id,
                            limit=limit,
                            offset=offset,
                            before_seq=before_seq,
                            through_seq=through_seq,
                            shallow_tools=shallow_tools,
                            total_visible=refreshed_meta["visible_count"],
                            structure_epoch=refreshed_meta["structure_epoch"],
                            requested_version=projection_version,
                        )
                else:
                    # Another concurrent writer may have won the CAS race; serve its state if current.
                    winner_meta = await get_projection_meta(sa_engine, session_id)
                    if (
                        winner_meta is not None
                        and winner_meta["version_token"] == fp_token
                        and winner_meta["pending_sig"] == pending_sig
                    ):
                        return await query_projection_page(
                            sa_engine,
                            session_id,
                            limit=limit,
                            offset=offset,
                            before_seq=before_seq,
                            through_seq=through_seq,
                            shallow_tools=shallow_tools,
                            total_visible=winner_meta["visible_count"],
                            structure_epoch=winner_meta["structure_epoch"],
                            requested_version=projection_version,
                        )
        else:
            fp_cnt, fp_last_id, fp_last_ns, fp_token = 0, "", 0, ""

        agent_run_service = AgentRunActionService(engine=eng)
        key = AgentRunActionKey(user_id=user_id, session_id=session_id, agent_id="")

        # Hydrate nanosecond durations, run outcome status, and timestamps from native ledger
        try:
            raw_actions = await eng.find_many(
                AgentRunActionModel,
                filters=ComparisonFilter.eq("session_id", session_id),
            )
            actions = sorted(
                raw_actions,
                key=lambda action: (
                    int(getattr(action, "created_at_ns", 0) or 0),
                    str(getattr(action, "action_id", "") or ""),
                ),
            )
        except Exception as act_err:
            logger.debug(f"Could not load raw actions for session {session_id}: {act_err}")
            actions = []

        # The UI transcript is a display projection over durable APPEND rows.
        # Model input continues to use load_messages(), which follows the most
        # recent compaction REPLACE anchor.
        messages = (
            await agent_run_service.load_display_messages(key=key, actions=actions)
            if actions
            else await agent_run_service.load_messages(key=key)
        )

        has_active_run = await _hydrate_run_metadata(actions, messages, user_id, session_id)

        # Persist full (non-shallow) lines so shallow truncation is applied strictly
        # at read time to the returned page without discarding underlying tool evidence.
        full_lines = messages_to_transcript_lines(messages, pending_map=pending_map, shallow_tools=False, session_id=session_id)
        if not fp_token:
            fp_cnt = len(actions)
            fp_last_id = str(getattr(actions[-1], "action_id", "") or "") if actions else ""
            fp_last_ns = int(getattr(actions[-1], "created_at_ns", 0) or 0) if actions else 0
            fp_token = f"{fp_cnt}:{fp_last_id}:{fp_last_ns}"

        if sa_engine is not None and not has_active_run:
            try:
                new_epoch = await replace_projection_atomically(
                    sa_engine,
                    session_id,
                    full_lines,
                    action_count=fp_cnt,
                    last_action_id=fp_last_id,
                    last_action_ns=fp_last_ns,
                    pending_sig=pending_sig,
                    version_token=fp_token,
                )
                latest_meta = await get_projection_meta(sa_engine, session_id)
                return await query_projection_page(
                    sa_engine,
                    session_id,
                    limit=limit,
                    offset=offset,
                    before_seq=before_seq,
                    through_seq=through_seq,
                    shallow_tools=shallow_tools,
                    total_visible=latest_meta["visible_count"] if latest_meta else len(full_lines),
                    structure_epoch=latest_meta["structure_epoch"] if latest_meta else new_epoch,
                    requested_version=projection_version,
                )
            except Exception as proj_err:
                logger.warning("Transcript projection write failed for %s; falling back: %s", session_id, proj_err)

        lines = (
            messages_to_transcript_lines(messages, pending_map=pending_map, shallow_tools=True, session_id=session_id)
            if shallow_tools
            else full_lines
        )
        return _slice_transcript_lines(
            lines,
            limit=limit, offset=offset, before_seq=before_seq,
            through_seq=through_seq, proj_version=fp_token,
            requested_version=projection_version,
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.warning(f"Error loading transcript: {e}")
        return {
            "lines": [], "total": 0, "snapshot_total": 0,
            "next_before_seq": None, "has_more": False,
            "projection_version": None, "projection_stale": False,
        }


async def load_session_history(
    engine: Any,
    user_id: str,
    session_id: str,
) -> dict[str, Any]:
    try:
        validate_safe_id(session_id, "session_id")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    eng = _get_engine(engine)
    agent_run_service = AgentRunActionService(engine=eng)
    key = AgentRunActionKey(user_id=user_id, session_id=session_id, agent_id="")
    messages = await agent_run_service.load_messages(key=key)
    return {"messages": messages}
