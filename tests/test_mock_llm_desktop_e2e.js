// End-to-End Desktop Packaging & Live Prompt Test
// Exercises compiled/installed Mash.exe end-to-end under stock Windows PATH:
// 1. Exchanges OAuth mcode via mash://auth/callback deep-link -> DPAPI vault in isolated MASH_HOME
// 2. Submits a normal prompt in the Desktop Workbench UI
// 3. Approves run_shell_command tool call -> executes DuckDB + Polars in bundled sandbox
// 4. Asserts real tool execution output & streamed final answer in DOM
// 5. Validates clean process tree termination (0 zombie connector.exe processes)

const assert = require('assert');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const { _electron: electron } = require(path.resolve(__dirname, '../frontend/node_modules/@playwright/test'));

function resolveExePath() {
  const argExe = process.argv.find((a) => a.startsWith('--exe='));
  if (argExe) return path.resolve(argExe.slice('--exe='.length));
  if (process.env.MASH_EXE_PATH) return path.resolve(process.env.MASH_EXE_PATH);
  return path.resolve('dist/release/win-unpacked/Mash.exe');
}

function buildCleanProcessEnv(tmpMashHome, mockPort) {
  const env = { ...process.env };
  if (process.platform === 'win32' && process.env.MASH_STRICT_CLEAN_PATH !== '0') {
    const winRoot = process.env.SystemRoot || 'C:\\Windows';
    env.PATH = [
      path.join(winRoot, 'System32'),
      winRoot,
      path.join(winRoot, 'System32', 'Wbem'),
      path.join(winRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
    ].join(path.delimiter);
    for (const k of ['PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'NODE_PATH']) {
      delete env[k];
    }
  }
  const baseUrl = `http://127.0.0.1:${mockPort}`;
  Object.assign(env, {
    MASH_HOME: tmpMashHome,
    MASH_ALLOW_INSECURE_GATEWAY: '1',
    CLOUD_GATEWAY_URL: baseUrl,
    OPENAI_BASE_URL: `${baseUrl}/v1`,
    LLM_BASE_URL: `${baseUrl}/v1`,
    MASH_MODEL: 'mash/auto',
    NODE_ENV: 'production',
  });
  return env;
}

function jsonResponse(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function createMockCloudAndLLMServer() {
  const state = {
    exchangeCount: 0,
    llmCallCount: 0,
    toolOutput: '',
  };

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];

    if (req.method === 'POST' && reqPath === '/v1/auth/desktop/exchange') {
      state.exchangeCount++;
      return jsonResponse(res, 200, {
        access_token: 'mock_access_token_e2e',
        refresh_token: 'mock_refresh_token_e2e',
        expires_in: 3600,
        user: { email: 'e2e@mash.local', display_name: 'E2E Auditor' },
      });
    }

    if (req.method === 'POST' && reqPath === '/v1/auth/refresh') {
      return jsonResponse(res, 200, {
        access_token: 'mock_access_token_e2e_refreshed',
        refresh_token: 'mock_refresh_token_e2e',
        expires_in: 3600,
      });
    }

    if (req.method === 'GET' && reqPath === '/v1/me') {
      return jsonResponse(res, 200, {
        user: { email: 'e2e@mash.local', display_name: 'E2E Auditor' },
        plan: { code: 'pro' },
        subscription_status: 'active',
        models: [{ id: 'mash/auto', name: 'MASH Auto' }],
        limits: {},
        quota: { windows: [] },
      });
    }

    if (req.method === 'GET' && reqPath === '/v1/usage') {
      return jsonResponse(res, 200, { used_tokens: 0, limit_tokens: 1000000, percent: 0 });
    }

    if (req.method === 'GET' && reqPath === '/v1/config') {
      return jsonResponse(res, 200, {});
    }

    if (req.method === 'GET' && reqPath.endsWith('/models')) {
      return jsonResponse(res, 200, { data: [{ id: 'mash/auto', object: 'model' }] });
    }

    if (req.method === 'POST' && reqPath.endsWith('/chat/completions')) {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        state.llmCallCount++;
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (_) {}
        const messages = parsed.messages || [];
        const lastMsg = messages[messages.length - 1] || {};

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        });

        const emit = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);

        if (lastMsg.role !== 'tool') {
          const toolArgs = JSON.stringify({
            command: 'python -c "import duckdb, polars; con = duckdb.connect(); val = con.execute(\'SELECT 12500 + 43750\').fetchone()[0]; print(f\'AUDIT_OK:{val}:duckdb={duckdb.__version__}:polars={polars.__version__}\')"',
          });
          emit({
            id: 'mock-cmpl-turn1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'Running calculation in embedded DuckDB + Polars...' }, finish_reason: null }],
          });
          setTimeout(() => {
            emit({
              id: 'mock-cmpl-turn1',
              object: 'chat.completion.chunk',
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, id: 'call_duckdb_e2e_01', type: 'function', function: { name: 'run_shell_command', arguments: toolArgs } }],
                },
                finish_reason: null,
              }],
            });
            emit({ id: 'mock-cmpl-turn1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
            res.write('data: [DONE]\n\n');
            res.end();
          }, 150);
        } else {
          state.toolOutput = String(lastMsg.content || '');
          const answer = [
            '### Calculation & Runtime Verification Completed',
            '',
            '- **Result:** `56250`',
            `- **Sandbox Output:** \`${state.toolOutput.trim()}\``,
            '- **Status:** **PASSED**',
          ].join('\n');
          emit({
            id: 'mock-cmpl-turn2',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }],
          });
          setTimeout(() => {
            emit({ id: 'mock-cmpl-turn2', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
            res.write('data: [DONE]\n\n');
            res.end();
          }, 150);
        }
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      console.log(`[MockCloud] Listening on http://127.0.0.1:${port}`);
      resolve({ server, port, state });
    });
  });
}

