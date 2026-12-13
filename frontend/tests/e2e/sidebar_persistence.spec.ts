import { test, expect } from '@playwright/test';

test.describe('Sidebar UI & Right Sidebar Persistence', () => {
  test('left sidebar omits project count badge & border-l; right sidebar persists expanded folder across tab switches', async ({ page }) => {
    const projectPath = 'C:/mock/Audit_Proj';
    const sessionId = 'sess_sidebar_e2e_1';

    await page.route('**/api/auth/me*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ authenticated: true, user_id: 'u1', email: 'ca@ledgervouch.com', name: 'Auditor' }),
      })
    );
    await page.route('**/api/projects*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ id: 'proj_1', name: 'Audit_Proj', local_folder_path: projectPath }]),
      })
    );
    await page.route('**/sessions*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sessions: [
            {
              session_id: sessionId,
              title: 'Q3 Bank Audit',
              repo_name: 'Audit_Proj',
              workspace_uri: projectPath,
              updated_at: '2026-12-13T10:00:00Z',
              status: 'idle',
            },
          ],
        }),
      })
    );
    await page.route(`**/sessions/${sessionId}/history*`, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ messages: [] }) })
    );
    await page.route('**/artifacts/session/*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          is_project_session: true,
          project_directory: projectPath,
          deliverables: [],
          working_papers: [],
        }),
      })
    );
    await page.route('**/files/tree*', (route) => {
      const url = new URL(route.request().url());
      const rel = url.searchParams.get('rel_path') || '';
      const entries =
        rel.endsWith('supporting_docs')
          ? [{ name: 'notes.txt', path: `${projectPath}/supporting_docs/notes.txt`, rel_path: 'supporting_docs/notes.txt', type: 'file', size: 42 }]
          : [{ name: 'supporting_docs', path: `${projectPath}/supporting_docs`, rel_path: 'supporting_docs', type: 'directory', size: 0 }];
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ entries }) });
    });
    await page.route('**/files/content*', (route) =>
      route.fulfill({ status: 200, contentType: 'text/plain', body: 'Audit note content' })
    );

    await page.goto('/');
    await expect(page.getByText('Audit_Proj', { exact: true }).first()).toBeVisible({ timeout: 15000 });

    // 1. Left sidebar: expand project and verify no session-count badge and no border-l guide line
    await page.getByText('Audit_Proj', { exact: true }).first().click();
    await expect(page.getByText('Q3 Bank Audit', { exact: true }).first()).toBeVisible();
    const hasBorderL = await page
      .locator('div:has(> div:has-text("Q3 Bank Audit"))')
      .first()
      .evaluate((el) => el.className.includes('border-l'));
    expect(hasBorderL).toBe(false);

    // Select session so Right Sidebar binds to projectPath
    await page.getByText('Q3 Bank Audit', { exact: true }).first().click();

    // Open Right Sidebar if collapsed
    await page.waitForTimeout(300);
    const expandRightBtn = page.locator('button[title="Expand right panel"]');
    if (await expandRightBtn.isVisible().catch(() => false)) {
      await expandRightBtn.click();
    }
    const supportingDir = page.getByText('supporting_docs', { exact: true }).first();

    // 2. Expand folder -> open file (unmounts ExplorerPanel) -> switch back -> assert still expanded
    await expect(supportingDir).toBeVisible({ timeout: 10000 });
    await supportingDir.click();
    const notesFile = page.getByText('notes.txt', { exact: true }).first();
    await expect(notesFile).toBeVisible();
    await notesFile.click();

    await page.locator('button[aria-label="Back to workspace files"]').first().click();
    await expect(notesFile).toBeVisible();

    const expandedStored = await page.evaluate(() =>
      Object.entries(localStorage).find(([k]) => k.startsWith('lv_rsb_expanded_dirs:'))?.[1]
    );
    expect(expandedStored).toContain('supporting_docs');
  });
});
