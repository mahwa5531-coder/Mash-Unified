// Agent SSE stream: POST /stream with event normalization (AG-UI protocol events).

import { BASE_URL } from './client';
import type { ToolCall } from '@/types/chat';
import { extractToolMetadata } from '@/features/chat/components/work-log/toolTimeline';

export interface StreamEventHandlers {
  onToken: (token: string) => void;
  onThought?: (thought: string) => void;
  onThinkingEnd?: () => void;
  onToolCall?: (tool: ToolCall) => void;
  onError?: (error: string, errorId?: string) => void;
  onRetryAttempt?: (attempt: number) => void;
  onCompaction?: (data: { type: string; trigger_reason?: string; summary?: string }) => void;
}

// Normalize raw backend stack traces, 404s, and provider JSON envelopes into clean user notices
export function formatErrorMessage(rawErr: string): string {
  if (!rawErr) return "An unexpected error occurred during execution.";

  // Extract nested message from OpenAI / OpenRouter error payload string if present
  const innerMsgMatch = rawErr.match(/['"]message['"]:\s*['"]([^'"]+)['"]/);
  const innerMsg = innerMsgMatch ? innerMsgMatch[1] : null;

  if (rawErr.includes("404") || (innerMsg && innerMsg.toLowerCase().includes("unavailable"))) {
    return innerMsg || "The requested service or route is temporarily unavailable. Please try again shortly.";
  }
  if (rawErr.includes("429") || rawErr.toLowerCase().includes("rate limit") || rawErr.toLowerCase().includes("quota")) {
    return innerMsg || "Plan token quota reached. Please wait for your renewal window or upgrade tier.";
  }
  if (rawErr.includes("401") || rawErr.toLowerCase().includes("unauthorized")) {
    return "API authentication failed. Please sign in to your LedgerVouch account.";
  }
  if (innerMsg) {
    return innerMsg;
  }
  const cleaned = rawErr.replace(/^(Error:\s*)+/i, '').trim();
  return cleaned.length > 200 ? cleaned.slice(0, 197) + '...' : cleaned;
}

// Canonical CRLF-tolerant SSE chunk parser for stream consumption and unit tests
export function parseSseChunkBuffer(
  rawStreamText: string,
  callbacks?: { onToken?: (t: string) => void; onToolStart?: (ev: any) => void }
): { processedEvents: any[]; ignoredComments: string[] } {
  // Support standard SSE frame delimiters (LF or CRLF)
  const frames = rawStreamText.split(/(?:\r?\n){2}/);
  const processedEvents: any[] = [];
  const ignoredComments: string[] = [];

  for (const frame of frames) {
    const lines = frame.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith(':')) {
        ignoredComments.push(trimmed);
        continue;
      }
      if (!trimmed.startsWith('data:')) continue;
      const jsonStr = trimmed.slice(5).trim();
      if (!jsonStr) continue;
      if (jsonStr === '[DONE]' || jsonStr === '[END]') {
        processedEvents.push({ type: 'DONE' });
        continue;
      }
      try {
        const parsed = JSON.parse(jsonStr);
        processedEvents.push(parsed);
        const evType = String(parsed.type || '').toUpperCase();
        if (evType === 'TEXT_MESSAGE_CONTENT' || evType === 'TEXT_MESSAGE_CHUNK') {
          const delta = parsed.delta ?? parsed.content ?? '';
          if (delta && callbacks?.onToken) callbacks.onToken(delta);
        } else if (evType === 'TOOL_CALL_START' && callbacks?.onToolStart) {
          callbacks.onToolStart(parsed);
        }
      } catch {
        throw new Error(`Invalid SSE JSON: ${jsonStr}`);
      }
    }
  }
  return { processedEvents, ignoredComments };
}

export const MAX_STREAM_RETRY_ATTEMPTS = 3;

export async function streamQuery(
  sessionId: string,
  userMessage: string,
  handlers: ((token: string) => void) | StreamEventHandlers,
  context?: Record<string, any>,
  signal?: AbortSignal
): Promise<void> {
  const onToken = typeof handlers === 'function' ? handlers : handlers.onToken;
  const onThought = typeof handlers === 'object' ? handlers.onThought : undefined;
  const onThinkingEnd = typeof handlers === 'object' ? handlers.onThinkingEnd : undefined;
  const onToolCall = typeof handlers === 'object' ? handlers.onToolCall : undefined;
  const onError = typeof handlers === 'object' ? handlers.onError : undefined;
  const onRetryAttempt = typeof handlers === 'object' ? handlers.onRetryAttempt : undefined;
  const onCompaction = typeof handlers === 'object' ? handlers.onCompaction : undefined;

  // Track raw argument buffers per tool_call_id
  const toolArgBuffers: Record<string, string> = {};
  const toolCallNames: Record<string, string> = {};
  const completedToolIds = new Set<string>();
  let currentRunId = "";

  const finalizeRunningTools = (status: "completed" | "cancelled" = "completed") => {
    if (!onToolCall) return;
    for (const callId of Object.keys(toolCallNames)) {
      if (!completedToolIds.has(callId)) {
        let finalArgs: Record<string, any> = {};
        try { finalArgs = JSON.parse(toolArgBuffers[callId] || "{}"); } catch { /* noop */ }
        const { toolSummary, toolAction } = extractToolMetadata(undefined, finalArgs);
        onToolCall({
          id: callId,
          name: toolCallNames[callId],
          args: finalArgs,
          output: status === "cancelled" ? "Execution interrupted." : "Done.",
          status: status,
          ...(toolSummary ? { toolSummary } : {}),
          ...(toolAction ? { toolAction } : {}),
        });
        completedToolIds.add(callId);
      }
    }
  };

  // Stable client_request_id for turn idempotency across retry attempts
  const clientRequestId = (context?.client_request_id as string) ||
    (typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `req_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`);

  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };

    let response: Response | null = null;
    let initialError: any = null;

    try {
      if (signal?.aborted) return;
      response = await fetch(`${BASE_URL}/stream`, {
        method: "POST",
        headers,
        signal,
        body: JSON.stringify({
          session_id: sessionId,
          messages: userMessage,
          context: context || {},
          client_request_id: clientRequestId,
        }),
      });
    } catch (err: any) {
      if (signal?.aborted) return;
      initialError = err;
    }

    if (initialError || (response && response.status >= 500)) {
      const isBrowserOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
      let succeeded = false;

      if (!isBrowserOffline) {
        for (let attempt = 1; attempt <= MAX_STREAM_RETRY_ATTEMPTS; attempt++) {
          if (signal?.aborted) return;
          onRetryAttempt?.(attempt);
          // Exponential backoff starting at 2s: 2s, 4s, 8s (14s total)
          const backoff = 2000 * Math.pow(2, attempt - 1);
          await new Promise((r) => setTimeout(r, backoff));
          if (signal?.aborted) return;

          try {
            response = await fetch(`${BASE_URL}/stream`, {
              method: "POST",
              headers,
              signal,
              body: JSON.stringify({
                session_id: sessionId,
                messages: userMessage,
                context: context || {},
                client_request_id: clientRequestId,
              }),
            });
            if (response.ok) {
              succeeded = true;
              onRetryAttempt?.(0);
              break;
            }
            if (response.status < 500) {
              onRetryAttempt?.(0);
              break;
            }
          } catch (retryErr: any) {
            if (signal?.aborted) return;
            initialError = retryErr;
          }
        }
      }

      if (!succeeded) {
        onRetryAttempt?.(0);
        if (initialError && (!response || !response.ok)) {
          throw initialError;
        }
      }
    }

    if (!response) return;

    if (!response.ok) {
      if (response.status === 401) {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('mash:auth_expired'));
        }
      }
      const errText = await response.text().catch(() => "");
      let msg = `Server error (HTTP ${response.status})`;
      try {
        const parsed = JSON.parse(errText);
        if (parsed.detail) msg = parsed.detail;
      } catch {}
      const err: any = new Error(msg);
      err.status = response.status;
      throw err;
    }

    if (!response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let emittedAnyText = false;
    let sawToolCallSinceText = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

      // Support standard SSE frame delimiters (LF or CRLF) while preserving trailing buffer
      const frames = buffer.split(/(?:\r?\n){2}/);
      buffer = frames.pop() || "";

      for (const frame of frames) {
        for (const line of frame.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const jsonStr = trimmed.slice(5).trim();
          if (!jsonStr) continue;

          // Terminal SSE protocol sentinel frame ([DONE] or [END])
          if (jsonStr === "[DONE]" || jsonStr === "[END]") {
            break;
          }

        try {
          const event = JSON.parse(jsonStr);
          const eventType = String(event.type || "").toUpperCase();
          const data = event.data && typeof event.data === "object" ? event.data : {};
          if (event.run_id || data.run_id) {
            currentRunId = String(event.run_id || data.run_id);
          }

          // 1. Text token delta (the main assistant output)
          if (eventType === "TEXT_MESSAGE_CONTENT" || eventType === "TEXT_MESSAGE_CHUNK") {
            const rawToken = event.delta ?? data.delta ?? event.content ?? data.content ?? "";
            if (typeof rawToken === "string" && rawToken) {
              if (/^\[(DONE|END|done|end|empty)\]$/i.test(rawToken.trim())) continue;
              const tokenText = rawToken.replace(/(\s*\[(DONE|END|done|end)\]\s*)+$/gi, '');
              if (tokenText) {
                const prefix = emittedAnyText && sawToolCallSinceText && !tokenText.startsWith('\n') ? '\n\n' : '';
                emittedAnyText = true;
                sawToolCallSinceText = false;
                onToken(prefix + tokenText);
              }
            }
          }

          // 2. Thinking/Reasoning deltas — CONTENT events
          else if (
            eventType === "THINKING_TEXT_MESSAGE_CONTENT" ||
            eventType === "REASONING_MESSAGE_CONTENT" ||
            eventType === "REASONING_MESSAGE_CHUNK"
          ) {
            const rawThought = event.delta ?? data.delta ?? event.content ?? data.content ?? "";
            if (typeof rawThought === "string" && rawThought) {
              if (/^\[(DONE|END|done|end|empty)\]$/i.test(rawThought.trim())) continue;
              const thoughtText = rawThought.replace(/(\s*\[(DONE|END|done|end)\]\s*)+$/gi, '');
              if (thoughtText && onThought) onThought(thoughtText);
            }
          }

          // 2b. Thinking/Reasoning Completed
          else if (
            eventType === "THINKING_TEXT_MESSAGE_END" ||
            eventType === "REASONING_MESSAGE_END"
          ) {
            if (onThinkingEnd) onThinkingEnd();
          }

          // 3. Tool Call Started — name + id become available here
          else if (eventType === "TOOL_CALL_START") {
            sawToolCallSinceText = true;
            const rawId = String(event.tool_call_id || data.tool_call_id || data.id || `tc_${Date.now()}`);
            const callId = `${event.run_id || data.run_id || currentRunId || 'run'}_${rawId}`;
            const toolName = event.tool_call_name || data.tool_call_name || event.name || data.name || "action";
            toolArgBuffers[callId] = "";
            toolCallNames[callId] = toolName;
            if (onToolCall) {
              onToolCall({ id: callId, name: toolName, args: {}, status: "running" });
            }
          }

          // 4. Tool Call Args — streamed JSON chunks for the arguments
          else if (eventType === "TOOL_CALL_ARGS") {
            const rawId = String(event.tool_call_id || data.tool_call_id || data.id || "");
            const callId = `${event.run_id || data.run_id || currentRunId || 'run'}_${rawId}`;
            const deltaArg = event.delta ?? data.delta ?? event.arguments ?? data.arguments ?? "";
            if (callId && deltaArg) {
              toolArgBuffers[callId] = (toolArgBuffers[callId] || "") + deltaArg;
              let parsedArgs: Record<string, any> = {};
              // Fast pre-flight guard avoids O(N^2) syntax error exceptions on incomplete intermediate JSON chunks
              const curBuf = toolArgBuffers[callId].trimEnd();
              if (curBuf.endsWith('}')) {
                try { parsedArgs = JSON.parse(curBuf); } catch { /* still buffering */ }
              }
              if (onToolCall) {
                const currentName = toolCallNames[callId] || event.tool_call_name || data.tool_call_name || "action";
                const { toolSummary, toolAction } = extractToolMetadata(
                  { toolSummary: event.toolSummary || data.toolSummary, tool_summary: event.tool_summary || data.tool_summary, description: event.description || data.description, toolAction: event.toolAction || data.toolAction, tool_action: event.tool_action || data.tool_action },
                  parsedArgs
                );
                onToolCall({
                  id: callId,
                  name: currentName,
                  args: parsedArgs,
                  status: "running",
                  ...(toolSummary ? { toolSummary } : {}),
                  ...(toolAction ? { toolAction } : {}),
                });
              }
            }
          }

          // 5. Tool Call End — args fully streamed, finalize
          else if (eventType === "TOOL_CALL_END") {
            const rawId = String(event.tool_call_id || data.tool_call_id || data.id || "");
            const callId = `${event.run_id || data.run_id || currentRunId || 'run'}_${rawId}`;
            if (callId && onToolCall) {
              let finalArgs: Record<string, any> = {};
              try { finalArgs = JSON.parse(toolArgBuffers[callId] || "{}"); } catch { /* noop */ }
              const currentName = toolCallNames[callId] || event.tool_call_name || data.tool_call_name || "action";
              const { toolSummary, toolAction } = extractToolMetadata(
                { toolSummary: event.toolSummary || data.toolSummary, tool_summary: event.tool_summary || data.tool_summary, description: event.description || data.description, toolAction: event.toolAction || data.toolAction, tool_action: event.tool_action || data.tool_action },
                finalArgs
              );
              onToolCall({
                id: callId,
                name: currentName,
                args: finalArgs,
                status: "running",
                ...(toolSummary ? { toolSummary } : {}),
                ...(toolAction ? { toolAction } : {}),
              });
            }
          }

          // 6. Tool Call Result — the output/response from the tool execution
          else if (eventType === "TOOL_CALL_RESULT") {
            const rawId = String(event.tool_call_id || data.tool_call_id || data.id || "");
            const callId = `${event.run_id || data.run_id || currentRunId || 'run'}_${rawId}`;
            // Backend field is `content` (not `output`)
            const rawOutput = event.content ?? data.content ?? event.output ?? data.output ?? event.result ?? data.result ?? "";
            const outputStr = typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput, null, 2);
            if (callId && onToolCall) {
              let finalArgs: Record<string, any> = {};
              try { finalArgs = JSON.parse(toolArgBuffers[callId] || "{}"); } catch { /* noop */ }
              const currentName = toolCallNames[callId] || event.tool_call_name || data.tool_call_name || "action";
              const { toolSummary, toolAction } = extractToolMetadata(
                { toolSummary: event.toolSummary || data.toolSummary, tool_summary: event.tool_summary || data.tool_summary, description: event.description || data.description, toolAction: event.toolAction || data.toolAction, tool_action: event.tool_action || data.tool_action },
                finalArgs
              );
              // Only flag failed if wire protocol explicitly stamps event as failed/error.
              // Tool stdout/stderr (e.g. CLI non-zero returns or not-found) is valid observation
              // context for the LLM to inspect and self-correct, not a UI failure.
              const isFailed = Boolean(
                event.status === "failed" ||
                data.status === "failed"
              );

              onToolCall({
                id: callId,
                name: currentName,
                args: finalArgs,
                output: outputStr || "Done.",
                status: isFailed ? "failed" : "completed",
                durationSeconds: event.duration_seconds ?? data.duration_seconds,
                ...(toolSummary ? { toolSummary } : {}),
                ...(toolAction ? { toolAction } : {}),
              });
              completedToolIds.add(callId);
            }
          }

          // 6b. Tool Call Pending Approval (RFC-0019 permissions)
          else if (eventType === "TOOL_CALL_PENDING_APPROVAL") {
            const rawId = String(event.tool_call_id || data.tool_call_id || data.id || `tc_${Date.now()}`);
            const callId = `${event.run_id || data.run_id || currentRunId || 'run'}_${rawId}`;
            const toolName = event.tool_name || data.tool_name || "action";
            const params = event.parameters || data.parameters || {};
            completedToolIds.add(callId);
            const { toolSummary, toolAction } = extractToolMetadata(
              { toolSummary: event.prompt || data.prompt },
              params
            );
            if (onToolCall) {
              onToolCall({
                id: callId,
                name: toolName,
                args: params,
                status: "pending_approval",
                toolSummary,
                toolAction,
              });
            }
          }

          // 6c. Compaction events (RFC-0021 / RFC-0024) - Transient status only, vanishes when complete
          else if (eventType === "COMPACTION_STARTED") {
            const reason = event.trigger_reason || data.trigger_reason || "Token threshold reached";
            if (onCompaction) {
              onCompaction({ type: eventType, trigger_reason: reason });
            }
          }
          else if (eventType === "COMPACTION_FINISHED") {
            const tokensSaved = event.tokens_saved ?? data.tokens_saved;
            const summary = tokensSaved ? `Saved ${tokensSaved.toLocaleString()} tokens` : "Compaction complete";
            if (onCompaction) {
              onCompaction({ type: eventType, summary });
            }
          }

          // 7. Run fully finished
          else if (eventType === "RUN_FINISHED") {
            // stream is done — finalize any in-flight running tools
            finalizeRunningTools("completed");
          }

          // 8. Errors — clean normalization avoiding raw JSON envelope dumps in chat
          else if (eventType === "RUN_ERROR" || eventType === "TRANSPORT_ERROR") {
            finalizeRunningTools("cancelled");
            const errStr = event.message || data.message || event.error_message || data.error_message || data.error || "Unknown error";
            if (typeof window !== 'undefined' && (String(errStr).includes("401") || String(errStr).toLowerCase().includes("unauthorized"))) {
              window.dispatchEvent(new CustomEvent('mash:auth_expired'));
            }
            const formatted = formatErrorMessage(errStr);
            const errId = event.run_id || data.run_id || event.error_id || data.error_id || event.id;
            if (onError) {
              onError(formatted, errId);
            } else {
              onToken(`\n\n⚠️ ${formatted}`);
            }
          }

          // 9. Provider retry event — reset uncommitted partial stream buffer across retries
          else if (eventType === "RETRY") {
            const attempt = Number(event.attempt ?? data.attempt ?? 1);
            if (onRetryAttempt) {
              onRetryAttempt(attempt);
            }
          }
        } catch {
          // Malformed JSON line — skip silently
        }
      }
    }
  }
} finally {
    finalizeRunningTools("cancelled");
  }
} catch (err: any) {
    if (signal?.aborted) return; // User stopped the stream intentionally
    onRetryAttempt?.(0);
    console.warn("Error streaming query:", err);

    // Detect WiFi / network disconnection with clear status messages
    const isOffline = typeof window !== 'undefined' && typeof navigator !== 'undefined' && !navigator.onLine;
    const isFetchErr = err?.name === "TypeError" || 
      String(err?.message || "").toLowerCase().includes("failed to fetch") ||
      String(err?.message || "").toLowerCase().includes("networkerror");

    let formatted: string;

    if (isOffline) {
      formatted = "Network connection lost (WiFi disconnected). Reconnection timed out. Agent execution terminated.";
    } else if (isFetchErr) {
      formatted = "Network connection interrupted or backend server unreachable. Could not reconnect within time. Agent execution terminated.";
    } else {
      formatted = formatErrorMessage(err?.message || String(err));
    }

    if (onError) {
      onError(formatted);
    } else {
      onToken(`\n\n⚠️ ${formatted}`);
    }
  }
}
