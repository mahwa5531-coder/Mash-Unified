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
and never splits a conversation group or tool-call/result pair.
"""

from __future__ import annotations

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


def compute_budget_snapshot(
    *,
    effective_context_window: int,
    reserved_output_tokens: int = 0,
    safety_margin_ratio: float = 0.05,
    estimated_prompt_tokens: int = 0,
    provider_usage_tokens: int | None = None,
    tool_schema_tokens: int = 0,
) -> BudgetSnapshot:
    """Compute a single consistent input-budget snapshot."""
    ctx = max(1, int(effective_context_window))
    reserved = max(0, min(ctx - 1, int(reserved_output_tokens)))
    margin_ratio = max(0.0, min(0.5, float(safety_margin_ratio)))
    safety_margin = int(ctx * margin_ratio)
    usable = max(1, ctx - reserved - safety_margin)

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
        tool_schema_tokens=max(0, int(tool_schema_tokens)),
    )


def _find_unresolved_or_unknown_tool_ids(groups: list[list[Message]]) -> set[str]:
    """Return tool_use_ids missing a result OR marked ``outcome_unknown=True``."""
    all_use_ids: set[str] = set()
    resolved_known_ids: set[str] = set()
    unknown_ids: set[str] = set()

    for group in groups:
        for msg in group:
            for block in msg.content:
                if isinstance(block, ToolUseBlock):
                    all_use_ids.add(str(block.id))
                elif isinstance(block, ToolResultBlock):
                    tid = str(block.tool_use_id)
                    if block.outcome_unknown:
                        unknown_ids.add(tid)
                    else:
                        resolved_known_ids.add(tid)

    return (all_use_ids - resolved_known_ids) | unknown_ids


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
) -> RetentionPlan:
    """Select a contiguous recent suffix of complete groups under a token budget.

    Guarantees:
    - Never splits a group or its tool-call/result dependencies.
    - Always keeps at least ``min_keep_groups`` newest group(s).
    - Always protects groups containing unresolved or ``outcome_unknown`` tools.
    - Preserves ``pinned_user_msg`` via caller injection (if outside kept tail).
    - Keeps a single contiguous suffix so message ordering is always preserved.
    """
    n = len(groups)
    ratio = max(0.01, min(0.8, float(retained_tail_ratio)))
    tail_target = max(1, int(max(1, usable_input_budget) * ratio))
    if n == 0:
        return RetentionPlan([], [], 0, 0, tail_target, (), (), {})

    # Precompute each group's token cost exactly once: O(N).
    group_tokens = [int(token_counter.count_tokens(g)) for g in groups]
    unresolved_ids = _find_unresolved_or_unknown_tool_ids(groups)

    protected_indices: list[int] = []
    for idx, group in enumerate(groups):
        if _group_contains_protected_tool(group, unresolved_ids):
            protected_indices.append(idx)
    protected_set = set(protected_indices)
    # protected_indices is built in ascending order; O(1) check avoids O(N*P) any() scan.
    earliest_protected = protected_indices[0] if protected_indices else n

    reasons: dict[int, str] = {}
    keep_start = n  # exclusive-below start of retained suffix [keep_start, n)
    kept_tokens = 0
    floor = max(1, min(n, int(min_keep_groups)))

    for idx in range(n - 1, -1, -1):
        g_tok = group_tokens[idx]
        kept_count = n - keep_start
        if kept_count < floor:
            keep_start = idx
            kept_tokens += g_tok
            reasons[idx] = "min_keep_floor"
            continue
        if idx in protected_set:
            # Extend contiguous suffix back to cover unresolved/unknown tool group.
            while keep_start > idx:
                keep_start -= 1
                kept_tokens += group_tokens[keep_start]
                reasons[keep_start] = "protected_unresolved_or_dependency"
            reasons[idx] = "protected_unresolved_or_unknown"
            continue
        if kept_tokens + g_tok <= tail_target:
            keep_start = idx
            kept_tokens += g_tok
            reasons[idx] = "within_tail_budget"
        else:
            # Stop immediately once no earlier protected group exists: O(1).
            if idx > earliest_protected:
                continue
            break

    # Label compressed groups for observability.
    compressed_tokens = 0
    for idx in range(0, keep_start):
        compressed_tokens += group_tokens[idx]
        reasons[idx] = "compressed_over_tail_budget"

    # Keep pinned user msg reference explicitly tracked (caller ensures verbatim inclusion).
    if pinned_user_msg is not None:
        for idx in range(0, keep_start):
            if any(m is pinned_user_msg and m.role == Role.USER for m in groups[idx]):
                reasons[idx] = "compressed_with_pinned_user_msg"
                break

    return RetentionPlan(
        groups_to_compress=groups[:keep_start],
        groups_to_keep=groups[keep_start:],
        retained_tokens=kept_tokens,
        compressed_tokens=compressed_tokens,
        tail_target_tokens=tail_target,
        protected_group_indices=tuple(protected_indices),
        unresolved_tool_ids=tuple(sorted(unresolved_ids)),
        reasons=reasons,
    )
