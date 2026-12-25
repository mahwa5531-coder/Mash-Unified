import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ExecutionStatusDisclosure, type ExecutionStatusDisclosureProps } from '../src/features/chat/components/messages/ExecutionStatusDisclosure';
import { applyStreamAbort, applyStreamCompletion, applyStreamError, prepareSteerTurn } from '../src/features/chat/hooks/streamRetryManager';
import { MAX_STREAM_RETRY_ATTEMPTS } from '../src/services/stream';
import type { Message } from '../src/types/chat';

function render(props: ExecutionStatusDisclosureProps): string {
  return renderToStaticMarkup(React.createElement(ExecutionStatusDisclosure, props));
}

for (let attempt = 1; attempt <= MAX_STREAM_RETRY_ATTEMPTS; attempt++) {
  const html = render({ retryAttempt: attempt, retrySource: 'connection', isStreaming: true });
  assert.ok(html.includes(`Reconnecting to current run (${attempt}/${MAX_STREAM_RETRY_ATTEMPTS})...`));
  assert.ok(html.includes('animate-silver-shine'));
}
assert.equal(render({ retryAttempt: MAX_STREAM_RETRY_ATTEMPTS + 1, retrySource: 'connection' }), '');
// Provider retry uses its own max_attempts (e.g. 7), never clamped to /6.
assert.ok(render({ retryAttempt: 2, retrySource: 'provider', retryMaxAttempts: 7, isStreaming: true }).includes('Retrying model request (2/7)...'));
assert.ok(render({ retryAttempt: 7, retrySource: 'provider', retryMaxAttempts: 7, isStreaming: true }).includes('Retrying model request (7/7)...'));
assert.ok(render({ retryAttempt: 3, retrySource: 'provider', isStreaming: true }).includes('Retrying model request (attempt 3)...'));
// Distinct phases for offline waiting and local engine restart.
assert.ok(render({ retryAttempt: 1, retrySource: 'connection', retryPhase: 'waiting_for_network', isStreaming: true }).includes('Waiting for internet connection...'));
assert.ok(render({ retryAttempt: 1, retrySource: 'connection', retryPhase: 'restarting_engine', isStreaming: true }).includes('Restarting local agent engine...'));
const cancelled = render({ status: 'aborted', retryAttempt: 1, retryPhase: 'waiting_for_network' });
assert.ok(cancelled.includes('User cancelled the agent.'));
assert.ok(!cancelled.includes('Retrying') && !cancelled.includes('Reconnecting') && !cancelled.includes('Waiting'));
const interrupted = render({ status: 'interrupted', isLast: true, isStreaming: false, onContinue: () => {} });
assert.ok(interrupted.includes('runtime stopped before this run finished'));
assert.ok(interrupted.includes('Continue'));
assert.ok(!render({ status: 'interrupted', isLast: false, onContinue: () => {} }).includes('<button'));

const network = { status: 'error', error: 'Network connection lost', onContinue: () => {} };
const latest = render({ ...network, isLast: true, isStreaming: false });
assert.ok(latest.includes('Agent got interrupted due to internet error'));
assert.ok(latest.includes('Continue'));
assert.ok(!render({ ...network, isLast: false }).includes('<button'));
assert.ok(!render({ ...network, isLast: true, isStreaming: true }).includes('<button'));
const identified = render({ ...network, errorId: 'run-error', isLast: true, onRetry: () => {} });
assert.ok(identified.includes('Review completed work before retrying.'));
assert.ok(!identified.includes('Continue</span>'));
assert.equal(render({ status: 'error', error: '401 unauthorized' }), '');
assert.ok(render({ status: 'error', error: 'Token quota reached' }).includes('Baseline token quota reached'));

const message: Message = {
  role: 'assistant', turnId: 'turn-1', status: 'running',
  retryAttempt: 2, retrySource: 'provider', retryMaxAttempts: 7, retryPhase: 'backoff',
  content: '', thoughts: [], tools: [],
};
const errored = applyStreamError([message], 'turn-1', 'Network connection lost');
assert.equal(errored[0].status, 'error');
assert.equal(errored[0].retryAttempt, undefined);
assert.equal(errored[0].retrySource, undefined);
assert.equal(errored[0].retryMaxAttempts, undefined);
assert.equal(errored[0].retryPhase, undefined);
assert.equal(prepareSteerTurn(errored)[0].error, 'Network connection lost');
const aborted = applyStreamAbort([message], 'turn-1', 0);
assert.equal(aborted[0].status, 'aborted');
assert.equal(aborted[0].retryAttempt, undefined);
assert.equal(aborted[0].retrySource, undefined);
const completed = applyStreamCompletion([message], 'turn-1', false, 0);
assert.equal(completed[0].status, 'completed');
assert.equal(completed[0].retryAttempt, undefined);
assert.equal(completed[0].retryPhase, undefined);
console.log('Execution status rendering and retry lifecycle checks passed.');
