# Copyright (c) Nex-AGI. All rights reserved.
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
# http://www.apache.org/licenses/LICENSE-2.0
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Context compaction middleware with customizable trigger and compaction strategies."""

from __future__ import annotations

import logging
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from copy import deepcopy
from dataclasses import replace
from datetime import datetime
from typing import TYPE_CHECKING, Any, Literal, cast

import openai

from nexau.archs.llm.llm_aggregators.events import CompactionFinishedEvent, CompactionStartedEvent
from nexau.archs.llm.llm_config import LLMConfig
from nexau.archs.tool.tool import StructuredToolDefinitionLike
from nexau.archs.tracer.context import get_current_span
from nexau.archs.tracer.core import BaseTracer, Span, SpanType

from ...hooks import AfterModelHookInput, BeforeModelHookInput, HookResult, Middleware, ModelCallFn, ModelCallParams
from ...llm_caller import LLMCaller
from .config import CompactionConfig
from .factory import create_compaction_strategy, create_emergency_compaction_strategy, create_trigger_strategy
from .history_archive import ArchiveError, BoundaryRecord, HistoryArchiveWriter, build_archive_hint
from .llm_config_utils import normalize_summary_llm_overrides, resolve_summary_llm_config

if TYPE_CHECKING:
    from nexau.archs.session.models.agent_run_action_model import CompactAutoVariant

    from ....utils.token_counter import TokenCounter
    from .compact_stratigies.user_model_full_trace_adaptive import UserModelFullTraceAdaptiveCompaction

from nexau.core.messages import Message, Role, TextBlock, ToolUseBlock

logger = logging.getLogger(__name__)

OpenAI = openai.OpenAI

_CONTEXT_OVERFLOW_MARKERS = (
    "maximum context length",
    "context length exceeded",
    "context window",
    "context token",
    "context limit",
    "prompt is too long",
    "prompt too long",
    "input is too long",
    "input token count",
    "token limit exceeded",
    "context_length_exceeded",
    # OpenAI / llama.cpp / Ollama / aphrodite context overflow markers:
    # "request (11096 tokens) exceeds the available context size (8192 tokens)"
    "exceeds the available context size",
    "exceed_context_size_error",
    "context size",
    "context size exceeded",
    "exceeds context",
    # "The input (296915 tokens) is longer than the model's context length (262144 tokens)."
    "longer than the model",
    "model's context length",
    # Gateway message-count caps (e.g. "messages exceed the maximum of 256")
    "messages exceed",
    "exceed the maximum",
)
CompactionPhase = Literal["before_model", "after_model", "wrap_model_call"]
CompactionMode = Literal["regular", "emergency"]
_ARCHIVE_HINT_PREFIX = "📁 [Archive]"
_ARCHIVE_HINT_END_FRAGMENT = 'Boundary lines `{"_boundary": ...}` mark each compaction round'


class ContextCompactionMiddleware(Middleware):
    """Middleware for automatic context compaction with customizable strategies.

    This middleware monitors token usage and automatically compacts the message
    history when certain thresholds are exceeded. Both the trigger logic and
    compaction logic can be customized.

    Default behavior:
    - Trigger: When token usage reaches 75% (25% remaining)
    - Compaction: Sliding window - keeps only the most recent N messages (default: 20)
    - Simple and efficient: No summarization overhead
    """

    def __init__(
        self,
        *,
        token_counter: TokenCounter | None = None,
        **kwargs: Any,
    ) -> None:
        """Initialize context compaction middleware.

        Args:
            token_counter: Token counter instance for fallback counting
            **kwargs: Configuration parameters validated by CompactionConfig.
                     All configuration including strategies should be passed via kwargs.
        """
        self._initial_config_kwargs = deepcopy(kwargs)
        # Initialize statistics
        self._compact_count = 0
        self._total_messages_removed = 0
        self._event_emitter: Callable[[Any], None] | None = None
        self._session_id: str | None = None
        self._global_storage: Any | None = None
        self._runtime_llm_config: LLMConfig | None = None
        self._runtime_openai_client: Any | None = None

        # RFC-0021: history archive (lazy, )
        self._archive_writer: HistoryArchiveWriter | None = None

        # Tracer span state for in-flight compaction (one compaction at a time)
        self._active_compaction_span: Span | None = None
        self._active_compaction_tracer: BaseTracer | None = None

        # Initialize token counter
        if token_counter is None:
            from ....utils.token_counter import TokenCounter

            self.token_counter = TokenCounter()
        else:
            self.token_counter = token_counter

        # Configuration parameters are required
        if not kwargs:
            raise ValueError(
                "Configuration parameters (kwargs) are required. Provide at least the required config fields or use default values."
            )

        # Pydantic validates the flat YAML/dict here
        config = CompactionConfig(**kwargs)

        # None = inherit from AgentConfig at runtime via set_llm_runtime
        self.max_context_tokens: int | None = config.max_context_tokens
        self.auto_compact = config.auto_compact
        self.emergency_compact_enabled = config.emergency_compact_enabled
        self.summary_llm_config_overrides = normalize_summary_llm_overrides(
            config.summary_llm_config,
            summary_model=config.summary_model,
            summary_base_url=config.summary_base_url,
            summary_api_key=config.summary_api_key,
            summary_api_type=config.summary_api_type,
        )
        self.summary_reasoning_effort = config.summary_reasoning_effort
        self.summary_model = self.summary_llm_config_overrides.get("model")
        self.summary_base_url = self.summary_llm_config_overrides.get("base_url")
        self.summary_api_key = self.summary_llm_config_overrides.get("api_key")
        self.summary_api_type = self.summary_llm_config_overrides.get("api_type")

        # RFC-0021: (, hint, )
        self.save_history = config.save_history

        # Create strategies from config
        self.trigger_strategy = create_trigger_strategy(config)
        self.compaction_strategy = create_compaction_strategy(config)

        # Emergency strategy requires max_context_tokens; defer when None
        if self.max_context_tokens is not None:
            self.emergency_compaction_strategy: UserModelFullTraceAdaptiveCompaction | None = create_emergency_compaction_strategy(
                token_counter=self.token_counter,
                max_context_tokens=self.max_context_tokens,
            )
        else:
            self.emergency_compaction_strategy = None

        emergency_name = self.emergency_compaction_strategy.name if self.emergency_compaction_strategy is not None else "deferred"
        logger.info(
            f"[ContextCompactionMiddleware] Initialized: "
            f"max_context_tokens={self.max_context_tokens}, "
            f"auto_compact={self.auto_compact}, "
            f"emergency_compact_enabled={self.emergency_compact_enabled}, "
            f"trigger={self.trigger_strategy.__class__.__name__}, "
            f"compaction={self.compaction_strategy.__class__.__name__}, "
            f"emergency_compaction={emergency_name}"
        )

    def fork_for_run(self) -> ContextCompactionMiddleware:
        """Create fresh compaction state for each agent execution."""
        return type(self)(token_counter=self.token_counter, **deepcopy(self._initial_config_kwargs))

    def set_llm_runtime(
        self,
        llm_config: LLMConfig,
        openai_client: Any | None = None,
        *,
        session_id: str | None = None,
        global_storage: Any | None = None,
        max_context_tokens: int | None = None,
    ) -> None:
        """Inject the agent LLM runtime used when no standalone summary config is set."""
        self._session_id = session_id
        self._global_storage = global_storage
        self._runtime_llm_config = llm_config.copy()
        self._runtime_openai_client = openai_client

        # Resolve max_context_tokens: explicit config > agent-level fallback
        if self.max_context_tokens is None and max_context_tokens is not None:
            self.max_context_tokens = max_context_tokens
            logger.info(
                "[ContextCompactionMiddleware] Inherited max_context_tokens=%d from agent config",
                max_context_tokens,
            )

        # Create emergency strategy now that max_context_tokens is resolved
        if self.emergency_compaction_strategy is None and self.max_context_tokens is not None:
            self.emergency_compaction_strategy = create_emergency_compaction_strategy(
                token_counter=self.token_counter,
                max_context_tokens=self.max_context_tokens,
            )

        configure_runtime = getattr(self.compaction_strategy, "configure_llm_runtime", None)
        if callable(configure_runtime):
            configure_runtime(
                llm_config,
                openai_client,
                session_id=session_id,
                global_storage=global_storage,
                max_context_tokens=self.max_context_tokens,
            )

    def _build_client(self, llm_config: LLMConfig) -> Any | None:
        if llm_config.api_type == "gemini_rest":
            return None
        client_kwargs = llm_config.to_client_kwargs()
        if llm_config.api_type in ["openai_responses", "openai_chat_completion"]:
            return OpenAI(**client_kwargs)
        raise ValueError(f"Invalid API type: {llm_config.api_type}")

    def _resolve_summary_runtime(
        self,
        llm_config: LLMConfig,
        openai_client: Any | None,
    ) -> tuple[LLMConfig, Any | None]:
        summary_llm_config = resolve_summary_llm_config(
            base_llm_config=llm_config,
            summary_overrides=self.summary_llm_config_overrides,
            summary_reasoning_effort=self.summary_reasoning_effort,
        )

        reuse_base_client = (
            openai_client is not None
            and llm_config.api_type == summary_llm_config.api_type
            and llm_config.to_client_kwargs() == summary_llm_config.to_client_kwargs()
        )
        summary_client = openai_client if reuse_base_client else self._build_client(summary_llm_config)
        return summary_llm_config, summary_client

    def set_event_emitter(self, emitter: Callable[[Any], None]) -> None:
        """Inject a unified event emitter (typically from AgentEventsMiddleware)."""
        self._event_emitter = emitter

    @staticmethod
    def _resolve_run_id(agent_state: Any | None) -> str | None:
        if agent_state is None:
            return None
        run_id = getattr(agent_state, "run_id", None)
        return run_id if isinstance(run_id, str) and run_id else None

    @staticmethod
    def _resolve_tracer(agent_state: Any | None) -> BaseTracer | None:
        """Extract tracer from agent_state.global_storage if available."""
        if agent_state is None:
            return None
        gs = getattr(agent_state, "global_storage", None)
        if gs is None:
            return None
        tracer = gs.get("tracer")
        if isinstance(tracer, BaseTracer):
            return tracer
        return None

    def _start_compaction_span(
        self,
        agent_state: Any | None,
        phase: CompactionPhase,
        mode: CompactionMode,
        trigger_reason: str | None,
        original_message_count: int,
        original_token_count: int | None,
    ) -> None:
        """Start a tracer span for the compaction operation (sent to Langfuse)."""
        tracer = self._resolve_tracer(agent_state)
        if tracer is None:
            return
        try:
            parent_span = get_current_span()
            self._active_compaction_span = tracer.start_span(
                name=f"context_compaction.{phase}",
                span_type=SpanType.COMPACTION,
                inputs={
                    "phase": phase,
                    "mode": mode,
                    "trigger_reason": trigger_reason,
                    "original_message_count": original_message_count,
                    "original_token_count": original_token_count,
                    "max_context_tokens": self.max_context_tokens,
                },
                parent_span=parent_span,
                attributes={
                    "compaction.phase": phase,
                    "compaction.mode": mode,
                },
            )
            self._active_compaction_tracer = tracer
        except Exception as exc:
            logger.debug("[ContextCompactionMiddleware] Failed to start compaction tracer span: %s", exc)
            self._active_compaction_span = None
            self._active_compaction_tracer = None

    def _end_compaction_span(
        self,
        phase: CompactionPhase,
        mode: CompactionMode,
        success: bool,
        trigger_reason: str | None,
        original_message_count: int,
        compacted_message_count: int | None,
        original_token_count: int | None,
        compacted_token_count: int | None,
        error: str | None,
    ) -> None:
        """End the active compaction tracer span (sent to Langfuse)."""
        tracer = self._active_compaction_tracer
        span = self._active_compaction_span
        self._active_compaction_span = None
        self._active_compaction_tracer = None
        if tracer is None or span is None:
            return
        try:
            outputs: dict[str, object] = {
                "success": success,
                "compacted_message_count": compacted_message_count,
                "compacted_token_count": compacted_token_count,
            }
            if error:
                outputs["error"] = error
            tracer.end_span(
                span,
                outputs=outputs,
                error=Exception(error) if error else None,
                attributes={
                    "compaction.phase": phase,
                    "compaction.mode": mode,
                    "compaction.success": success,
                    "compaction.trigger_reason": trigger_reason or "",
                    "compaction.original_message_count": original_message_count,
                    "compaction.compacted_message_count": compacted_message_count,
                    "compaction.original_token_count": original_token_count,
                    "compaction.compacted_token_count": compacted_token_count,
                    "compaction.max_context_tokens": self.max_context_tokens,
                },
            )
        except Exception as exc:
            logger.debug("[ContextCompactionMiddleware] Failed to end compaction tracer span: %s", exc)

    def _emit_compaction_started(
        self,
        *,
        agent_state: Any | None,
        phase: CompactionPhase,
        mode: CompactionMode,
        trigger_reason: str | None,
        original_message_count: int,
        original_token_count: int | None,
    ) -> None:
        # 1. tracer span ( event emitter)
        self._start_compaction_span(
            agent_state,
            phase,
            mode,
            trigger_reason,
            original_message_count,
            original_token_count,
        )

        # 2. ( emitter )
        if self._event_emitter is None:
            return
        run_id = self._resolve_run_id(agent_state)
        if run_id is None:
            return
        self._event_emitter(
            CompactionStartedEvent(
                run_id=run_id,
                phase=phase,
                mode=mode,
                trigger_reason=trigger_reason,
                original_message_count=original_message_count,
                original_token_count=original_token_count,
                max_context_tokens=self.max_context_tokens,
                timestamp=int(datetime.now().timestamp() * 1000),
            )
        )

    def _emit_compaction_finished(
        self,
        *,
        agent_state: Any | None,
        phase: CompactionPhase,
        mode: CompactionMode,
        success: bool,
        trigger_reason: str | None,
        original_message_count: int,
        compacted_message_count: int | None,
        original_token_count: int | None,
        compacted_token_count: int | None,
        error: str | None = None,
        fallback: bool = False,
    ) -> None:
        # 1. tracer span ( event emitter)
        self._end_compaction_span(
            phase,
            mode,
            success,
            trigger_reason,
            original_message_count,
            compacted_message_count,
            original_token_count,
            compacted_token_count,
            error,
        )

        # 2. ( emitter )
        if self._event_emitter is None:
            return
        run_id = self._resolve_run_id(agent_state)
        if run_id is None:
            return
        self._event_emitter(
            CompactionFinishedEvent(
                run_id=run_id,
                phase=phase,
                mode=mode,
                success=success,
                trigger_reason=trigger_reason,
                original_message_count=original_message_count,
                compacted_message_count=compacted_message_count,
                original_token_count=original_token_count,
                compacted_token_count=compacted_token_count,
                max_context_tokens=self.max_context_tokens,
                error=error,
                fallback=fallback,
                timestamp=int(datetime.now().timestamp() * 1000),
            )
        )

    def _build_compaction_variant(
        self,
        *,
        mode: CompactionMode,
        messages_before: list[Message],
        messages_after: list[Message],
        tokens_before: int | None,
        tokens_after: int | None,
        strategy_override: str | None = None,
    ) -> CompactAutoVariant:
        """RFC-0026: build the typed CompactAutoVariant for a compaction event.

        ContextCompactionMiddleware is the only writer that fires today; both
        regular (token-threshold trigger) and emergency (provider context
        overflow retry) paths use ``CompactAutoVariant`` since neither carries
        user intent - emergency mode is differentiated via the ``strategy``
        field set to the emergency strategy class name.

        ``CompactManualVariant`` / ``CompactFocusedVariant`` will be emitted by
        future ``/compact`` and ``/compact <focus>`` handlers respectively;
        those wiring points don't exist in the codebase yet.

        Caller is responsible for delivering the variant via the
        appropriate channel - both routes converge on ``ctx.history.replace``:

        - **before_model / after_model hooks** (regular path): set
          ``HookResult.replace_extra=variant`` on the returned HookResult.
          Executor reads ``hook_input.replace_extra`` and emits via
          ``framework_context.history.replace(messages, extra=variant)``
          immediately after the hook chain returns.
        - **wrap_model_call** (emergency path): call
          ``params.framework_context.history.replace(messages, extra=variant)``
          directly, since wrap_model_call doesn't return a HookResult.
        """
        from nexau.archs.session.models.agent_run_action_model import CompactAutoVariant, CompactStats

        # Encode the auto/emergency split into the strategy string so the
        # (regular vs emergency) call path is recoverable from the persisted
        # event without needing a separate enum field on CompactStats.
        strategy_name = strategy_override or self.compaction_strategy.name
        if mode == "emergency":
            strategy_name = f"{strategy_name}:emergency"
        stats = CompactStats(
            pre_message_count=len(messages_before),
            post_message_count=len(messages_after),
            pre_tokens=tokens_before,
            post_tokens=tokens_after,
        )
        return CompactAutoVariant(strategy=strategy_name, stats=stats)

    def _get_current_tokens(self, hook_input: AfterModelHookInput) -> int | None:
        """Extract token count from model response usage information.

        Args:
            hook_input: After model hook input containing model response

        Returns:
            Total token count if available, None otherwise
        """
        if not hook_input.model_response or not hook_input.model_response.usage:
            return None

        usage = hook_input.model_response.usage
        # Cache writes are also part of the prompt, even when billed separately.
        current_tokens = usage.context_used_tokens() + usage.cache_creation_tokens
        if current_tokens > 0:
            return current_tokens
        return usage.total_tokens if usage.total_tokens > 0 else None

    @staticmethod
    def _is_context_overflow_error(exc: BaseException) -> bool:
        """Best-effort detection for provider errors indicating prompt/context overflow."""
        visited: set[int] = set()
        pending: list[BaseException] = [exc]

        while pending:
            current = pending.pop()
            current_id = id(current)
            if current_id in visited:
                continue
            visited.add(current_id)

            text_parts = [str(current)]
            body = getattr(current, "body", None)
            if body is not None:
                text_parts.append(str(body))

            text = " ".join(text_parts).lower()
            if any(marker in text for marker in _CONTEXT_OVERFLOW_MARKERS):
                return True

            cause = current.__cause__
            if isinstance(cause, BaseException):
                pending.append(cause)

            context = current.__context__
            if isinstance(context, BaseException):
                pending.append(context)

        return False

    @staticmethod
    def _normalize_tools_for_token_count(
        tools: Sequence[StructuredToolDefinitionLike] | None,
    ) -> list[Mapping[str, object]] | None:
        """Convert tool payloads into dicts for token estimation when possible."""
        if not tools:
            return None

        normalized: list[Mapping[str, object]] = []
        for tool in tools:
            normalized.append(cast(Mapping[str, object], tool))

        return normalized

    def _estimate_tokens(
        self,
        messages: list[Message],
        tools: Sequence[StructuredToolDefinitionLike] | None = None,
    ) -> int | None:
        """Estimate tokens for diagnostics; never raise from middleware paths."""
        normalized_tools = self._normalize_tools_for_token_count(tools)
        try:
            return self.token_counter.count_tokens(messages, tools=normalized_tools)
        except Exception as exc:  # pragma: no cover - diagnostic-only fallback
            logger.debug("[ContextCompactionMiddleware] Token estimation failed: %s", exc)
            return None

    def before_model(self, hook_input: BeforeModelHookInput) -> HookResult:
        """Compaction before the model call when budget is near limit."""
        if not self.auto_compact:
            return HookResult.no_changes()

        if self.max_context_tokens is None:
            logger.warning("[ContextCompactionMiddleware] max_context_tokens not resolved, skipping pre-call compaction")
            return HookResult.no_changes()

        messages = hook_input.messages
        current_tokens = self._estimate_tokens(messages, tools=hook_input.tools)
        if current_tokens is None:
            return HookResult.no_changes()

        usage_ratio = current_tokens / self.max_context_tokens
        logger.info(
            "[ContextCompactionMiddleware] Pre-call compaction check: %d messages, %d/%d tokens (%.1f%%)",
            len(messages),
            current_tokens,
            self.max_context_tokens,
            usage_ratio * 100,
        )

        should_compact, trigger_reason = self.trigger_strategy.should_compact(
            messages,
            current_tokens,
            self.max_context_tokens,
        )
        if not should_compact:
            # A time-only or disabled trigger must not leave an already-over-
            # budget prompt waiting for a provider error the executor won't send.
            if current_tokens >= self.max_context_tokens:
                return self._compact_for_local_budget(
                    hook_input,
                    messages,
                    current_tokens,
                    trigger_reason="local_context_budget_exhausted",
                )
            return HookResult.no_changes()

        logger.info("[ContextCompactionMiddleware] Pre-call compaction triggered: %s", trigger_reason)
        original_count = len(messages)
        self._emit_compaction_started(
            agent_state=hook_input.agent_state,
            phase="before_model",
            mode="regular",
            trigger_reason=trigger_reason,
            original_message_count=original_count,
            original_token_count=current_tokens,
        )
        try:
            self._sync_strategy_global_storage(hook_input.agent_state)
            self._sync_strategy_budget(tools=hook_input.tools, provider_usage_tokens=None)
            compacted_messages = self._compact_messages(messages)
        except Exception as exc:
            self._emit_compaction_finished(
                agent_state=hook_input.agent_state,
                phase="before_model",
                mode="regular",
                success=False,
                trigger_reason=trigger_reason,
                original_message_count=original_count,
                compacted_message_count=None,
                original_token_count=current_tokens,
                compacted_token_count=None,
                error=str(exc),
            )
            raise

        after_tokens = self._estimate_tokens(compacted_messages, tools=hook_input.tools)

        # A regular strategy can shrink the history and still leave it over
        # the hard request limit. Give the emergency strategy one pass before
        # the executor refuses the request.
        if after_tokens is not None and after_tokens >= self.max_context_tokens:
            return self._compact_for_local_budget(
                hook_input,
                messages,
                current_tokens,
                trigger_reason="regular_compaction_still_over_context_limit",
            )

        # R-1 Shrink guard BEFORE archive write: rejected compactions never write an archive round.
        has_shrunk = self._has_meaningful_reduction(
            original_count,
            len(compacted_messages),
            current_tokens,
            after_tokens,
        )
        if has_shrunk:
            # RFC-0021: archive only accepted compactions; fail closed if durable archiving fails.
            try:
                archived_messages = self._maybe_archive_compaction(
                    agent_state=hook_input.agent_state,
                    messages_before=messages,
                    messages_after=compacted_messages,
                    tokens_before=current_tokens,
                    tokens_after=after_tokens,
                    trigger_reason=trigger_reason,
                    strategy_name=self.compaction_strategy.name,
                )
            except ArchiveError as archive_err:
                logger.error("[ContextCompactionMiddleware] Pre-call archive failed; aborting destructive compaction: %s", archive_err)
                has_shrunk = False
            else:
                archived_tokens = self._estimate_tokens(archived_messages, tools=hook_input.tools)
                if self._has_meaningful_reduction(original_count, len(archived_messages), current_tokens, archived_tokens):
                    compacted_messages = archived_messages
                    after_tokens = archived_tokens
        if not has_shrunk:
            logger.info(
                "[ContextCompactionMiddleware] Pre-call compaction produced no shrinkable savings "
                "(%d messages, %s -> %s tokens), skipping ReplaceEvent",
                original_count,
                current_tokens,
                after_tokens,
            )
            used_fallback = getattr(self.compaction_strategy, "last_compact_used_fallback", False)
            self._emit_compaction_finished(
                agent_state=hook_input.agent_state,
                phase="before_model",
                mode="regular",
                success=not used_fallback,
                trigger_reason=trigger_reason,
                original_message_count=original_count,
                compacted_message_count=original_count,
                original_token_count=current_tokens,
                compacted_token_count=current_tokens,
                error="Compaction failed and original context was preserved." if used_fallback else None,
                fallback=used_fallback,
            )
            return HookResult.no_changes()

        # compaction strategy hard truncation fallback
        compaction_used_fallback = getattr(self.compaction_strategy, "last_compact_used_fallback", False)

        self._compact_count += 1
        self._total_messages_removed += original_count - len(compacted_messages)
        self._emit_compaction_finished(
            agent_state=hook_input.agent_state,
            phase="before_model",
            mode="regular",
            success=True,
            trigger_reason=trigger_reason,
            original_message_count=original_count,
            compacted_message_count=len(compacted_messages),
            original_token_count=current_tokens,
            compacted_token_count=after_tokens,
            fallback=compaction_used_fallback,
        )

        # RFC-0026: typed REPLACE flows through the generic HistoryEvent
        # discriminated-union slot on HookResult, not a per-event-type field.
        # Executor reads ``hook_input.history_event`` and routes to
        # ``ctx.history.replace(...)``.
        from ...history_events import ReplaceEvent

        replace_event = ReplaceEvent(
            messages=compacted_messages,
            extra=self._build_compaction_variant(
                mode="regular",
                messages_before=messages,
                messages_after=compacted_messages,
                tokens_before=current_tokens,
                tokens_after=after_tokens,
            ),
        )

        logger.info(
            "[ContextCompactionMiddleware] Pre-call compaction complete: %d -> %d messages",
            original_count,
            len(compacted_messages),
        )
        return HookResult.with_modifications(messages=compacted_messages, history_event=replace_event)

    def _compact_for_local_budget(
        self,
        hook_input: BeforeModelHookInput,
        messages: list[Message],
        current_tokens: int,
        *,
        trigger_reason: str,
    ) -> HookResult:
        """Run emergency summary compaction before the executor blocks an over-limit request."""
        strategy = self.emergency_compaction_strategy
        if not self.auto_compact or not self.emergency_compact_enabled or strategy is None:
            return HookResult.no_changes()
        if self._runtime_llm_config is None:
            logger.warning("[ContextCompactionMiddleware] Local emergency compaction has no LLM runtime")
            return HookResult.no_changes()

        self._emit_compaction_started(
            agent_state=hook_input.agent_state,
            phase="before_model",
            mode="emergency",
            trigger_reason=trigger_reason,
            original_message_count=len(messages),
            original_token_count=current_tokens,
        )
        try:
            params = ModelCallParams(
                messages=messages,
                max_tokens=None,
                force_stop_reason=None,
                agent_state=hook_input.agent_state,
                tool_call_mode="structured",
                tools=hook_input.tools,
                api_params={},
                openai_client=self._runtime_openai_client,
                llm_config=self._runtime_llm_config,
                retry_attempts=1,
            )
            summarize_fn = self._build_emergency_summarize_fn(params)
            compacted_messages = strategy.compact(messages, summarize_fn=summarize_fn)
            if self._session_id is not None:
                for msg in compacted_messages:
                    if msg.metadata.get("is_compacted") is True or msg.metadata.get("isSummary") is True:
                        msg.metadata.setdefault("session_id", self._session_id)
            compacted_tokens = self._estimate_tokens(compacted_messages, tools=hook_input.tools)
            if (
                compacted_tokens is None
                or compacted_tokens >= self.max_context_tokens
                or not self._has_meaningful_reduction(
                    len(messages), len(compacted_messages), current_tokens, compacted_tokens
                )
            ):
                raise RuntimeError(
                    f"local emergency compaction did not get below the context limit ({compacted_tokens}/{self.max_context_tokens})"
                )

            archived_messages = self._maybe_archive_compaction(
                agent_state=hook_input.agent_state,
                messages_before=messages,
                messages_after=compacted_messages,
                tokens_before=current_tokens,
                tokens_after=compacted_tokens,
                trigger_reason=trigger_reason,
                strategy_name=f"{strategy.name}:local_budget",
            )
            archived_tokens = self._estimate_tokens(archived_messages, tools=hook_input.tools)
            if (
                archived_tokens is not None
                and archived_tokens < self.max_context_tokens
                and self._has_meaningful_reduction(
                    len(messages), len(archived_messages), current_tokens, archived_tokens
                )
            ):
                compacted_messages = archived_messages
                compacted_tokens = archived_tokens
        except Exception as exc:
            self._emit_compaction_finished(
                agent_state=hook_input.agent_state,
                phase="before_model",
                mode="emergency",
                success=False,
                trigger_reason=trigger_reason,
                original_message_count=len(messages),
                compacted_message_count=None,
                original_token_count=current_tokens,
                compacted_token_count=None,
                error=str(exc),
            )
            logger.warning("[ContextCompactionMiddleware] Local emergency compaction failed: %s", exc)
            return HookResult.no_changes()

        self._compact_count += 1
        self._total_messages_removed += len(messages) - len(compacted_messages)
        self._emit_compaction_finished(
            agent_state=hook_input.agent_state,
            phase="before_model",
            mode="emergency",
            success=True,
            trigger_reason=trigger_reason,
            original_message_count=len(messages),
            compacted_message_count=len(compacted_messages),
            original_token_count=current_tokens,
            compacted_token_count=compacted_tokens,
            fallback=False,
        )
        from ...history_events import ReplaceEvent

        history_event = ReplaceEvent(
            messages=compacted_messages,
            extra=self._build_compaction_variant(
                mode="emergency",
                messages_before=messages,
                messages_after=compacted_messages,
                tokens_before=current_tokens,
                tokens_after=compacted_tokens,
                strategy_override=strategy.name,
            ),
        )
        return HookResult.with_modifications(messages=compacted_messages, history_event=history_event)

    def _build_emergency_summarize_fn(self, params: ModelCallParams) -> Callable[[list[Message], str, int], str]:
        if params.llm_config is None:
            raise RuntimeError("llm_config is required for emergency compaction summarization")

        base_llm_config = cast(LLMConfig, params.llm_config)
        summary_llm_config, summary_client = self._resolve_summary_runtime(base_llm_config, params.openai_client)

        # RFC-0009: global_storage Langfuse
        gs = getattr(self, "_global_storage", None)
        if gs is None and params.agent_state is not None:
            gs = getattr(params.agent_state, "global_storage", None)
        llm_caller = LLMCaller(
            summary_client,
            summary_llm_config,
            retry_attempts=1,
            middleware_manager=None,
            session_id=self._session_id,
            global_storage=gs,
        )

        def summarize_fn(messages: list[Message], prompt: str, max_tokens: int) -> str:
            summary_messages = list(messages)
            summary_messages.append(Message.user(prompt))
            response = llm_caller.call_llm(
                summary_messages,
                max_tokens=max_tokens,
                force_stop_reason=None,
                agent_state=params.agent_state,
                tool_call_mode=params.tool_call_mode,
                tools=None,
                openai_client=summary_client,
                shutdown_event=params.shutdown_event,
            )
            text = (response.content or "").strip() if response else ""
            if not text:
                raise RuntimeError("Emergency summary LLM returned an empty summary")
            return text

        return summarize_fn

    def wrap_model_call(
        self,
        params: ModelCallParams,
        call_next: ModelCallFn,
    ) -> Any:
        """Fallback path: emergency compact and retry once when provider overflows."""
        try:
            return call_next(params)
        except Exception as exc:
            if not self.auto_compact or not self.emergency_compact_enabled or not self._is_context_overflow_error(exc):
                raise

            if self.emergency_compaction_strategy is None:
                logger.error(
                    "[ContextCompactionMiddleware] Emergency compaction unavailable: "
                    "max_context_tokens was never resolved (set_llm_runtime not called?)"
                )
                raise

            logger.warning(
                "[ContextCompactionMiddleware] Model call failed due to context overflow; "
                "attempting fixed two-segment emergency compaction retry"
            )

            original_messages = params.messages
            summarize_fn = self._build_emergency_summarize_fn(params)
            before_tokens = self._estimate_tokens(original_messages, params.tools)
            self._emit_compaction_started(
                agent_state=params.agent_state,
                phase="wrap_model_call",
                mode="emergency",
                trigger_reason="provider_context_overflow",
                original_message_count=len(original_messages),
                original_token_count=before_tokens,
            )
            try:
                compacted_messages = self.emergency_compaction_strategy.compact(
                    original_messages,
                    summarize_fn=summarize_fn,
                )
            except Exception as compact_exc:
                self._emit_compaction_finished(
                    agent_state=params.agent_state,
                    phase="wrap_model_call",
                    mode="emergency",
                    success=False,
                    trigger_reason="provider_context_overflow",
                    original_message_count=len(original_messages),
                    compacted_message_count=None,
                    original_token_count=before_tokens,
                    compacted_token_count=None,
                    error=str(compact_exc),
                )
                raise

            # Stamp session_id on emergency summary messages for traceability
            # matching the behaviour of SlidingWindowCompaction (regular path).
            if self._session_id is not None:
                for msg in compacted_messages:
                    md = msg.metadata
                    if md.get("is_compacted") is True or md.get("isSummary") is True:
                        md.setdefault("session_id", self._session_id)

            after_tokens = self._estimate_tokens(compacted_messages, params.tools)

            if after_tokens is not None and self.max_context_tokens is not None and after_tokens >= self.max_context_tokens:
                logger.error(
                    "[ContextCompactionMiddleware] Emergency compaction result still exceeds context limit: %d/%d",
                    after_tokens,
                    self.max_context_tokens,
                )
                self._emit_compaction_finished(
                    agent_state=params.agent_state,
                    phase="wrap_model_call",
                    mode="emergency",
                    success=False,
                    trigger_reason="provider_context_overflow",
                    original_message_count=len(original_messages),
                    compacted_message_count=len(compacted_messages),
                    original_token_count=before_tokens,
                    compacted_token_count=after_tokens,
                    error=f"maximum context length exceeded after emergency compaction ({after_tokens}/{self.max_context_tokens})",
                )
                raise RuntimeError(
                    f"maximum context length exceeded after emergency compaction ({after_tokens}/{self.max_context_tokens})"
                ) from exc

            # RFC-0021: archive only an accepted candidate; drop the hint if it pushes past the limit.
            emergency_strategy_name = self.emergency_compaction_strategy.name
            archived_messages = self._maybe_archive_compaction(
                agent_state=params.agent_state,
                messages_before=list(original_messages),
                messages_after=compacted_messages,
                tokens_before=before_tokens,
                tokens_after=after_tokens,
                trigger_reason="provider_context_overflow",
                strategy_name=emergency_strategy_name,
            )
            archived_tokens = self._estimate_tokens(archived_messages, params.tools)
            if (
                self.max_context_tokens is None
                or (archived_tokens is not None and archived_tokens < self.max_context_tokens)
            ):
                compacted_messages = archived_messages
                after_tokens = archived_tokens

            self._compact_count += 1
            self._total_messages_removed += len(original_messages) - len(compacted_messages)

            token_stats = f", tokens {before_tokens} -> {after_tokens}" if before_tokens is not None and after_tokens is not None else ""

            logger.warning(
                "[ContextCompactionMiddleware] Fallback compaction complete: %d -> %d messages%s. Retrying model call once.",
                len(original_messages),
                len(compacted_messages),
                token_stats,
            )
            self._emit_compaction_finished(
                agent_state=params.agent_state,
                phase="wrap_model_call",
                mode="emergency",
                success=True,
                trigger_reason="provider_context_overflow",
                original_message_count=len(original_messages),
                compacted_message_count=len(compacted_messages),
                original_token_count=before_tokens,
                compacted_token_count=after_tokens,
            )

            # RFC-0026: emergency path can't return a HookResult (we're inside
            # the LLM-retry call chain, not a hook). Emit through the public
            # FrameworkContext API - same canonical operation the executor
            # would route through, just invoked here because we know the WHY
            # right now. RPC-friendly: only Pydantic args cross the boundary.
            if params.framework_context is not None:
                params.framework_context.history.replace(
                    compacted_messages,
                    extra=self._build_compaction_variant(
                        mode="emergency",
                        messages_before=list(original_messages),
                        messages_after=compacted_messages,
                        tokens_before=before_tokens,
                        tokens_after=after_tokens,
                        strategy_override=emergency_strategy_name,
                    ),
                )

            compacted_params = replace(params, messages=compacted_messages)
            return call_next(compacted_params)

    def after_model(self, hook_input: AfterModelHookInput) -> HookResult:
        """Check and compact messages after each model call if needed."""
        if not self.auto_compact:
            return HookResult.no_changes()

        if self.max_context_tokens is None:
            logger.warning("[ContextCompactionMiddleware] max_context_tokens not resolved, skipping post-call compaction")
            return HookResult.no_changes()

        messages = hook_input.messages

        # Get token count from model response usage information
        current_tokens = self._get_current_tokens(hook_input)

        # If we couldn't get token count from model response, fall back to token_counter
        if current_tokens is None:
            logger.warning("[ContextCompactionMiddleware] No usage information from model response, falling back to token_counter")
            current_tokens = self._estimate_tokens(messages, tools=hook_input.tools)
            if current_tokens is None:
                logger.warning("[ContextCompactionMiddleware] Token estimation failed, skipping post-call compaction")
                return HookResult.no_changes()
            logger.info(f"[ContextCompactionMiddleware] Local token estimation: {current_tokens}")
        else:
            logger.info(f"[ContextCompactionMiddleware] Using API-reported token usage: {current_tokens}")

        usage_ratio = current_tokens / self.max_context_tokens

        logger.info(
            f"[ContextCompactionMiddleware] Checking compaction: "
            f"{len(messages)} messages, {current_tokens}/{self.max_context_tokens} tokens ({usage_ratio:.1%})"
        )

        # Check if the last assistant message has tool calls
        # If not, skip compaction to preserve the conversation state
        last_assistant_msg: Message | None = None
        for msg in reversed(messages):
            if msg.role == Role.ASSISTANT:
                last_assistant_msg = msg
                break

        if last_assistant_msg is not None:
            has_tool_calls = any(isinstance(block, ToolUseBlock) for block in last_assistant_msg.content)

            if not has_tool_calls:
                logger.info(
                    "[ContextCompactionMiddleware] Last assistant message has no tool calls, "
                    "skipping compaction to preserve conversation state"
                )
                return HookResult.no_changes()
            else:
                logger.info("[ContextCompactionMiddleware] Last assistant message has tool calls, proceeding with compaction check")

        # Check if compaction should be triggered
        should_compact, trigger_reason = self.trigger_strategy.should_compact(
            messages,
            current_tokens,
            self.max_context_tokens,
        )

        if not should_compact:
            logger.info("[ContextCompactionMiddleware] No compaction needed")
            return HookResult.no_changes()

        logger.info(f"[ContextCompactionMiddleware] Compaction triggered: {trigger_reason}")

        # Perform compaction
        original_message_count = len(messages)
        self._emit_compaction_started(
            agent_state=hook_input.agent_state,
            phase="after_model",
            mode="regular",
            trigger_reason=trigger_reason,
            original_message_count=original_message_count,
            original_token_count=current_tokens,
        )
        try:
            self._sync_strategy_global_storage(hook_input.agent_state)
            self._sync_strategy_budget(tools=hook_input.tools, provider_usage_tokens=self._get_current_tokens(hook_input))
            compacted_messages = self._compact_messages(messages)
        except Exception as exc:
            self._emit_compaction_finished(
                agent_state=hook_input.agent_state,
                phase="after_model",
                mode="regular",
                success=False,
                trigger_reason=trigger_reason,
                original_message_count=original_message_count,
                compacted_message_count=None,
                original_token_count=current_tokens,
                compacted_token_count=None,
                error=str(exc),
            )
            raise
        compacted_tokens = self._estimate_tokens(compacted_messages, tools=hook_input.tools)
        compacted_message_count = len(compacted_messages)

        # Compare estimates from the same tokenizer. Reported usage can differ
        # from the local estimate even when the strategy returns unchanged history.
        original_estimate = self._estimate_tokens(messages, tools=hook_input.tools)
        has_shrunk = compacted_messages != messages and self._has_meaningful_reduction(
            original_message_count,
            compacted_message_count,
            original_estimate,
            compacted_tokens,
        )
        if has_shrunk:
            # RFC-0021: archive only accepted compactions; fail closed if durable archiving fails.
            try:
                archived_messages = self._maybe_archive_compaction(
                    agent_state=hook_input.agent_state,
                    messages_before=messages,
                    messages_after=compacted_messages,
                    tokens_before=original_estimate,
                    tokens_after=compacted_tokens,
                    trigger_reason=trigger_reason,
                    strategy_name=self.compaction_strategy.name,
                )
            except ArchiveError as archive_err:
                logger.error("[ContextCompactionMiddleware] Post-call archive failed; aborting destructive compaction: %s", archive_err)
                has_shrunk = False
            else:
                archived_tokens = self._estimate_tokens(archived_messages, tools=hook_input.tools)
                if self._has_meaningful_reduction(original_message_count, len(archived_messages), original_estimate, archived_tokens):
                    compacted_messages = archived_messages
                    compacted_tokens = archived_tokens
                    compacted_message_count = len(compacted_messages)
        if not has_shrunk:
            logger.info(
                "[ContextCompactionMiddleware] Post-call compaction produced no shrinkable savings "
                "(%d messages, %s -> %s tokens), skipping ReplaceEvent",
                original_message_count,
                current_tokens,
                compacted_tokens,
            )
            used_fallback = getattr(self.compaction_strategy, "last_compact_used_fallback", False)
            self._emit_compaction_finished(
                agent_state=hook_input.agent_state,
                phase="after_model",
                mode="regular",
                success=not used_fallback,
                trigger_reason=trigger_reason,
                original_message_count=original_message_count,
                compacted_message_count=original_message_count,
                original_token_count=current_tokens,
                compacted_token_count=current_tokens,
                error="Compaction failed and original context was preserved." if used_fallback else None,
                fallback=used_fallback,
            )
            return HookResult.no_changes()

        # compaction strategy hard truncation fallback
        compaction_used_fallback = getattr(self.compaction_strategy, "last_compact_used_fallback", False)

        # Update statistics
        self._compact_count += 1
        self._total_messages_removed += original_message_count - compacted_message_count
        self._emit_compaction_finished(
            agent_state=hook_input.agent_state,
            phase="after_model",
            mode="regular",
            success=True,
            trigger_reason=trigger_reason,
            original_message_count=original_message_count,
            compacted_message_count=compacted_message_count,
            original_token_count=original_estimate,
            compacted_token_count=compacted_tokens,
            fallback=compaction_used_fallback,
        )

        # RFC-0026: typed REPLACE flows through the generic HistoryEvent slot.
        from ...history_events import ReplaceEvent

        replace_event = ReplaceEvent(
            messages=compacted_messages,
            extra=self._build_compaction_variant(
                mode="regular",
                messages_before=messages,
                messages_after=compacted_messages,
                tokens_before=original_estimate,
                tokens_after=compacted_tokens,
            ),
        )

        logger.info(
            f"[ContextCompactionMiddleware] Compaction complete: "
            f"{original_message_count} -> {compacted_message_count} messages "
            f"({original_message_count - compacted_message_count} removed)"
        )

        return HookResult.with_modifications(messages=compacted_messages, history_event=replace_event)

    @staticmethod
    def _has_meaningful_reduction(
        original_count: int,
        compacted_count: int,
        tokens_before: int | None,
        tokens_after: int | None,
    ) -> bool:
        if tokens_before is not None and tokens_after is not None:
            return tokens_after < tokens_before
        return compacted_count < original_count

    def _sync_strategy_global_storage(self, agent_state: Any | None) -> None:
        """Update the compaction strategy's global_storage from agent_state.

        RFC-0009:  global_storage  compaction strategy,
         LLMCaller  Langfuse .
        """
        gs = self._global_storage
        if gs is None and agent_state is not None:
            gs = getattr(agent_state, "global_storage", None)  # noqa: B009
        if gs is None:
            return

        # 1. SlidingWindowCompaction API
        strategy = self.compaction_strategy
        configure_fn = getattr(strategy, "configure_llm_runtime", None)  # noqa: B009 - duck-typing
        if callable(configure_fn):
            # configure_llm_runtime _global_storage LLMCaller
            base_cfg = getattr(strategy, "_base_llm_config", None)  # noqa: B009
            base_client = getattr(strategy, "_base_openai_client", None)  # noqa: B009
            session_id = getattr(strategy, "_session_id", None)  # noqa: B009
            if base_cfg is not None:
                configure_fn(base_cfg, base_client, session_id=session_id, global_storage=gs)
            else:
                # Strategy not yet configured with an LLM config - just store gs directly
                object.__setattr__(strategy, "_global_storage", gs)

    def _sync_strategy_budget(
        self,
        *,
        tools: Sequence[StructuredToolDefinitionLike] | None,
        provider_usage_tokens: int | None,
    ) -> None:
        """Pass real output reserve, tool schema overhead, and provider usage into adaptive retention."""
        setter = getattr(self.compaction_strategy, "set_runtime_budget", None)  # noqa: B009
        if not callable(setter):
            return
        reserved_out = 0
        if self._runtime_llm_config is not None:
            # Match Executor._calculate_output_budget() default when max_tokens is unset.
            reserved_out = int(self._runtime_llm_config.max_tokens or 65536)
        tool_tokens = self._estimate_tokens([], tools=tools) if tools else 0
        setter(
            reserved_output_tokens=reserved_out,
            tool_schema_tokens=int(tool_tokens or 0),
            provider_usage_tokens=provider_usage_tokens,
        )

    def _compact_messages(
        self,
        messages: list[Message],
    ) -> list[Message]:
        """Compact messages using the configured strategy."""
        return self.compaction_strategy.compact(messages)

    # ------------------------------------------------------------------
    # RFC-0021: history archivemethod
    # ------------------------------------------------------------------

    @staticmethod
    def _resolve_agent_id(agent_state: Any | None) -> str | None:
        if agent_state is None:
            return None
        agent_id = getattr(agent_state, "agent_id", None)  # noqa: B009
        return agent_id if isinstance(agent_id, str) and agent_id else None

    @staticmethod
    def _select_messages_to_archive(
        messages_before: list[Message],
        messages_after: list[Message],
    ) -> list[Message]:
        """Return original pre-compaction messages removed OR modified (same ID, changed payload)."""
        # Exclude created_at: Message.model_dump_json() fills created_at=None with datetime.now(),
        # so a 1us tick between calls would otherwise mark unchanged messages as modified.
        after_counts: Counter[tuple[str, str]] = Counter(
            (str(m.id), m.model_dump_json(exclude={"created_at"})) for m in messages_after
        )
        to_archive: list[Message] = []
        for m in messages_before:
            sig = (str(m.id), m.model_dump_json(exclude={"created_at"}))
            if after_counts[sig] > 0:
                after_counts[sig] -= 1
            else:
                to_archive.append(m)
        return to_archive

    @staticmethod
    def _has_real_sandbox(agent_state: Any | None) -> bool:
        if agent_state is None:
            return False
        get_sb = getattr(agent_state, "get_sandbox", None)  # noqa: B009
        if not callable(get_sb):
            return False
        from nexau.archs.sandbox.base_sandbox import BaseSandbox

        try:
            return isinstance(get_sb(), BaseSandbox)
        except Exception as exc:
            # Operational failure accessing sandbox must NOT silently disable archiving.
            raise ArchiveError(f"Sandbox access failed while checking archive requirement: {exc}") from exc

    def _maybe_archive_compaction(
        self,
        *,
        agent_state: Any | None,
        messages_before: list[Message],
        messages_after: list[Message],
        tokens_before: int | None,
        tokens_after: int | None,
        trigger_reason: str,
        strategy_name: str,
    ) -> list[Message]:
        """Persist removed/modified pre-compaction messages to the durable session-brain archive.

        When ``save_history=True`` and a real ``BaseSandbox`` is attached, archive
        initialization, migration, write, and verification must succeed; otherwise
        raises ``ArchiveError`` so callers abort destructive replacement.
        """
        if not self.save_history or agent_state is None:
            return messages_after

        strict = self._has_real_sandbox(agent_state)
        if self._archive_writer is None:
            self._archive_writer = HistoryArchiveWriter.from_sandbox(
                agent_state=agent_state,
                strict=strict,
            )
        if self._archive_writer is None:
            if strict:
                raise ArchiveError("Durable history archive writer failed to initialize.")
            return messages_after

        removed = self._select_messages_to_archive(messages_before, messages_after)
        if not removed:
            return messages_after

        meta = self._archive_writer.write_round(
            removed=removed,
            tokens_before=tokens_before,
            tokens_after=tokens_after,
            trigger_reason=trigger_reason,
            strategy_name=strategy_name,
            run_id=self._resolve_run_id(agent_state),
            agent_id=self._resolve_agent_id(agent_state),
        )
        if meta is None:
            raise ArchiveError("Durable history archive write_round() failed.")

        return self._inject_archive_hint(messages_after, meta)

    def _inject_archive_hint(self, messages: list[Message], meta: BoundaryRecord) -> list[Message]:
        """ summary ； summary  framework 。"""
        if self._archive_writer is None:
            return messages
        messages = self._remove_existing_archive_hints(messages)
        hint = build_archive_hint(
            total_archived=self._archive_writer.total_archived,
            total_rounds=self._archive_writer.total_rounds,
            latest_round=meta.round,
            archive_dir=self._archive_writer.archive_dir,
            transcript_path=self._archive_writer.transcript_path,
        )
        for msg in messages:
            md = msg.metadata or {}
            if md.get("isSummary") is True or md.get("is_compacted") is True:
                # LLM provider TextBlock
                # separator -- TextBlock .
                # hint trace / prompt .
                msg.content.append(TextBlock(text="\n\n" + hint))
                return messages
        # summary ( ToolResultCompaction ): framework
        framework_msg = Message(
            role=Role.FRAMEWORK,
            content=[TextBlock(text=hint)],
        )
        return [*messages, framework_msg]

    @staticmethod
    def _remove_existing_archive_hints(messages: list[Message]) -> list[Message]:
        """Remove stale archive hints before injecting the latest aggregate hint."""
        result: list[Message] = []
        for msg in messages:
            md = msg.metadata or {}
            if not (md.get("isSummary") is True or md.get("is_compacted") is True or msg.role == Role.FRAMEWORK):
                result.append(msg)
                continue

            changed = False
            new_content: list[Any] = []
            for block in msg.content:
                if isinstance(block, TextBlock):
                    cleaned = ContextCompactionMiddleware._strip_archive_hint_text(block.text)
                    if cleaned != block.text:
                        changed = True
                    if cleaned:
                        new_content.append(block.model_copy(update={"text": cleaned}))
                    continue
                new_content.append(block)

            if changed:
                if new_content:
                    result.append(msg.model_copy(update={"content": new_content}))
                continue
            result.append(msg)
        return result

    @staticmethod
    def _strip_archive_hint_text(text: str) -> str:
        if _ARCHIVE_HINT_PREFIX not in text:
            return text

        kept_lines: list[str] = []
        skipping = False
        changed = False
        for line in text.splitlines():
            if not skipping and line.lstrip().startswith(_ARCHIVE_HINT_PREFIX):
                skipping = True
                changed = True
                continue
            if skipping:
                if _ARCHIVE_HINT_END_FRAGMENT in line:
                    skipping = False
                continue
            kept_lines.append(line)

        if not changed:
            return text

        cleaned = "\n".join(kept_lines).strip()
        while "\n\n\n" in cleaned:
            cleaned = cleaned.replace("\n\n\n", "\n\n")
        return cleaned
