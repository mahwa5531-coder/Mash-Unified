"""Regression tests for P0 compaction and output-budget correctness fixes."""

from __future__ import annotations

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from nexau.archs.main_sub.execution.middleware.context_compaction.compact_stratigies.sliding_window import (
    SlidingWindowCompaction,
)
from nexau.archs.main_sub.execution.middleware.context_compaction.middleware import (
    ContextCompactionMiddleware,
)
from nexau.core.messages import ImageBlock, Message, Role, TextBlock


def _make_strategy(tmp_path: Path, max_context_tokens: int = 8192) -> SlidingWindowCompaction:
    prompt_file = tmp_path / "compact.md"
    prompt_file.write_text("Summarize concisely.", encoding="utf-8")
    return SlidingWindowCompaction(
        keep_iterations=1,
        max_context_tokens=max_context_tokens,
        compact_prompt_path=str(prompt_file),
    )


def test_inject_summary_preserves_multimodal_block_order(tmp_path: Path) -> None:
    strategy = _make_strategy(tmp_path)
    img = ImageBlock(base64="aGVsbG8=", mime_type="image/png")
    txt = TextBlock(text="Verify this invoice")
    user_msg = Message(role=Role.USER, content=[img, txt])

    result: list[Message] = []
    strategy._inject_summary(result, [[user_msg]], "Earlier work completed.")

    assert len(result) == 1
    assert result[0].metadata.get("isSummary") is True
    assert "isSummary" not in user_msg.metadata
    assert isinstance(result[0].content[0], ImageBlock)
    assert result[0].content[0].base64 == "aGVsbG8="
    assert isinstance(result[0].content[1], TextBlock)
    assert "Earlier work completed." in result[0].content[1].text
    assert result[0].content[1].text.endswith("Verify this invoice")


def test_inject_summary_preserves_image_only_message(tmp_path: Path) -> None:
    strategy = _make_strategy(tmp_path)
    img = ImageBlock(base64="aGVsbG8=", mime_type="image/png")
    user_msg = Message(role=Role.USER, content=[img])

    result: list[Message] = []
    strategy._inject_summary(result, [[user_msg]], "Earlier context.")

    assert len(result) == 1
    assert isinstance(result[0].content[0], TextBlock)
    assert "Earlier context." in result[0].content[0].text
    assert isinstance(result[0].content[1], ImageBlock)


def test_chunked_summary_raises_on_partial_chunk_failure_sync(tmp_path: Path) -> None:
    strategy = _make_strategy(tmp_path)
    msgs = [
        Message.user("Turn 1 " + ("x" * 200)),
        Message.assistant("Resp 1 " + ("y" * 200)),
        Message.user("Turn 2 " + ("x" * 200)),
        Message.assistant("Resp 2 " + ("y" * 200)),
    ]
    calls = {"n": 0}

    def fake_summary(_chunk: list[Message]) -> str:
        calls["n"] += 1
        if calls["n"] == 2:
            raise RuntimeError("transient chunk error")
        return "Summary part 1"

    strategy._generate_summary = MagicMock(side_effect=fake_summary)  # type: ignore[method-assign]

    with pytest.raises(RuntimeError, match="Incomplete chunked summarization"):
        strategy._chunked_summary(msgs, chunk_token_limit=120)


def test_chunked_summary_raises_on_partial_chunk_failure_async(tmp_path: Path) -> None:
    strategy = _make_strategy(tmp_path)
    msgs = [
        Message.user("Turn 1 " + ("x" * 200)),
        Message.assistant("Resp 1 " + ("y" * 200)),
        Message.user("Turn 2 " + ("x" * 200)),
        Message.assistant("Resp 2 " + ("y" * 200)),
    ]
    calls = {"n": 0}

    async def fake_summary(_chunk: list[Message]) -> str:
        calls["n"] += 1
        if calls["n"] == 2:
            raise RuntimeError("transient async chunk error")
        return "Summary part 1"

    strategy._generate_summary_async = AsyncMock(side_effect=fake_summary)  # type: ignore[method-assign]

    with pytest.raises(RuntimeError, match="Incomplete async chunked summarization"):
        asyncio.run(strategy._chunked_summary_async(msgs, chunk_token_limit=120))


def test_compact_keeps_original_when_summary_does_not_reduce_tokens(tmp_path: Path) -> None:
    strategy = _make_strategy(tmp_path)
    msgs = [
        Message(role=Role.SYSTEM, content=[TextBlock(text="System prompt")]),
        Message.user("hi"),
        Message.assistant("ok"),
        Message.user("next"),
        Message.assistant("done"),
    ]
    strategy._generate_summary_safe = MagicMock(return_value="very long bloated summary " * 50)  # type: ignore[method-assign]

    out = strategy.compact(msgs)
    assert out == msgs


