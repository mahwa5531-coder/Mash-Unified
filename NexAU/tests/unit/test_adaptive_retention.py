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
    assert est.usable_input_budget == 89_000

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

    # 300 groups with group 0 unresolved and group 299 ending in an unread tool result.
    groups = [_tool_iter(0, "pending", outcome_unknown=True)] + [_tool_iter(i, "ok " * 20) for i in range(1, 300)]
    plan = plan_adaptive_retention(groups, token_counter=tc, usable_input_budget=10_000, retained_tail_ratio=0.12)
    assert plan.protected_group_indices == (0, 299)
    assert len(plan.groups_to_keep) == 300
    assert plan.groups_to_compress == []


def test_budget_snapshot_subtracts_tool_schemas():
    snap = compute_budget_snapshot(
        effective_context_window=100_000,
        reserved_output_tokens=20_000,
        safety_margin_ratio=0.05,
        tool_schema_tokens=5_000,
        estimated_prompt_tokens=40_000,
    )
    assert snap.usable_input_budget == 70_000
    assert snap.tool_schema_tokens == 5_000


def test_unread_tool_result_protected_until_consumed():
    tc = TokenCounter()
    # Last group ends in TOOL result with no subsequent ASSISTANT message -> unread!
    unread_groups = [
        _tool_iter(1, "consumed " * 20),
        [
            Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="tc_skill", name="audit_skill_tool", input={})]),
            Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id="tc_skill", content="methodology " * 500)]),
        ],
    ]
    plan_unread = plan_adaptive_retention(
        unread_groups,
        token_counter=tc,
        usable_input_budget=2_000,
        retained_tail_ratio=0.12,
        allow_compress_consumed_tail=True,
    )
    assert 1 in plan_unread.unread_group_indices
    assert 1 in plan_unread.protected_group_indices
    assert len(plan_unread.groups_to_keep) >= 1

    # Once a subsequent ASSISTANT message consumes it, allow_compress_consumed_tail=True may compress it.
    consumed_groups = [
        _tool_iter(1, "consumed " * 20),
        [
            Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="tc_skill", name="audit_skill_tool", input={})]),
            Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id="tc_skill", content="methodology " * 500)]),
            Message(role=Role.ASSISTANT, content=[TextBlock(text="I have read and applied the methodology.")]),
        ],
    ]
    plan_consumed = plan_adaptive_retention(
        consumed_groups,
        token_counter=tc,
        usable_input_budget=2_000,
        retained_tail_ratio=0.12,
        allow_compress_consumed_tail=True,
    )
    assert plan_consumed.unread_group_indices == ()
    assert plan_consumed.groups_to_compress == consumed_groups


def test_cross_group_orphan_and_duplicate_tool_ids_protected():
    tc = TokenCounter()
    groups = [
        [Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="split_1", name="read_file", input={})])],
        [Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id="split_1", content="res")])],
        [Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id="orphan_1", content="orphan")])],
        [
            Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="dup_1", name="read_file", input={})]),
            Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="dup_1", name="read_file", input={})]),
            Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id="dup_1", content="r")]),
        ],
        [Message(role=Role.ASSISTANT, content=[TextBlock(text="done")])],
    ]
    plan = plan_adaptive_retention(groups, token_counter=tc, usable_input_budget=10_000, retained_tail_ratio=0.12)
    assert "orphan_1" in plan.orphan_tool_ids
    assert "dup_1" in plan.duplicate_tool_ids
    assert 2 in plan.protected_group_indices
    assert 3 in plan.protected_group_indices
    # Cross-group pair (0, 1) must move together (never split across keep/compress).
    kept_ids = {id(g) for g in plan.groups_to_keep}
    assert (id(groups[0]) in kept_ids) == (id(groups[1]) in kept_ids)


