"""Tests for adaptive token-budgeted retention, budget snapshots,
ToolResultCompaction O(N) & outcome_unknown safety, archive scan fail-closed,
and CompactionConfig backward compatibility.
"""

from __future__ import annotations

import time
from pathlib import Path
from unittest.mock import patch

import pytest

from nexau.archs.main_sub.execution.middleware.context_compaction.compact_stratigies.compact_tool_result import (
    ToolResultCompaction,
)
from nexau.archs.main_sub.execution.middleware.context_compaction.compact_stratigies.sliding_window import (
    SlidingWindowCompaction,
)
from nexau.archs.main_sub.execution.middleware.context_compaction.config import CompactionConfig
from nexau.archs.main_sub.execution.middleware.context_compaction.history_archive import (
    ArchiveError,
    HistoryArchiveWriter,
)
from nexau.archs.main_sub.execution.middleware.context_compaction.retention import (
    compute_budget_snapshot,
    plan_adaptive_retention,
)
from nexau.archs.main_sub.utils.token_counter import TokenCounter
from nexau.archs.sandbox.local_sandbox import LocalSandbox
from nexau.core.messages import Message, Role, TextBlock, ToolResultBlock, ToolUseBlock


def _tool_iter(idx: int, result_text: str, *, outcome_unknown: bool = False) -> list[Message]:
    return [
        Message(
            role=Role.ASSISTANT,
            content=[ToolUseBlock(id=f"tc_{idx}", name="read_file", input={"path": f"file_{idx}.csv", "payload": "x" * 200})],
        ),
        Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id=f"tc_{idx}", content=result_text, outcome_unknown=outcome_unknown)]),
    ]


def test_compute_budget_snapshot_provider_vs_estimated():
    est = compute_budget_snapshot(
        effective_context_window=100_000,
        reserved_output_tokens=4_000,
        safety_margin_ratio=0.05,
        estimated_prompt_tokens=60_000,
        tool_schema_tokens=2_000,
    )
    assert est.measurement_source == "estimated"
    assert est.prompt_tokens == 60_000
    assert est.safety_margin_tokens == 5_000
    assert est.usable_input_budget == 91_000

    prov = compute_budget_snapshot(
        effective_context_window=100_000,
        reserved_output_tokens=4_000,
        safety_margin_ratio=0.05,
        estimated_prompt_tokens=60_000,
        provider_usage_tokens=72_500,
    )
    assert prov.measurement_source == "provider"
    assert prov.prompt_tokens == 72_500


def test_adaptive_retention_ratios_008_012_016_and_dependency_integrity():
    tc = TokenCounter()
    groups: list[list[Message]] = [[Message.user("Active audit: reconcile INV-2026-00157 for INR 485000.")]]
    for i in range(12):
        groups.append(_tool_iter(i, f"Row {i} ledger detail " * 30))

    total_tokens = sum(tc.count_tokens(g) for g in groups)
    kept_counts = []
    for ratio in (0.08, 0.12, 0.16):
        plan = plan_adaptive_retention(
            groups,
            token_counter=tc,
            usable_input_budget=total_tokens,
            retained_tail_ratio=ratio,
            min_keep_groups=1,
            pinned_user_msg=groups[0][0],
        )
        assert plan.groups_to_compress + plan.groups_to_keep == groups
        assert plan.retained_tokens > 0
        kept_counts.append(len(plan.groups_to_keep))
        # Every ToolResultBlock in kept tail must have its matching ToolUseBlock.
        kept_use = {b.id for g in plan.groups_to_keep for m in g for b in m.content if isinstance(b, ToolUseBlock)}
        kept_res = {b.tool_use_id for g in plan.groups_to_keep for m in g for b in m.content if isinstance(b, ToolResultBlock)}
        assert kept_use == kept_res

    assert kept_counts[0] <= kept_counts[1] <= kept_counts[2]


def test_adaptive_retention_protects_unresolved_and_outcome_unknown():
    tc = TokenCounter()
    groups: list[list[Message]] = [
        [Message.user("Start audit")],
        _tool_iter(1, "Completed early result " * 20),
        _tool_iter(2, "Uncertain side effect", outcome_unknown=True),
        [Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="tc_pending", name="write_file", input={"path": "out.csv"})])],
        _tool_iter(3, "Latest step " * 10),
    ]
    plan = plan_adaptive_retention(
        groups,
        token_counter=tc,
        usable_input_budget=500,
        retained_tail_ratio=0.10,
        min_keep_groups=1,
    )
    assert "tc_2" in plan.unresolved_tool_ids
    assert "tc_pending" in plan.unresolved_tool_ids
    kept_ids = {b.id for g in plan.groups_to_keep for m in g for b in m.content if isinstance(b, ToolUseBlock)}
    assert {"tc_2", "tc_pending", "tc_3"}.issubset(kept_ids)


