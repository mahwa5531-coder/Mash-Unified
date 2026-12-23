// SSE wire protocol event parser, sentinel stripper, artifact builder, and session rehydration (<250 LOC).

import type { Message, Turn } from '@/types/chat';
import type { ArtifactItem } from '@/types/artifacts';
import { extractArtifacts } from '@/features/artifacts/utils/extraction';
import { fetchTranscript, fetchSessionQueue } from '@/services/sessions';
import { parseSessionHistory } from '@/features/chat/utils/turns';
import { sessionStore, getOrCreateSessionState, notifyStoreListeners } from '../state/sessionStore';

export interface StreamWireEvent {
  type: string;
  delta?: string;
  content?: string;
  run_id?: string;
  tool_call_id?: string;
  tool_call_name?: string;
  name?: string;
  arguments?: string;
  parameters?: any;
  data?: any;
  [key: string]: any;
}

const messageArtifactCache = new WeakMap<Message, ArtifactItem[]>();

export function getCachedArtifacts(msg: Message, isStreamingMsg: boolean): ArtifactItem[] {
  if (isStreamingMsg || msg.status === 'running') return [];
  let cached = messageArtifactCache.get(msg);
  if (!cached) {
    cached = extractArtifacts(msg);
    messageArtifactCache.set(msg, cached);
  }
  return cached;
}

export function buildTurnArtifactMap(
  turns: Turn[],
  isStreaming: boolean,
  streamingCache?: Map<string, ArtifactItem[]>
): Map<string, ArtifactItem[]> {
  const resMap = new Map<string, ArtifactItem[]>();
  const lastTurnIdx = turns.length - 1;

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const isLastTurn = i === lastTurnIdx;
    const turnIdx = turn.turnIndex ?? i;
    for (let j = 0; j < turn.aiMsgs.length; j++) {
      const key = `${turnIdx}_${j}`;
      const isStreamingAiMsg = isStreaming && isLastTurn && j === turn.aiMsgs.length - 1;
      const arts = getCachedArtifacts(turn.aiMsgs[j], isStreamingAiMsg);
      resMap.set(key, arts);
    }
  }

  if (streamingCache) {
    streamingCache.clear();
    for (const [k, v] of resMap.entries()) streamingCache.set(k, v);
  }
  return resMap;
}

export async function rehydrateSessionTranscript(
  sessionId: string,
  onLoaded?: (msgs: Message[], s: any) => void,
  onError?: () => void
) {
  try {
    const resp = await fetchTranscript(sessionId, 100, false, 0);
    const s = sessionStore.get(sessionId);
    if (!s || (s.isHistoryLoaded && s.loadedRawCount > 0 && !s.isStreaming)) return;
    const rawLines = resp.lines || [];
    s.isHistoryLoaded = true;
    s.historyLoadError = false;
    s.totalHistoryCount = resp.total || 0;
    s.snapshotTotal = resp.snapshotTotal ?? s.totalHistoryCount;
    s.nextBeforeSeq = resp.nextBeforeSeq !== undefined ? resp.nextBeforeSeq : null;
    s.hasMore = resp.hasMore !== undefined ? resp.hasMore : (s.totalHistoryCount > rawLines.length);
    s.projectionVersion = resp.projectionVersion ?? null;
    s.historyGeneration = (s.historyGeneration || 0) + 1;
    s.rawLines = rawLines;
    s.loadedRawCount = rawLines.length;
    if (rawLines.length > 0) {
      const parsedMsgs = parseSessionHistory(rawLines);
      if (s.isStreaming) {
        const existingIds = new Set(s.chatMessages.map((m) => m.id).filter(Boolean));
        const uniqueParsed = parsedMsgs.filter((m) => !m.id || !existingIds.has(m.id));
        s.chatMessages = [...uniqueParsed, ...s.chatMessages];
      } else {
        s.chatMessages = parsedMsgs;
      }
    }
    onLoaded?.(s.chatMessages, s);
  } catch (err) {
    console.warn('Failed to load transcript:', err);
    const s = sessionStore.get(sessionId);
    if (s) { s.isHistoryLoaded = false; s.historyLoadError = true; }
    onError?.();
  }
}

export async function syncBackendSessionQueue(sessionId: string, onSynced?: (queue: string[]) => void) {
  try {
    const backendQueue = await fetchSessionQueue(sessionId);
    const s = sessionStore.get(sessionId);
    if (s && backendQueue?.length && (!s.queuedMessages || s.queuedMessages.length === 0)) {
      s.queuedMessages = [...backendQueue];
      onSynced?.(backendQueue);
      notifyStoreListeners();
    }
  } catch {}
}

export function syncSessionSwitchingState(params: {
  sessionId: string | null;
  activeSessionIdRef: React.MutableRefObject<string | null>;
  history: any;
  steering: any;
  setChatMessages: (msgs: Message[]) => void;
  setIsStreaming: (streaming: boolean) => void;
  setInputPrompt: (prompt: string) => void;
  scrollRef: React.RefObject<HTMLDivElement | null>;
}) {
  const { sessionId, activeSessionIdRef, history, steering, setChatMessages, setIsStreaming, setInputPrompt, scrollRef: _scrollRef } = params;
  if (!sessionId) {
    setChatMessages([]);
    setIsStreaming(false);
    setInputPrompt('');
    steering.setQueuedMessages([]);
    history.setHasEarlierTurns(false);
    history.setRemainingEarlierCount(0);
    history.setIsHistoryLoaded(true);
    history.setHistoryLoadError(false);
    return;
  }
  const state = getOrCreateSessionState(sessionId);
  setChatMessages(state.chatMessages);
  setIsStreaming(state.isStreaming);
  setInputPrompt(state.inputPrompt);
  steering.setQueuedMessages(state.queuedMessages || []);
  history.setIsHistoryLoaded(state.isHistoryLoaded);
  history.setHistoryLoadError(state.historyLoadError ?? false);
  history.updatePaginationState(state);

  syncBackendSessionQueue(sessionId, (queue) => {
    if (activeSessionIdRef.current === sessionId) steering.setQueuedMessages([...queue]);
  });

  if (!state.isHistoryLoaded || (!state.isStreaming && state.chatMessages.length === 0)) {
    rehydrateSessionTranscript(sessionId, (msgs, s) => {
      if (activeSessionIdRef.current === sessionId) {
        history.setIsHistoryLoaded(true);
        history.setHistoryLoadError(false);
        setChatMessages([...msgs]);
        history.updatePaginationState(s);

      }
    }, () => {
      if (activeSessionIdRef.current === sessionId) {
        history.setIsHistoryLoaded(false);
        history.setHistoryLoadError(true);
      }
    });
  } else {
    history.updatePaginationState(state);

  }
}
