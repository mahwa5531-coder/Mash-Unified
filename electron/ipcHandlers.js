// Mash Desktop IPC Handlers
// Bridges native window controls, ephemeral backend API URL, shell file opening,
// and auto-update lifecycle securely between main process and renderer.

const path = require('path');
const fs = require('fs');
const { app, ipcMain, shell, dialog } = require('electron');

const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.ps1', '.vbs', '.vbe', '.js', '.jse',
  '.wsf', '.wsh', '.com', '.msi', '.scr', '.pif', '.sh', '.bin',
  '.lnk', '.url', '.hta', '.reg', '.msc', '.cpl', '.jar', '.py', '.pyw', '.chm', '.appref-ms',
]);

function isTrustedSender(event, getMainWindow) {
  const win = getMainWindow?.();
  return Boolean(
    win &&
    !win.isDestroyed() &&
    event?.sender === win.webContents &&
    event?.senderFrame === win.webContents.mainFrame
  );
}

function registerIpcHandlers({
  getMainWindow,
  getAssignedApiUrl,
  getBackendStatus,
  saveWindowStateSync,
  terminateConnector,
}) {
  ipcMain.on('mash-get-api-url', (event) => {
    event.returnValue = isTrustedSender(event, getMainWindow) ? getAssignedApiUrl() : null;
  });

  ipcMain.on('mash-get-backend-status', (event) => {
    if (!isTrustedSender(event, getMainWindow)) {
      event.returnValue = { status: 'error', port: 0 };
      return;
    }
    event.returnValue = getBackendStatus ? getBackendStatus() : { status: 'ready', port: 8000 };
  });

  ipcMain.on('mash-get-version', (event) => {
    event.returnValue = isTrustedSender(event, getMainWindow) ? app.getVersion() : '';
  });

  ipcMain.handle('mash-select-folder', async (event) => {
    if (!isTrustedSender(event, getMainWindow)) return null;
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
    if (!isTrustedSender(event, getMainWindow)) {
      event.returnValue = false;
      return;
    }
    const win = getMainWindow();
    event.returnValue = win ? win.isMaximized() : false;
  });

  ipcMain.on('window-minimize', (event) => {
    if (!isTrustedSender(event, getMainWindow)) return;
    const win = getMainWindow();
    if (win) win.minimize();
  });

  ipcMain.on('window-maximize', (event) => {
    if (!isTrustedSender(event, getMainWindow)) return;
    const win = getMainWindow();
    if (!win) return;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  });

  ipcMain.on('window-close', (event) => {
    if (!isTrustedSender(event, getMainWindow)) return;
    const win = getMainWindow();
    if (win) win.close();
  });

  ipcMain.handle('mash-open-path', async (event, targetPath) => {
    if (!isTrustedSender(event, getMainWindow)) return 'Unauthorized IPC sender';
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

  ipcMain.on('mash-restart-and-install', (event) => {
    if (!isTrustedSender(event, getMainWindow)) return;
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