def test_archive_idempotent_retry_concurrent_writers_and_corruption(tmp_path):
    from pathlib import Path

    from nexau.archs.main_sub.execution.middleware.context_compaction.history_archive import (
        ArchiveError,
        HistoryArchiveWriter,
    )

    arch_dir = tmp_path / "arch"
    arch_dir.mkdir()
    sb = LocalSandbox(sandbox_id="sess_idem", work_dir=str(tmp_path / "ws"))

    w1 = HistoryArchiveWriter(sandbox=sb, archive_dir=str(arch_dir))
    w2 = HistoryArchiveWriter(sandbox=sb, archive_dir=str(arch_dir))
    m1 = Message(role=Role.USER, id="m_1", content=[TextBlock(text="invoice INV-2026-00157 INR 485,000.00")])

    r1 = w1.write_round(removed=[m1], tokens_before=100, tokens_after=20, trigger_reason="t", strategy_name="S", run_id="r1", agent_id="a1")
    assert r1 is not None and r1.round == 1 and r1.op_id is not None

    # Retry through a second writer instance must reuse committed op_id without appending duplicate lines.
    transcript = Path(w1.transcript_path)
    size_after_first = transcript.stat().st_size
    r2 = w2.write_round(removed=[m1], tokens_before=100, tokens_after=20, trigger_reason="t", strategy_name="S", run_id="r2", agent_id="a1")
    assert r2 is not None and r2.round == 1 and r2.op_id == r1.op_id
    assert transcript.stat().st_size == size_after_first

    # Different message through stale writer w2 must assign round 2 (re-scanned under lock).
    m2 = Message(role=Role.USER, id="m_2", content=[TextBlock(text="second archived msg")])
    r3 = w2.write_round(removed=[m2], tokens_before=100, tokens_after=20, trigger_reason="t", strategy_name="S", run_id="r3", agent_id="a1")
    assert r3 is not None and r3.round == 2

    # Corrupt interior line must raise ArchiveError.
    corrupt_dir = tmp_path / "corrupt"
    corrupt_dir.mkdir()
    (corrupt_dir / "transcript.jsonl").write_text('{bad json\n{"_boundary":{"round":1,"removed_message_count":1}}\n', encoding="utf-8")
    with pytest.raises(ArchiveError, match="Corrupt interior record"):
        HistoryArchiveWriter._scan_transcript_full(sb, str(corrupt_dir))

    # Incomplete trailing line logs warning and preserves valid round 1 without raising.
    tail_dir = tmp_path / "tail_trunc"
    tail_dir.mkdir()
    (tail_dir / "transcript.jsonl").write_text('{"_boundary":{"round":1,"removed_message_count":2}}\n{"partial":', encoding="utf-8")
    nxt, tot, _ = HistoryArchiveWriter._scan_transcript_full(sb, str(tail_dir))
    assert nxt == 2 and tot == 2


def test_namespace_qualified_archive_image_disambiguation(tmp_path, monkeypatch):
    from pathlib import Path

    from nexau.archs.platform import path_helpers
    from nexau.archs.tool.builtin._sandbox_utils import resolve_path

    brain = tmp_path / "brain" / "sess_ns_img"
    img_a = brain / ".system_generated" / "nexau_history_archive" / "ns_a" / "images" / "m1-0.png"
    img_b = brain / ".system_generated" / "nexau_history_archive" / "ns_b" / "images" / "m1-0.png"
    img_a.parent.mkdir(parents=True)
    img_b.parent.mkdir(parents=True)
    img_a.write_bytes(b"BYTES_A")
    img_b.write_bytes(b"BYTES_B")

    monkeypatch.setattr(path_helpers, "get_session_brain_dir", lambda sid=None, project_id=None: brain)
    sb = LocalSandbox(sandbox_id="sess_ns_img", work_dir=str(tmp_path / "ws"))

    pa = resolve_path("file:nexau_history_archive/ns_a/images/m1-0.png", sb)
    pb = resolve_path("file:nexau_history_archive/ns_b/images/m1-0.png", sb)
    assert Path(pa).read_bytes() == b"BYTES_A"
    assert Path(pb).read_bytes() == b"BYTES_B"