def test_sliding_window_token_budget_mode_preserves_pinned_user(tmp_path: Path):
    prompt_file = tmp_path / "compact.md"
    prompt_file.write_text("Summarize concisely.", encoding="utf-8")
    sw = SlidingWindowCompaction(
        keep_iterations=3,
        max_context_tokens=1_200,
        retention_mode="token_budget",
        retained_tail_ratio=0.12,
        compact_prompt_path=str(prompt_file),
    )
    msgs: list[Message] = [
        Message(role=Role.SYSTEM, content=[TextBlock(text="System auditor rules.")]),
        Message.user("PINNED_AUDIT_OBJECTIVE: Check INV-2026-00999"),
    ]
    for i in range(8):
        msgs.extend(_tool_iter(i, f"Large output {i}: " + ("1234567890 " * 40)))

    with patch.object(sw, "_generate_summary", return_value="## Active Objective\nCheck INV-2026-00999"):
        compacted = sw.compact(msgs)

    assert any("PINNED_AUDIT_OBJECTIVE" in str(m.content) for m in compacted)
    assert sw.token_counter.count_tokens(compacted) < sw.token_counter.count_tokens(msgs)


def test_tool_result_compaction_preserves_unknown_tool_use_input_and_scales_linearly():
    msgs: list[Message] = [Message.user("Run audit")]
    big_input = "A" * 300
    # Old unknown-outcome call must NOT have its ToolUseBlock input truncated!
    msgs.append(Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="tc_unk", name="write_file", input={"data": big_input})]))
    msgs.append(Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id="tc_unk", content="Unknown!", outcome_unknown=True)]))
    # Many normal old tool calls to verify O(N) performance.
    for i in range(400):
        msgs.extend(_tool_iter(i, f"Result {i} " * 5))

    strat = ToolResultCompaction(keep_iterations=3)
    t0 = time.perf_counter()
    out = strat.compact(msgs)
    elapsed_ms = (time.perf_counter() - t0) * 1000

    unk_use = next(b for m in out if m.role == Role.ASSISTANT for b in m.content if isinstance(b, ToolUseBlock) and b.id == "tc_unk")
    assert unk_use.input["data"] == big_input
    assert elapsed_ms < 2000, f"Expected fast O(N) ToolResultCompaction, took {elapsed_ms:.1f}ms"


def test_scan_transcript_raises_on_read_error_instead_of_resetting(tmp_path: Path):
    sb = LocalSandbox(sandbox_id="scan_err", work_dir=str(tmp_path))
    with patch.object(sb, "file_exists", return_value=True), patch.object(sb, "read_file", side_effect=OSError("disk error")):
        with pytest.raises(ArchiveError, match="Failed reading existing archive"):
            HistoryArchiveWriter._scan_transcript(sb, str(tmp_path))


def test_compaction_config_defaults_and_validation():
    cfg = CompactionConfig()
    assert cfg.retention_mode == "fixed_iterations"
    assert cfg.retained_tail_ratio == 0.12
    assert cfg.safety_margin_ratio == 0.05

    with pytest.raises(ValueError, match="retained_tail_ratio"):
        CompactionConfig(retained_tail_ratio=0.95)
    with pytest.raises(ValueError, match="safety_margin_ratio"):
        CompactionConfig(safety_margin_ratio=0.6)


def test_summary_reasoning_effort_does_not_mutate_base_llm_config():
    from nexau.archs.llm.llm_config import LLMConfig
    from nexau.archs.main_sub.execution.middleware.context_compaction.llm_config_utils import resolve_summary_llm_config

    base = LLMConfig(
        model="sarvam/deepseekv4.1-flash-1214",
        base_url="https://api.ledgervouch.com/v1",
        api_key="test-key",
        reasoning_effort="high",
    )
    summary_cfg = resolve_summary_llm_config(
        base_llm_config=base,
        summary_overrides={},
        summary_reasoning_effort="none",
    )
    assert summary_cfg.extra_params.get("reasoning_effort") == "none"
    assert base.extra_params.get("reasoning_effort") == "high"

    standalone = resolve_summary_llm_config(
        base_llm_config=None,
        summary_overrides={"model": "m", "base_url": "https://example.com/v1", "api_key": "k"},
        summary_reasoning_effort="none",
    )
    assert standalone.extra_params.get("reasoning_effort") == "none"


