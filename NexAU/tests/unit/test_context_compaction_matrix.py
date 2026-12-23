"""Exercise automatic compaction at its token boundary across hook inputs."""

from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from nexau.archs.main_sub.execution.hooks import AfterModelHookInput, BeforeModelHookInput
from nexau.archs.main_sub.execution.middleware.context_compaction import ContextCompactionMiddleware
from nexau.archs.main_sub.execution.model_response import ModelResponse
from nexau.core.messages import Message, Role, ToolUseBlock
from nexau.core.usage import TokenUsage


@pytest.mark.parametrize("auto", [False, True])
@pytest.mark.parametrize("tokens", [749, 750, 751])
@pytest.mark.parametrize(
    ("phase", "usage", "tool_call"),
    [
        ("before", "local", False),
        ("after", "local", False),
        ("after", "local", True),
        ("after", "reported", False),
        ("after", "reported", True),
        ("after", "reported_write", False),
        ("after", "reported_write", True),
    ],
)
def test_automatic_compaction_boundary(auto, tokens, phase, usage, tool_call):
    messages = [
        Message.user("Continue the task"),
        Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="call", name="read", input={})])
        if tool_call else Message.assistant("Done"),
    ]
    counter = Mock()
    counter.count_tokens.side_effect = lambda msgs, tools=None: tokens if len(msgs) == 2 else 100
    middleware = ContextCompactionMiddleware(
        token_counter=counter,
        max_context_tokens=1000,
        threshold=0.75,
        auto_compact=auto,
        compaction_strategy="llm_summary",
        save_history=False,
    )
    summary = [Message.user("Summary")]
    middleware._compact_messages = Mock(return_value=summary)
    args = dict(agent_state=None, messages=messages, current_iteration=1, max_iterations=None)
    if phase == "before":
        result = middleware.before_model(BeforeModelHookInput(**args))
    else:
        response = (
            ModelResponse(
                role="assistant",
                content="",
                usage=TokenUsage(
                    input_tokens=tokens - 100,
                    cache_read_tokens=100 if usage == "reported" else 0,
                    cache_creation_tokens=100 if usage == "reported_write" else 0,
                ),
            )
            if usage in ("reported", "reported_write") else None
        )
        result = middleware.after_model(AfterModelHookInput(**args, model_response=response))

    expected = auto and tokens >= 750 and (phase == "before" or tool_call)
    assert (result.history_event is not None) == expected
    assert middleware._compact_messages.call_count == int(expected)
    assert result.messages == (summary if expected else None)
    assert len(messages) == 2


def test_post_call_unavailable_token_estimate_preserves_history():
    counter = Mock()
    counter.count_tokens.side_effect = RuntimeError("tokenizer unavailable")
    middleware = ContextCompactionMiddleware(
        token_counter=counter,
        max_context_tokens=1000,
        auto_compact=True,
        compaction_strategy="llm_summary",
        save_history=False,
    )
    middleware._compact_messages = Mock()
    messages = [
        Message.user("Continue"),
        Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="call", name="read", input={})]),
    ]
    result = middleware.after_model(
        AfterModelHookInput(agent_state=None, messages=messages, current_iteration=1, max_iterations=None)
    )
    assert result.messages is None
    assert result.history_event is None
    middleware._compact_messages.assert_not_called()


@pytest.mark.parametrize("phase", ["before_model", "after_model"])
@pytest.mark.parametrize("fallback", [False, True])
def test_no_reduction_reports_failed_summary_without_replacing_history(phase, fallback):
    counter = Mock()
    counter.count_tokens.return_value = 900
    middleware = ContextCompactionMiddleware(
        token_counter=counter,
        max_context_tokens=1000,
        threshold=0.75,
        compaction_strategy="llm_summary",
        save_history=False,
    )
    middleware.compaction_strategy._last_compact_used_fallback = fallback
    middleware._compact_messages = Mock(side_effect=lambda messages: list(messages))
    events = []
    middleware._event_emitter = events.append
    messages = [
        Message.user("Continue"),
        Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="call", name="read", input={})]),
    ]
    args = dict(
        agent_state=SimpleNamespace(run_id="test-run", global_storage=None),
        messages=messages, current_iteration=1, max_iterations=None,
    )
    result = (
        middleware.before_model(BeforeModelHookInput(**args))
        if phase == "before_model"
        else middleware.after_model(AfterModelHookInput(**args))
    )
    assert result.messages is None and result.history_event is None
    assert len(events) == 2
    assert events[-1].phase == phase
    assert events[-1].success is not fallback
    assert events[-1].fallback is fallback
    assert bool(events[-1].error) is fallback


def test_reported_usage_does_not_make_unchanged_history_look_compacted():
    counter = Mock()
    counter.count_tokens.return_value = 500
    middleware = ContextCompactionMiddleware(
        token_counter=counter, max_context_tokens=1000, threshold=0.75,
        compaction_strategy="llm_summary", save_history=False,
    )
    middleware.compaction_strategy._last_compact_used_fallback = True
    middleware._compact_messages = Mock(side_effect=lambda messages: list(messages))
    events = []
    middleware._event_emitter = events.append
    messages = [
        Message.user("Continue"),
        Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="call", name="read", input={})]),
    ]
    result = middleware.after_model(AfterModelHookInput(
        agent_state=SimpleNamespace(run_id="test-run", global_storage=None),
        messages=messages, current_iteration=1, max_iterations=None,
        model_response=ModelResponse(role="assistant", content="", usage=TokenUsage(input_tokens=950)),
    ))
    assert result.history_event is None and result.messages is None
    assert events[-1].success is False and events[-1].fallback is True


@pytest.mark.parametrize(("compacted_tokens", "accepted"), [(400, True), (600, False)])
def test_post_call_shrink_uses_comparable_local_estimates(compacted_tokens, accepted):
    messages = [
        Message.user("Continue"),
        Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="call", name="read", input={})]),
    ]
    summary = [Message.user("Summary")]
    counter = Mock()
    counter.count_tokens.side_effect = lambda msgs, tools=None: 500 if len(msgs) == 2 else compacted_tokens
    middleware = ContextCompactionMiddleware(
        token_counter=counter, max_context_tokens=1000, threshold=0.75,
        compaction_strategy="llm_summary", save_history=False,
    )
    middleware._compact_messages = Mock(return_value=summary)
    result = middleware.after_model(AfterModelHookInput(
        agent_state=None, messages=messages, current_iteration=1, max_iterations=None,
        model_response=ModelResponse(role="assistant", content="", usage=TokenUsage(input_tokens=950)),
    ))
    assert (result.history_event is not None) is accepted
