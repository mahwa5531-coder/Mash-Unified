"""Self-check verification for single source of truth in LLM config & context window propagation."""

from pathlib import Path

from nexau.archs.main_sub.execution.middleware.context_compaction import (
    ContextCompactionMiddleware,
)
from nexau.archs.main_sub.execution.middleware.round_and_token_reminder import (
    RoundAndTokenReminderMiddleware,
)
from nexau.archs.main_sub.utils.common import load_yaml_text_with_vars

from nexau import Agent, AgentConfig


def test_yaml_env_fallback_resolution():
    """Verify load_yaml_text_with_vars supports ${env.VAR:-default} fallback."""
    raw_yaml = """
    model: ${env.NON_EXISTENT_TEST_MODEL:-fallback/model-v1}
    max_tokens: ${env.NON_EXISTENT_TEST_TOKENS:-65536}
    """
    parsed = load_yaml_text_with_vars(raw_yaml, base_dir=Path("."))
    assert parsed["model"] == "fallback/model-v1"
    assert parsed["max_tokens"] == 65536


def test_yaml_env_override_resolution(monkeypatch):
    """Verify load_yaml_text_with_vars uses env variable over default."""
    monkeypatch.setenv("TEST_OVERRIDE_MODEL", "custom/fast-model")
    raw_yaml = """
    model: ${env.TEST_OVERRIDE_MODEL:-fallback/model-v1}
    """
    parsed = load_yaml_text_with_vars(raw_yaml, base_dir=Path("."))
    assert parsed["model"] == "custom/fast-model"


def test_main_agent_context_propagation():
    """Verify main_agent.yaml propagates single context window to all middlewares."""
    manifest_path = Path(__file__).resolve().parent.parent / "app" / "resources" / "main_agent.yaml"
    cfg = AgentConfig.from_yaml(manifest_path)

    # Context limit is cleanly parsed
    assert cfg.max_context_tokens > 0

    # Instantiate Agent and verify middlewares dynamically inherit the limit
    agent = Agent(config=cfg)

    compaction_mw = next(m for m in agent.executor.middleware_manager.middlewares if isinstance(m, ContextCompactionMiddleware))
    reminder_mw = next(m for m in agent.executor.middleware_manager.middlewares if isinstance(m, RoundAndTokenReminderMiddleware))

    assert compaction_mw.max_context_tokens == cfg.max_context_tokens
    assert reminder_mw.max_context_tokens == cfg.max_context_tokens


def test_dynamic_context_window_override():
    """Verify updating max_context_tokens on AgentConfig propagates to all middlewares."""
    manifest_path = Path(__file__).resolve().parent.parent / "app" / "resources" / "main_agent.yaml"
    cfg = AgentConfig.from_yaml(manifest_path)
    cfg.max_context_tokens = 256000

    agent = Agent(config=cfg)

    compaction_mw = next(m for m in agent.executor.middleware_manager.middlewares if isinstance(m, ContextCompactionMiddleware))
    reminder_mw = next(m for m in agent.executor.middleware_manager.middlewares if isinstance(m, RoundAndTokenReminderMiddleware))

    assert compaction_mw.max_context_tokens == 256000
    assert reminder_mw.max_context_tokens == 256000


def test_main_agent_summary_and_tool_output_configuration(monkeypatch):
    """Check the configured summary strategy, trigger and tool output limits."""
    from unittest.mock import patch

    from nexau.archs.main_sub.execution.middleware.context_compaction.compact_stratigies.sliding_window import (
        SlidingWindowCompaction,
    )
    from nexau.archs.main_sub.execution.middleware.long_tool_output import LongToolOutputMiddleware
    from nexau.core.messages import Message, Role, TextBlock

    monkeypatch.delenv("COMPACTION_THRESHOLD", raising=False)
    monkeypatch.delenv("COMPACTION_KEEP_ITERATIONS", raising=False)
    manifest_path = Path(__file__).resolve().parent.parent / "app" / "resources" / "main_agent.yaml"
    cfg = AgentConfig.from_yaml(manifest_path)
    agent = Agent(config=cfg)
    middlewares = agent.executor.middleware_manager.middlewares
    compaction = next(m for m in middlewares if isinstance(m, ContextCompactionMiddleware))
    outputs = next(m for m in middlewares if isinstance(m, LongToolOutputMiddleware))
    strategy = compaction.compaction_strategy
    assert isinstance(strategy, SlidingWindowCompaction)
    assert strategy.keep_iterations == 3
    assert compaction.emergency_compact_enabled
    trigger = compaction.trigger_strategy
    assert trigger.threshold == 0.75
    assert not trigger.should_compact([], int(cfg.max_context_tokens * 0.5), cfg.max_context_tokens)[0]
    assert trigger.should_compact([], int(cfg.max_context_tokens * 0.8), cfg.max_context_tokens)[0]
    assert outputs.max_output_chars == 8192
    assert "audit_skill_tool" in outputs._bypass_tool_names

    messages = [Message(role=Role.SYSTEM, content=[TextBlock(text="System")])]
    for i in range(4):
        question = f"Question {i}" + (" supporting evidence" * 500 if i == 0 else "")
        messages.append(Message(role=Role.USER, content=[TextBlock(text=question)]))
        messages.append(Message(role=Role.ASSISTANT, content=[TextBlock(text=f"Answer {i}")]))
    with patch.object(strategy, "_generate_summary_safe", return_value="Earlier work summary"):
        result = strategy.compact(messages)
    assert result[0] == messages[0]
    assert result[-5:] == messages[-5:]
    assert result[-6].id == messages[-6].id
    assert "Question 1" in result[-6].content[0].text
    assert any(
        isinstance(block, TextBlock) and "Earlier work summary" in block.text
        for message in result
        for block in message.content
    )
