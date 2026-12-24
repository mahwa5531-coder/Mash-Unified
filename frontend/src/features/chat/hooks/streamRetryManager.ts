// Disconnect recovery, retry reset, continue logic, and abort/error management (<250 LOC).

import type { Message } from '@/types/chat';
import { BASE_URL, safeFetch } from '@/services/client';
import { markSessionViewed } from '@/services/sessions';
import { streamQuery, type StreamProgress } from '@/services/stream';
export { formatErrorMessage } from '@/services/stream';
import { generateCleanSessionTitle } from '@/utils/sessionTitle';
import { findTargetAssistantIdx, sessionStore, notifyStoreListeners, persistSessionQueue } from '../state/sessionStore';
import { createStreamCallbacks } from './streamToolManager';

export function prepareRetryMessages(
  messages: Message[], activeTurnId?: string | null, activeSid?: string
): { updatedMessages: Message[]; targetTurnId: string } {
  const targetIdx = findTargetAssistantIdx(messages, activeTurnId);
  const startNow = Date.now();
  if (targetIdx >= 0) {
    const next = [...messages];
    const existingTurnId = next[targetIdx].turnId || activeTurnId || `turn_${startNow}_${Math.random().toString(36).slice(2, 6)}`;
    next[targetIdx] = {
      role: 'assistant', turnId: existingTurnId, status: 'running', content: '', thoughts: [], tools: [], tasks: [], steps: [], error: undefined, retryAttempt: undefined, sessionId: activeSid, turnStartTime: startNow,
    };
    return { updatedMessages: next, targetTurnId: existingTurnId };
  }
  const fallbackTurnId = activeTurnId || `turn_${startNow}_${Math.random().toString(36).slice(2, 6)}`;
  return {
    updatedMessages: [...messages, { role: 'assistant', turnId: fallbackTurnId, status: 'running', content: '', thoughts: [], tools: [], tasks: [], steps: [], retryAttempt: undefined, sessionId: activeSid, turnStartTime: startNow }],
    targetTurnId: fallbackTurnId,
  };
}