def test_replace_all_async_awaits_persist_and_propagates_errors_and_cancel():
    import asyncio
    from types import SimpleNamespace
    from typing import Any, cast

    from nexau.archs.main_sub.framework_context import HistoryAPI
    from nexau.archs.main_sub.history_list import HistoryList
    from nexau.archs.session.agent_run_action_service import AgentRunActionKey
    from nexau.archs.session.models.agent_run_action_model import CompactAutoVariant

    calls: list[dict[str, object]] = []
    appended: list[list[Message]] = []

    class _ActionSvc:
        def __init__(self, fail: BaseException | None = None):
            self.fail = fail

        async def persist_replace(self, **kwargs):
            await asyncio.sleep(0)
            calls.append(kwargs)
            if self.fail is not None:
                raise self.fail

        async def persist_append(self, **kwargs):
            await asyncio.sleep(0)
            appended.append(list(kwargs["messages"]))

    m_sys = Message(role=Role.SYSTEM, content=[TextBlock(text="sys")])
    m_old = Message(role=Role.USER, content=[TextBlock(text="old")])
    m_sum = Message(role=Role.USER, content=[TextBlock(text="summary")], metadata={"isSummary": True})
    m_new = Message(role=Role.ASSISTANT, content=[TextBlock(text="after")])
    variant = CompactAutoVariant(strategy="llm_summary")
    key1 = AgentRunActionKey(user_id="u1", session_id="s1", agent_id="a1")
    key2 = AgentRunActionKey(user_id="u1", session_id="s2", agent_id="a1")
    key3 = AgentRunActionKey(user_id="u1", session_id="s3", agent_id="a1")

    async def _run():
        # 1. Success: awaits persist_replace exactly once, preserves identifiers, aligns baseline for APPEND.
        svc = _ActionSvc()
        hl = HistoryList(
            [m_sys, m_old],
            session_manager=cast(Any, SimpleNamespace(agent_run_action=svc)),
            history_key=key1,
            run_id="r1",
            root_run_id="rr1",
            parent_run_id="pr1",
            agent_name="auditor",
        )
        api = HistoryAPI(_history=hl)
        await api.replace_async([m_sys, m_sum], extra=variant)
        assert len(calls) == 1
        assert calls[0]["key"] == key1
        assert calls[0]["run_id"] == "r1"
        assert calls[0]["root_run_id"] == "rr1"
        assert calls[0]["parent_run_id"] == "pr1"
        assert calls[0]["agent_name"] == "auditor"
        assert calls[0]["extra"] is variant
        assert list(hl) == [m_sys, m_sum]
        assert api.consume_pending_replace_messages() == [m_sys, m_sum]

        # Subsequent flush appends ONLY m_new (no duplicate REPLACE).
        hl.append(m_new)
        await hl.flush_async()
        assert len(calls) == 1
        assert appended == [[m_new]]

        # 2. Persistence error propagates; in-memory history stays unchanged.
        err_svc = _ActionSvc(fail=RuntimeError("db write failed"))
        hl_err = HistoryList(
            [m_sys, m_old],
            session_manager=cast(Any, SimpleNamespace(agent_run_action=err_svc)),
            history_key=key2,
            run_id="r2",
            root_run_id="rr2",
        )
        api_err = HistoryAPI(_history=hl_err)
        with pytest.raises(RuntimeError, match="db write failed"):
            await api_err.replace_async([m_sys, m_sum], extra=variant)
        assert list(hl_err) == [m_sys, m_old]
        assert api_err.consume_pending_replace_messages() is None

        # 3. Cancellation propagates without mutating history.
        cancel_svc = _ActionSvc(fail=asyncio.CancelledError())
        hl_cancel = HistoryList(
            [m_sys, m_old],
            session_manager=cast(Any, SimpleNamespace(agent_run_action=cancel_svc)),
            history_key=key3,
        )
        with pytest.raises(asyncio.CancelledError):
            await hl_cancel.replace_all_async([m_sys, m_sum], replace_extra=variant)
        assert list(hl_cancel) == [m_sys, m_old]

        # 4. No persistence configured remains a safe no-op.
        hl_local = HistoryList([m_sys, m_old])
        await hl_local.replace_all_async([m_sys, m_sum], replace_extra=variant)
        assert list(hl_local) == [m_sys, m_sum]

    asyncio.run(_run())


def test_sliding_window_token_budget_consumed_vs_unread_oversized_tail():
    from pathlib import Path
    from unittest.mock import patch

    from nexau.archs.main_sub.execution.middleware.context_compaction.compact_stratigies.sliding_window import (
        SlidingWindowCompaction,
    )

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
        max_context_tokens=2_000,
        compact_prompt_path=prompt_path,
    )

    # 1. Consumed oversized newest group IS eligible to compress under token_budget.
    consumed_msgs = [
        Message(role=Role.SYSTEM, content=[TextBlock(text="sys")]),
        Message(role=Role.USER, content=[TextBlock(text="Analyze the audit skill")]),
        Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="tc_big", name="audit_skill_tool", input={})]),
        Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id="tc_big", content="guidance " * 500)]),
        Message(role=Role.ASSISTANT, content=[TextBlock(text="I have reviewed the guidance and completed step 1.")]),
    ]
    with patch.object(sw, "_generate_summary_safe", return_value="Concise summary of consumed guidance"):
        res_consumed = sw.compact(consumed_msgs)
    assert any(
        isinstance(b, TextBlock) and "Concise summary of consumed guidance" in b.text
        for m in res_consumed
        for b in m.content
    )

    # 2. Unread oversized newest group stays protected (not compressed).
    unread_msgs = consumed_msgs[:-1]
    with patch.object(sw, "_generate_summary_safe", return_value="Should not run"):
        res_unread = sw.compact(unread_msgs)
    assert res_unread == unread_msgs

    # 3. Fixed-iterations mode behavior remains unchanged (3 groups <= keep_iterations=3 -> no-op).
    sw_fixed = SlidingWindowCompaction(
        retention_mode="fixed_iterations",
        keep_iterations=3,
        max_context_tokens=2_000,
        compact_prompt_path=prompt_path,
    )
    with patch.object(sw_fixed, "_generate_summary_safe", return_value="Should not run"):
        res_fixed = sw_fixed.compact(consumed_msgs)
    assert res_fixed == consumed_msgs
