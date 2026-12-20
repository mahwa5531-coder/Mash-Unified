// Mash Desktop Main Process Supervisor
// Orchestrates Python backend sidecar lifecycle, ephemeral port 0 binding,
// custom frameless window management, and zero-zombie-process cleanup on Windows.

const { app, session } = require('electron');

// Prevent Electron 34 / D3D11 scroll-layer ghosting & double-painted text frames on Windows.
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-gpu-compositing');
}
let log = console;
try {
  log = require('electron-log/main');
  if (typeof log.initialize === 'function') {
    log.initialize();
  }
} catch (_) {}
const {
  registerPrivilegedSchemes,
  setupDefaultProtocolClient,
  registerCustomProtocolHandlers,
} = require('./protocols');
const {
  allocateEphemeralPort,
  launchBackendSupervisor,
  terminateConnector,
  forwardDeepLinkToConnector,
  getAssignedApiUrl,
  getIpcToken,
  getBackendStatus,
  setStatusListener,
  setWindowReloader,
  setSupervisorQuitting,
  showFatalRecoveryDialog,
  getConnectorProcess,
} = require('./supervisor');
const {
  createMainWindow,
  getMainWindow,
  saveWindowStateSync,
} = require('./windowManager');
const { startBrowserFetchServer } = require('./browserFetch');
const { registerIpcHandlers } = require('./ipcHandlers');

// 1. Privileged scheme registration must run before app.whenReady()
registerPrivilegedSchemes();

// 2. Single Instance Mutex: prevent duplicate processes locking SQLite before registering protocol client
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}
setupDefaultProtocolClient();

let isAppQuitting = false;
let relaunchOnQuit = false;
let latestUpdateEvent = null;
let browserFetchServer = null;
let updatePollInterval = null;

