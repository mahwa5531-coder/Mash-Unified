# Copyright (c) Nex-AGI. All rights reserved.
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
# http://www.apache.org/licenses/LICENSE-2.0
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Adaptive, token-budgeted, tool-dependency-aware retention planning.

Pure, deterministic planning helpers used by ``SlidingWindowCompaction`` when
``retention_mode="token_budget"``. Never mutates messages, never calls an LLM,
and never splits a conversation group or cross-group tool-call/result pair.
"""

from __future__ import annotations

from collections import defaultdict, deque
from dataclasses import dataclass
from typing import Any, Literal

from nexau.core.messages import Message, Role, ToolResultBlock, ToolUseBlock


@dataclass(frozen=True)
class BudgetSnapshot:
    """Route-aware snapshot of the effective input token budget."""

    effective_context_window: int
    reserved_output_tokens: int
    safety_margin_tokens: int
    usable_input_budget: int
    prompt_tokens: int
    measurement_source: Literal["provider", "estimated"]
    tool_schema_tokens: int = 0


@dataclass(frozen=True)
class RetentionPlan:
    """Deterministic partition of conversation groups into compress vs retain."""

    groups_to_compress: list[list[Message]]
    groups_to_keep: list[list[Message]]
    retained_tokens: int
    compressed_tokens: int
    tail_target_tokens: int
    protected_group_indices: tuple[int, ...]
    unresolved_tool_ids: tuple[str, ...]
    reasons: dict[int, str]
    unread_group_indices: tuple[int, ...] = ()
    orphan_tool_ids: tuple[str, ...] = ()
    duplicate_tool_ids: tuple[str, ...] = ()
    skip_reason: str | None = None


@dataclass(frozen=True)
class _ToolDependencyIndex:
    protected_groups: set[int]
    unread_groups: set[int]
    unresolved_ids: set[str]
    orphan_ids: set[str]
    duplicate_ids: set[str]
    linked_groups: dict[int, set[int]]


def compute_budget_snapshot(
    *,
    effective_context_window: int,
    reserved_output_tokens: int = 0,
    safety_margin_ratio: float = 0.05,
    estimated_prompt_tokens: int = 0,
    provider_usage_tokens: int | None = None,
    tool_schema_tokens: int = 0,
) -> BudgetSnapshot:
    """Compute a single consistent input-budget snapshot.

    ``usable_input_budget`` subtracts output reserve, safety margin, and tool
    schema overhead so fixed tool definitions are never treated as free tail
    capacity.
    """
    ctx = max(1, int(effective_context_window))
    reserved = max(0, min(ctx - 1, int(reserved_output_tokens)))
    margin_ratio = max(0.0, min(0.5, float(safety_margin_ratio)))
    safety_margin = int(ctx * margin_ratio)
    tools = max(0, int(tool_schema_tokens))
    usable = max(1, ctx - reserved - safety_margin - tools)

    if provider_usage_tokens is not None and provider_usage_tokens > 0:
        prompt_tokens = int(provider_usage_tokens)
        source: Literal["provider", "estimated"] = "provider"
    else:
        prompt_tokens = max(0, int(estimated_prompt_tokens))
        source = "estimated"

    return BudgetSnapshot(
        effective_context_window=ctx,
        reserved_output_tokens=reserved,
        safety_margin_tokens=safety_margin,
        usable_input_budget=usable,
        prompt_tokens=prompt_tokens,
        measurement_source=source,
        tool_schema_tokens=tools,
    )


def _build_tool_dependency_index(groups: list[list[Message]]) -> _ToolDependencyIndex:
    """Build an O(N + B) tool-dependency index across all groups."""
    use_counts: dict[str, int] = defaultdict(int)
    result_counts: dict[str, int] = defaultdict(int)
    resolved_known_ids: set[str] = set()
    unknown_ids: set[str] = set()
    tid_to_groups: dict[str, set[int]] = defaultdict(set)

    # Track last assistant position globally so we can detect unread tool results in O(N).
    last_assistant_pos = -1
    flat_pos = 0
    tool_result_positions: list[tuple[int, int]] = []  # (flat_pos, group_idx)

    for g_idx, group in enumerate(groups):
        for msg in group:
            if msg.role == Role.ASSISTANT:
                last_assistant_pos = flat_pos
            for block in msg.content:
                if isinstance(block, ToolUseBlock):
                    tid = str(block.id)
                    use_counts[tid] += 1
                    tid_to_groups[tid].add(g_idx)
                elif isinstance(block, ToolResultBlock):
                    tid = str(block.tool_use_id)
                    result_counts[tid] += 1
                    tid_to_groups[tid].add(g_idx)
                    tool_result_positions.append((flat_pos, g_idx))
                    if block.outcome_unknown:
                        unknown_ids.add(tid)
                    else:
                        resolved_known_ids.add(tid)
            flat_pos += 1

    all_use_ids = set(use_counts.keys())
    all_result_ids = set(result_counts.keys())

    unresolved_ids = (all_use_ids - resolved_known_ids) | unknown_ids
    orphan_ids = all_result_ids - all_use_ids
    duplicate_ids = {tid for tid, c in use_counts.items() if c > 1} | {tid for tid, c in result_counts.items() if c > 1}

    unread_groups: set[int] = {g_idx for pos, g_idx in tool_result_positions if pos > last_assistant_pos}

    # Build cross-group adjacency list for shared tool_use_ids (never split a call/result pair).
    linked_groups: dict[int, set[int]] = defaultdict(set)
    for gset in tid_to_groups.values():
        if len(gset) > 1:
            glist = sorted(gset)
            anchor = glist[0]
            for other in glist[1:]:
                linked_groups[anchor].add(other)
                linked_groups[other].add(anchor)

    protected_seed: set[int] = set(unread_groups)
    for tid in unresolved_ids | orphan_ids | duplicate_ids:
        protected_seed.update(tid_to_groups.get(tid, ()))

    # BFS closure over linked groups so every dependent call/result moves together.
    protected_groups: set[int] = set()
    queue: deque[int] = deque(protected_seed)
    while queue:
        cur = queue.popleft()
        if cur in protected_groups:
            continue
        protected_groups.add(cur)
        for nxt in linked_groups.get(cur, ()):
            if nxt not in protected_groups:
                queue.append(nxt)

    return _ToolDependencyIndex(
        protected_groups=protected_groups,
        unread_groups=unread_groups,
        unresolved_ids=unresolved_ids,
        orphan_ids=orphan_ids,
        duplicate_ids=duplicate_ids,
        linked_groups=linked_groups,
    )


def _find_unresolved_or_unknown_tool_ids(groups: list[list[Message]]) -> set[str]:
    """Return tool_use_ids missing a known result OR marked ``outcome_unknown=True``."""
    return _build_tool_dependency_index(groups).unresolved_ids


def _group_contains_protected_tool(group: list[Message], protected_tool_ids: set[str]) -> bool:
    if not protected_tool_ids:
        return False
    for msg in group:
        for block in msg.content:
            if isinstance(block, ToolUseBlock) and str(block.id) in protected_tool_ids:
                return True
            if isinstance(block, ToolResultBlock) and str(block.tool_use_id) in protected_tool_ids:
                return True
    return False


def plan_adaptive_retention(
    groups: list[list[Message]],
    *,
    token_counter: Any,
    usable_input_budget: int,
    retained_tail_ratio: float = 0.12,
    min_keep_groups: int = 1,
    pinned_user_msg: Message | None = None,
    allow_compress_consumed_tail: bool = False,
) -> RetentionPlan:
    """Select a contiguous recent suffix of complete groups under a token budget.

    Guarantees:
    - Never splits a group or a cross-group tool-call/result dependency.
    - Always protects unread tool results, unresolved calls, ``outcome_unknown``
      results, orphan results, and duplicate/ambiguous tool IDs.
    - Keeps at least ``min_keep_groups`` newest group(s) unless
      ``allow_compress_consumed_tail=True`` and the newest group is a fully
      consumed completed oversized group.
    - Strictly O(N + B) via precomputed dependency index and ``earliest_protected``.
    """
    n = len(groups)
    ratio = max(0.01, min(0.8, float(retained_tail_ratio)))
    tail_target = max(1, int(max(1, usable_input_budget) * ratio))
    if n == 0:
        return RetentionPlan([], [], 0, 0, tail_target, (), (), {}, skip_reason="empty_history")

    # Precompute each group's token cost exactly once: O(N).
    group_tokens = [int(token_counter.count_tokens(g)) for g in groups]
    dep = _build_tool_dependency_index(groups)

    protected_indices = sorted(dep.protected_groups)
    protected_set = dep.protected_groups
    earliest_protected = protected_indices[0] if protected_indices else n

    reasons: dict[int, str] = {}
    keep_start = n  # exclusive-below start of retained suffix [keep_start, n)
    kept_tokens = 0
    floor = max(0, min(n, int(min_keep_groups)))
    if allow_compress_consumed_tail and n > 0 and (n - 1) not in protected_set and group_tokens[n - 1] > tail_target:
        floor = 0

    for idx in range(n - 1, -1, -1):
        g_tok = group_tokens[idx]
        kept_count = n - keep_start
        if kept_count < floor:
            keep_start = idx
            kept_tokens += g_tok
            reasons[idx] = "min_keep_floor"
            continue
        if idx in protected_set:
            # Extend contiguous suffix back to cover protected/dependent tool group.
            while keep_start > idx:
                keep_start -= 1
                kept_tokens += group_tokens[keep_start]
                reasons[keep_start] = "protected_unread_or_dependency"
            reasons[idx] = "protected_unread" if idx in dep.unread_groups else "protected_unresolved_or_anomaly"
            continue
        if kept_tokens + g_tok <= tail_target:
            # Ensure we do not include half of a cross-group linked pair.
            links = dep.linked_groups.get(idx)
            if links:
                earliest_link = min(links)
                if earliest_link < idx:
                    if sum(group_tokens[k] for k in range(earliest_link, keep_start)) + kept_tokens > tail_target:
                        if idx > earliest_protected:
                            continue
                        break
                    while keep_start > earliest_link:
                        keep_start -= 1
                        kept_tokens += group_tokens[keep_start]
                        reasons[keep_start] = "within_tail_budget_linked"
                    continue
            keep_start = idx
            kept_tokens += g_tok
            reasons[idx] = "within_tail_budget"
        else:
            # Stop immediately once no earlier protected group exists: O(1).
            if idx > earliest_protected:
                continue
            break

    compressed_tokens = 0
    for idx in range(0, keep_start):
        compressed_tokens += group_tokens[idx]
        reasons[idx] = "compressed_over_tail_budget"

    if pinned_user_msg is not None:
        for idx in range(0, keep_start):
            if any(m is pinned_user_msg and m.role == Role.USER for m in groups[idx]):
                reasons[idx] = "compressed_with_pinned_user_msg"
                break

    skip_reason: str | None = None
    if keep_start == 0:
        if protected_indices and protected_indices[0] == 0:
            skip_reason = "protected_operation_spans_history"
        else:
            skip_reason = "all_groups_within_retention_budget"

    return RetentionPlan(
        groups_to_compress=groups[:keep_start],
        groups_to_keep=groups[keep_start:],
        retained_tokens=kept_tokens,
        compressed_tokens=compressed_tokens,
        tail_target_tokens=tail_target,
        protected_group_indices=tuple(protected_indices),
        unresolved_tool_ids=tuple(sorted(dep.unresolved_ids)),
        reasons=reasons,
        unread_group_indices=tuple(sorted(dep.unread_groups)),
        orphan_tool_ids=tuple(sorted(dep.orphan_ids)),
        duplicate_tool_ids=tuple(sorted(dep.duplicate_ids)),
        skip_reason=skip_reason,
    )
