import { Message, Turn } from '@/types/chat';

export { parseSessionHistory } from './sessionHistoryParser';

interface CachedTurnEntry {
  turn: Turn;
  userMsg: Message;
  aiMsgCount: number;
  aiMsgContent: string;
  aiStateKey: string;
  status?: string;
  error?: string;
}

function computeAiStateKey(aiMsgs: Message[]): string {
  // Lightweight O(tools + steps) fingerprint so tool/file/step updates invalidate completedTurnCache.
  let out = '';
  for (let i = 0; i < aiMsgs.length; i++) {
    const m = aiMsgs[i];
    out += `${m.id}:${m.status || ''}:${m.content?.length || 0}:${m.error || ''}|`;
    if (m.tools && m.tools.length > 0) {
      for (let j = 0; j < m.tools.length; j++) {
        const tl = m.tools[j];
        const argLen = tl.args ? JSON.stringify(tl.args).length : 0;
        const outLen = tl.output ? String(tl.output).length : 0;
        out += `t:${tl.id}:${tl.status || ''}:${argLen}:${outLen},`;
      }
    }
    if (m.steps && m.steps.length > 0) {
      out += `s:${m.steps.length}:${(m.steps[m.steps.length - 1] as { status?: string } | undefined)?.status || ''}`;
    }
    out += ';';
  }
  return out;
}

// structural sharing cache so completed past turns retain exact object references across 60fps streaming ticks
const completedTurnCache = new Map<string, CachedTurnEntry>();

