import assert from 'node:assert/strict';
import {
  clearSessionStore,
  getOrCreateSessionState,
} from '../src/features/chat/state/sessionStore';
import { finalizeStreamSession } from '../src/features/chat/hooks/streamRetryManager';

console.log('======================================================================');
console.log('[*] REAL QUEUE FINALIZE LIFECYCLE TESTS (ERROR / ABORT / PENDING / OK)');
console.log('======================================================================\n');

function setup(sid: string, status: 'completed' | 'error' | 'aborted', queued: string[], opts?: { wasAborted?: boolean; hasPending?: boolean }) {
  clearSessionStore();
  const s = getOrCreateSessionState(sid);
  s.isStreaming = true;
  s.activeTurnId = 'turn_1';
  s.turnStartTime = Date.now() - 2000;
  s.wasUserAborted = Boolean(opts?.wasAborted);
  s.queuedMessages = [...queued];
  s.isQueuePaused = false;
  s.chatMessages = [
    { id: 'u1', role: 'user', content: 'Run audit', timestamp: '10:00 AM', sessionId: sid, thoughts: [], tools: [] },
    {
      id: 'turn_1',
      role: 'assistant',
      content: status === 'error' ? '' : 'Done.',
      status,
      timestamp: '10:01 AM',
      sessionId: sid,
      thoughts: [],
      tools: opts?.hasPending
        ? [{ id: 'tc1', name: 'run_shell_command', args: {}, status: 'pending_approval' }]
        : [],
    },
  ];
  return s;
}

// 1. Clean completion auto-drains next queued message
{
  const s = setup('s_ok', 'completed', ['Next task', 'Third task']);
  const res = finalizeStreamSession('s_ok', true);
  assert.equal(res.nextQueuedMsg, 'Next task', 'Clean completion must dequeue first item');
  assert.equal(s.isQueuePaused, false);
  assert.deepEqual(s.queuedMessages, ['Third task']);
  console.log('  [PASS] 1. Clean completion auto-drains next queued message.');
}

// 2. Error turn (e.g. 401 TOKEN_EXPIRED / network drop) MUST pause queue
{
  const s = setup('s_err', 'error', ['Should NOT auto-fire']);
  const res = finalizeStreamSession('s_err', true);
  assert.equal(res.nextQueuedMsg, null, 'Error turn must NOT auto-fire queued message');
  assert.equal(s.isQueuePaused, true, 'Error turn must pause the queue');
  assert.deepEqual(s.queuedMessages, ['Should NOT auto-fire']);
  console.log('  [PASS] 2. Error turn pauses queue and never auto-fires next prompt.');
}

// 3. User Stop (wasAborted) MUST pause queue
{
  const s = setup('s_abort', 'aborted', ['Wait for resume'], { wasAborted: true });
  const res = finalizeStreamSession('s_abort', true);
  assert.equal(res.nextQueuedMsg, null);
  assert.equal(s.isQueuePaused, true);
  assert.deepEqual(s.queuedMessages, ['Wait for resume']);
  console.log('  [PASS] 3. User Stop pauses queue without losing queued items.');
}

// 4. Pending approval card blocks auto-drain
{
  const s = setup('s_pend', 'completed', ['Wait for approval'], { hasPending: true });
  const res = finalizeStreamSession('s_pend', true);
  assert.equal(res.nextQueuedMsg, null);
  assert.deepEqual(s.queuedMessages, ['Wait for approval']);
  console.log('  [PASS] 4. Pending approval card blocks premature queue drain.');
}

// 5. Empty queue on error/completion is a clean no-op
{
  const s = setup('s_empty', 'error', []);
  const res = finalizeStreamSession('s_empty', true);
  assert.equal(res.nextQueuedMsg, null);
  assert.equal(s.isQueuePaused, false);
  console.log('  [PASS] 5. Empty queue on error is a clean no-op.');
}

console.log('\n[SUCCESS] ALL 5 REAL FINALIZE QUEUE SCENARIO TESTS PASSED');
