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
    assert strategy.retention_mode == "token_budget"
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
    # Under a realistic tight budget (so Question 0 exceeds the 12% tail), token_budget compresses Question 0.
    strategy.max_context_tokens = 16000
    with patch.object(strategy, "_generate_summary_safe", return_value="Earlier work summary"):
        result = strategy.compact(messages)
    assert result[0] == messages[0]
    assert result[-1] == messages[-1]
    assert any(
        isinstance(block, TextBlock) and "Earlier work summary" in block.text
        for message in result
        for block in message.content
    )
    assert any(
        isinstance(block, TextBlock) and "Question 3" in block.text
        for message in result
        for block in message.content
    )


def test_compaction_preserves_audit_mutation_results():
    """Old observations can compact while audit writes and recent evidence remain exact."""
    from nexau.core.messages import Message, Role, TextBlock, ToolResultBlock, ToolUseBlock
    from nexau.archs.main_sub.execution.middleware.context_compaction.compact_stratigies.compact_tool_result import (
        ToolResultCompaction,
    )
    strategy = ToolResultCompaction(
        keep_iterations=2,
        compactable_tools=frozenset({"audit_skill_tool", "view_file"}),
    )

    messages = [
        Message(role=Role.SYSTEM, content=[TextBlock(text="Audit system instructions")]),
        Message(role=Role.USER, content=[TextBlock(text="Prepare the audit evidence")]),
        Message(role=Role.ASSISTANT, content=[
            ToolUseBlock(id="call_observe", name="audit_skill_tool", input={}),
            ToolUseBlock(id="call_write", name="write_file", input={"path": "working_paper.md"}),
            ToolUseBlock(id="call_replace", name="replace_file_content", input={"path": "working_paper.md"}),
            ToolUseBlock(id="call_report", name="create_audit_report", input={"path": "audit_report.md"}),
        ]),
        Message(role=Role.TOOL, content=[
            ToolResultBlock(tool_use_id="call_observe", content="Old read-only audit observations " * 150, is_error=False),
            ToolResultBlock(tool_use_id="call_write", content="Successfully wrote working_paper.md", is_error=False),
            ToolResultBlock(tool_use_id="call_replace", content="Successfully replaced 2 sections", is_error=False),
            ToolResultBlock(tool_use_id="call_report", content="Created audit_report.md", is_error=False),
        ]),
        Message(role=Role.USER, content=[TextBlock(text="Verify the final evidence")]),
        Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="call_recent", name="view_file", input={"path": "working_paper.md"})]),
        Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id="call_recent", content="Recent audit evidence", is_error=False)]),
        Message(role=Role.USER, content=[TextBlock(text="Check the report again")]),
        Message(role=Role.ASSISTANT, content=[ToolUseBlock(id="call_report_recent", name="view_file", input={"path": "audit_report.md"})]),
        Message(role=Role.TOOL, content=[ToolResultBlock(tool_use_id="call_report_recent", content="Report contents verified", is_error=False)]),
        Message(role=Role.ASSISTANT, content=[TextBlock(text="Review complete")]),
    ]

    compacted = strategy.compact(messages)

    def result(tool_id: str) -> ToolResultBlock:
        return next(
            block for message in compacted if message.role == Role.TOOL
            for block in message.content
            if isinstance(block, ToolResultBlock) and block.tool_use_id == tool_id
        )

    assert result("call_observe").content == "Tool call result has been compacted"
    assert result("call_observe").raw_output == {"result": "Old read-only audit observations " * 150}
    assert result("call_write").content == "Successfully wrote working_paper.md"
    assert result("call_replace").content == "Successfully replaced 2 sections"
    assert result("call_report").content == "Created audit_report.md"
    assert result("call_report_recent").content == "Report contents verified"
    assert any(
        isinstance(block, TextBlock) and "Audit system instructions" in block.text
        for message in compacted for block in message.content
    )


def test_stop_agent_bridge_returns_500_on_error_without_dropping_lock():
    import asyncio
    from unittest.mock import AsyncMock, MagicMock, patch

    import pytest
    from fastapi import HTTPException

    from app.routers import chat as chat_router

    failing_server = MagicMock()
    failing_server.handle_stop_request = AsyncMock(side_effect=RuntimeError("stop boom"))
    fake_engine = MagicMock()
    fake_engine.delete = AsyncMock()

    with (
        patch.object(chat_router, "get_sse_server", return_value=failing_server),
        patch.object(chat_router, "get_engine", return_value=fake_engine),
    ):
        with pytest.raises(HTTPException) as exc_info:
            asyncio.run(chat_router.stop_agent_bridge(session_id="sess_stop_err"))

    assert exc_info.value.status_code == 500
    assert "stop boom" in exc_info.value.detail
    fake_engine.delete.assert_not_awaited()


def test_undo_session_turn_returns_500_on_database_error():
    import asyncio
    from unittest.mock import AsyncMock, MagicMock

    import pytest
    from fastapi import HTTPException

    from app.services.session_lifecycle import undo_session_turn

    failing_engine = MagicMock()
    failing_engine.find_many = AsyncMock(side_effect=RuntimeError("db down"))

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(undo_session_turn(failing_engine, session_id="sess_undo_err"))

    assert exc_info.value.status_code == 500
    assert "db down" in exc_info.value.detail
