import { test, expect } from '@playwright/test';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';

// Real Playwright E2E test for sequential thought-bridging grouping & live streaming fold.
// Uses a local HTTP mock backend that holds a real SSE POST /stream connection open so the
// browser genuinely runs with `isStreaming === true`.

const SCREENSHOT_DIR = process.env.TIMELINE_SCREENSHOT_DIR || '';
const saveShot = async (page: import('@playwright/test').Page, name: string) => {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, name) });
};

const sseEvent = (payload: Record<string, unknown>) => `data: ${JSON.stringify(payload)}\n\n`;

test.describe('Sequential tool timeline grouping & live streaming fold', () => {
  let server: http.Server;
  let apiBase = '';
  let releaseStream: (() => void) | null = null;

  test.beforeAll(async () => {
    const sessionId = 'sess_live_grouping_e2e';
    const completedId = 'sess_done_grouping_e2e';

    const completedLines = [
      { role: 'user', source: 'USER', content: 'Audit bank statement PDF and verify running balances.', timestamp: '04:20 PM' },
      {
        role: 'assistant',
        source: 'MODEL',
        content: 'Done — all 142 transactions reconciled with ₹0.00 variance.',
        status: 'completed',
        timestamp: '04:20 PM',
        total_duration_seconds: 18,
        thoughts: ['Inspecting PDF.', 'Extracting rows.', 'Checking balances.', 'Building workbook.'],
        tools: [
          { id: 't1', name: 'run_shell_command', args: { command: 'python probe.py', toolSummary: 'PDF structure inspection' }, output: 'Pages: 4', status: 'completed' },
          { id: 't2', name: 'run_shell_command', args: { command: 'python extract.py', toolSummary: 'Extracting bank statement rows' }, output: '142 rows', status: 'completed' },
          { id: 't3', name: 'run_shell_command', args: { command: 'python check.py', toolSummary: 'Verifying running balances' }, output: 'Diff: 0.00', status: 'completed' },
          { id: 't4', name: 'run_shell_command', args: { command: 'python xlsx.py', toolSummary: 'Building Excel workbook' }, output: 'Saved', status: 'completed' },
          { id: 't5', name: 'read_file', args: { path: 'C:/ws/bank_audit.csv', toolSummary: 'Read bank_audit.csv' }, output: 'date,amount', status: 'completed' },
          { id: 't6', name: 'read_file', args: { path: 'C:/ws/reconciliation.csv', toolSummary: 'Read reconciliation.csv' }, output: 'status,diff', status: 'completed' },
          { id: 't7', name: 'write_file', args: { path: 'C:/ws/summary.md', content: 'Matched', toolSummary: 'Write summary.md' }, output: 'OK', status: 'completed' },
          { id: 't8', name: 'write_file', args: { path: 'C:/ws/notes.md', content: 'Clean', toolSummary: 'Write notes.md' }, output: 'OK', status: 'completed' },
        ],
        steps: [
          { type: 'thinking', content: 'Inspecting PDF layout.', thinkingDurationSeconds: 1 },
          { type: 'tool', id: 't1', name: 'run_shell_command', args: { command: 'python probe.py', toolSummary: 'PDF structure inspection' }, output: 'Pages: 4', status: 'completed' },
          { type: 'thinking', content: 'Extracting all 4 pages.', thinkingDurationSeconds: 2 },
          { type: 'tool', id: 't2', name: 'run_shell_command', args: { command: 'python extract.py', toolSummary: 'Extracting bank statement rows' }, output: '142 rows', status: 'completed' },
          { type: 'thinking', content: 'Checking running balances.', thinkingDurationSeconds: 1 },
          { type: 'tool', id: 't3', name: 'run_shell_command', args: { command: 'python check.py', toolSummary: 'Verifying running balances' }, output: 'Diff: 0.00', status: 'completed' },
          { type: 'thinking', content: 'Building final Excel workbook.', thinkingDurationSeconds: 2 },
          { type: 'tool', id: 't4', name: 'run_shell_command', args: { command: 'python xlsx.py', toolSummary: 'Building Excel workbook' }, output: 'Saved', status: 'completed' },
          { type: 'thinking', content: 'Reading CSV outputs.', thinkingDurationSeconds: 1 },
          { type: 'tool', id: 't5', name: 'read_file', args: { path: 'C:/ws/bank_audit.csv', toolSummary: 'Read bank_audit.csv' }, output: 'date,amount', status: 'completed' },
          { type: 'tool', id: 't6', name: 'read_file', args: { path: 'C:/ws/reconciliation.csv', toolSummary: 'Read reconciliation.csv' }, output: 'status,diff', status: 'completed' },
          { type: 'thinking', content: 'Writing summary notes.', thinkingDurationSeconds: 1 },
          { type: 'tool', id: 't7', name: 'write_file', args: { path: 'C:/ws/summary.md', content: 'Matched', toolSummary: 'Write summary.md' }, output: 'OK', status: 'completed' },
          { type: 'tool', id: 't8', name: 'write_file', args: { path: 'C:/ws/notes.md', content: 'Clean', toolSummary: 'Write notes.md' }, output: 'OK', status: 'completed' },
        ],
      },
    ];

    server = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', '*');
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const p = url.pathname;
      const json = (obj: unknown) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (p.startsWith('/api/auth/me') || p.startsWith('/auth/me')) {
        return json({ authenticated: true, email: 'auditor@ledgervouch.com', name: 'Mahwa', plan: 'PRO', subscription_status: 'active', quota: { windows: [] }, accounts: [] });
      }
      if (p.startsWith('/api/auth/config') || p.startsWith('/auth/config')) {
        return json({ gateway_url: 'https://api.ledgervouch.com', auth_required: false });
      }
      if (p.startsWith('/api/system/updates') || p.startsWith('/system/updates')) {
        return json({ status: 'idle', version: '0.1.0' });
      }
      if (p === '/api/projects' || p === '/projects') {
        return json({ projects: [{ id: 'proj_1', name: 'bank_pdf_agent_ws', path: 'C:/ws', is_active: true }] });
      }
      if (p === '/api/sessions' || p === '/sessions') {
        return json({
          sessions: [
            { session_id: sessionId, title: 'Live Streaming Audit', updated_at: new Date().toISOString(), project_id: 'proj_1' },
            { session_id: completedId, title: 'Completed Grouped Audit', updated_at: new Date(Date.now() - 60000).toISOString(), project_id: 'proj_1' },
          ],
        });
      }
      if (p.includes('/queue')) return json({ queued: [], count: 0 });
      if (p.includes(`/sessions/${completedId}/transcript`)) return json({ lines: completedLines, total: completedLines.length });
      if (p.includes(`/sessions/${completedId}`)) return json({ session_id: completedId, title: 'Completed Grouped Audit', project_id: 'proj_1', workspace_path: 'C:/ws' });
      if (p.includes(`/sessions/${sessionId}/transcript`)) return json({ lines: [], total: 0 });
      if (p.includes(`/sessions/${sessionId}`)) return json({ session_id: sessionId, title: 'Live Streaming Audit', project_id: 'proj_1', workspace_path: 'C:/ws' });

      if (p === '/stream' && req.method === 'POST') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });

        const sendTool = (id: string, name: string, args: Record<string, unknown>, result?: string) => {
          res.write(sseEvent({ type: 'TOOL_CALL_START', run_id: 'r1', tool_call_id: id, tool_call_name: name }));
          res.write(sseEvent({ type: 'TOOL_CALL_ARGS', run_id: 'r1', tool_call_id: id, delta: JSON.stringify(args) }));
          res.write(sseEvent({ type: 'TOOL_CALL_END', run_id: 'r1', tool_call_id: id }));
          if (result !== undefined) {
            res.write(sseEvent({ type: 'TOOL_CALL_RESULT', run_id: 'r1', tool_call_id: id, content: result }));
          }
        };
        const sendThought = (text: string) => {
          res.write(sseEvent({ type: 'THINKING_TEXT_MESSAGE_CONTENT', run_id: 'r1', delta: text }));
          res.write(sseEvent({ type: 'THINKING_TEXT_MESSAGE_END', run_id: 'r1' }));
        };

        // 4 sequential commands bridged by intermediate thoughts
        sendThought('Checking PDF layout and Python libraries.');
        sendTool('c1', 'run_shell_command', { command: 'python probe.py', toolSummary: 'PDF structure inspection', toolAction: 'Inspecting PDF structure' }, 'Pages: 4');
        sendThought('Extracting all bank statement rows.');
        sendTool('c2', 'run_shell_command', { command: 'python extract.py', toolSummary: 'Extracting bank statement rows', toolAction: 'Extracting statement rows' }, '142 rows');
        sendThought('Verifying running balance totals.');
        sendTool('c3', 'run_shell_command', { command: 'python check.py', toolSummary: 'Verifying running balances', toolAction: 'Checking running balances' }, 'Diff: 0.00');
        sendThought('Building Excel workbook.');
        sendTool('c4', 'run_shell_command', { command: 'python xlsx.py', toolSummary: 'Building Excel workbook', toolAction: 'Building workbook' }, 'Saved');

        // 2 sequential reads bridged by thought
        sendThought('Reading CSV extracts to spot missing dates.');
        sendTool('r1', 'read_file', { path: 'C:/ws/bank_audit.csv', toolSummary: 'Read bank_audit.csv', toolAction: 'Reading bank_audit.csv' }, 'date,amount');
        sendThought('Checking reconciliation summary.');
        sendTool('r2', 'read_file', { path: 'C:/ws/reconciliation.csv', toolSummary: 'Read reconciliation.csv', toolAction: 'Reading reconciliation.csv' }, 'status,diff');

        // Still-running active tool in the tail (keeps stream genuinely active!)
        sendTool('c5', 'run_shell_command', { command: 'python verify_final.py', toolSummary: 'Final cross-foot verification', toolAction: 'Running final cross-foot check' });

        // Hold stream open until test releases it
        new Promise<void>((resolve) => {
          releaseStream = resolve;
          req.on('close', resolve);
        }).then(() => {
          if (!res.writableEnded) {
            res.write(sseEvent({ type: 'TOOL_CALL_RESULT', run_id: 'r1', tool_call_id: 'c5', content: 'MATCHED' }));
            res.write(sseEvent({ type: 'TEXT_MESSAGE_CONTENT', run_id: 'r1', delta: 'All **142 transactions** reconciled with **₹0.00 variance**.' }));
            res.write(sseEvent({ type: 'RUN_FINISHED', run_id: 'r1' }));
            res.end();
          }
        });
        return;
      }

      return json({});
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    apiBase = `http://127.0.0.1:${addr.port}`;
  });

  test.afterAll(async () => {
    if (releaseStream) releaseStream();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const routeApiToMock = async (page: import('@playwright/test').Page) => {
    await page.addInitScript((base) => {
      window.localStorage.setItem('theme', 'dark');
      window.localStorage.setItem('mash_api_base', base);
      (window as any).__API_BASE__ = base;
    }, apiBase);
    await page.route('**/*', (route) => {
      const reqUrl = route.request().url();
      if (reqUrl.includes(':8000/')) {
        return route.continue({ url: reqUrl.replace(/https?:\/\/[^/]+:8000/, apiBase) });
      }
      return route.continue();
    });
  };

  test('live SSE stream folds earlier grouped steps and expands live without blocking', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await routeApiToMock(page);

    await page.goto('/', { waitUntil: 'networkidle' });
    await page.getByText('Live Streaming Audit').first().click();
    await page.waitForTimeout(400);

    // Trigger real live SSE stream via composer
    const composer = page.locator('[contenteditable="true"], textarea').first();
    await composer.click();
    await composer.fill('Convert Bank statementtrail.pdf into Excel and verify running balances.');
    await composer.press('Enter');

    // 1. Live fold button appears while streaming with exact summed counts!
    const foldBtn = page.getByRole('button', { name: /Working · 4 commands, 2 files/i });
    await expect(foldBtn).toBeVisible({ timeout: 8000 });
    await expect(page.getByText(/Running final cross-foot check|Final cross-foot verification/i)).toBeVisible();
    await saveShot(page, 'e2e_live_streaming_folded.png');

    // 2. Click live fold button while still streaming -> reveals grouped rows!
    await foldBtn.click();
    await expect(page.getByText(/Ran 4 commands/i)).toBeVisible();
    await expect(page.getByText(/Explored 2 files/i)).toBeVisible();
    await saveShot(page, 'e2e_live_streaming_fold_expanded.png');

    // 3. Expand "Ran 4 commands" live while still streaming!
    await page.getByText(/Ran 4 commands/i).first().click();
    await expect(page.getByText(/PDF structure inspection/i)).toBeVisible();
    await expect(page.getByText(/Building Excel workbook/i)).toBeVisible();
    await saveShot(page, 'e2e_live_streaming_group_expanded.png');

    // 4. Release SSE stream -> transitions cleanly to completed "Worked" + final answer!
    releaseStream?.();
    await expect(page.getByText(/142 transactions/i)).toBeVisible({ timeout: 8000 });
    await expect(page.getByRole('button', { name: /Worked/i })).toBeVisible();
    await saveShot(page, 'e2e_live_streaming_completed.png');

    expect(errors).toEqual([]);
  });

  test('completed turn reload keeps sequential groups intact', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await routeApiToMock(page);

    await page.goto('/', { waitUntil: 'networkidle' });
    await page.getByText('Completed Grouped Audit').first().click();
    const workedBtn = page.getByRole('button', { name: /Worked for 18s/i });
    await expect(workedBtn).toBeVisible({ timeout: 8000 });
    await workedBtn.click();

    await expect(page.getByText(/Ran 4 commands/i)).toBeVisible();
    await expect(page.getByText(/Explored 2 files/i)).toBeVisible();
    await expect(page.getByText(/Edited 2 files/i)).toBeVisible();
    await saveShot(page, 'e2e_completed_groups.png');

    expect(errors).toEqual([]);
  });
});