// compute chat turn groupings in linear O(N) time with stable keys to avoid 120fps GC thrashing
export function buildTurns(chatMessages: Message[]): Turn[] {
  const result: Turn[] = [];
  let flatIdx = 0;
  for (let i = 0; i < chatMessages.length; i++) {
    const msg = chatMessages[i];
    if (msg.role === 'user') {
      const snippet = typeof msg.content === 'string' ? msg.content.slice(0, 16).replace(/\s+/g, '_') : 'msg';
      // position-independent stable turn ID so prepending older history never shifts React keys or orphans height cache
      const stableId = msg.turnId || msg.id || (msg.sessionId ? `turn_${msg.sessionId}_${msg.timestamp || snippet}` : `turn_${snippet}_${msg.timestamp || flatIdx}`);
      result.push({ 
        id: stableId,
        turnId: msg.turnId,
        status: msg.status,
        userMsg: msg, 
        aiMsgs: [], 
        flatIdx,
        turnIndex: result.length,
        compactionBoundary: msg.compactionBoundary,
        compactionSummary: msg.compactionSummary,
      });
    } else if (result.length > 0) {
      const currentTurn = result[result.length - 1];
      if (currentTurn.aiMsgs.length === 0) {
        currentTurn.aiMsgs.push(msg);
        if (msg.status) {
          currentTurn.status = msg.status;
        }
      } else {
        // Consolidate multiple assistant responses within the same turn into one unified message
        // clone existing message once to preserve state immutability
        const rawExisting = currentTurn.aiMsgs[0];
        const existing: Message = {
          ...rawExisting,
          thoughts: rawExisting.thoughts ? [...rawExisting.thoughts] : [],
          tools: rawExisting.tools ? [...rawExisting.tools] : [],
          steps: rawExisting.steps ? [...rawExisting.steps] : [],
        };
        currentTurn.aiMsgs[0] = existing;

        // Merge thoughts chronologically without duplicates
        if (msg.thoughts && msg.thoughts.length > 0) {
          const existingSet = new Set(existing.thoughts || []);
          for (const th of msg.thoughts) {
            if (!existingSet.has(th)) {
              existing.thoughts.push(th);
              existingSet.add(th);
            }
          }
        }

        // Merge tools by id with O(1) index lookup
        if (msg.tools && msg.tools.length > 0) {
          if (!existing.tools) existing.tools = [];
          const toolIndexMap = new Map<string, number>();
          for (let ti = 0; ti < existing.tools.length; ti++) {
            const tid = existing.tools[ti]?.id;
            if (tid) toolIndexMap.set(tid, ti);
          }
          for (const tl of msg.tools) {
            if (tl.id && toolIndexMap.has(tl.id)) {
              const idx = toolIndexMap.get(tl.id)!;
              existing.tools[idx] = { ...existing.tools[idx], ...tl };
            } else {
              existing.tools.push(tl);
              if (tl.id) toolIndexMap.set(tl.id, existing.tools.length - 1);
            }
          }
        }

        // Merge steps
        if (msg.steps && msg.steps.length > 0) {
          if (!existing.steps) existing.steps = [];
          for (const st of msg.steps) {
            const last = existing.steps[existing.steps.length - 1];
            if (last && last.type === 'thinking' && st.type === 'thinking') {
              const lastContent = last.content || '';
              const stContent = st.content || '';
              if (!lastContent.includes(stContent)) {
                last.content = (lastContent + '\n\n' + stContent).trim();
              }
            } else {
              existing.steps.push(st);
            }
          }
        }

        // Consolidate content cleanly: avoid duplicating prefix drafts
        if (msg.content && msg.content.trim()) {
          const newContent = msg.content.trim();
          const oldContent = existing.content.trim();
          if (!oldContent) {
            existing.content = newContent;
          } else if (newContent.startsWith(oldContent)) {
            existing.content = newContent;
          } else if (!oldContent.includes(newContent)) {
            existing.content = (oldContent + '\n\n' + newContent).trim();
          }
        }

        // Aggregate timing and status
        if (msg.thinkingDurationSeconds) {
          existing.thinkingDurationSeconds = (existing.thinkingDurationSeconds || 0) + msg.thinkingDurationSeconds;
        }
        if (msg.totalDurationSeconds) {
          existing.totalDurationSeconds = Math.max(existing.totalDurationSeconds || 0, msg.totalDurationSeconds);
        }
        if (msg.status) {
          existing.status = msg.status;
          currentTurn.status = msg.status;
        }
        if (msg.error) existing.error = msg.error;
        if (msg.errorId) existing.errorId = msg.errorId;
      }
    } else {
      const stableId = msg.turnId || msg.id || `turn_ctx_0`;
      result.push({
        id: stableId,
        turnId: msg.turnId,
        status: msg.status,
        userMsg: { 
          role: 'user', 
          content: '[Earlier Context]', 
          thoughts: [], 
          tools: [], 
          tasks: [],
          compactionBoundary: msg.compactionBoundary,
          compactionSummary: msg.compactionSummary,
        },
        aiMsgs: [msg],
        flatIdx: 0,
        turnIndex: 0,
        compactionBoundary: msg.compactionBoundary,
        compactionSummary: msg.compactionSummary,
      });
    }
    flatIdx++;
  }

  // Structural sharing pass — reuse identical completed Turn object references to skip downstream React reconciliations
  for (let t = 0; t < result.length; t++) {
    const turn = result[t];
    const lastAi = turn.aiMsgs[turn.aiMsgs.length - 1];
    const isCompleted = turn.status !== 'running' && lastAi?.status !== 'running';
    if (isCompleted && turn.id) {
      const aiStateKey = computeAiStateKey(turn.aiMsgs);
      const cached = completedTurnCache.get(turn.id);
      if (
        cached &&
        cached.userMsg === turn.userMsg &&
        cached.aiMsgCount === turn.aiMsgs.length &&
        cached.aiMsgContent === (lastAi?.content || '') &&
        cached.aiStateKey === aiStateKey &&
        cached.status === turn.status &&
        cached.error === lastAi?.error
      ) {
        result[t] = cached.turn;
      } else {
        completedTurnCache.set(turn.id, {
          turn,
          userMsg: turn.userMsg,
          aiMsgCount: turn.aiMsgs.length,
          aiMsgContent: lastAi?.content || '',
          aiStateKey,
          status: turn.status,
          error: lastAi?.error,
        });
        if (completedTurnCache.size > 500) {
          const firstKey = completedTurnCache.keys().next().value;
          if (firstKey) completedTurnCache.delete(firstKey);
        }
      }
    }
  }

  return result;
}