export function prepareResumeMessages(messages: Message[], activeTurnId?: string | null): { updatedMessages: Message[]; targetTurnId: string } {
  const targetIdx = findTargetAssistantIdx(messages, activeTurnId);
  const fallbackTurnId = activeTurnId || `turn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  if (targetIdx >= 0) {
    const next = [...messages];
    next[targetIdx] = { ...next[targetIdx], status: 'running', error: undefined, errorId: undefined, retryAttempt: undefined };
    return { updatedMessages: next, targetTurnId: next[targetIdx].turnId || fallbackTurnId };
  }
  return { updatedMessages: messages, targetTurnId: fallbackTurnId };
}

export function prepareSteerTurn(messages: Message[]): Message[] {
  return messages.map((m) => {
    let updated = m;
    if (m.role === 'assistant' && m.status === 'running') updated = { ...updated, status: 'completed' as const };
    let tools = updated.tools;
    if (tools && tools.some((t) => t.status === 'pending_approval' && !t.decision)) {
      tools = tools.map((t) => t.status === 'pending_approval' && !t.decision ? { ...t, status: 'denied' as const, decision: 'deny' as const } : t);
      updated = { ...updated, tools };
    }
    let steps = updated.steps;
    if (steps && steps.some((st: any) => (st.status === 'pending_approval' || st.type === 'approval') && !st.decision)) {
      steps = steps.map((st: any) =>
        (st.status === 'pending_approval' || st.type === 'approval') && !st.decision
          ? { ...st, status: 'denied', decision: 'deny' }
          : st
      );
      updated = { ...updated, steps };
    }
    return updated;
  });
}

export function prepareTurnMessages(
  messages: Message[],
  options: { isResume?: boolean; isRetry?: boolean; userText: string; turnId: string; activeSid?: string }
): { updatedMessages: Message[]; targetTurnId: string } {
  if (options.isResume) return prepareResumeMessages(messages, options.turnId);
  if (options.isRetry) return prepareRetryMessages(messages, options.turnId, options.activeSid);
  const startNow = Date.now();
  const currentStamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return {
    updatedMessages: [
      ...messages,
      { id: `msg_u_${startNow}`, turnId: options.turnId, status: 'completed', role: 'user', content: options.userText, timestamp: currentStamp, thoughts: [], tools: [], tasks: [], sessionId: options.activeSid },
      { id: `msg_a_${startNow}`, turnId: options.turnId, status: 'running', role: 'assistant', content: '', thoughts: [], tools: [], tasks: [], steps: [], sessionId: options.activeSid, turnStartTime: startNow },
    ],
    targetTurnId: options.turnId,
  };
}

export function computeUndoMessages(messages: Message[], flatIdx?: number): Message[] {
  if (typeof flatIdx === 'number') return messages.slice(0, flatIdx);
  let removeCount = 0;
  if (messages.length > 0 && messages[messages.length - 1].role === 'assistant') removeCount++;
  if (messages.length > removeCount && messages[messages.length - 1 - removeCount].role === 'user') removeCount++;
  return messages.slice(0, messages.length - removeCount);
}

const isTransientCompaction = (item: any): boolean =>
  String(item?.id || '').startsWith('compaction_') || item?.name === 'compaction';

function pruneTransientCompaction(msg: Message): Message {
  const tools = msg.tools?.some(isTransientCompaction) ? msg.tools.filter((t) => !isTransientCompaction(t)) : msg.tools;
  const steps = msg.steps?.some(isTransientCompaction) ? msg.steps.filter((s) => !isTransientCompaction(s)) : msg.steps;
  return tools === msg.tools && steps === msg.steps ? msg : { ...msg, tools, steps };
}

export function applyStreamError(messages: Message[], activeTurnId: string | null, errorText: string, errorId?: string, turnStartTime?: number): Message[] {
  const elapsed = turnStartTime && turnStartTime > 0 ? Math.max(1, Math.round((Date.now() - turnStartTime) / 1000)) : undefined;
  const next = [...messages];
  const idx = findTargetAssistantIdx(next, activeTurnId);
  if (idx >= 0 && next[idx].status !== 'aborted') {
    next[idx] = {
      ...pruneTransientCompaction(next[idx]),
      status: 'error',
      error: errorText,
      retryAttempt: undefined,
      totalDurationSeconds: elapsed ?? next[idx].totalDurationSeconds,
      ...(errorId ? { errorId } : {}),
    };
  }
  return next;
}

export function applyStreamAbort(messages: Message[], activeTurnId: string | null, turnStartTime: number): Message[] {
  const elapsed = turnStartTime > 0 ? Math.max(1, Math.round((Date.now() - turnStartTime) / 1000)) : undefined;
  const next = [...messages];
  const targetIdx = findTargetAssistantIdx(next, activeTurnId);
  if (targetIdx >= 0) {
    next[targetIdx] = { ...pruneTransientCompaction(next[targetIdx]), status: 'aborted', retryAttempt: undefined, totalDurationSeconds: elapsed ?? next[targetIdx].totalDurationSeconds };
  }
  return next;
}

export function applyStreamCompletion(messages: Message[], activeTurnId: string | null, wasUserAborted: boolean, turnStartTime: number): Message[] {
  const totalElapsed = turnStartTime > 0 ? Math.max(1, Math.round((Date.now() - turnStartTime) / 1000)) : undefined;
  const next = [...messages];
  const idx = findTargetAssistantIdx(next, activeTurnId);
  const terminalStatus = wasUserAborted ? 'aborted' : 'completed';

  // Finalize ALL still-running assistant messages belonging to this turn (not just the last one),
  // so earlier assistant messages' tool receipts/artifacts render immediately at turn end.
  for (let i = 0; i < next.length; i++) {
    const m = next[i];
    if (m.role !== 'assistant' || m.status !== 'running') continue;
    const belongsToTurn = activeTurnId ? m.turnId === activeTurnId : i === idx;
    if (!belongsToTurn) continue;
    next[i] = {
      ...pruneTransientCompaction(m),
      status: terminalStatus,
      retryAttempt: undefined,
      totalDurationSeconds: i === idx ? (totalElapsed ?? m.totalDurationSeconds) : m.totalDurationSeconds,
    };
  }

  if (idx >= 0 && next[idx].status !== 'aborted' && next[idx].status !== 'error') {
    next[idx] = { ...pruneTransientCompaction(next[idx]), status: terminalStatus, retryAttempt: undefined, totalDurationSeconds: totalElapsed ?? next[idx].totalDurationSeconds };
  } else if (idx >= 0) {
    const cleaned = pruneTransientCompaction(next[idx]);
    next[idx] = cleaned.totalDurationSeconds === undefined && totalElapsed ? { ...cleaned, totalDurationSeconds: totalElapsed } : cleaned;
  }
  return next;
}

export function finalizeStreamSession(activeSid: string, isViewed = true): { updatedMessages: Message[]; nextQueuedMsg: string | null } {
  const s = sessionStore.get(activeSid);
  let nextQueuedMsg: string | null = null;
  let updatedMessages: Message[] = [];
  if (s) {
    s.isStreaming = false;
    s.abortController = null;
    if (!isViewed) {
      s.hasUnread = true;
    }
    s.chatMessages = applyStreamCompletion(s.chatMessages, s.activeTurnId, !!s.wasUserAborted, s.turnStartTime);
    updatedMessages = s.chatMessages;
    const wasAborted = s.wasUserAborted;
    s.wasUserAborted = false;
    const targetIdx = findTargetAssistantIdx(s.chatMessages, s.activeTurnId);
    const endedWithError = targetIdx >= 0 && s.chatMessages[targetIdx]?.status === 'error';
    const hasPending = s.chatMessages.some((m) => m.tools?.some((t) => t.status === 'pending_approval' && !t.decision));
    if ((wasAborted || endedWithError) && s.queuedMessages?.length) {
      s.isQueuePaused = true;
    } else if (!wasAborted && !endedWithError && !hasPending && s.queuedMessages?.length) {
      s.isQueuePaused = false;
      nextQueuedMsg = s.queuedMessages.shift() || null;
      persistSessionQueue(activeSid, s.queuedMessages);
    }
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('mash:turn_completed', { detail: { sessionId: activeSid } }));
  notifyStoreListeners();
  if (isViewed) {
    markSessionViewed(activeSid).catch(() => {});
  }
  return { updatedMessages, nextQueuedMsg };
}

export function resolveActiveSession(
  targetSessionId: string | undefined, currentSid: string | null, sessionIdProp: string | null, userText: string,
  skipNew: boolean, onCreated: (id: string, title?: string, repo?: string) => void, repo?: string
): { activeSid: string; isNewSession: boolean; title: string } {
  const isExisting = Boolean(currentSid || sessionIdProp);
  const isNewSession = !skipNew && !isExisting;
  let activeSid = targetSessionId || currentSid || sessionIdProp || '';
  if (isNewSession && !activeSid) {
    const randSuffix = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '').slice(0, 10) : Math.random().toString(36).slice(2, 10);
    activeSid = `sess_${Date.now().toString(36)}_${randSuffix}`;
  }
  const title = generateCleanSessionTitle(userText || 'Resumed Turn', activeSid);
  if (isNewSession) {
    onCreated(activeSid, title, repo);
  }
  return { activeSid, isNewSession, title };
}

export function stopSessionStream(curSid: string): Message[] {
  const s = sessionStore.get(curSid);
  if (!s || (!s.isStreaming && !s.abortController)) return [];
  s.wasUserAborted = true;
  s.isStreaming = false;
  s.chatMessages = applyStreamAbort(s.chatMessages, s.activeTurnId, s.turnStartTime);
  notifyStoreListeners();
  const ctrl = s.abortController;
  s.abortController = null;
  ctrl?.abort();
  safeFetch(`${BASE_URL}/stop`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: curSid, user_id: 'default_user', force: true }),
  }).catch(() => {});
  return s.chatMessages;
}

export function executeSessionUndo(
  activeSid: string,
  flatIdx?: number,
  turnIdx?: number,
  turnId?: string,
  onFailure?: (restoredMessages: Message[]) => void,
): Message[] | null {
  const s = sessionStore.get(activeSid);
  if (!s) return null;
  s.abortController?.abort();
  s.isStreaming = false;
  const previousMessages = s.chatMessages;
  s.chatMessages = computeUndoMessages(s.chatMessages, flatIdx);
  notifyStoreListeners();
  const rollback = (reason: unknown) => {
    console.warn(`Undo failed for session ${activeSid}:`, reason);
    s.chatMessages = previousMessages;
    notifyStoreListeners();
    onFailure?.(previousMessages);
  };
  safeFetch(`${BASE_URL}/sessions/${activeSid}/undo`, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from_turn: turnIdx ?? 0, turn_id: turnId }),
  })
    .then((res) => { if (!res.ok) rollback(`HTTP ${res.status}`); })
    .catch(rollback);
  return s.chatMessages;
}

export async function runChatStream(
  activeSid: string, userText: string,
  options: {
    turnId?: string;
    isResume: boolean; isReattach?: boolean; clientRequestId?: string; afterEventSeq?: number;
    streamProgress?: StreamProgress;
    signal?: AbortSignal; context: Record<string, any>; scheduleFlush: () => void; flushBuffer: () => void;
    onStreamSequence?: (seq: number) => void;
    onUpdateMessages: (msgs: Message[]) => void; onStreamEnd: () => void; scrollToBottom: () => void;
    onAutoDispatchQueue: (msg: string) => void; onSyncSteeringQueue?: (queue: string[]) => void;
    onRestorePrompt?: (prompt: string) => void; isSessionViewed?: () => boolean;
  }
) {
  const ownsActiveTurn = (s?: { activeTurnId: string | null; abortController: AbortController | null }) =>
    !s || ((!options.turnId || s.activeTurnId === options.turnId) && (!options.signal || !s.abortController || s.abortController.signal === options.signal));

  try {
    await streamQuery(
      activeSid, options.isResume || options.isReattach ? '' : userText,
      createStreamCallbacks(activeSid, {
        turnId: options.turnId,
        scheduleFlush: options.scheduleFlush, flushBuffer: options.flushBuffer, onUpdateMessages: options.onUpdateMessages,
        onStreamError: (errText, errId) => {
          const s = sessionStore.get(activeSid);
          if (!s) return;
          const isCurrent = ownsActiveTurn(s);
          if (isCurrent) options.flushBuffer();
          s.chatMessages = applyStreamError(s.chatMessages, options.turnId ?? s.activeTurnId, errText, errId, s.turnStartTime);
          if (isCurrent) {
            s.isStreaming = false;
            s.abortController = null;
          }
          options.onUpdateMessages(s.chatMessages);
          if (isCurrent) options.onStreamEnd();
          notifyStoreListeners();
        },
        onToolCallRender: options.scrollToBottom,
      }),
      {
        ...options.context,
        client_request_id: options.clientRequestId,
        after_event_seq: options.afterEventSeq || 0,
        reattach: !!options.isReattach,
      },
      options.signal,
      options.onStreamSequence,
      options.streamProgress,
    );
  } catch (err: any) {
    console.warn('Stream exception:', err);
    const isAuthError =
      err?.status === 401 ||
      (err?.message && (err.message.includes("401") || err.message.toLowerCase().includes("authentication required")));
    if (isAuthError) {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mash:auth_expired'));
      }
    }
    const s = sessionStore.get(activeSid);
    if (s) {
      if (isAuthError && !options.isResume) {
        s.chatMessages = computeUndoMessages(s.chatMessages);
        s.inputPrompt = userText;
        if (options.onRestorePrompt) {
          options.onRestorePrompt(userText);
        }
      } else {
        s.chatMessages = applyStreamError(s.chatMessages, options.turnId ?? s.activeTurnId, err?.message || 'Agent execution encountered an error.', undefined, s.turnStartTime);
      }
      options.onUpdateMessages(s.chatMessages);
    }
  } finally {
    const s = sessionStore.get(activeSid);
    if (!ownsActiveTurn(s)) {
      if (s && options.turnId) {
        s.chatMessages = applyStreamCompletion(s.chatMessages, options.turnId, true, s.turnStartTime);
        options.onUpdateMessages(s.chatMessages);
      }
      return;
    }
    options.flushBuffer();
    const isViewed = options.isSessionViewed ? options.isSessionViewed() : true;
    const { updatedMessages, nextQueuedMsg } = finalizeStreamSession(activeSid, isViewed);
    options.onUpdateMessages(updatedMessages);
    options.onStreamEnd();
    const cur = sessionStore.get(activeSid);
    if (cur?.queuedMessages && options.onSyncSteeringQueue) options.onSyncSteeringQueue([...cur.queuedMessages]);
    if (nextQueuedMsg) {
      // shifting next-turn queue must NOT delete from backend steering mailbox
      setTimeout(() => options.onAutoDispatchQueue(nextQueuedMsg), 80);
    }
  }
}
