"""Verify compaction preserves the original action rows after reopening SQLite."""

import asyncio

from nexau.archs.session.agent_run_action_service import AgentRunActionKey, AgentRunActionService
from nexau.archs.session.models import AgentRunActionModel
from nexau.archs.session.orm import ComparisonFilter, SQLDatabaseEngine
from nexau.core.messages import Message


def test_compaction_preserves_original_actions_after_reopen(tmp_path):
    async def exercise():
        url = f"sqlite+aiosqlite:///{tmp_path / 'history.db'}"
        key = AgentRunActionKey(user_id="user", session_id="session", agent_id="root")
        fields = dict(user_id=key.user_id, session_id=key.session_id, agent_id=key.agent_id, root_run_id="run")
        db = SQLDatabaseEngine.from_url(url)
        try:
            await db.setup_models([AgentRunActionModel])
            await db.create(AgentRunActionModel.create_append(
                run_id="run", messages=[Message.user("Original request"), Message.assistant("Original answer")], **fields,
            ))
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
            active = await AgentRunActionService(engine=reopened).load_messages(key=key)
            assert [message.get_text_content() for message in active] == ["Continuation summary"]
        finally:
            await reopened._engine.dispose()

    asyncio.run(exercise())