function notifyMainWindow(channel, payload) {
  const win = getMainWindow();
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

function beginShutdown() {
  if (isAppQuitting) return;
  isAppQuitting = true;
  setSupervisorQuitting(true);
  saveWindowStateSync();
  if (updatePollInterval) {
    clearInterval(updatePollInterval);
    updatePollInterval = null;
  }
  if (browserFetchServer) {
    try { browserFetchServer.close(); } catch (_) {}
    browserFetchServer = null;
  }
  terminateConnector();
}

async function openOrFocusMainWindow() {
  if (isAppQuitting) {
    // User reopened Mash mid-shutdown: hand off to fresh instance once teardown frees locks
    relaunchOnQuit = true;
    return null;
  }
  let win = getMainWindow();
  if (!win || win.isDestroyed()) {
    win = await createMainWindow();
    win.webContents.on('did-finish-load', () => {
      if (!win.isDestroyed()) {
        win.webContents.send('mash-backend-status', getBackendStatus());
        if (latestUpdateEvent) {
          win.webContents.send(latestUpdateEvent.channel, latestUpdateEvent.payload);
        }
      }
    });
    return win;
  }
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  return win;
}

function handleIncomingDeepLink(rawUrl) {
  if (!rawUrl || !rawUrl.startsWith('ledgervouch://')) return;
  if (rawUrl.startsWith('ledgervouch://payment/')) {
    // Zero-trust wake-up signal: never trust plan query params; renderer re-fetches /api/auth/me?fresh=true
    sendToMainWindow('mash-plan-refresh', {});
    return;
  }
  forwardDeepLinkToConnector(rawUrl);
}

app.on('second-instance', (_event, commandLine) => {
  void openOrFocusMainWindow().catch((err) => {
    log.error('[Window] Failed to focus or recreate main window:', err?.message || err);
  });

  // Windows passes custom protocol URL in commandLine arguments
  const deepLink = commandLine.find((arg) => arg.startsWith('ledgervouch://'));
  if (deepLink) {
    handleIncomingDeepLink(deepLink);
  }
});

// 3. Application Lifecycle
app.whenReady().then(async () => {
  // Protocol handler routing app://mash/* to frontend/out/*
  registerCustomProtocolHandlers();

  // Inject per-boot IPC capability token exclusively into requests from Mash's own window
  // targeting the local sidecar; keeps the secret unreadable by renderer JS, extensions, or other local apps.
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['http://127.0.0.1/*'] },
    (details, callback) => {
      const apiUrl = getAssignedApiUrl();
      const win = getMainWindow();
      const headers = { ...details.requestHeaders };
      if (
        apiUrl &&
        win &&
        !win.isDestroyed() &&
        details.webContentsId === win.webContents.id &&
        details.url.startsWith(`${apiUrl}/`)
      ) {
        headers['X-Mash-Token'] = getIpcToken();
      }
      callback({ requestHeaders: headers });
    }
  );

  // Allow clipboard & fullscreen inside mainWindow (including inline PDF iframe); deny risky device permissions
  const ALLOWED_WEB_PERMISSIONS = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
  const isMainWindowWebContents = (webContents) => {
    const win = getMainWindow();
    return Boolean(win && !win.isDestroyed() && (!webContents || webContents === win.webContents));
  };
  session.defaultSession.setPermissionCheckHandler((webContents, permission) =>
    ALLOWED_WEB_PERMISSIONS.has(permission) && isMainWindowWebContents(webContents)
  );
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(ALLOWED_WEB_PERMISSIONS.has(permission) && isMainWindowWebContents(webContents));
  });

  // Register native IPC listeners
  registerIpcHandlers({
    getMainWindow,
    getAssignedApiUrl,
    getBackendStatus,
    saveWindowStateSync,
    terminateConnector,
  });

  setStatusListener((st) => {
    notifyMainWindow('mash-backend-status', st);
  });

  setWindowReloader(() => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      if (win.webContents.isLoading()) win.webContents.stop();
      win.webContents.reloadIgnoringCache();
    }
  });

  try {
    try {
      const bf = await startBrowserFetchServer(getIpcToken());
      browserFetchServer = bf.server;
      process.env.MASH_BROWSER_FETCH_URL = bf.url;
    } catch (bfErr) {
      log.warn('[BrowserFetch] Local fallback server unavailable:', bfErr?.message || bfErr);
    }
    const port = await allocateEphemeralPort();
    // Launch backend supervisor asynchronously in background without blocking UI
    // ponytail: window renders immediately (< 1.0s); backend sidecar connects concurrently
    const supervisorPromise = launchBackendSupervisor(port)
      .then(() => true)
      .catch((err) => {
        log.error('[Supervisor] Background connector launch failed:', err?.message || err);
        return false;
      });
    await openOrFocusMainWindow();

    const coldDeepLink = process.argv.find((arg) => arg.startsWith('ledgervouch://'));
    if (coldDeepLink) {
      supervisorPromise.then((launched) => {
        if (launched) handleIncomingDeepLink(coldDeepLink);
      });
    }

    if (app.isPackaged) {
      try {
        const { autoUpdater } = require('electron-updater');
        autoUpdater.on('error', (err) => log.info('[AutoUpdater] background error:', err?.message || err));
        for (const [eventName, channel, mapPayload] of [
          ['download-progress', 'mash-update-downloading', (p) => ({ progress: Math.round(p.percent) })],
          ['update-downloaded', 'mash-update-ready', (info) => ({ version: info?.version })],
        ]) {
          autoUpdater.on(eventName, (arg) => {
            latestUpdateEvent = { channel, payload: mapPayload(arg) };
            notifyMainWindow(latestUpdateEvent.channel, latestUpdateEvent.payload);
          });
        }
        autoUpdater.checkForUpdatesAndNotify().catch((e) =>
          log.info('[AutoUpdater] check skipped:', e?.message)
        );
        // Re-check every 4 hours so long-running desktop sessions still receive updates
        const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
        updatePollInterval = setInterval(() => {
          if (isAppQuitting) return;
          autoUpdater.checkForUpdatesAndNotify().catch((e) =>
            log.info('[AutoUpdater] periodic check skipped:', e?.message)
          );
        }, UPDATE_CHECK_INTERVAL_MS);
        if (typeof updatePollInterval.unref === 'function') {
          updatePollInterval.unref();
        }
      } catch (e) {
        log.info('[AutoUpdater] init skipped:', e?.message);
      }
    }
  } catch (err) {
    log.error('[Supervisor] Startup error:', err);
    terminateConnector();
    await showFatalRecoveryDialog({
      mode: 'app',
      message: 'LedgerVouch could not start',
      detail: 'An unexpected startup error prevented LedgerVouch from opening. Restarting LedgerVouch usually resolves this.',
    });
  }
});

app.on('before-quit', () => {
  beginShutdown();
});

app.on('will-quit', () => {
  beginShutdown();
  if (relaunchOnQuit) {
    relaunchOnQuit = false;
    app.relaunch();
  }
});

app.on('activate', async () => {
  if (isAppQuitting) return;
  if (!getMainWindow() && !getConnectorProcess()) {
    const port = await allocateEphemeralPort();
    void launchBackendSupervisor(port).catch((err) => {
      log.error('[Supervisor] Activate connector launch failed:', err?.message || err);
    });
  }
  await openOrFocusMainWindow();
});

app.on('window-all-closed', () => {
  beginShutdown();
  app.quit();
});
