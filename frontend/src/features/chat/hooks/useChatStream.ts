"use client";

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import type { Message } from '@/types/chat';
import { buildTurns } from '@/features/chat/utils/turns';
import { cleanUserPromptForComposer } from '../utils/sessionHistoryParser';
import { sessionStore, getOrCreateSessionState, setViewingSession, subscribeToSessionStore, notifyStoreListeners, persistSessionQueue } from '../state/sessionStore';
import { useSessionHistory } from './useSessionHistory';
import { useChatSteering } from './useChatSteering';
import { useSseBufferFlusher } from './useSseBufferFlusher';
import { buildTurnArtifactMap, syncSessionSwitchingState } from './streamEventParser';
import { executeToolApproval } from './streamToolManager';
import { prepareSteerTurn, prepareTurnMessages, resolveActiveSession, stopSessionStream, executeSessionUndo, runChatStream } from './streamRetryManager';
import { syncAuthUsage } from '@/services/auth';
import { fetchTranscript } from '@/services/sessions';
import { createStreamProgress } from '@/services/stream';
import type { PermissionMode } from '../components/composer/PermissionModeSelector';

interface UseChatStreamOptions {
  sessionId: string | null;
  sessionRepo?: string;
  pendingWorkspacePath?: string | null;
  onSessionCreated: (newSessionId: string, title?: string, repoName?: string) => void;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  isPinnedToBottomRef?: React.MutableRefObject<boolean>;
  permissionMode?: PermissionMode;
}