def test_shrink_guard_rejects_fewer_messages_with_more_tokens() -> None:
    assert ContextCompactionMiddleware._has_meaningful_reduction(10, 3, 1000, 1200) is False
    assert ContextCompactionMiddleware._has_meaningful_reduction(10, 3, 1000, 1000) is False
    assert ContextCompactionMiddleware._has_meaningful_reduction(10, 3, 1000, 800) is True
    assert ContextCompactionMiddleware._has_meaningful_reduction(10, 3, None, 800) is True
    assert ContextCompactionMiddleware._has_meaningful_reduction(10, 10, None, None) is False


def test_compact_preserves_original_when_summary_fails_to_fallback(tmp_path: Path) -> None:
    strategy = _make_strategy(tmp_path)
    img = ImageBlock(base64="aGVsbG8=", mime_type="image/png")
    msgs = [
        Message(role=Role.SYSTEM, content=[TextBlock(text="System")]),
        Message(role=Role.USER, content=[img, TextBlock(text="first")]),
        Message.assistant("resp 1"),
        Message.user("second"),
        Message.assistant("resp 2"),
    ]

    def fail_summary(_messages: list[Message]) -> str:
        strategy._last_compact_used_fallback = True
        return "lossy truncated text"

    strategy._generate_summary_safe = MagicMock(side_effect=fail_summary)  # type: ignore[method-assign]
    out = strategy.compact(msgs)
    assert out == msgs
    assert any(isinstance(b, ImageBlock) for m in out for b in m.content)


def test_executor_passes_calculated_max_tokens_sync_and_async() -> None:
    executor_path = Path(__file__).resolve().parents[2] / "nexau" / "archs" / "main_sub" / "execution" / "executor.py"
    src = executor_path.read_text(encoding="utf-8")

    assert src.count("self._calculate_output_budget(current_prompt_tokens)") == 2
    assert "return min(desired_max_tokens, available_tokens), available_tokens" in src
    assert src.count("max_tokens=calculated_max_tokens,") == 2
    assert "if available_tokens <= 0 or available_tokens < minimum_required:" in src
    assert src.count("AgentStopReason.CONTEXT_TOKEN_LIMIT") >= 2
    assert "_ = max(1, min(desired_max_tokens, available_tokens))" not in src


def test_chat_session_prep_syncs_model_max_output_tokens() -> None:
    prep_path = Path(__file__).resolve().parents[3] / "connector" / "app" / "services" / "chat_session_prep.py"
    src = prep_path.read_text(encoding="utf-8")

    assert 'synced_out = (spec or {}).get("max_output_tokens") or runtime.get("max_output_tokens")' in src
    assert "if model_changed or target_max_tokens is not None:" in src
    assert "new_llm.max_tokens = target_max_tokens" in src


def test_empty_summary_raises_sync_and_async(tmp_path: Path) -> None:
    strategy = _make_strategy(tmp_path)
    fake_resp = MagicMock()
    fake_resp.content = "   "
    fake_caller = MagicMock()
    fake_caller.call_llm.return_value = fake_resp
    fake_caller.call_llm_async = AsyncMock(return_value=fake_resp)
    strategy._ensure_llm_caller = MagicMock(return_value=fake_caller)  # type: ignore[method-assign]

    with pytest.raises(RuntimeError, match="empty summary"):
        strategy._generate_summary([Message.user("hi")])
    with pytest.raises(RuntimeError, match="empty summary"):
        asyncio.run(strategy._generate_summary_async([Message.user("hi")]))


def test_middleware_drops_archive_hint_when_hint_erases_token_savings() -> None:
    mw = ContextCompactionMiddleware(
        max_context_tokens=100,
        auto_compact=True,
        compaction_strategy="llm_summary",
        keep_iterations=1,
    )
    orig = [Message.user("x" * 200), Message.assistant("y" * 200)]
    compact_only = [Message.user("short summary")]
    bloated_with_hint = [Message.user("short summary " + ("hint " * 150))]

    mw._compact_messages = MagicMock(return_value=compact_only)  # type: ignore[method-assign]
    mw._maybe_archive_compaction = MagicMock(return_value=bloated_with_hint)  # type: ignore[method-assign]
    mw.trigger_strategy = MagicMock()
    mw.trigger_strategy.should_compact.return_value = (True, "over threshold")

    from nexau.archs.main_sub.execution.hooks import BeforeModelHookInput

    hook_input = BeforeModelHookInput(agent_state=MagicMock(), max_iterations=10, current_iteration=1, messages=orig)
    result = mw.before_model(hook_input)
    assert result.messages == compact_only
    assert result.history_event is not None