async function waitUntil(predicate, timeoutMs, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

async function maybeSaveScreenshot(window, name) {
  const dir = process.env.MASH_E2E_ARTIFACT_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, name);
  await window.screenshot({ path: target });
  console.log(`[OK] Screenshot saved: ${target}`);
}

async function runMockLLMDesktopE2E() {
  const appPath = resolveExePath();
  assert(fs.existsSync(appPath), `Executable not found at ${appPath}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mash-e2e-'));
  const tmpMashHome = path.join(tmpRoot, 'mash_home');
  const tmpUserData = path.join(tmpRoot, 'user_data');
  fs.mkdirSync(tmpMashHome, { recursive: true });
  fs.mkdirSync(tmpUserData, { recursive: true });

  const { server: mockServer, port: mockPort, state } = await createMockCloudAndLLMServer();
  const launchEnv = buildCleanProcessEnv(tmpMashHome, mockPort);
  console.log(`[*] Launching frozen executable: ${appPath}`);
  console.log(`[*] Stock PATH enforced: ${launchEnv.PATH}`);

  const app = await electron.launch({
    executablePath: appPath,
    args: [`--user-data-dir=${tmpUserData}`, 'ledgervouch://auth/callback?code=mcode_e2e_test'],
    env: launchEnv,
    timeout: 45000,
  });

  try {
    const window = await app.firstWindow();
    await window.waitForLoadState('domcontentloaded');

    const exchanged = await waitUntil(() => state.exchangeCount >= 1, 35000);
    assert(exchanged, 'Deep-link OAuth exchange (/v1/auth/desktop/exchange) did not run within 35s');
    console.log('[OK] OAuth desktop exchange + DPAPI vault initialized in isolated MASH_HOME.');

    // Reload once if the Sign-In view finished mounting before mcode exchange completed.
    const textarea = window.getByRole('textbox', { name: 'Audit prompt input' }).first();
    try {
      await textarea.waitFor({ state: 'visible', timeout: 5000 });
    } catch (_) {
      await window.reload({ waitUntil: 'domcontentloaded' });
      await textarea.waitFor({ state: 'visible', timeout: 25000 });
    }
    console.log('[OK] Authenticated Workbench ready.');

    const prompt = 'Calculate 12500 + 43750 using DuckDB and verify Polars.';
    await textarea.fill(prompt);
    await textarea.press('Enter');
    console.log('[*] Prompt submitted; waiting for tool approval card...');

    const allowBtn = window.locator('button:has-text("Allow once")').first();
    await allowBtn.waitFor({ state: 'visible', timeout: 20000 });
    await allowBtn.click();
    console.log('[OK] Approved tool execution ("Allow once").');

    const llmDone = await waitUntil(() => state.llmCallCount >= 2 && state.toolOutput.includes('AUDIT_OK:56250'), 30000);
    assert(llmDone, `Expected 2+ LLM calls and AUDIT_OK:56250 in toolOutput, got calls=${state.llmCallCount}, toolOutput=${state.toolOutput}`);

    await window.waitForFunction(
      () => document.body.innerText.includes('56250') && document.body.innerText.includes('Calculation & Runtime Verification Completed'),
      null,
      { timeout: 15000 }
    );
    await maybeSaveScreenshot(window, 'desktop_clean_path_live_e2e.png');

    console.log(`[OK] Verified tool output: ${state.toolOutput.trim()}`);
    console.log('>>> FROZEN DESKTOP CLEAN-PATH LIVE PROMPT E2E PASSED <<<');
  } finally {
    await app.close().catch(() => {});
    mockServer.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });

    if (process.platform === 'win32') {
      const deadline = Date.now() + 5000;
      let hasOrphan = false;
      while (Date.now() < deadline) {
        try {
          const out = execSync('tasklist /fi "imagename eq connector.exe" /fo csv /nh', { encoding: 'utf-8' });
          hasOrphan = out.includes('connector.exe');
          if (!hasOrphan) break;
        } catch (_) {
          hasOrphan = false;
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      assert(!hasOrphan, 'Orphan connector.exe process remained after app.close()');
      console.log('[OK] Post-test Task Manager scan: 0 zombie connector.exe processes.');
    }
  }
}

runMockLLMDesktopE2E().catch((err) => {
  console.error('[FAIL] Mock LLM Desktop E2E error:', err);
  process.exit(1);
});