def test_sliding_window_set_runtime_budget_and_emergency_wiring():
    from pathlib import Path

    from nexau.archs.llm.llm_config import LLMConfig
    from nexau.archs.main_sub.execution.middleware.context_compaction.compact_stratigies.sliding_window import SlidingWindowCompaction
    from nexau.archs.main_sub.execution.middleware.context_compaction.middleware import ContextCompactionMiddleware

    prompt_path = str(
        Path(__file__).resolve().parents[2]
        / "nexau"
        / "archs"
        / "main_sub"
        / "execution"
        / "middleware"
        / "context_compaction"
        / "prompts"
        / "compact_prompt.md"
    )
    sw = SlidingWindowCompaction(
        retention_mode="token_budget",
        retained_tail_ratio=0.12,
        safety_margin_ratio=0.05,
        max_context_tokens=100_000,
        summary_reasoning_effort="none",
        compact_prompt_path=prompt_path,
    )
    sw.set_runtime_budget(reserved_output_tokens=50_000, tool_schema_tokens=3_000, provider_usage_tokens=80_000)
    assert sw._reserved_output_tokens == 50_000
    assert sw._tool_schema_tokens == 3_000
    assert sw._provider_usage_tokens == 80_000
    sw.set_runtime_budget(reserved_output_tokens=-10, tool_schema_tokens=-5, provider_usage_tokens=0)
    assert sw._reserved_output_tokens == 0
    assert sw._tool_schema_tokens == 0
    assert sw._provider_usage_tokens is None

    mw = ContextCompactionMiddleware(
        compaction_strategy="llm_summary",
        summary_reasoning_effort="none",
        retention_mode="token_budget",
        max_context_tokens=100_000,
    )
    base = LLMConfig(
        model="sarvam/deepseekv4.1-flash-1214",
        base_url="https://api.ledgervouch.com/v1",
        api_key="test-key",
        reasoning_effort="high",
    )
    emergency_cfg, _ = mw._resolve_summary_runtime(base, None)
    assert emergency_cfg.extra_params.get("reasoning_effort") == "none"
    assert base.extra_params.get("reasoning_effort") == "high"


def test_resolve_path_finds_archived_image_and_blocks_traversal(tmp_path, monkeypatch):
    from nexau.archs.platform import path_helpers
    from nexau.archs.tool.builtin._sandbox_utils import resolve_path

    brain = tmp_path / "brain" / "sess_img_test"
    img = brain / ".system_generated" / "nexau_history_archive" / "agent_abc" / "images" / "m1-0.png"
    img.parent.mkdir(parents=True)
    img.write_bytes(b"PNGDATA")
    secret = brain / ".system_generated" / "secret.txt"
    secret.write_text("nope", encoding="utf-8")

    monkeypatch.setattr(path_helpers, "get_session_brain_dir", lambda sid=None, project_id=None: brain)
    sb = LocalSandbox(sandbox_id="sess_img_test", work_dir=str(tmp_path / "ws"))

    assert resolve_path("file:images/m1-0.png", sb) == str(img.resolve())
    # Traversal outside archive_root must NOT resolve to the secret file.
    traversed = resolve_path("file:images/../../secret.txt", sb)
    assert traversed != str(secret.resolve())


def test_keep_user_rounds_and_adaptive_early_protected_group_scale_cleanly():
    from nexau.archs.main_sub.execution.middleware.context_compaction.compact_stratigies.compact_tool_result import (
        ToolResultCompaction,
    )

    tc = TokenCounter()
    msgs = [
        Message(role=Role.SYSTEM, content=[TextBlock(text="sys")]),
        Message(role=Role.USER, content=[TextBlock(text="round 1")]),
        *_tool_iter(1, "old tool output " * 40),
        Message(role=Role.USER, content=[TextBlock(text="round 2")]),
        *_tool_iter(2, "recent tool output"),
    ]
    compacted = ToolResultCompaction(keep_user_rounds=1).compact(msgs)
    old_block = compacted[3].content[0]
    new_block = compacted[-1].content[0]
    assert isinstance(old_block, ToolResultBlock)
    assert isinstance(new_block, ToolResultBlock)
    assert old_block.content != "recent tool output"
    assert new_block.content == "recent tool output"

    # 300 groups with group 0 unresolved: O(N) earliest_protected keeps suffix contiguous back to 0.
    groups = [_tool_iter(0, "pending", outcome_unknown=True)] + [_tool_iter(i, "ok " * 20) for i in range(1, 300)]
    plan = plan_adaptive_retention(groups, token_counter=tc, usable_input_budget=10_000, retained_tail_ratio=0.12)
    assert plan.protected_group_indices == (0,)
    assert len(plan.groups_to_keep) == 300
    assert plan.groups_to_compress == []
