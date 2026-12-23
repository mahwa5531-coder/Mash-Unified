# Copyright (c) Nex-AGI. All rights reserved.
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
# http://www.apache.org/licenses/LICENSE-2.0
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Service for managing agent run actions (APPEND/UNDO/REPLACE)."""

from __future__ import annotations

import logging
from typing import NamedTuple

from sqlalchemy.exc import IntegrityError

from nexau.core.messages import (
    ImageBlock,
    Message,
    Role,
    TextBlock,
    ToolUseBlock,
    ensure_tool_use_results,
)

from .models import AgentRunActionModel
from .models.agent_run_action_model import ReplaceVariantBase, RunActionType, RunStatus
from .orm import AndFilter, ComparisonFilter, DatabaseEngine

logger = logging.getLogger(__name__)


# ============================================================================
# Defensive helpers - guard the persistence + read boundaries against
# stream-interrupted / partial-iteration artifacts that violate provider
# message contracts (DeepSeek "assistant must have thinking", Anthropic
# "tool_use must be paired with tool_result").
# ============================================================================


def _is_reasoning_only_assistant(msg: Message) -> bool:
    """True if ``msg`` is an assistant message with no semantic text or tool calls.

    Such messages come from LLM streams that produced reasoning chunks but
    were interrupted before any text/tool_use was emitted, or were cancelled
    leaving an empty content list. Feeding them back to cloud LLM providers
    causes fatal 400 errors (e.g. Gemini 'contents[1].parts must not be empty').
    """
    if msg.role != Role.ASSISTANT:
        return False
    content = msg.content or []
    if not content:
        return True
    has_substantive = any(
        isinstance(b, (ToolUseBlock, ImageBlock))
        or (isinstance(b, TextBlock) and bool(b.text and b.text.strip()))
        for b in content
    )
    return not has_substantive


def _fold_message_actions(
    actions: list[AgentRunActionModel],
    *,
    ignore_compaction_replaces: bool = False,
) -> list[Message]:
    """Fold an already ordered, already undo-filtered action list into messages."""
    messages: list[Message] = []
    message_by_id: dict[str, int] = {}

    def append_messages(items: list[Message] | None) -> None:
        for message in items or []:
            if message.role == Role.SYSTEM:
                continue
            message_id = str(message.id)
            if message_id in message_by_id:
                messages[message_by_id[message_id]] = message
            else:
                message_by_id[message_id] = len(messages)
                messages.append(message)

    for action in actions:
        action_type = str(getattr(action.action_type, "value", action.action_type))
        if action_type == RunActionType.APPEND:
            append_messages(action.append_messages)
        elif action_type == RunActionType.REPLACE:
            extra = action.extra if isinstance(action.extra, dict) else {}
            reason = str(extra.get("reason") or "")
            if ignore_compaction_replaces and reason.startswith("compact_"):
                continue
            messages.clear()
            message_by_id.clear()
            append_messages(action.replace_messages)

    messages = [message for message in messages if not _is_reasoning_only_assistant(message)]
    return ensure_tool_use_results(messages)


def reduce_actions_stream(actions: list[AgentRunActionModel]) -> list[AgentRunActionModel]:
    """Apply RFC-0022 event-sourcing reduction to a list of actions.

    1. Truncates before the latest REPLACE anchor (compaction boundary).
    2. Resolves UNDO targets and excludes actions with created_at_ns >= cutoff_ns.
    3. Excludes UNDO marker records from the returned stream.
    4. Returns active actions in chronological order.
    """
    if not actions:
        return []

    sorted_actions = sorted(actions, key=lambda a: getattr(a, "created_at_ns", 0) or 0)

    replace_idx = -1
    for idx, action in enumerate(sorted_actions):
        act_type = getattr(action, "action_type", "")
        act_type_str = act_type.value if hasattr(act_type, "value") else str(act_type)
        if act_type_str == "replace":
            replace_idx = idx

    actions_slice = sorted_actions[replace_idx:] if replace_idx >= 0 else sorted_actions

    first_ns_by_run: dict[str, int] = {}
    for a in actions_slice:
        rid = getattr(a, "run_id", "")
        ns = getattr(a, "created_at_ns", 0) or 0
        if rid and ns and (rid not in first_ns_by_run or ns < first_ns_by_run[rid]):
            first_ns_by_run[rid] = ns

    cutoff_ns: int | None = None
    actions_to_process: list[AgentRunActionModel] = []
    for a in reversed(actions_slice):
        act_type = getattr(a, "action_type", "")
        act_type_str = act_type.value if hasattr(act_type, "value") else str(act_type)
        ns = getattr(a, "created_at_ns", 0) or 0

        if cutoff_ns is not None and ns >= cutoff_ns:
            continue

        if act_type_str == "undo":
            target_rid = getattr(a, "undo_before_run_id", None)
            if target_rid and target_rid in first_ns_by_run:
                target_ns = first_ns_by_run[target_rid]
                cutoff_ns = target_ns if cutoff_ns is None else min(cutoff_ns, target_ns)
            continue

        actions_to_process.append(a)

    actions_to_process.reverse()
    return actions_to_process


class AgentRunActionKey(NamedTuple):
    """Key for identifying agent run actions."""

    user_id: str
    session_id: str
    agent_id: str


class AgentRunActionService:
    """Service for managing agent run action history.

    This service provides methods to:
    - Persist APPEND actions (normal run with messages)
    - Persist UNDO actions (revert to before a specific run)
    - Persist REPLACE actions (full state replacement for compaction)
    - Load and rebuild message history from action records

    The service uses event sourcing pattern where all operations are append-only.
    """

    def __init__(self, *, engine: DatabaseEngine) -> None:
        """Initialize the service.

        Args:
            engine: Database engine for persistence
        """
        self._engine = engine
        self._last_created_at_ns: dict[AgentRunActionKey, int] = {}

    async def _run_exists(self, *, key: AgentRunActionKey, run_id: str) -> bool:
        action_filter = AndFilter(
            filters=[
                ComparisonFilter.eq("user_id", key.user_id),
                ComparisonFilter.eq("session_id", key.session_id),
                ComparisonFilter.eq("agent_id", key.agent_id),
                ComparisonFilter.eq("run_id", run_id),
            ]
        )
        return await self._engine.find_first(AgentRunActionModel, filters=action_filter) is not None

    async def _first_action_ns_of_run(self, *, key: AgentRunActionKey, run_id: str) -> int | None:
        """Earliest ``created_at_ns`` of any action with the given ``run_id``.

        Used by UNDO resolution: ``UNDO before=X`` should remove every action
        whose timestamp is >= X's first action's timestamp. Returns None if
        the target run has no actions (silent no-op for the UNDO).
        """
        filters = [
            ComparisonFilter.eq("session_id", key.session_id),
            ComparisonFilter.eq("run_id", run_id),
        ]
        if key.user_id:
            filters.append(ComparisonFilter.eq("user_id", key.user_id))
        if key.agent_id:
            filters.append(ComparisonFilter.eq("agent_id", key.agent_id))
        action_filter = AndFilter(filters=filters)
        rows = await self._engine.find_many(
            AgentRunActionModel,
            filters=action_filter,
            order_by=("created_at_ns", "action_id"),
            limit=1,
        )
        if not rows:
            return None
        return int(rows[0].created_at_ns)

    async def persist_append(
        self,
        *,
        key: AgentRunActionKey,
        run_id: str,
        root_run_id: str,
        parent_run_id: str | None,
        agent_name: str,
        messages: list[Message],
        iter_index: int | None = None,
        idempotency_key: str | None = None,
    ) -> AgentRunActionModel | None:
        """Persist an APPEND action.

        Args:
            key: Agent run action key (user_id, session_id, agent_id)
            run_id: Current run ID
            root_run_id: Root run ID
            parent_run_id: Parent run ID (for sub-agents)
            agent_name: Agent name
            messages: List of messages produced in this run
            iter_index: Iter-stream writer's monotonic counter within the run.
                Phase 1 batch callers leave None; Phase 2 per-iter flush passes
                ``state.iteration``. Lands in ``AppendExtra.iter_index``.
            idempotency_key: UNIQUE-when-non-NULL dedup key for retry /
                Consumer Group redelivery. Convention: ``f"{run_id}:{iter_index}"``
                for iter-stream writers. Phase 1 batch callers leave None
                (column allows multi-NULL - see RFC-0022 §6.2).

        Returns:
            The created action record, or ``None`` when a row with the same
            ``idempotency_key`` already exists (idempotent collapse: caller-side
            retry / Consumer Group redelivery - same iter, same content,
            already durable). UNIQUE-violation handling matches ``persist_run_start`` /
            ``persist_run_end``: swallow, log info, never raise. Real DB errors
            are still propagated by the surrounding ``flush`` path's broad
            ``Exception`` catch (see ``HistoryList._persist_flush_async``).
        """
        # Filter out system messages
        messages = [m for m in messages if m.role != Role.SYSTEM]

        # Drop reasoning-only assistant messages (LLM stream interrupted before
        # text/tool_use was emitted). These have no semantic value - feeding
        # them back to the LLM produces nonsense follow-ups, and DeepSeek-style
        # providers reject "assistant message with no thinking" on resume too.
        # Real-data forensic scan found 27 such messages across two production
        # DBs; this filter prevents new ones at the write boundary.
        before = len(messages)
        messages = [m for m in messages if not _is_reasoning_only_assistant(m)]
        dropped = before - len(messages)
        if dropped:
            logger.warning(
                "persist_append dropped %d reasoning-only assistant message(s) (stream-interrupted artifacts) for key=%s run_id=%s",
                dropped,
                key,
                run_id,
            )

        if not messages:
            if before > 0:
                logger.info(
                    "persist_append: all %d message(s) were stream-interrupted artifacts; skipping append for key=%s run_id=%s",
                    before,
                    key,
                    run_id,
                )
                return None
            raise ValueError("Cannot persist APPEND action with no messages")

        logger.debug(
            "🔍 [HISTORY-DEBUG] persist_append key=%s run_id=%s: %d messages, roles=%s",
            key,
            run_id,
            len(messages),
            [m.role.value for m in messages],
        )
        for i, msg in enumerate(messages):
            block_types = [type(b).__name__ for b in msg.content]
            logger.debug(
                "🔍 [HISTORY-DEBUG]   persist msg[%d] role=%s blocks=%s text=%.80s",
                i,
                msg.role.value,
                block_types,
                msg.get_text_content()[:80] if msg.get_text_content() else "<empty>",
            )


        record = AgentRunActionModel.create_append(
            user_id=key.user_id,
            session_id=key.session_id,
            agent_id=key.agent_id,
            run_id=run_id,
            root_run_id=root_run_id,
            parent_run_id=parent_run_id,
            agent_name=agent_name,
            messages=messages,
            iter_index=iter_index,
            idempotency_key=idempotency_key,
        )
        try:
            res = await self._engine.create(record)
            # Dual-write to physical transcript.jsonl for agent self-inspection
            try:
                import json as _json

                from nexau.archs.platform.path_helpers import get_session_brain_dir
                brain_dir = get_session_brain_dir(key.session_id, None)
                logs_dir = brain_dir / ".system_generated" / "logs"
                logs_dir.mkdir(parents=True, exist_ok=True)

                t_file = logs_dir / "transcript.jsonl"
                t_full_file = logs_dir / "transcript_full.jsonl"

                if record.append_messages:
                    with open(t_full_file, "a", encoding="utf-8") as f_full, open(t_file, "a", encoding="utf-8") as f_compact:
                        for msg in record.append_messages:
                            if isinstance(msg, dict):
                                role_val = msg.get("role")
                                content_val = msg.get("content")
                                tc_val = msg.get("tool_calls")
                            else:
                                role_attr = getattr(msg, "role", None)
                                role_val = role_attr.value if hasattr(role_attr, "value") else str(role_attr) if role_attr else None
                                cnt_attr = getattr(msg, "content", None)
                                if isinstance(cnt_attr, list):
                                    content_val = [b.model_dump() if hasattr(b, "model_dump") else str(b) for b in cnt_attr]
                                else:
                                    content_val = str(cnt_attr or "")
                                tc_val = getattr(msg, "tool_calls", None)

                            step_obj = {
                                "action_id": record.action_id,
                                "run_id": record.run_id,
                                "agent_name": record.agent_name,
                                "role": role_val,
                                "content": content_val,
                                "tool_calls": tc_val,
                                "created_at": record.created_at.isoformat() if record.created_at else None,
                            }
                            f_full.write(_json.dumps(step_obj) + "\n")

                            compact_step = dict(step_obj)
                            if isinstance(compact_step.get("content"), str) and len(compact_step["content"]) > 1500:
                                compact_step["content"] = compact_step["content"][:1500] + "... [TRUNCATED]"
                                compact_step["is_truncated"] = True
                            f_compact.write(_json.dumps(compact_step) + "\n")
            except Exception as ex:
                logger.debug("Dual-write transcript error: %s", ex)
            return res
        except IntegrityError:
            # Idempotent collapse: a row with the same idempotency_key already
            # exists (caller-side retry, Consumer Group redelivery, or the
            # rare case of two flushers racing on the same iter). The earlier
            # write owns the content; this one is a no-op. Only IntegrityError
            # (UNIQUE violation) is swallowed - other DB errors propagate.
            logger.info(
                "persist_append: idempotent collapse, key=%s run_id=%s idempotency_key=%s already persisted",
                key,
                run_id,
                idempotency_key,
            )
            return None

    async def persist_undo(
        self,
        *,
        key: AgentRunActionKey,
        run_id: str,
        root_run_id: str,
        undo_before_run_id: str,
        parent_run_id: str | None = None,
        agent_name: str = "",
    ) -> AgentRunActionModel:
        """Persist an UNDO action.

        Semantics: undo(before=X) removes runs in range [X, undo_run),
        does not affect runs added after the undo.

        Args:
            key: Agent run action key (user_id, session_id, agent_id)
            run_id: Current run ID (for the undo operation itself)
            root_run_id: Root run ID
            undo_before_run_id: Target run to undo to (exclusive)
            parent_run_id: Parent run ID (for sub-agents)
            agent_name: Agent name

        Returns:
            The created action record
        """
        record = AgentRunActionModel.create_undo(
            user_id=key.user_id,
            session_id=key.session_id,
            agent_id=key.agent_id,
            run_id=run_id,
            root_run_id=root_run_id,
            undo_before_run_id=undo_before_run_id,
            parent_run_id=parent_run_id,
            agent_name=agent_name,
        )
        return await self._engine.create(record)

    async def persist_replace(
        self,
        *,
        key: AgentRunActionKey,
        run_id: str,
        root_run_id: str,
        messages: list[Message],
        parent_run_id: str | None = None,
        agent_name: str = "",
        extra: ReplaceVariantBase | None = None,
    ) -> AgentRunActionModel:
        """Persist a REPLACE action.

        Used for context compaction - replaces all previous history with
        the provided compacted messages.

        Args:
            key: Agent run action key (user_id, session_id, agent_id)
            run_id: Current run ID
            root_run_id: Root run ID
            messages: Complete compacted message history
            parent_run_id: Parent run ID (for sub-agents)
            agent_name: Agent name
            extra: Optional typed ``ReplaceExtra`` variant
                (``CompactAutoVariant`` / ``CompactFocusedVariant`` / etc.)
                to annotate the REPLACE event with reason + stats. RFC-0022
                Phase 3: writers who know "why" - context compaction
                middleware, ``/clear`` handler, ``/compact`` handler - must
                pass a typed variant here so consumers (UI, replay, billing)
                can match on ``reason`` instead of inferring from message diffs.

        Returns:
            The created action record
        """
        # Filter out system messages
        messages = [m for m in messages if m.role != Role.SYSTEM]
        if not messages:
            raise ValueError("Cannot persist REPLACE action with no messages")


        if extra is not None:
            record = AgentRunActionModel.create_replace_with_variant(
                user_id=key.user_id,
                session_id=key.session_id,
                agent_id=key.agent_id,
                run_id=run_id,
                root_run_id=root_run_id,
                messages=messages,
                variant=extra,
                parent_run_id=parent_run_id,
                agent_name=agent_name,
            )
        else:
            record = AgentRunActionModel.create_replace(
                user_id=key.user_id,
                session_id=key.session_id,
                agent_id=key.agent_id,
                run_id=run_id,
                root_run_id=root_run_id,
                messages=messages,
                parent_run_id=parent_run_id,
                agent_name=agent_name,
            )
        created = await self._engine.create(record)

        # NOTE: REPLACE is append-only. We MUST NOT delete prior action rows
        # here even though REPLACE supersedes earlier history at the load
        # layer (load_messages stops at the first REPLACE seen during DESC
        # scan - see line 573). The previous "GC prior rows" branch
        # contradicted RFC-0022's event-sourcing model, broke RFC-0088's
        # ``persisted ⊇ event`` SSOT invariant for NAC, made /undo
        # impossible past a REPLACE boundary, dropped audit / billing
        # token records, and introduced a cross-task GC race when two
        # REPLACEs landed concurrently (each task's
        # ``delete WHERE action_id != self.id`` could wipe the peer's
        # row, leaving zero survivors). Retention is a separate concern -
        # implement it via a periodic job at the storage layer, NEVER as
        # a side-effect inside an event write.
        return created

    async def persist_run_start(
        self,
        *,
        key: AgentRunActionKey,
        run_id: str,
        root_run_id: str,
        agent_name: str,
        parent_run_id: str | None = None,
        trace_id: str | None = None,
    ) -> AgentRunActionModel | None:
        """Persist a RUN_START lifecycle marker (RFC-0022 Phase 2).

        RFC-0022:  run iteration  RUN_START .

        RUN_START  **Class A** (Reader-NOOP) action -  messages