export function useChatStream({
  sessionId,
  sessionRepo,
  pendingWorkspacePath,
  onSessionCreated,
  scrollContainerRef,
  isPinnedToBottomRef,
  permissionMode = 'default',
}: UseChatStreamOptions) {
  const [chatMessages, setChatMessages] = useState<Message[]>([]);
  const [inputPrompt, setInputPrompt] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const fallbackScrollRef = useRef<HTMLDivElement>(null);
  const scrollRef = scrollContainerRef || fallbackScrollRef;

  const activeSessionIdRef = useRef<string | null>(sessionId);
  useEffect(() => { activeSessionIdRef.current = sessionId; }, [sessionId]);

  const { flushActiveStreamBuffer, scheduleFlush, cancelFlush } = useSseBufferFlusher({
    activeSessionIdRef, setChatMessages,
  });

  const history = useSessionHistory({ sessionId, activeSessionIdRef, scrollContainerRef });

  const handleSendMessageRef = useRef<((...args: any[]) => Promise<void>) | null>(null);
  const dispatchSendMessage = useCallback((...args: any[]) => {
    return handleSendMessageRef.current ? handleSendMessageRef.current(...args) : Promise.resolve();
  }, []);

  const steering = useChatSteering({ activeSessionIdRef, sessionId, onSendMessage: dispatchSendMessage });

  // Unified scroll controller - delegate scroll-following ownership to Virtuoso followOutput

  useEffect(() => {
    flushActiveStreamBuffer();
    activeSessionIdRef.current = sessionId;
    setViewingSession(sessionId);
    cancelFlush();
    syncSessionSwitchingState({
      sessionId,
      activeSessionIdRef,
      history,
      steering,
      setChatMessages,
      setIsStreaming,
      setInputPrompt,
      scrollRef,
    });
  }, [sessionId, history.historyRetryNonce, scrollRef, cancelFlush, flushActiveStreamBuffer, history.updatePaginationState]);

  const handleSetInputPrompt = useCallback((val: string | ((prev: string) => string)) => {
    setInputPrompt((prev) => {
      const next = typeof val === 'function' ? val(prev) : val;
      const curSid = activeSessionIdRef.current;
      if (curSid) {
        const s = sessionStore.get(curSid);
        if (s) s.inputPrompt = next;
      }
      return next;
    });
  }, []);

  const handleSendMessage = async (textToSend?: string, isRetry = false, isImmediate = false, targetSessionId?: string, isResume = false, isReattach = false) => {
    const rawText = textToSend !== undefined ? textToSend : inputPrompt;
    if (!rawText.trim() && !isResume && !isReattach) return;
    const userText = rawText.trim();
    if (textToSend === undefined) handleSetInputPrompt('');

    const { activeSid, isNewSession, title } = resolveActiveSession(
      targetSessionId, activeSessionIdRef.current, sessionId, userText, isRetry || isResume || isReattach, onSessionCreated, sessionRepo
    );
    if (!activeSid) return;
    if (!targetSessionId || targetSessionId === activeSessionIdRef.current || !activeSessionIdRef.current) {
      activeSessionIdRef.current = activeSid;
    }
    const targetSession = getOrCreateSessionState(activeSid);

    if (targetSession.isStreaming && !isRetry && !isImmediate && !isResume && !isReattach) {
      targetSession.queuedMessages = [...(targetSession.queuedMessages || []), userText];
      persistSessionQueue(activeSid, targetSession.queuedMessages);
      if (activeSid === activeSessionIdRef.current) steering.setQueuedMessages([...targetSession.queuedMessages]);
      notifyStoreListeners();
      return;
    }
    if (targetSession.isStreaming && isImmediate) stopSessionStream(activeSid);
    targetSession.isQueuePaused = false;

    let currentTurnId = targetSession.activeTurnId || `turn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    if (!isResume && !isReattach) {
      currentTurnId = `turn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      targetSession.activeTurnId = currentTurnId;
      targetSession.chatMessages = prepareSteerTurn(targetSession.chatMessages);
    }

    const { updatedMessages, targetTurnId } = prepareTurnMessages(targetSession.chatMessages, {
      isResume: isResume || isReattach, isRetry, userText, turnId: currentTurnId, activeSid,
    });
    targetSession.chatMessages = updatedMessages;
    targetSession.activeTurnId = targetTurnId;
    if (!isResume && !isRetry && !isReattach) {
      if (!targetSession.isHistoryLoaded && targetSession.chatMessages.length === 2) targetSession.isHistoryLoaded = true;
    }

    if (!isReattach) {
      targetSession.activeClientRequestId = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `req_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
      targetSession.lastStreamEventSeq = 0;
      targetSession.streamProgress = createStreamProgress(targetSession.activeClientRequestId);
    }
    targetSession.streamProgress ||= createStreamProgress(targetSession.activeClientRequestId);

    targetSession.wasUserAborted = false;
    targetSession.isStreaming = true;
    targetSession.tokenBuffer = '';
    targetSession.thoughtBuffer = '';
    targetSession.turnStartTime = isResume ? (targetSession.turnStartTime || Date.now()) : Date.now();
    targetSession.thinkingDuration = null;
    targetSession.abortController = new AbortController();

    if (activeSid === activeSessionIdRef.current) {
      setChatMessages([...targetSession.chatMessages]);
      setIsStreaming(true);
      if (isPinnedToBottomRef) isPinnedToBottomRef.current = true;
    }
    notifyStoreListeners();

    await runChatStream(activeSid, userText, {
      turnId: targetTurnId,
      isResume,
      isReattach,
      clientRequestId: targetSession.activeClientRequestId,
      afterEventSeq: targetSession.lastStreamEventSeq || 0,
      streamProgress: targetSession.streamProgress,
      signal: targetSession.abortController.signal,
      scheduleFlush,
      flushBuffer: () => flushActiveStreamBuffer(activeSid),
      onUpdateMessages: (msgs) => { if (activeSid === activeSessionIdRef.current) setChatMessages(msgs); },
      onStreamEnd: () => {
        if (activeSid === activeSessionIdRef.current) setIsStreaming(false);
        void syncAuthUsage();
        if (targetSession.isHistoryLoaded && targetSession.totalHistoryCount > 0) {
          // Reconcile persisted total from indexed SQLite projection without moving the
          // older-history snapshot cursor (nextBeforeSeq / snapshotTotal stay anchored).
          const reqGen = targetSession.historyGeneration || 0;
          void fetchTranscript(activeSid, 1, true, 0).then((resp) => {
            const live = sessionStore.get(activeSid);
            if (!live || (live.historyGeneration || 0) !== reqGen) return;
            if (typeof resp?.total !== 'number' || resp.total <= 0) return;
            const delta = Math.max(0, resp.total - live.totalHistoryCount);
            live.totalHistoryCount = resp.total;
            live.loadedRawCount += delta;
          }).catch(() => {});
        }
      },
      onStreamSequence: (seq) => {
        targetSession.lastStreamEventSeq = Math.max(targetSession.lastStreamEventSeq || 0, seq);
      },
      scrollToBottom: () => {}, // Virtuoso followOutput manages stream following natively; no manual scrollTop yanking
      onAutoDispatchQueue: (msg) => handleSendMessage(msg, false, false, activeSid),
      onSyncSteeringQueue: (q) => { if (activeSid === activeSessionIdRef.current) steering.setQueuedMessages(q); },
      onRestorePrompt: (prompt) => { if (activeSid === activeSessionIdRef.current) setInputPrompt(prompt); },
      isSessionViewed: () => activeSid === activeSessionIdRef.current,
      context: {
        workspace_uri: pendingWorkspacePath || (sessionRepo && sessionRepo !== 'No Repo' ? sessionRepo : 'No Repo'),
        working_directory: pendingWorkspacePath || (sessionRepo && sessionRepo !== 'No Repo' ? sessionRepo : 'No Repo'),
        section: (pendingWorkspacePath || (sessionRepo && sessionRepo !== 'No Repo')) ? 'workspace' : 'conversation',
        ...(isNewSession ? { title, custom_title: title } : {}),
        thinking_effort: 'high',
        permission_mode: permissionMode || 'default',
      },
    });
  };
  handleSendMessageRef.current = handleSendMessage;

  const handleStopStreaming = useCallback(async () => {
    const curSid = activeSessionIdRef.current;
    if (!curSid) return;
    flushActiveStreamBuffer();
    setIsStreaming(false);
    const msgs = stopSessionStream(curSid);
    if (msgs.length && curSid === activeSessionIdRef.current) setChatMessages(msgs);
  }, [flushActiveStreamBuffer]);

  const handleRetry = useCallback((userText?: string, targetSid?: string) => {
    const sidToUse = targetSid || activeSessionIdRef.current || sessionId;
    if (sidToUse && handleSendMessageRef.current) handleSendMessageRef.current(userText, true, false, sidToUse);
  }, [sessionId]);

  const handleUndo = useCallback((flatIdx?: number, userText?: string, turnIdx?: number, turnId?: string) => {
    const activeSid = activeSessionIdRef.current || sessionId;
    if (!activeSid) return;
    // Invalidate any in-flight older-page transcript request so it cannot reintroduce undone rows.
    const st = sessionStore.get(activeSid);
    if (st) st.historyGeneration = (st.historyGeneration || 0) + 1;
    const msgs = executeSessionUndo(activeSid, flatIdx, turnIdx, turnId, (restored) => {
      if (activeSid === activeSessionIdRef.current) setChatMessages(restored);
    });
    if (msgs) setChatMessages(msgs);
    setIsStreaming(false);
    if (userText) handleSetInputPrompt(cleanUserPromptForComposer(userText));
  }, [sessionId, handleSetInputPrompt]);

  const turns = useMemo(() => buildTurns(chatMessages), [chatMessages]);
  const streamingArtifactsCacheRef = useRef<Map<string, any>>(new Map());
  const artifactsByTurnMsg = useMemo(
    () => buildTurnArtifactMap(turns, isStreaming, streamingArtifactsCacheRef.current),
    [turns, isStreaming]
  );

  const handleLoadEarlier = useCallback(async (onOlderTurnsLoaded?: (count: number) => void) => {
    await history.loadEarlierTurns((olderMsgs, count) => {
      if (onOlderTurnsLoaded && count && count > 0) {
        onOlderTurnsLoaded(count);
      }
      setChatMessages([...olderMsgs]);
    });
  }, [history]);

  useEffect(() => {
    return subscribeToSessionStore(() => {
      const curSid = activeSessionIdRef.current;
      if (!curSid) return;
      const s = sessionStore.get(curSid);
      if (s) {
        setIsStreaming(s.isStreaming);
        steering.setQueuedMessages([...(s.queuedMessages || [])]);
      }
    });
  }, [steering]);

  const approveToolCall = useCallback(
    async (toolCallId: string, action: 'allow_once' | 'allow' | 'deny', feedback?: string): Promise<boolean> => {
      const curSid = activeSessionIdRef.current || sessionId;
      if (!curSid) return false;
      const ok = await executeToolApproval(curSid, toolCallId, action, feedback);
      if (!ok) return false;
      const s = sessionStore.get(curSid);
      if (curSid === activeSessionIdRef.current && s) {
        setChatMessages(s.chatMessages);
      }
      // Check if there are still other pending approval tools in the turn waiting for user decision
      const hasOtherPending = s?.chatMessages.some((m) =>
        m.tools?.some((t) => (t.status === 'pending_approval' || (t as any).pending) && !t.decision && t.id !== toolCallId)
      );
      if (hasOtherPending) {
        return true;
      }
      dispatchSendMessage('', false, true, curSid, true);
      return true;
    },
    [sessionId, dispatchSendMessage]
  );

  const send = useCallback((textToSend?: string, isRetry = false, isImmediate = false, targetSessionId?: string, isResume = false, isReattach = false) => {
    return handleSendMessageRef.current?.(textToSend, isRetry, isImmediate, targetSessionId, isResume, isReattach);
  }, []);

  return {
    chatMessages, inputPrompt, setInputPrompt: handleSetInputPrompt, isStreaming,
    isHistoryLoaded: history.isHistoryLoaded, historyLoadError: history.historyLoadError,
    retryLoadHistory: history.retryLoadHistory, queuedMessages: steering.queuedMessages,
    queuedMessage: steering.queuedMessage, turns, artifactsByTurnMsg, send,
    stop: handleStopStreaming, retry: handleRetry, undo: handleUndo, approveToolCall,
    injectQueued: steering.injectQueued, discardQueued: steering.discardQueued, isQueuePaused: steering.isQueuePaused, resumeQueue: steering.resumeQueue,
    hasEarlierTurns: history.hasEarlierTurns, isLoadingEarlier: history.isLoadingEarlier,
    earlierLoadError: history.earlierLoadError,
    remainingEarlierCount: history.remainingEarlierCount, loadEarlierTurns: handleLoadEarlier,
  };
}
