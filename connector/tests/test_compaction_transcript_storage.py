"""Verify compaction preserves the original action rows after reopening SQLite."""

import asyncio

from nexau.archs.session.agent_run_action_service import AgentRunActionKey, AgentRunActionService
from nexau.archs.session.models import AgentRunActionModel
from nexau.archs.session.orm import ComparisonFilter, SQLDatabaseEngine
from nexau.core.messages import Message, Role, ToolResultBlock, ToolUseBlock
from app.services.session_transcript import load_session_transcript


def test_compaction_preserves_original_actions_after_reopen(tmp_path):
    async def exercise():
        url = f"sqlite+aiosqlite:///{tmp_path / 'history.db'}"
        key = AgentRunActionKey(user_id="default_user", session_id="session", agent_id="root")
        fields = dict(user_id=key.user_id, session_id=key.session_id, agent_id=key.agent_id, root_run_id="run")
        db = SQLDatabaseEngine.from_url(url)
        try:
            await db.setup_models([AgentRunActionModel])
            await db.create(AgentRunActionModel.create_run_start(run_id="run", **fields))
            await db.create(AgentRunActionModel.create_append(
                run_id="run", messages=[Message.user("Original request"), Message.assistant("Original answer")], **fields,
            ))
            await db.create(AgentRunActionModel.create_run_end(run_id="run", status="ok", **fields))
            await db.create(AgentRunActionModel.create_replace_compact_auto(
                run_id="compaction", messages=[Message.user("Continuation summary")], **fields,
            ))
        finally:
            await db._engine.dispose()

        reopened = SQLDatabaseEngine.from_url(url)
        try:
            rows = await reopened.find_many(AgentRunActionModel, filters=ComparisonFilter.eq("session_id", key.session_id))
            original = next(row for row in rows if row.action_type == "append")
            assert [message.get_text_content() for message in original.append_messages] == ["Original request", "Original answer"]
            assert any(row.action_type == "replace" for row in rows)
            service = AgentRunActionService(engine=reopened)
            active = await service.load_messages(key=key)
            assert [message.get_text_content() for message in active] == ["Continuation summary"]
            transcript = await load_session_transcript(reopened, session_id=key.session_id)
            visible_text = [line["content"] for line in transcript["lines"]]
            assert visible_text == ["Original request", "Original answer"]
            assert "Continuation summary" not in visible_text
            assert transcript["total"] == 2
        finally:
            await reopened._engine.dispose()

    asyncio.run(exercise())


def test_transcript_marks_a_run_without_run_end_as_interrupted(tmp_path):
    async def exercise():
        url = f"sqlite+aiosqlite:///{tmp_path / 'interrupted.db'}"
        fields = dict(
            user_id="default_user",
            session_id="interrupted_session",
            agent_id="root",
            run_id="unfinished_run",
            root_run_id="unfinished_run",
        )
        db = SQLDatabaseEngine.from_url(url)
        try:
            await db.setup_models([AgentRunActionModel])
            await db.create(AgentRunActionModel.create_run_start(**fields))
            await db.create(AgentRunActionModel.create_append(
                **fields,
                messages=[Message.user("Do the work"), Message.assistant("Partial result")],
            ))
            transcript = await load_session_transcript(db, session_id="interrupted_session")
            assistant = next(line for line in transcript["lines"] if line["role"] == "assistant")
            assert assistant["status"] == "interrupted"
            assert "runtime stopped" in assistant["error"].lower()
        finally:
            await db._engine.dispose()

    asyncio.run(exercise())


def test_display_projection_applies_undo_and_user_clear(tmp_path):
    async def exercise():
        url = f"sqlite+aiosqlite:///{tmp_path / 'display-actions.db'}"
        fields = dict(user_id="default_user", session_id="display_session", agent_id="root", root_run_id="root")
        db = SQLDatabaseEngine.from_url(url)
        try:
            await db.setup_models([AgentRunActionModel])
            await db.create(AgentRunActionModel.create_append(
                run_id="kept_run", messages=[Message.user("Keep this turn")], **fields,
            ))
            await db.create(AgentRunActionModel.create_replace_compact_auto(
                run_id="compact_before_undo", messages=[Message.user("Internal summary one")], **fields,
            ))
            await db.create(AgentRunActionModel.create_append(
                run_id="undone_run", messages=[Message.user("Remove this turn")], **fields,
            ))
            await db.create(AgentRunActionModel.create_undo(
                run_id="undo_run", undo_before_run_id="undone_run", **fields,
            ))
            await db.create(AgentRunActionModel.create_append(
                run_id="after_undo", messages=[Message.user("Keep this later turn")], **fields,
            ))
            await db.create(AgentRunActionModel.create_replace_compact_manual(
                run_id="compact_after_undo", messages=[Message.user("Internal summary two")], **fields,
            ))
            await db.create(AgentRunActionModel.create_replace_user_clear(
                run_id="clear_run", messages=[], **fields,
            ))
            await db.create(AgentRunActionModel.create_append(
                run_id="after_clear", messages=[Message.user("Keep after clear")], **fields,
            ))

            visible = await AgentRunActionService(engine=db).load_display_messages(
                key=AgentRunActionKey(user_id="default_user", session_id="display_session", agent_id="root"),
            )
            assert [message.get_text_content() for message in visible] == ["Keep after clear"]
        finally:
            await db._engine.dispose()

    asyncio.run(exercise())


def test_missing_tool_result_is_marked_unknown_in_model_context_and_transcript(tmp_path):
    async def exercise():
        url = f"sqlite+aiosqlite:///{tmp_path / 'unknown-tool-result.db'}"
        fields = dict(
            user_id="default_user",
            session_id="unknown_tool_session",
            agent_id="root",
            run_id="stopped_run",
            root_run_id="stopped_run",
        )
        tool_call = ToolUseBlock(id="call_side_effect", name="write_file", input={"path": "report.txt"})
        db = SQLDatabaseEngine.from_url(url)
        try:
            await db.setup_models([AgentRunActionModel])
            await db.create(AgentRunActionModel.create_run_start(**fields))
            await db.create(AgentRunActionModel.create_append(
                **fields,
                messages=[
                    Message.user("Create the report"),
                    Message(role=Role.ASSISTANT, content=[tool_call]),
                ],
            ))

            model_messages = await AgentRunActionService(engine=db).load_messages(
                key=AgentRunActionKey("default_user", "unknown_tool_session", "root"),
            )
            unknown_result = next(
                block for message in model_messages for block in message.content
                if isinstance(block, ToolResultBlock) and block.tool_use_id == "call_side_effect"
            )
            assert unknown_result.outcome_unknown is True
            assert "outcome_unknown" not in unknown_result.model_dump()
            assert "Verify the current state before repeating" in str(unknown_result.content)

            transcript = await load_session_transcript(db, session_id="unknown_tool_session")
            assistant = next(line for line in transcript["lines"] if line["role"] == "assistant")
            tool = assistant["tools"][0]
            assert tool["status"] == "unknown"
            assert "verify current state before retrying" in tool["toolSummary"].lower()
            assert "may have completed" in tool["output"].lower()
        finally:
            await db._engine.dispose()

    asyncio.run(exercise())
