"use client";

import { useState, useCallback, useRef } from 'react';
import { fetchTranscript } from '@/services/sessions';
import { parseSessionHistory, buildTurns } from '@/features/chat/utils/turns';
import { sessionStore, type SessionRuntimeState } from '../state/sessionStore';
import type { Message } from '@/types/chat';

interface UseSessionHistoryOptions {
  sessionId: string | null;
  activeSessionIdRef: React.RefObject<string | null>;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  onHistoryLoaded?: (msgs: Message[]) => void;
}

export function useSessionHistory({
  sessionId,
  activeSessionIdRef,
  scrollContainerRef: _scrollContainerRef,
  onHistoryLoaded: _onHistoryLoaded,
}: UseSessionHistoryOptions) {
  const [isHistoryLoaded, setIsHistoryLoaded] = useState<boolean>(
    () => !sessionId || (sessionStore.get(sessionId)?.isHistoryLoaded ?? false)
  );
  const [historyLoadError, setHistoryLoadError] = useState<boolean>(
    () => !sessionId ? false : (sessionStore.get(sessionId)?.historyLoadError ?? false)
  );
  const [hasEarlierTurns, setHasEarlierTurns] = useState<boolean>(false);
  const [remainingEarlierCount, setRemainingEarlierCount] = useState<number>(0);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState<boolean>(false);
  const [earlierLoadError, setEarlierLoadError] = useState<boolean>(false);
  const isFetchingEarlierRef = useRef(false);
  const [historyRetryNonce, setHistoryRetryNonce] = useState(0);

  const updatePaginationState = useCallback((s: SessionRuntimeState) => {
    const remaining = s.nextBeforeSeq != null
      ? Math.max(0, s.nextBeforeSeq)
      : Math.max(0, s.totalHistoryCount - s.loadedRawCount);
    setRemainingEarlierCount(remaining);
    setHasEarlierTurns(s.hasMore !== undefined ? s.hasMore : remaining > 0);
  }, []);

  const retryLoadHistory = useCallback(() => {
    setHistoryRetryNonce(n => n + 1);
  }, []);

  const loadEarlierTurns = useCallback(async (onPrepend: (olderMsgs: Message[], prependedTurnsCount?: number) => void) => {
    const curSid = activeSessionIdRef.current;
    if (!curSid) return;
    const s = sessionStore.get(curSid);
    if (!s || isLoadingEarlier || isFetchingEarlierRef.current) return;
    const canUseCursor = s.nextBeforeSeq != null;
    if (!canUseCursor && s.hasMore === false) {
      setHasEarlierTurns(false);
      setRemainingEarlierCount(0);
      return;
    }
    if (!canUseCursor && s.loadedRawCount >= s.totalHistoryCount) {
      setHasEarlierTurns(false);
      setRemainingEarlierCount(0);
      return;
    }

    const reqGeneration = s.historyGeneration || 0;
    const reqBeforeSeq = s.nextBeforeSeq;
    const reqThroughSeq = s.snapshotTotal;
    const reqProjectionVersion = s.projectionVersion;

    isFetchingEarlierRef.current = true;
    setIsLoadingEarlier(true);
    setEarlierLoadError(false);
    try {
      // Paginate in smoother 40-item chunks rather than massive 100-line blocks
      const PAGE_SIZE = 40;
      const resp = await fetchTranscript(
        curSid,
        PAGE_SIZE,
        false,
        s.loadedRawCount,
        canUseCursor
          ? { beforeSeq: reqBeforeSeq, throughSeq: reqThroughSeq, projectionVersion: reqProjectionVersion }
          : undefined,
      );
      // Reject stale responses if the session was reloaded, cleared, or switched mid-flight
      const liveState = sessionStore.get(curSid);
      if (!liveState || (liveState.historyGeneration || 0) !== reqGeneration) {
        return;
      }
      if (resp.projectionStale) {
        setEarlierLoadError(true);
        return;
      }
      const olderLines = resp.lines || [];

      if (olderLines.length > 0) {
        // ponytail: dedup by message id so offset drift or concurrent writes never render duplicate rows.
        const existingIds = new Set((s.rawLines || []).map((line) => String(line?.id || '')).filter(Boolean));
        const uniqueOlderLines = olderLines.filter((line) => {
          const id = String(line?.id || '');
          return !id || !existingIds.has(id);
        });
        s.totalHistoryCount = resp.total || s.totalHistoryCount;
        if (resp.nextBeforeSeq !== undefined) s.nextBeforeSeq = resp.nextBeforeSeq;
        if (resp.hasMore !== undefined) s.hasMore = resp.hasMore;
        if (resp.projectionVersion) s.projectionVersion = resp.projectionVersion;

        if (uniqueOlderLines.length > 0) {
          s.rawLines = [...uniqueOlderLines, ...(s.rawLines || [])];
          s.loadedRawCount += uniqueOlderLines.length;

          const olderMsgs = parseSessionHistory(uniqueOlderLines);
          const olderTurns = buildTurns(olderMsgs);
          s.chatMessages = [...olderMsgs, ...s.chatMessages];

          if (activeSessionIdRef.current === curSid) {
            // pass the exact count of prepended turns so Virtuoso's firstItemIndex decrements atomically
            onPrepend(s.chatMessages, olderTurns.length);
            updatePaginationState(s);
          }
        } else {
          s.loadedRawCount = Math.min(s.totalHistoryCount, s.loadedRawCount + olderLines.length);
          if (activeSessionIdRef.current === curSid) updatePaginationState(s);
        }
      } else {
        // Only mark exhausted when the backend explicitly confirms hasMore === false.
        if (resp.hasMore === false) {
          s.hasMore = false;
          s.nextBeforeSeq = null;
          s.loadedRawCount = s.totalHistoryCount;
        } else if (resp.hasMore === undefined) {
          s.loadedRawCount = s.totalHistoryCount;
        }
        updatePaginationState(s);
      }
    } catch (err) {
      console.warn("Failed to load earlier transcript turns:", err);
      if (activeSessionIdRef.current === curSid) {
        setEarlierLoadError(true);
      }
    } finally {
      isFetchingEarlierRef.current = false;
      setIsLoadingEarlier(false);
    }
  }, [activeSessionIdRef, isLoadingEarlier, updatePaginationState]);

  return {
    isHistoryLoaded,
    setIsHistoryLoaded,
    historyLoadError,
    setHistoryLoadError,
    hasEarlierTurns,
    setHasEarlierTurns,
    remainingEarlierCount,
    setRemainingEarlierCount,
    isLoadingEarlier,
    earlierLoadError,
    historyRetryNonce,
    retryLoadHistory,
    updatePaginationState,
    loadEarlierTurns,
  };
}
