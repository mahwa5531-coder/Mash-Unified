import assert from 'node:assert/strict';
import { createStreamProgress, streamQuery } from '../src/services/stream';
import type { ToolCall } from '../src/types/chat';
import { createStreamCallbacks } from '../src/features/chat/hooks/streamToolManager';
import { getOrCreateSessionState, sessionStore } from '../src/features/chat/state/sessionStore';

async function main() {
  const originalFetch = globalThis.fetch;
  const originalNavigator = globalThis.navigator;
  const originalWarn = console.warn;
  const encoder = new TextEncoder();
  const calls: Array<{ client_request_id: string; after_event_seq: number; reattach: boolean }> = [];
  let fetchCount = 0;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } });

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    fetchCount += 1;
    const body = JSON.parse(String(init?.body || '{}'));
    calls.push({
      client_request_id: body.client_request_id,
      after_event_seq: body.after_event_seq,
      reattach: body.reattach,
    });
    if (fetchCount === 1) {
      let delivered = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!delivered) {
            delivered = true;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'TEXT_MESSAGE_CONTENT', delta: 'first', stream_seq: 1 })}\n\n`));
          } else {
            controller.error(new TypeError('Failed to fetch'));
          }
        },
      });
      return new Response(stream, { status: 200 });
    }
    return new Response(
      `data: ${JSON.stringify({ type: 'TEXT_MESSAGE_CONTENT', delta: 'second', stream_seq: 2 })}\n\ndata: [DONE]\n\n`,
      { status: 200 },
    );
  }) as typeof fetch;
  console.warn = () => {};

  try {
    const buffered = getOrCreateSessionState('buffered-session');
    buffered.tokenBuffer = 'partial answer';
    buffered.thoughtBuffer = 'partial thought';
    const callbacks = createStreamCallbacks('buffered-session', {
      scheduleFlush: () => {}, flushBuffer: () => {}, onUpdateMessages: () => {},
      onStreamError: () => {}, onToolCallRender: () => {},
    });
    callbacks.onRetryAttempt(1, 'connection');
    assert.equal(buffered.tokenBuffer, 'partial answer');
    assert.equal(buffered.thoughtBuffer, 'partial thought');
    buffered.activeTurnId = 'turn';
    buffered.chatMessages = [{
      role: 'assistant', turnId: 'turn', status: 'running', content: 'partial answer', thoughts: [],
      tools: [
        { id: 'done', name: 'read', status: 'completed' },
        { id: 'partial', name: 'write', status: 'running' },
      ],
      steps: [
        { id: 'done', type: 'tool', name: 'read', status: 'completed' },
        { id: 'partial', type: 'tool', name: 'write', status: 'running' },
        { id: 'text', type: 'text', status: 'running', content: 'partial answer' },
      ],
    }];
    callbacks.onRetryAttempt(1, 'provider');
    assert.equal(buffered.tokenBuffer, '');
    assert.equal(buffered.thoughtBuffer, '');
    assert.equal(buffered.chatMessages[0].content, '');
    assert.deepEqual(buffered.chatMessages[0].tools.map(tool => tool.id), ['done']);
    assert.deepEqual(buffered.chatMessages[0].steps?.map(step => step.id), ['done']);
    sessionStore.delete('buffered-session');

    const reconnectFetch = globalThis.fetch;
    const displayedTools: ToolCall[] = [];
    const retryFrames = [
      { type: 'TOOL_CALL_START', run_id: 'run', tool_call_id: 'partial', tool_call_name: 'write' },
      { type: 'TOOL_CALL_ARGS', run_id: 'run', tool_call_id: 'partial', delta: '{}' },
      { type: 'RETRY', attempt: 1 },
      { type: 'TOOL_CALL_START', run_id: 'run', tool_call_id: 'actual', tool_call_name: 'read' },
      { type: 'TOOL_CALL_RESULT', run_id: 'run', tool_call_id: 'actual', content: 'done' },
      { type: 'RUN_FINISHED' },
    ];
    globalThis.fetch = (async () => new Response(
      retryFrames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n',
    )) as typeof fetch;
    await streamQuery('session-partial-tool', '', {
      onToken: () => {}, onToolCall: tool => displayedTools.push(tool), onRetryAttempt: () => {},
    }, { client_request_id: 'partial-tool' });
    assert.ok(!displayedTools.some(tool => tool.id === 'run_partial' && tool.status === 'completed'));
    assert.ok(displayedTools.some(tool => tool.id === 'run_actual' && tool.status === 'completed'));
    globalThis.fetch = reconnectFetch;

    const tokens: string[] = [];
    const sequences: number[] = [];
    const connectionSources: Array<string | undefined> = [];
    await streamQuery(
      'session-reconnect',
      'original user request',
      { onToken: (token) => tokens.push(token), onRetryAttempt: (_attempt, source) => connectionSources.push(source) },
      { client_request_id: 'request-reconnect', after_event_seq: 0 },
      undefined,
      (seq) => sequences.push(seq),
    );
    assert.deepEqual(tokens, ['first', 'second']);
    assert.deepEqual(sequences, [1, 2]);
    assert(connectionSources.includes('connection'));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].client_request_id, 'request-reconnect');
    assert.equal(calls[1].client_request_id, 'request-reconnect');
    assert.equal(calls[1].after_event_seq, 1);
    assert.equal(calls[1].reattach, true, 'an acknowledged stream must only reattach');

    const retrySources: Array<string | undefined> = [];
    const retryMetas: Array<{ maxAttempts?: number; phase?: string } | undefined> = [];
    globalThis.fetch = (async () => new Response(
      frameForRetry({ type: 'RETRY', attempt: 2, max_attempts: 7 }) + 'data: [DONE]\n\n',
    )) as typeof fetch;
    function frameForRetry(event: object) { return `data: ${JSON.stringify(event)}\n\n`; }
    await streamQuery('session-provider-retry', '', {
      onToken: () => {}, onRetryAttempt: (_attempt, source, meta) => { retrySources.push(source); retryMetas.push(meta); },
    }, { client_request_id: 'provider-run' });
    assert.deepEqual(retrySources, ['provider']);
    assert.equal(retryMetas[0]?.maxAttempts, 7);

    // A mid-stream reader.read() TypeError with a non-"fetch" message must still reconnect.
    let readErrCalls = 0;
    globalThis.fetch = (async () => {
      readErrCalls += 1;
      if (readErrCalls === 1) {
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(encoder.encode(frameForRetry({ type: 'TEXT_MESSAGE_CONTENT', delta: 'part', stream_seq: 1 })));
            } else {
              controller.error(new TypeError('Simulated connection interruption'));
            }
          },
        });
        return new Response(stream, { status: 200 });
      }
      return new Response(frameForRetry({ type: 'TEXT_MESSAGE_CONTENT', delta: 'rest', stream_seq: 2 }) + 'data: [DONE]\n\n', { status: 200 });
    }) as typeof fetch;
    const readErrTokens: string[] = [];
    await streamQuery('session-reader-typeerror', 'hello', {
      onToken: (t) => readErrTokens.push(t),
    }, { client_request_id: 'reader-err-run' });
    assert.equal(readErrCalls, 2);
    assert.deepEqual(readErrTokens, ['part', 'rest']);

    // Retry-After: 0 on 503 should reconnect immediately without waiting exponential backoff.
    let retryAfterCalls = 0;
    const retryAfterStart = Date.now();
    globalThis.fetch = (async () => {
      retryAfterCalls += 1;
      return retryAfterCalls === 1
        ? new Response('{"detail":"Busy"}', { status: 503, headers: { 'Retry-After': '0' } })
        : new Response('data: [DONE]\n\n', { status: 200 });
    }) as typeof fetch;
    await streamQuery('session-retry-after', 'hello', { onToken: () => {} }, { client_request_id: 'ra-run' });
    assert.equal(retryAfterCalls, 2);
    assert.ok(Date.now() - retryAfterStart < 500, 'Retry-After: 0 should bypass exponential backoff');

    // Offline waiting emits waiting_for_network phase before waiting for online event.
    const offlinePhases: Array<string | undefined> = [];
    const originalWindow = (globalThis as any).window;
    const onlineListeners: Array<() => void> = [];
    let offlineAttempt = 0;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } });
    (globalThis as any).window = {
      addEventListener: (ev: string, fn: () => void) => {
        if (ev === 'online') {
          onlineListeners.push(fn);
          setTimeout(() => {
            Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } });
            fn();
          }, 10);
        }
      },
      removeEventListener: () => {},
      dispatchEvent: () => true,
    };
    globalThis.fetch = (async () => {
      offlineAttempt += 1;
      if (offlineAttempt === 1) throw new TypeError('Failed to fetch');
      return new Response('data: [DONE]\n\n', { status: 200 });
    }) as typeof fetch;
    await streamQuery('session-offline', 'hello', {
      onToken: () => {},
      onRetryAttempt: (_attempt, _source, meta) => { if (meta?.phase) offlinePhases.push(meta.phase); },
    }, { client_request_id: 'offline-run' });
    assert.ok(offlinePhases.includes('waiting_for_network'));
    assert.equal(onlineListeners.length, 1);

    // Electron sidecar restarting emits restarting_engine phase and waits for backend ready.
    const enginePhases: Array<string | undefined> = [];
    let engineStatus = 'restarting';
    let engineAttempt = 0;
    (globalThis as any).window = {
      electronAPI: {
        getBackendStatus: () => ({ status: engineStatus }),
        onBackendStatus: (cb: (st: { status: string }) => void) => {
          setTimeout(() => { engineStatus = 'ready'; cb({ status: 'ready' }); }, 10);
          return () => {};
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    };
    globalThis.fetch = (async () => {
      engineAttempt += 1;
      if (engineAttempt === 1) throw new TypeError('Failed to fetch');
      return new Response('data: [DONE]\n\n', { status: 200 });
    }) as typeof fetch;
    await streamQuery('session-engine-restart', 'hello', {
      onToken: () => {},
      onRetryAttempt: (_attempt, _source, meta) => { if (meta?.phase) enginePhases.push(meta.phase); },
    }, { client_request_id: 'engine-run' });
    assert.ok(enginePhases.includes('restarting_engine'));
    (globalThis as any).window = originalWindow;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } });

    const firstPostFailureCalls: Array<{ client_request_id: string; after_event_seq: number; reattach: boolean }> = [];
    let firstPostAttempt = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      firstPostAttempt += 1;
      const body = JSON.parse(String(init?.body || '{}'));
      firstPostFailureCalls.push({
        client_request_id: body.client_request_id,
        after_event_seq: body.after_event_seq,
        reattach: body.reattach,
      });
      if (firstPostAttempt === 1) throw new TypeError('Failed to fetch');
      return new Response('data: [DONE]\n\n', { status: 200 });
    }) as typeof fetch;
    await streamQuery(
      'session-first-post-retry',
      'prompt whose first POST did not arrive',
      { onToken: () => {} },
      { client_request_id: 'request-first-post', after_event_seq: 0 },
    );
    assert.equal(firstPostFailureCalls.length, 2);
    assert.equal(firstPostFailureCalls[0].client_request_id, firstPostFailureCalls[1].client_request_id);
    assert.equal(firstPostFailureCalls[1].after_event_seq, 0);
    assert.equal(firstPostFailureCalls[1].reattach, false);

    const emptyStreamCalls: Array<{ after_event_seq: number; reattach: boolean }> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'));
      emptyStreamCalls.push(body);
      return new Response(emptyStreamCalls.length === 1 ? '' : 'data: [DONE]\n\n');
    }) as typeof fetch;
    await streamQuery('session-empty-stream', 'hello', { onToken: () => {} }, { client_request_id: 'empty-run' });
    assert.equal(emptyStreamCalls[1].after_event_seq, 0);
    assert.equal(emptyStreamCalls[1].reattach, true, 'an acknowledged stream must not start another run');

    let unavailableAttempts = 0;
    globalThis.fetch = (async () => {
      unavailableAttempts += 1;
      return unavailableAttempts === 1
        ? new Response('{"detail":"Temporarily unavailable"}', { status: 503 })
        : new Response('data: [DONE]\n\n', { status: 200 });
    }) as typeof fetch;
    await streamQuery('session-service-retry', 'hello', { onToken: () => {} }, { client_request_id: 'service-run' });
    assert.equal(unavailableAttempts, 2);

    const stopRetry = new AbortController();
    let stoppedFetches = 0;
    globalThis.fetch = (async () => {
      stoppedFetches += 1;
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    await streamQuery('session-stop-retry', 'hello', {
      onToken: () => {},
      onRetryAttempt: (attempt) => { if (attempt === 1) stopRetry.abort(); },
    }, { client_request_id: 'stop-run' }, stopRetry.signal);
    assert.equal(stoppedFetches, 1);

    const toolCalls: ToolCall[] = [];
    let toolAttempt = 0;
    const frame = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      toolAttempt += 1;
      const body = JSON.parse(String(init?.body || '{}'));
      if (toolAttempt === 1) {
        return new Response(
          frame({ type: 'RUN_STARTED', run_id: 'tool-run', stream_seq: 1 }) +
          frame({ type: 'TOOL_CALL_START', tool_call_id: 'call-1', tool_call_name: 'read', stream_seq: 2 }) +
          frame({ type: 'TOOL_CALL_ARGS', tool_call_id: 'call-1', delta: '{"path":', stream_seq: 3 }),
          { status: 200 },
        );
      }
      assert.equal(body.after_event_seq, 3);
      return new Response(
        frame({ type: 'TOOL_CALL_ARGS', tool_call_id: 'call-1', delta: '"notes.txt"}', stream_seq: 4 }) +
        frame({ type: 'TOOL_CALL_RESULT', tool_call_id: 'call-1', content: 'read result', stream_seq: 5 }) +
        frame({ type: 'RUN_FINISHED', run_id: 'tool-run', stream_seq: 6 }),
        { status: 200 },
      );
    }) as typeof fetch;
    await streamQuery(
      'session-tool-reconnect', 'read notes',
      { onToken: () => {}, onToolCall: (call) => toolCalls.push(call) },
      { client_request_id: 'tool-run' },
    );
    assert.equal(toolAttempt, 2);
    const completed = toolCalls.find((call) => call.status === 'completed');
    assert.equal(completed?.id, 'tool-run_call-1');
    assert.deepEqual(completed?.args, { path: 'notes.txt' });
    assert.equal(toolCalls.some((call) => call.status === 'cancelled'), false);

    // Continue in a separate call must retain the partial tool arguments too.
    const progress = createStreamProgress('manual-run');
    const controller = new AbortController();
    const manualCalls: ToolCall[] = [];
    let manualAttempt = 0;
    globalThis.fetch = (async () => {
      manualAttempt += 1;
      if (manualAttempt === 1) {
        return new Response(
          frame({ type: 'RUN_STARTED', run_id: 'manual-run', stream_seq: 1 }) +
          frame({ type: 'TOOL_CALL_START', tool_call_id: 'call-2', tool_call_name: 'read', stream_seq: 2 }) +
          frame({ type: 'TOOL_CALL_ARGS', tool_call_id: 'call-2', delta: '{"path":', stream_seq: 3 }),
        );
      }
      return new Response(
        frame({ type: 'TOOL_CALL_ARGS', tool_call_id: 'call-2', delta: '"memo.txt"}', stream_seq: 4 }) +
        frame({ type: 'TOOL_CALL_RESULT', tool_call_id: 'call-2', content: 'ok', stream_seq: 5 }) +
        frame({ type: 'RUN_FINISHED', stream_seq: 6 }),
      );
    }) as typeof fetch;
    const handlers = { onToken: () => {}, onToolCall: (call: ToolCall) => manualCalls.push(call) };
    await streamQuery('manual-session', '', handlers, { client_request_id: 'manual-run' }, controller.signal,
      (seq) => { if (seq === 3) controller.abort(); }, progress);
    await streamQuery('manual-session', '', handlers,
      { client_request_id: 'manual-run', after_event_seq: 3, reattach: true }, undefined, undefined, progress);
    const manualResult = manualCalls.find((call) => call.status === 'completed');
    assert.equal(manualResult?.name, 'read');
    assert.deepEqual(manualResult?.args, { path: 'memo.txt' });

    // Compaction status belongs to its session even when streams interleave.
    const alpha = getOrCreateSessionState('compaction-alpha');
    const beta = getOrCreateSessionState('compaction-beta');
    for (const [sid, state] of [['compaction-alpha', alpha], ['compaction-beta', beta]] as const) {
      state.activeTurnId = sid;
      state.chatMessages = [{ role: 'assistant', turnId: sid, status: 'running', content: '', thoughts: [], tools: [] }];
    }
    const controllers = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const sid = JSON.parse(String(init?.body)).session_id as string;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controllers.set(sid, controller); },
      }));
    }) as typeof fetch;
    const started = new Map<string, () => void>();
    const finished = new Map<string, () => void>();
    const waitFor = (map: Map<string, () => void>, sid: string) => new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${sid}`)), 5000);
      map.set(sid, () => { clearTimeout(timeout); resolve(); });
    });
    const startA = waitFor(started, 'compaction-alpha');
    const startB = waitFor(started, 'compaction-beta');
    const finishA = waitFor(finished, 'compaction-alpha');
    const finishB = waitFor(finished, 'compaction-beta');
    const runSession = (sid: string) => {
      const callbacks = createStreamCallbacks(sid, {
        turnId: sid, scheduleFlush: () => {}, flushBuffer: () => {},
        onUpdateMessages: () => {}, onStreamError: () => {}, onToolCallRender: () => {},
      });
      return streamQuery(sid, '', {
        ...callbacks,
        onCompaction: (event) => {
          callbacks.onCompaction(event);
          (event.type === 'COMPACTION_STARTED' ? started : finished).get(sid)?.();
        },
      }, { client_request_id: sid });
    };
    const runs = [runSession('compaction-alpha'), runSession('compaction-beta')];
    const send = (sid: string, event: object) => controllers.get(sid)!.enqueue(encoder.encode(frame(event)));
    send('compaction-alpha', { type: 'COMPACTION_STARTED', stream_seq: 1 });
    send('compaction-beta', { type: 'COMPACTION_STARTED', stream_seq: 1 });
    await Promise.all([startA, startB]);
    assert.equal(alpha.chatMessages[0].tools[0]?.name, 'compaction');
    assert.equal(beta.chatMessages[0].tools[0]?.name, 'compaction');
    send('compaction-alpha', { type: 'COMPACTION_FINISHED', stream_seq: 2 });
    await finishA;
    assert.equal(alpha.chatMessages[0].tools.length, 0);
    assert.equal(beta.chatMessages[0].tools[0]?.name, 'compaction');
    send('compaction-beta', { type: 'COMPACTION_FINISHED', stream_seq: 2 });
    await finishB;
    assert.equal(beta.chatMessages[0].tools.length, 0);
    for (const sid of ['compaction-alpha', 'compaction-beta']) {
      send(sid, { type: 'RUN_FINISHED', stream_seq: 3 });
      controllers.get(sid)!.close();
    }
    await Promise.all(runs);
    sessionStore.delete('compaction-alpha');
    sessionStore.delete('compaction-beta');

    const appliedSequences: number[] = [];
    const handlerErrors: string[] = [];
    let handlerFetches = 0;
    globalThis.fetch = (async () => {
      handlerFetches += 1;
      return new Response(frame({ type: 'TEXT_MESSAGE_CONTENT', delta: 'text', stream_seq: 1 }) +
        frame({ type: 'RUN_FINISHED', stream_seq: 2 }));
    }) as typeof fetch;
    await streamQuery('handler-error', '', {
      onToken: () => { throw new TypeError('UI update failed'); },
      onError: (message) => handlerErrors.push(message),
    }, { client_request_id: 'handler-error' }, undefined, (seq) => appliedSequences.push(seq));
    assert.deepEqual(appliedSequences, []);
    assert.equal(handlerFetches, 1);
    assert.equal(handlerErrors.length, 1);
    console.log('PASS: SSE reconnect reuses the run ID and resumes after the last received event');
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: originalNavigator });
  }
}

void main();
