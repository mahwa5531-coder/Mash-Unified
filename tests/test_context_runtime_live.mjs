// Browser + real connector + SQLite + a controllable local model endpoint.
// Build the exported frontend first with npm run build --prefix frontend.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'frontend', 'package.json'));
const { chromium, expect, _electron } = require('@playwright/test');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mash-context-ui-'));
assert.ok(fs.existsSync(path.join(root, 'frontend', 'out', 'index.html')), 'Build the frontend first');

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
async function unusedPort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise(resolve => server.close(resolve));
  return port;
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function installStreamInterruption({ api, marker, desktop }) {
  if (!desktop) window.__MASH_DESKTOP__ = { apiUrl: api };
  window.__contextStreamRequests = [];
  const originalFetch = window.fetch.bind(window);
  let interrupted = false;
  window.fetch = async (input, init) => {
    if (!String(input).endsWith('/stream') || init?.method !== 'POST') return originalFetch(input, init);
    const body = JSON.parse(String(init.body || '{}'));
    window.__contextStreamRequests.push(body);
    const response = await originalFetch(input, init);
    if (marker !== 'ALPHA' || interrupted || body.reattach || !String(body.messages).includes('Final task ALPHA') || !response.body) {
      return response;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let seen = '';
    const stream = new ReadableStream({
      async pull(controller) {
        const { value, done } = await reader.read();
        if (done) { controller.close(); return; }
        controller.enqueue(value);
        seen += decoder.decode(value, { stream: true });
        if (seen.includes('COMPACTION_STARTED')) {
          interrupted = true;
          await new Promise(resolve => setTimeout(resolve, 50));
          controller.error(new TypeError('Simulated connection interruption'));
          void reader.cancel().catch(() => {});
        }
      },
      cancel() { return reader.cancel(); },
    });
    return new Response(stream, { status: response.status, headers: response.headers });
  };
}

async function send(page, message) {
  const editor = page.getByLabel('Audit prompt input');
  await editor.fill(message);
  await editor.press('Enter');
}

async function runDesktop(env) {
  const userData = path.join(home, 'electron-data');
  const roaming = path.join(home, 'roaming');
  const local = path.join(home, 'local');
  for (const dir of [userData, roaming, local]) fs.mkdirSync(dir, { recursive: true });
  const electronExe = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
  assert.ok(fs.existsSync(electronExe), 'Electron binary missing at ' + electronExe);
  const desktopEnv = {
    ...env, NODE_ENV: 'test', USERPROFILE: home, HOME: home, APPDATA: roaming, LOCALAPPDATA: local,
    PYTHONUSERBASE: process.env.PYTHONUSERBASE || path.join(process.env.APPDATA || '', 'Python'),
  };
  delete desktopEnv.ELECTRON_RUN_AS_NODE;
  const desktop = await _electron.launch({
    executablePath: electronExe,
    args: [
      path.join(root, 'tests', 'context_runtime_desktop_main.cjs'),
      '--user-data-dir=' + userData,
      ...(process.env.CI ? ['--no-sandbox', '--disable-gpu-sandbox', '--disable-dev-shm-usage'] : []),
    ],
    env: desktopEnv,
    timeout: 60000,
  });
  try {
    const page = await desktop.firstWindow();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await desktop.context().addInitScript(installStreamInterruption, { marker: 'ALPHA', desktop: true });
    await page.route('**/api/auth/me*', route => route.fulfill({
      status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ authenticated: true, email: 'local@example.test', name: 'Local Test', plan: 'PRO', quota: { windows: [] } }),
    }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByLabel('Audit prompt input')).toBeVisible({ timeout: 60000 });
    assert.ok(page.url().startsWith('app://mash/'));
    assert.equal(await page.evaluate(() => window.__MASH_DESKTOP__?.isDesktop), true);
    assert.equal(await page.evaluate(() => typeof window.electronAPI?.getPathForFile), 'function');
    await send(page, 'First task ALPHA');
    await expect(page.getByText('Initial analysis ALPHA', { exact: false }).first()).toBeVisible({ timeout: 30000 });
    await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible({ timeout: 30000 });
    for (const step of [1, 2, 3]) {
      await send(page, 'Follow-up task ' + step + ' ALPHA');
      await expect(page.getByText('Follow-up ' + step + ' completed ALPHA.', { exact: false }).first()).toBeVisible({ timeout: 30000 });
      await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible({ timeout: 30000 });
    }
    holdSummaries = true;
    await send(page, 'Final task ALPHA');
    await until(() => held.has('ALPHA'), 'desktop summary request', 15000);
    await expect(page.getByText(/Compacting context/i).first()).toBeVisible({ timeout: 15000 });
    await page.waitForFunction(() => window.__contextStreamRequests.some(request => request.reattach && request.after_event_seq > 0), null, { timeout: 15000 });
    const streamRequests = await page.evaluate(() => window.__contextStreamRequests);
    const original = streamRequests.find(request => String(request.messages).includes('Final task ALPHA') && !request.reattach);
    assert.equal(streamRequests.find(request => request.reattach)?.client_request_id, original?.client_request_id);
    holdSummaries = false;
    held.get('ALPHA')();
    held.delete('ALPHA');
    await expect(page.getByText('Final task completed ALPHA.', { exact: false }).first()).toBeVisible({ timeout: 30000 });
    assert.equal(summaries.length, 1);
    assert.equal(requests.filter(request => !request.isSummary).length, 5);
    assert.deepEqual(errors, []);
    console.log('PASS: real Electron desktop, connector, compaction, interrupted stream and reattachment');
  } catch (error) {
    const log = path.join(userData, 'logs', 'main.log');
    if (fs.existsSync(log)) console.error('Desktop log tail', fs.readFileSync(log, 'utf8').slice(-12000));
    throw error;
  } finally {
    await desktop.close();
  }
}
async function until(check, label, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + label);
}

