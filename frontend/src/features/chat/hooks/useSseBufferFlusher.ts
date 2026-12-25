"use client";

import { useEffect, useRef, useCallback } from 'react';
import { sessionStore, findTargetAssistantIdx } from '../state/sessionStore';
import { CLEAR_RETRY_STATE, type Message } from '@/types/chat';

interface UseSseBufferFlusherOptions {
  activeSessionIdRef: React.RefObject<string | null>;
  setChatMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  scrollRef?: React.RefObject<HTMLDivElement | null>;
  isAtBottomRef?: React.RefObject<boolean>;
}

export function useSseBufferFlusher({
  activeSessionIdRef,
  setChatMessages,
}: UseSseBufferFlusherOptions) {
  const rafIdRef = useRef<number | null>(null);
  const timeoutIdRef = useRef<NodeJS.Timeout | null>(null);

  const flushActiveStreamBuffer = useCallback((targetSid?: string) => {
    const isTargetOverride = typeof targetSid === 'string' && targetSid.length > 0 && targetSid !== activeSessionIdRef.current;
    if (!isTargetOverride) {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      if (timeoutIdRef.current !== null) {
        clearTimeout(timeoutIdRef.current);
        timeoutIdRef.current = null;
      }
    }
    const curSid = typeof targetSid === 'string' && targetSid.length > 0 ? targetSid : activeSessionIdRef.current;
    if (!curSid) return;
    const s = sessionStore.get(curSid);
    if (!s) return;

    const tokenDelta = s.tokenBuffer;
    const thoughtDelta = s.thoughtBuffer;
    if (!tokenDelta && !thoughtDelta) return;

    const next = [...s.chatMessages];
    const targetIdx = findTargetAssistantIdx(next, s.activeTurnId);
    if (targetIdx === -1) {
      // Retain s.tokenBuffer and s.thoughtBuffer until assistant placeholder mounts
      return;
    }

    s.tokenBuffer = '';
    s.thoughtBuffer = '';

    if (tokenDelta && s.thinkingDuration === null && s.turnStartTime > 0) {
      s.thinkingDuration = Math.max(1, Math.round((Date.now() - s.turnStartTime) / 1000));
    }

    if (targetIdx >= 0) {
      let updatedThoughts = next[targetIdx].thoughts || [];
      const currentSteps: any[] = next[targetIdx].steps && next[targetIdx].steps.length > 0
        ? [...next[targetIdx].steps]
        : [];

      if (thoughtDelta) {
        const currentThoughts = [...updatedThoughts];
        if (currentThoughts.length === 0) {
          currentThoughts.push(thoughtDelta);
        } else {
          currentThoughts[currentThoughts.length - 1] += thoughtDelta;
        }
        updatedThoughts = currentThoughts;

        const lastStep = currentSteps.length > 0 ? currentSteps[currentSteps.length - 1] : null;
        if (lastStep && lastStep.type === 'thinking' && lastStep.status === 'running') {
          lastStep.content = (lastStep.content || '') + thoughtDelta;
        } else {
          currentSteps.push({
            id: `step_${currentSteps.length}`,
            step_index: currentSteps.length,
            type: 'thinking',
            content: thoughtDelta,
            status: 'running',
            startTime: Date.now(),
          });
        }
      }

      if (tokenDelta) {
        // Complete any active thinking step as text has started
        for (const st of currentSteps) {
          if (st.type === 'thinking' && st.status === 'running') {
            st.status = 'completed';
            const sTime = st.startTime || s.turnStartTime || Date.now();
            st.thinkingDurationSeconds = Math.max(1, Math.round((Date.now() - sTime) / 1000));
            if (s.thinkingDuration === null) {
              s.thinkingDuration = st.thinkingDurationSeconds;
            }
          }
        }

        const lastStep = currentSteps.length > 0 ? currentSteps[currentSteps.length - 1] : null;
        if (lastStep && lastStep.type === 'text' && lastStep.status === 'running') {
          lastStep.content = (lastStep.content || '') + tokenDelta;
        } else {
          currentSteps.push({
            id: `step_${currentSteps.length}`,
            step_index: currentSteps.length,
            type: 'text',
            content: tokenDelta,
            status: 'running',
          });
        }
      }

      next[targetIdx] = {
        ...next[targetIdx],
        content: tokenDelta ? next[targetIdx].content + tokenDelta : next[targetIdx].content,
        thoughts: updatedThoughts,
        steps: currentSteps,
        ...CLEAR_RETRY_STATE,
        thinkingDurationSeconds: s.thinkingDuration ?? next[targetIdx].thinkingDurationSeconds,
      };
      s.chatMessages = next;
      if (curSid === activeSessionIdRef.current) setChatMessages(next);
    }
    // Delegated scroll retention entirely to Virtuoso followOutput.
    // Zero manual scrollTop mutations prevent yanking the user away from history during streaming.
  }, [activeSessionIdRef, setChatMessages]);

  const scheduleFlush = useCallback(() => {
    // Fall back to 100ms timer when document.hidden to drain tokens while tab is backgrounded
    if (typeof document !== 'undefined' && document.hidden) {
      if (timeoutIdRef.current === null) {
        timeoutIdRef.current = setTimeout(() => {
          timeoutIdRef.current = null;
          flushActiveStreamBuffer();
        }, 100);
      }
      return;
    }

    // Schedule flush aligned to display animation frames (~60fps)
    if (rafIdRef.current === null) {
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        flushActiveStreamBuffer();
      });
    }
  }, [flushActiveStreamBuffer]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined') {
        if (rafIdRef.current !== null) {
          cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
        if (timeoutIdRef.current !== null) {
          clearTimeout(timeoutIdRef.current);
          timeoutIdRef.current = null;
        }
        flushActiveStreamBuffer();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      if (timeoutIdRef.current !== null) {
        clearTimeout(timeoutIdRef.current);
        timeoutIdRef.current = null;
      }
    };
  }, [flushActiveStreamBuffer]);

  const cancelFlush = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (timeoutIdRef.current !== null) {
      clearTimeout(timeoutIdRef.current);
      timeoutIdRef.current = null;
    }
  }, []);

  return {
    flushActiveStreamBuffer,
    scheduleFlush,
    cancelFlush,
  };
}