def test_emergency_summarize_fn_rejects_empty_responses() -> None:
    mw = ContextCompactionMiddleware(
        max_context_tokens=1000,
        auto_compact=True,
        emergency_compact_enabled=True,
        compaction_strategy="llm_summary",
    )
    from nexau.archs.llm.llm_config import LLMConfig
    from nexau.archs.main_sub.execution.hooks import ModelCallParams

    params = ModelCallParams(
        messages=[Message.user("hello")],
        max_tokens=128,
        force_stop_reason=None,
        agent_state=None,
        tool_call_mode="structured",
        tools=None,
        api_params={},
        llm_config=LLMConfig(model="test-model", base_url="http://localhost:9999/v1", api_key="k"),
        openai_client=MagicMock(),
    )
    summarize_fn = mw._build_emergency_summarize_fn(params)
    with MagicMock() as mock_caller:
        from unittest.mock import patch

        with patch("nexau.archs.main_sub.execution.middleware.context_compaction.middleware.LLMCaller", return_value=mock_caller):
            summarize_fn = mw._build_emergency_summarize_fn(params)
            for bad_resp in (None, MagicMock(content=""), MagicMock(content="   \n\t  ")):
                mock_caller.call_llm.return_value = bad_resp
                with pytest.raises(RuntimeError, match="empty summary"):
                    summarize_fn([Message.user("hello")], "summarize", 128)
            mock_caller.call_llm.return_value = MagicMock(content="  Valid summary  ")
            assert summarize_fn([Message.user("hello")], "summarize", 128) == "Valid summary"


def test_wrap_model_call_rejects_over_budget_without_counting_or_archiving() -> None:
    mw = ContextCompactionMiddleware(
        max_context_tokens=50,
        auto_compact=True,
        emergency_compact_enabled=True,
        compaction_strategy="llm_summary",
    )
    from nexau.archs.main_sub.execution.hooks import ModelCallParams

    orig = [Message.user("x" * 400)]
    still_too_big = [Message.user("y" * 400)]
    mw.emergency_compaction_strategy = MagicMock()
    mw.emergency_compaction_strategy.name = "emergency_test"
    mw.emergency_compaction_strategy.compact.return_value = still_too_big
    mw._build_emergency_summarize_fn = MagicMock(return_value=lambda *a, **kw: "Summary")  # type: ignore[method-assign]
    mw._maybe_archive_compaction = MagicMock()  # type: ignore[method-assign]

    params = ModelCallParams(
        messages=orig, max_tokens=64, force_stop_reason=None, agent_state=None,
        tool_call_mode="structured", tools=None, api_params={},
    )

    def fail_overflow(_params: ModelCallParams):
        raise RuntimeError("context_length_exceeded")

    with pytest.raises(RuntimeError, match="exceeded after emergency compaction"):
        mw.wrap_model_call(params, fail_overflow)
    assert mw._compact_count == 0
    assert mw._total_messages_removed == 0
    mw._maybe_archive_compaction.assert_not_called()


def test_wrap_model_call_drops_archive_hint_when_hint_exceeds_limit() -> None:
    mw = ContextCompactionMiddleware(
        max_context_tokens=100,
        auto_compact=True,
        emergency_compact_enabled=True,
        compaction_strategy="llm_summary",
    )
    from nexau.archs.main_sub.execution.hooks import ModelCallParams

    orig = [Message.user("x" * 400), Message.assistant("y" * 400)]
    compact_only = [Message.user("short summary")]
    hint_too_big = [Message.user("short summary " + ("hint " * 150))]
    mw.emergency_compaction_strategy = MagicMock()
    mw.emergency_compaction_strategy.name = "emergency_test"
    mw.emergency_compaction_strategy.compact.return_value = compact_only
    mw._build_emergency_summarize_fn = MagicMock(return_value=lambda *a, **kw: "Summary")  # type: ignore[method-assign]
    mw._maybe_archive_compaction = MagicMock(return_value=hint_too_big)  # type: ignore[method-assign]

    seen: list[list[Message]] = []

    def fake_next(p: ModelCallParams):
        seen.append(p.messages)
        if len(seen) == 1:
            raise RuntimeError("context_length_exceeded")
        return "ok"

    params = ModelCallParams(
        messages=orig, max_tokens=64, force_stop_reason=None, agent_state=None,
        tool_call_mode="structured", tools=None, api_params={},
    )
    assert mw.wrap_model_call(params, fake_next) == "ok"
    assert seen[1] == compact_only
    assert mw._compact_count == 1
    assert mw._total_messages_removed == 1


def test_tool_result_compaction_preserves_outcome_unknown_block():
    from nexau.archs.main_sub.execution.middleware.context_compaction.compact_stratigies.compact_tool_result import (
        ToolResultCompaction,
    )
    from nexau.core.messages import MISSING_TOOL_RESULT_CONTENT, ToolResultBlock, ToolUseBlock

    messages = [
        Message.user("run command"),
        Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="t1", name="bash", input={"cmd": "ls"})]),
        Message(
            role=Role.TOOL,
            content=[
                ToolResultBlock(
                    tool_use_id="t1",
                    content=MISSING_TOOL_RESULT_CONTENT,
                    is_error=True,
                    outcome_unknown=True,
                )
            ],
        ),
        Message.assistant("step 2"),
        Message.assistant("step 3"),
    ]
    compacted = ToolResultCompaction(keep_iterations=1).compact(messages)
    tool_blocks = [
        b
        for m in compacted
        if m.role == Role.TOOL
        for b in m.content
        if isinstance(b, ToolResultBlock)
    ]
    assert len(tool_blocks) == 1
    assert tool_blocks[0].outcome_unknown is True
    assert tool_blocks[0].content == MISSING_TOOL_RESULT_CONTENT