const held = new Map();
const summaries = [];
const requests = [];
let holdSummaries = false;
const model = http.createServer(async (req, res) => {
  try {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const messages = JSON.stringify(body.messages);
    const last = JSON.stringify(body.messages.at(-1));
    const marker = messages.includes('ALPHA') ? 'ALPHA' : 'BETA';
    const isSummary = last.includes('Summarize the conversation above');
    requests.push({ marker, isSummary, messages });
    if (isSummary) summaries.push({ marker, messages });
    const reply = () => {
      const followUp = last.match(/Follow-up task (\d)/)?.[1];
      const content = isSummary ? 'Continuation summary ' + marker + '.'
        : messages.includes('Final task') ? 'Final task completed ' + marker + '.'
        : followUp ? 'Follow-up ' + followUp + ' completed ' + marker + '.'
        : 'Initial analysis ' + marker + '. ' + 'Project detail. '.repeat(600);
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunk = (delta, finish_reason = null) => 'data: ' + JSON.stringify({
          id: 'local', object: 'chat.completion.chunk', created: 1, model: 'local-test',
          choices: [{ index: 0, delta, finish_reason }],
        }) + '\n\n';
        res.write(chunk({ role: 'assistant', content: content.slice(0, 80) }));
        res.write(chunk({ content: content.slice(80) }));
        res.end(chunk({}, 'stop') + 'data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'local', object: 'chat.completion', created: 1, model: 'local-test',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }));
      }
    };
    if (isSummary && holdSummaries) held.set(marker, reply);
    else reply();
  } catch (error) {
    if (!res.headersSent) res.writeHead(500);
    res.end(String(error));
  }
});