,  ``trace_id``  observability  (RFC-0024) .

        ``idempotency_key=f"{run_id}:start"`` retry /
         (DB ) ;  None, .

        Returns:
            The created action record, or ``None`` if the row already exists
            for this run_id (idempotency key collision - treat as success).
        """
        record = AgentRunActionModel.create_run_start(
            user_id=key.user_id,
            session_id=key.session_id,
            agent_id=key.agent_id,
            run_id=run_id,
            root_run_id=root_run_id,
            parent_run_id=parent_run_id,
            agent_name=agent_name,
            trace_id=trace_id,
            idempotency_key=f"{run_id}:start",
        )
        try:
            return await self._engine.create(record)
        except Exception as exc:
            # Idempotency: a RUN_START with this run_id already exists. Common
            # causes: caller-side retry, two concurrent runners observing the
            # same run_id (lock layer should prevent but we belt-and-suspender).
            # Anything else (true ORM/DB error) is surfaced as warning + None;
            # we do NOT raise because RUN_START failure must not abort the run.
            logger.warning(
                "persist_run_start: skipped (idempotent or db error) key=%s run_id=%s err=%s",
                key,
                run_id,
                exc,
            )
            return None

    async def persist_run_end(
        self,
        *,
        key: AgentRunActionKey,
        run_id: str,
        root_run_id: str,
        agent_name: str,
        status: RunStatus,
        parent_run_id: str | None = None,
        reason: str | None = None,
    ) -> AgentRunActionModel | None:
        """Persist a RUN_END lifecycle marker (RFC-0022 Phase 2).

        Same semantics as ``persist_run_start`` - Class A reader-NOOP,
        idempotent via ``idempotency_key=f"{run_id}:end"``, never raises.

        ``status`` is business-required (Literal['ok','error','cancelled']
        enforced by the factory).

        RFC-0024: trace_id is RUN_START only. The schema field on
        ``RunEndExtra`` is kept as a protobuf-compat parking lot for
        forward readers but the writer never populates it.
        """
        record = AgentRunActionModel.create_run_end(
            user_id=key.user_id,
            session_id=key.session_id,
            agent_id=key.agent_id,
            run_id=run_id,
            root_run_id=root_run_id,
            parent_run_id=parent_run_id,
            agent_name=agent_name,
            status=status,
            reason=reason,
            idempotency_key=f"{run_id}:end",
        )
        try:
            return await self._engine.create(record)
        except Exception as exc:
            logger.warning(
                "persist_run_end: skipped (idempotent or db error) key=%s run_id=%s status=%s err=%s",
                key,
                run_id,
                status,
                exc,
            )
            return None

    async def _scan_actions_desc(
        self,
        *,
        key: AgentRunActionKey,
        page_size: int,
        cursor: int | None,
    ) -> list[AgentRunActionModel]:
        filters = [
            ComparisonFilter.eq("session_id", key.session_id),
        ]
        if key.user_id:
            filters.append(ComparisonFilter.eq("user_id", key.user_id))
        if key.agent_id:
            filters.append(ComparisonFilter.eq("agent_id", key.agent_id))
        if cursor is not None:
            filters.append(ComparisonFilter.lt("created_at_ns", cursor))

        action_filter = AndFilter(filters=filters)
        return await self._engine.find_many(
            AgentRunActionModel,
            filters=action_filter,
            order_by=("-created_at_ns", "-action_id"),
            limit=page_size,
        )

    async def load_messages(
        self,
        *,
        key: AgentRunActionKey,
    ) -> list[Message]:
        """Reconstruct the messages state by folding the action stream.

        Algorithm (RFC-0022 §Reduction ):

        - DESC scan paginated by ``created_at_ns``
        - REPLACE = self-contained anchor → record + early stop
        - UNDO before=X: resolve X's earliest ``created_at_ns`` once via
          ``_first_action_ns_of_run``, set ``cutoff_ns = min(cutoff_ns,
          target_first_ns)``. Any subsequent action with
          ``created_at_ns >= cutoff_ns`` is skipped (it was undone). This
          correctly handles target runs with multiple actions (RUN_START
          / multiple APPENDs / RUN_END), and runs that interleaved between
          the UNDO target and the UNDO row itself.
        - APPEND collected, then re-applied in chronological order at the end
        - RUN_START / RUN_END are reader-NOOPs (Class A)
        - Missing UNDO target → silent no-op (no cutoff update)
          (NOTE: RFC-0022 § #2 says fail-loud; production silently
          tolerates. To resolve in a follow-up.)
        """
        cursor: int | None = None
        page_size = 200
        # All actions with created_at_ns >= cutoff_ns are undone. None = no cutoff.
        cutoff_ns: int | None = None
        appends_desc: list[AgentRunActionModel] = []
        base_replace: AgentRunActionModel | None = None

        while True:
            page = await self._scan_actions_desc(
                key=key,
                page_size=page_size,
                cursor=cursor,
            )
            if not page:
                break

            stop = False
            for action in page:
                # Skip actions undone by an UNDO seen earlier in this DESC scan.
                if cutoff_ns is not None and int(action.created_at_ns) >= cutoff_ns:
                    continue

                if action.action_type == RunActionType.UNDO and action.undo_before_run_id:
                    target_first_ns = await self._first_action_ns_of_run(key=key, run_id=action.undo_before_run_id)
                    if target_first_ns is not None:
                        # Multiple UNDOs nest by taking the earliest cutoff.
                        cutoff_ns = target_first_ns if cutoff_ns is None else min(cutoff_ns, target_first_ns)
                    # else: missing target → silent no-op (current production semantics)
                    continue

                if action.action_type == RunActionType.REPLACE:
                    base_replace = action
                    stop = True
                    break

                if action.action_type == RunActionType.APPEND:
                    appends_desc.append(action)

            if stop:
                break

            cursor = int(page[-1].created_at_ns)

        logger.debug(
            "🔍 [HISTORY-DEBUG] load_messages key=%s: found %d APPEND actions, base_replace=%s",
            key,
            len(appends_desc),
            base_replace is not None,
        )

        active_actions = ([base_replace] if base_replace is not None else []) + list(reversed(appends_desc))
        messages = _fold_message_actions(active_actions)
        logger.debug(
            "🔍 [HISTORY-DEBUG] load_messages RESULT: %d messages, roles=%s",
            len(messages),
            [message.role.value for message in messages],
        )
        return messages

    async def load_display_messages(
        self,
        *,
        key: AgentRunActionKey,
        actions: list[AgentRunActionModel] | None = None,
    ) -> list[Message]:
        """Rebuild the user-visible transcript without applying compaction.

        Model input uses ``load_messages`` and follows REPLACE compaction
        anchors. The UI transcript instead keeps historical APPEND messages
        across compaction REPLACEs. User-clear REPLACEs still reset the view,
        and UNDO actions remove the same run interval as the model-history fold.
        """
        if actions is None:
            filters = [ComparisonFilter.eq("session_id", key.session_id)]
            if key.user_id:
                filters.append(ComparisonFilter.eq("user_id", key.user_id))
            if key.agent_id:
                filters.append(ComparisonFilter.eq("agent_id", key.agent_id))
            actions = await self._engine.find_many(
                AgentRunActionModel,
                filters=AndFilter(filters=filters),
                order_by=("created_at_ns", "action_id"),
            )
        else:
            actions = [
                action for action in actions
                if action.session_id == key.session_id
                and (not key.user_id or action.user_id == key.user_id)
                and (not key.agent_id or action.agent_id == key.agent_id)
            ]

        ordered = list(actions)
        order_keys = [
            (int(action.created_at_ns or 0), str(action.action_id or ""))
            for action in ordered
        ]
        if any(left > right for left, right in zip(order_keys, order_keys[1:])):
            ordered = [
                action for _, action in sorted(zip(order_keys, ordered), key=lambda item: item[0])
            ]
        first_action_index_by_run: dict[str, int] = {}
        for index, action in enumerate(ordered):
            run_id = str(action.run_id or "")
            if run_id:
                first_action_index_by_run.setdefault(run_id, index)

        undone_ranges: list[tuple[int, int]] = []
        for undo_index, action in enumerate(ordered):
            if action.action_type != RunActionType.UNDO or not action.undo_before_run_id:
                continue
            target_index = first_action_index_by_run.get(str(action.undo_before_run_id))
            if target_index is not None and undo_index > target_index:
                undone_ranges.append((target_index, undo_index))

        # Merge overlapping undo windows once so projection stays linear after
        # ordering, even for sessions with many rewinds.
        merged_ranges: list[tuple[int, int]] = []
        for start_index, end_index in sorted(undone_ranges):
            if merged_ranges and start_index <= merged_ranges[-1][1]:
                merged_ranges[-1] = (merged_ranges[-1][0], max(merged_ranges[-1][1], end_index))
            else:
                merged_ranges.append((start_index, end_index))

        filtered_actions: list[AgentRunActionModel] = []
        range_index = 0
        for action_index, action in enumerate(ordered):
            while range_index < len(merged_ranges) and action_index >= merged_ranges[range_index][1]:
                range_index += 1
            if range_index < len(merged_ranges):
                start_index, end_index = merged_ranges[range_index]
                if start_index <= action_index < end_index:
                    continue
            if action.action_type == RunActionType.UNDO:
                continue
            filtered_actions.append(action)
        return _fold_message_actions(filtered_actions, ignore_compaction_replaces=True)
