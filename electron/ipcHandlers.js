// Mash Desktop IPC Handlers
// Bridges native window controls, ephemeral backend API URL, shell file opening,
// and auto-update lifecycle securely between main process and renderer.

const path = require('path');
const fs = require('fs');
const os = require('os');
const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');

const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.ps1', '.vbs', '.vbe', '.js', '.jse',
  '.wsf', '.wsh', '.com', '.msi', '.scr', '.pif', '.sh', '.bin',
  '.lnk', '.url', '.hta', '.reg', '.msc', '.cpl', '.appref-ms',
]);

function sanitizeExportFilename(rawName, requiredExt) {
  const clean = path.basename(String(rawName || 'Deliverable')).replace(/[^\w.-]+/g, '_') || 'Deliverable';
  return clean.toLowerCase().endsWith(requiredExt) ? clean : `${clean.replace(/\.[^.]+$/, '')}${requiredExt}`;
}

function isTrustedMainFrame(event, getMainWindow) {
  const win = getMainWindow?.();
  return Boolean(win && !win.isDestroyed() && event?.sender === win.webContents && event?.senderFrame === win.webContents.mainFrame);
}

function registerIpcHandlers({
  getMainWindow,
  getAssignedApiUrl,
  getBackendStatus,
  saveWindowStateSync,
  terminateConnector,
}) {
  ipcMain.on('mash-get-api-url', (event) => {
    event.returnValue = isTrustedMainFrame(event, getMainWindow) ? getAssignedApiUrl() : null;
  });

  ipcMain.on('mash-get-backend-status', (event) => {
    event.returnValue = isTrustedMainFrame(event, getMainWindow)
      ? (getBackendStatus ? getBackendStatus() : { status: 'ready', port: 8000 })
      : null;
  });

  ipcMain.on('mash-get-version', (event) => {
    event.returnValue = isTrustedMainFrame(event, getMainWindow) ? app.getVersion() : null;
  });

  ipcMain.handle('mash-select-folder', async (event) => {
    if (!isTrustedMainFrame(event, getMainWindow)) return null;
    const win = getMainWindow();
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Workspace Folder',
    });
    if (result.canceled || !result.filePaths || !result.filePaths.length) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.on('window-is-maximized', (event) => {
    const win = getMainWindow();
    event.returnValue = isTrustedMainFrame(event, getMainWindow) && win ? win.isMaximized() : false;
  });

  ipcMain.on('window-minimize', (event) => {
    if (!isTrustedMainFrame(event, getMainWindow)) return;
    const win = getMainWindow();
    if (win) win.minimize();
  });

  ipcMain.on('window-maximize', (event) => {
    if (!isTrustedMainFrame(event, getMainWindow)) return;
    const win = getMainWindow();
    if (!win) return;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  });

  ipcMain.on('window-close', (event) => {
    if (!isTrustedMainFrame(event, getMainWindow)) return;
    const win = getMainWindow();
    if (win) win.close();
  });

  ipcMain.handle('mash-open-path', async (event, targetPath) => {
    if (!isTrustedMainFrame(event, getMainWindow)) return 'Unauthorized IPC sender';
    if (!targetPath || typeof targetPath !== 'string') return 'Invalid path';
    try {
      if (targetPath.trim().startsWith('\\\\')) {
        return 'Network UNC paths are prohibited';
      }
      const resolved = path.resolve(targetPath);
      if (!fs.existsSync(resolved)) return 'Path does not exist';

      const realTarget = fs.realpathSync(resolved);
      if (realTarget.startsWith('\\\\')) {
        return 'Network UNC paths are prohibited';
      }

      // Defense-in-depth: block binaries/scripts on both apparent path and symlink/junction target
      if (
        BLOCKED_EXTENSIONS.has(path.extname(resolved).toLowerCase()) ||
        BLOCKED_EXTENSIONS.has(path.extname(realTarget).toLowerCase())
      ) {
        return 'Execution of executable binaries or scripts is prohibited';
      }

      return await shell.openPath(realTarget);
    } catch (err) {
      return err?.message || 'Failed to open path';
    }
  });

  ipcMain.handle('mash-export-pdf', async (event, payload) => {
    if (!isTrustedMainFrame(event, getMainWindow)) return { ok: false, error: 'Unauthorized IPC sender' };
    const html = typeof payload?.html === 'string' ? payload.html : '';
    if (!html) return { ok: false, error: 'Empty print document' };

    const pdfName = sanitizeExportFilename(payload?.defaultFilename, '.pdf');

    const win = getMainWindow();
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Export Deliverable as PDF',
      defaultPath: pdfName,
      filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };

    let tempDir = null;
    let printWin = null;
    try {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mash-pdf-'));
      const htmlPath = path.join(tempDir, 'document.html');
      fs.writeFileSync(htmlPath, html, 'utf8');

      printWin = new BrowserWindow({
        show: false,
        width: 820,
        height: 1120,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          javascript: false,
        },
      });
      printWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      printWin.webContents.on('will-navigate', (navErr) => navErr.preventDefault());
      await printWin.loadFile(htmlPath);
      const pdfBuffer = await printWin.webContents.printToPDF({
        pageSize: 'A4',
        printBackground: true,
        margins: { marginType: 'default' },
      });
      fs.writeFileSync(filePath, pdfBuffer);
      return { ok: true, filePath };
    } catch (err) {
      return { ok: false, error: err?.message || 'Failed to generate PDF' };
    } finally {
      if (printWin && !printWin.isDestroyed()) printWin.destroy();
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  ipcMain.handle('mash-export-portable-md', async (event, payload) => {
    if (!isTrustedMainFrame(event, getMainWindow)) return { ok: false, error: 'Unauthorized IPC sender' };
    const markdown = typeof payload?.markdown === 'string' ? payload.markdown : '';
    if (!markdown) return { ok: false, error: 'Empty markdown document' };

    const mdName = sanitizeExportFilename(payload?.defaultFilename, '.md');

    const win = getMainWindow();
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Export Portable Markdown + Charts',
      defaultPath: mdName,
      filters: [{ name: 'Markdown Document', extensions: ['md'] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };

    try {
      fs.writeFileSync(filePath, markdown, 'utf8');
      const charts = Array.isArray(payload?.charts) ? payload.charts : [];
      if (charts.length > 0) {
        const chartsDir = path.join(path.dirname(filePath), 'charts');
        fs.mkdirSync(chartsDir, { recursive: true });
        for (const item of charts) {
          const chartName = path.basename(String(item?.filename || '')).replace(/[^\w.-]+/g, '_');
          if (!chartName.toLowerCase().endsWith('.png') || typeof item?.base64 !== 'string') continue;
          fs.writeFileSync(path.join(chartsDir, chartName), Buffer.from(item.base64, 'base64'));
        }
      }
      return { ok: true, filePath };
    } catch (err) {
      return { ok: false, error: err?.message || 'Failed to export portable markdown' };
    }
  });

  ipcMain.on('mash-restart-and-install', (event) => {
    if (!isTrustedMainFrame(event, getMainWindow)) return;
    saveWindowStateSync();
    terminateConnector();
    if (app.isPackaged) {
      try {
        const { autoUpdater } = require('electron-updater');
        autoUpdater.quitAndInstall(false, true);
        return;
      } catch (_) {}
    }
    app.relaunch();
    app.exit(0);
  });
}

module.exports = {
  registerIpcHandlers,
};