let child;
let browser;
let logs = '';
try {
  const modelPort = await listen(model);
  const apiPort = await unusedPort();
  const uiPort = await unusedPort();
  const api = 'http://127.0.0.1:' + apiPort;
  const modelUrl = 'http://127.0.0.1:' + modelPort + '/v1';
  const env = {
    ...process.env, PYTHONPATH: [path.join(root, 'connector'), path.join(root, 'NexAU')].join(path.delimiter),
    MASH_HOME: home, LEDGERVOUCH_HOME: home, NEXAU_HOME: home,
    LLM_BASE_URL: modelUrl, CLOUD_GATEWAY_URL: modelUrl, MASH_API_BASE_URL: modelUrl,
    MASH_MODEL: 'local-test', MOCK_LLM: '0', LLM_MAX_CONTEXT_TOKENS: '15000',
    COMPACTION_THRESHOLD: '0.75', COMPACTION_KEEP_ITERATIONS: '3',
    COMPACTION_RETENTION_MODE: 'fixed_iterations', LLM_MAX_RETRIES: '1',
  };
  if (process.argv.includes('--desktop')) {
    await runDesktop(env);
  } else {
  child = spawn(process.env.PYTHON || 'python', [
    path.join(root, 'tests', 'context_runtime_ui_server.py'),
    '--api-port', String(apiPort), '--ui-port', String(uiPort),
  ], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', data => { logs = (logs + data).slice(-16000); });
  child.stderr.on('data', data => { logs = (logs + data).slice(-16000); });
  await until(async () => {
    if (child.exitCode !== null) throw new Error('Connector exited: ' + child.exitCode);
    try { return (await fetch(api + '/health')).ok; } catch { return false; }
  }, 'connector startup', 90000);

  browser = await chromium.launch({ headless: true });
  const pages = [];
  const errors = [];
  for (const marker of ['ALPHA', 'BETA']) {
    const context = await browser.newContext();
    await context.addInitScript(installStreamInterruption, { api, marker });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/auth/me*', route => route.fulfill({
      status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ authenticated: true, email: 'local@example.test', name: 'Local Test', plan: 'PRO', quota: { windows: [] } }),
    }));
    await page.goto('http://127.0.0.1:' + uiPort + '/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByLabel('Audit prompt input')).toBeVisible({ timeout: 30000 });
    pages.push({ marker, page });
  }
  await Promise.all(pages.map(async ({ marker, page }) => {
    await send(page, 'First task ' + marker);
    await expect(page.getByText('Initial analysis ' + marker, { exact: false }).first()).toBeVisible({ timeout: 30000 });
    await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible({ timeout: 30000 });
  }));
  for (const step of [1, 2, 3]) {
    await Promise.all(pages.map(async ({ marker, page }) => {
      await send(page, 'Follow-up task ' + step + ' ' + marker);
      await expect(page.getByText('Follow-up ' + step + ' completed ' + marker + '.', { exact: false }).first()).toBeVisible({ timeout: 30000 });
      await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible({ timeout: 30000 });
    }));
  }
  holdSummaries = true;
  const finalSentAt = performance.now();
  await Promise.all(pages.map(({ marker, page }) => send(page, 'Final task ' + marker)));
  await until(() => held.has('ALPHA') && held.has('BETA'), 'both summary requests', 15000);
  await Promise.all(pages.map(({ page }) =>
    expect(page.getByText(/Compacting context/i).first()).toBeVisible({ timeout: 15000 })));
  const compactionVisibleMs = Math.round(performance.now() - finalSentAt);
  const frameMs = await Promise.all(pages.map(({ page }) => page.evaluate(() => new Promise(resolve => {
    const start = performance.now();
    requestAnimationFrame(() => resolve(Math.round(performance.now() - start)));
  }))));
  await pages[0].page.waitForFunction(() => window.__contextStreamRequests.some(request => request.reattach && request.after_event_seq > 0), null, { timeout: 15000 });
  const reattachedMs = Math.round(performance.now() - finalSentAt);
  const alphaRequests = await pages[0].page.evaluate(() => window.__contextStreamRequests);
  const reattached = alphaRequests.find(request => request.reattach);
  const original = alphaRequests.find(request => String(request.messages).includes('Final task ALPHA') && !request.reattach);
  assert.ok(reattached);
  assert.ok(original);
  assert.equal(reattached.client_request_id, original.client_request_id);
  holdSummaries = false;
  const releasedAt = performance.now();
  held.get('ALPHA')();
  held.delete('ALPHA');
  await expect(pages[0].page.getByText('Final task completed ALPHA.', { exact: false }).first()).toBeVisible({ timeout: 30000 });
  await expect(pages[1].page.getByText(/Compacting context/i).first()).toBeVisible();
  held.get('BETA')();
  held.delete('BETA');
  await expect(pages[1].page.getByText('Final task completed BETA.', { exact: false }).first()).toBeVisible({ timeout: 30000 });
  for (const { marker, page } of pages) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    try {
      await expect(page.getByLabel('Audit prompt input')).toBeVisible({ timeout: 60000 });
    } catch (reloadErr) {
      const diag = await page.evaluate(() => ({
        url: location.href,
        bodySnippet: (document.body?.innerText || '').slice(0, 400),
      })).catch(() => ({ url: page.url(), bodySnippet: '<unavailable>' }));
      throw new Error(`Reload prompt input missing for ${marker}: ${JSON.stringify(diag)} errors=${JSON.stringify(errors)}\n${reloadErr}`);
    }
    await expect(page.getByText('First task ' + marker, { exact: false }).first()).toBeVisible({ timeout: 30000 });
    await expect(page.getByText('Final task completed ' + marker + '.', { exact: false }).first()).toBeVisible({ timeout: 30000 });
    await expect(page.getByText('Continuation summary ' + marker + '.', { exact: false })).toHaveCount(0);
  }
  for (const { marker, messages } of summaries) {
    assert.ok(!messages.includes(marker === 'ALPHA' ? 'BETA' : 'ALPHA'), 'Session context crossed');
  }
  assert.equal(summaries.length, 2, 'Reconnection must not start a second summary');
  assert.equal(requests.filter(request => !request.isSummary).length, 10, 'Reconnection must not start another agent');
  assert.deepEqual(errors, []);
  console.log('PASS: two browser sessions compacted, reattached and reloaded with full visible history');
  console.log(JSON.stringify({ summaryRequests: summaries.length, modelRequests: requests.length,
    compactionVisibleMs, frameMs, reattachedMs, bothFinishedAfterReleaseMs: Math.round(performance.now() - releasedAt), isolatedHome: home }));
  }
} catch (error) {
  console.error(error);
  console.error('Model requests', requests.map(({ marker, isSummary, messages }) => ({
    marker, isSummary, chars: messages.length, first: messages.includes('First task'), second: messages.includes('Second task'),
  })));
  console.error('Connector log tail', logs);
  process.exitCode = 1;
} finally {
  holdSummaries = false;
  for (const release of held.values()) release();
  if (browser) await browser.close();
  if (child && child.exitCode === null) child.kill();
  model.closeAllConnections();
  model.close();
}
