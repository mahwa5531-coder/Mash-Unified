"""Zero-token regression tests for Option A compaction (llm_summary + message-overflow recovery + 8192/4096/1024 pruning)."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import MagicMock

import yaml

from nexau.archs.main_sub.execution.hooks import ModelCallParams
from nexau.archs.main_sub.execution.middleware.context_compaction.compact_stratigies.sliding_window import (
    SlidingWindowCompaction,
)
from nexau.archs.main_sub.execution.middleware.context_compaction.middleware import ContextCompactionMiddleware
from nexau.archs.main_sub.execution.middleware.long_tool_output import LongToolOutputMiddleware
from nexau.core.messages import Message, Role, TextBlock, ToolResultBlock, ToolUseBlock


def _build_tool_heavy_history(rounds: int) -> list[Message]:
    msgs: list[Message] = [Message(role=Role.SYSTEM, content=[TextBlock(text="You are an auditor.")])]
    for i in range(rounds):
        msgs.append(Message.user(f"Check voucher batch {i}"))
        tc_id = f"call_{i}"
        msgs.append(
            Message(
                role=Role.ASSISTANT,
                content=[ToolUseBlock(id=tc_id, name="run_shell_command", input={"command": f"echo {i}"})],
            )
        )
        msgs.append(
            Message(
                role=Role.TOOL,
                content=[ToolResultBlock(tool_use_id=tc_id, content=f"batch {i} ok " * 20)],
            )
        )
        msgs.append(Message(role=Role.ASSISTANT, content=[TextBlock(text=f"Batch {i} verified.")]))
    return msgs


def test_messages_exceed_256_triggers_emergency_compaction_and_retries_once():
    mw = ContextCompactionMiddleware(
        max_context_tokens=100_000,
        auto_compact=True,
        emergency_compact_enabled=True,
        compaction_strategy="llm_summary",
    )
    assert mw._is_context_overflow_error(
        RuntimeError("Error code: 400 - {'error': {'code': 'INVALID_REQUEST', 'message': 'messages exceed the maximum of 256'}}")
    )

    msgs = _build_tool_heavy_history(70)  # 281 messages
    calls = {"n": 0}

    def fake_call_next(params: ModelCallParams):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("Error code: 400 - {'error': {'code': 'INVALID_REQUEST', 'message': 'messages exceed the maximum of 256'}}")
        assert len(params.messages) < len(msgs)
        return "recovered_ok"

    params = ModelCallParams(
        messages=msgs,
        max_tokens=1024,
        force_stop_reason=None,
        agent_state=None,
        tool_call_mode="structured",
        tools=[],
        api_params={},
    )
    mw._build_emergency_summarize_fn = MagicMock(return_value=lambda *a, **kw: "Summary")
    mw.emergency_compaction_strategy = MagicMock()
    mw.emergency_compaction_strategy.name = "emergency_test"
    mw.emergency_compaction_strategy.compact.return_value = [msgs[0], Message.user("[Summary]"), *msgs[-4:]]

    assert mw.wrap_model_call(params, fake_call_next) == "recovered_ok"
    assert calls["n"] == 2
    mw.emergency_compaction_strategy.compact.assert_called_once()


def test_llm_summary_compacts_history_and_preserves_tool_pairs():
    mw = ContextCompactionMiddleware(
        max_context_tokens=1_000_000,
        auto_compact=True,
        compaction_strategy="llm_summary",
        keep_iterations=2,
    )
    assert isinstance(mw.compaction_strategy, SlidingWindowCompaction)
    msgs = _build_tool_heavy_history(15)  # 61 messages
    mw.compaction_strategy._summarize_with_llm = MagicMock(return_value="Summary of earlier batches.")
    mw.compaction_strategy.llm_config = MagicMock()
    mw.compaction_strategy.openai_client = MagicMock()

    compacted = mw.compaction_strategy.compact(msgs)
    assert len(compacted) < len(msgs)
    tool_use_ids = {b.id for m in compacted for b in m.content if isinstance(b, ToolUseBlock)}
    tool_result_ids = {b.tool_use_id for m in compacted for b in m.content if isinstance(b, ToolResultBlock)}
    assert tool_result_ids.issubset(tool_use_ids)


def test_main_agent_yaml_uses_option_a_defaults():
    cfg_path = Path(__file__).resolve().parents[3] / "connector" / "app" / "resources" / "main_agent.yaml"
    raw = cfg_path.read_text(encoding="utf-8")
    # Check raw values directly without evaluating ${env:...} syntax
    assert 'compaction_strategy: "llm_summary"' in raw
    assert "max_messages_before_summary" not in raw
    assert "max_output_chars: 8192" in raw
    assert "head_chars: 4096" in raw
    assert "tail_chars: 1024" in raw

    mw = LongToolOutputMiddleware(max_output_chars=8192, head_lines=50, tail_lines=30, head_chars=4096, tail_chars=1024)
    assert mw.max_output_chars == 8192
    assert mw.head_chars == 4096
    assert mw.tail_chars == 1024
