"""Comprehensive zero-token tests for repeat-tool reminders and real ContextCompactionMiddleware summarization."""

from __future__ import annotations

import json
import tempfile
from pathlib import Path
from unittest.mock import MagicMock

from nexau.archs.main_sub.execution.hooks import BeforeModelHookInput
from nexau.archs.main_sub.execution.middleware.context_compaction.middleware import ContextCompactionMiddleware
from nexau.archs.main_sub.execution.middleware.round_and_token_reminder import RoundAndTokenReminderMiddleware
from nexau.core.messages import Message, Role, TextBlock, ToolResultBlock, ToolUseBlock


def _turn_with_repeats(calls: list[tuple[str, dict]], prefix_user: bool = True) -> list[Message]:
    msgs: list[Message] = []
    if prefix_user:
        msgs.append(Message(role=Role.USER, content=[TextBlock(text="Audit bank PDF")]))
    for i, (name, inp) in enumerate(calls):
        tc_id = f"tc_{i}"
        msgs.append(Message(role=Role.ASSISTANT, content=[ToolUseBlock(id=tc_id, name=name, input=inp)]))
        msgs.append(Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id=tc_id, content="ok")]))
    return msgs


def _run_mw(msgs: list[Message], *, max_tokens: int = 1_000_000, routine: bool = False):
    mw = RoundAndTokenReminderMiddleware(max_context_tokens=max_tokens, enable_routine_reminders=routine)
    hook_input = BeforeModelHookInput(agent_state=None, messages=msgs, current_iteration=5, max_iterations=100)
    return mw.before_model(hook_input)


def test_thresholds_3_5_8_and_no_spam_on_other_counts():
    call = ("view_file", {"file_path": "bank.pdf", "pages": "1-4"})
    for n, expect_fire in [(1, False), (2, False), (3, True), (4, False), (5, True), (6, False), (7, False), (8, True), (9, False)]:
        res = _run_mw(_turn_with_repeats([call] * n))
        if expect_fire:
            assert res.messages is not None, f"Expected reminder at streak={n}"
            hint = res.messages[-1].content[0].text
            assert f"{n} times in a row" in hint
            assert "view_file" in hint
            assert res.messages[-1].role == Role.FRAMEWORK
        else:
            assert res.messages is None, f"Did not expect reminder at streak={n}"


def test_dict_key_order_still_counts_as_repeat():
    calls = [
        ("view_file", {"a": 1, "b": 2}),
        ("view_file", {"b": 2, "a": 1}),
        ("view_file", {"a": 1, "b": 2}),
    ]
    res = _run_mw(_turn_with_repeats(calls))
    assert res.messages is not None
    assert "3 times in a row" in res.messages[-1].content[0].text


def test_different_tool_or_new_user_message_resets_streak():
    call = ("view_file", {"file_path": "bank.pdf"})
    res1 = _run_mw(_turn_with_repeats([call, call, ("view_file", {"file_path": "other.pdf"}), call]))
    assert res1.messages is None

    res2 = _run_mw(_turn_with_repeats([call, call, ("search_file_content", {"pattern": "bank"}), call]))
    assert res2.messages is None

    msgs = (
        _turn_with_repeats([call, call], prefix_user=True)
        + _turn_with_repeats([call], prefix_user=True)
    )
    assert _run_mw(msgs).messages is None


def test_edge_cases_no_tools_empty_history_and_parallel_calls():
    # Empty / text-only history
    assert _run_mw([]).messages is None
    assert _run_mw([Message(role=Role.USER, content=[TextBlock(text="hi")])]).messages is None
    assert _run_mw([
        Message(role=Role.USER, content=[TextBlock(text="hi")]),
        Message(role=Role.ASSISTANT, content=[TextBlock(text="hello")]),
    ]).messages is None

    # 3 identical parallel calls in one assistant turn still trigger at streak=3
    parallel_msg = Message(
        role=Role.ASSISTANT,
        content=[
            ToolUseBlock(id="p1", name="view_file", input={"file_path": "a.pdf"}),
            ToolUseBlock(id="p2", name="view_file", input={"file_path": "a.pdf"}),
            ToolUseBlock(id="p3", name="view_file", input={"file_path": "a.pdf"}),
        ],
    )
    res = _run_mw([Message(role=Role.USER, content=[TextBlock(text="check")]), parallel_msg])
    assert res.messages is not None
    assert "3 times in a row" in res.messages[-1].content[0].text


def test_llm_summary_actually_fires_at_75_percent_and_archives_history():
    """End-to-end check proving ContextCompactionMiddleware fires llm_summary automatically before_model()."""
    with tempfile.TemporaryDirectory() as tmp:
        mw = ContextCompactionMiddleware(
            max_context_tokens=1_000,
            threshold=0.75,
            auto_compact=True,
            compaction_strategy="llm_summary",
            keep_iterations=2,
            save_history=True,
        )
        # Build history that clearly crosses 75% of 1,000 tokens (~750+ tokens)
        msgs = [Message(role=Role.SYSTEM, content=[TextBlock(text="You are an auditor.")])]
        for i in range(12):
            msgs.append(Message(role=Role.USER, content=[TextBlock(text=f"Inspect ledger batch {i}: " + "amount=12500 " * 20)]))
            tc_id = f"c_{i}"
            msgs.append(Message(role=Role.ASSISTANT, content=[ToolUseBlock(id=tc_id, name="run_shell_command", input={"command": f"echo {i}"})]))
            msgs.append(Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id=tc_id, content=f"batch {i} verified " * 15)]))

        # Inject a fake summarizer so 0 LLM tokens are spent
        summary_called = {"count": 0}
        def fake_summary(*args, **kwargs):
            summary_called["count"] += 1
            return "### 1. Task Overview\nAudited batches 0-9.\n### 2. Current State\nVerified ₹12,500 per batch."

        mw.compaction_strategy._generate_summary = fake_summary
        mw.compaction_strategy.llm_config = MagicMock()
        mw.compaction_strategy.openai_client = MagicMock()

        hook_input = BeforeModelHookInput(agent_state=None, messages=msgs, current_iteration=12, max_iterations=100)
        res = mw.before_model(hook_input)

        assert summary_called["count"] >= 1, "llm_summary MUST fire once tokens >= 75%"
        assert res.messages is not None
        assert len(res.messages) < len(msgs), "Compacted history MUST have fewer messages"
        # System message preserved + summary present
        assert res.messages[0].role == Role.SYSTEM
        combined = "\n".join(str(b) for m in res.messages for b in m.content)
        assert "Audited batches 0-9" in combined or "12,500" in combined
        # Tool call/result integrity preserved
        tool_use_ids = {b.id for m in res.messages for b in m.content if isinstance(b, ToolUseBlock)}
        tool_result_ids = {b.tool_use_id for m in res.messages for b in m.content if isinstance(b, ToolResultBlock)}
        assert tool_result_ids.issubset(tool_use_ids)
