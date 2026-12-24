// Sandboxed ephemeral BrowserWindow fetcher for LedgerVouch Desktop.
// Runs strictly on 127.0.0.1 with per-boot X-Mash-Token auth and SSRF/sandbox guards.

const http = require('http');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const { BrowserWindow, session } = require('electron');

const MAX_BODY_BYTES = 8192;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;

function isPrivateIp(ip) {
  if (!ip) return true;
  const clean = String(ip).trim().replace(/^\[|\]$/g, '').split('%')[0].replace(/^::ffff:/i, '');
  if (net.isIPv4(clean)) {
    const [a, b] = clean.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64.0.0/10
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224 // multicast & reserved
    );
  }
  if (net.isIPv6(clean)) {
    const low = clean.toLowerCase();
    if (low === '::1' || low === '::' || low.startsWith('fc') || low.startsWith('fd')) return true;
    // Full fe80::/10 link-local range (fe80..febf).
    const firstHextet = parseInt(low.split(':')[0] || '0', 16);
    if ((firstHextet & 0xffc0) === 0xfe80) return true;
    return false;
  }
  return true;
}

async function assertAllowedPublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Disallowed URL scheme: ${parsed.protocol}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`Disallowed local hostname: ${host}`);
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`Disallowed private IP: ${host}`);
    return parsed.toString();
  }
  const records = await dns.lookup(host, { all: true });
  if (!records.length || records.some((r) => isPrivateIp(r.address))) {
    throw new Error(`Resolved to disallowed private IP for host: ${host}`);
  }
  return parsed.toString();
}

function timingSafeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

async function fetchWithSandboxedWindow(rawUrl, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const targetUrl = await assertAllowedPublicUrl(rawUrl);
  const partition = `temp-fetch-${crypto.randomBytes(8).toString('hex')}`;
  const ses = session.fromPartition(partition, { cache: false });
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 800,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      partition,
      webgl: false,
    },
  });

  win.webContents.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  );
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const guardNavigation = (ev, nextUrl) => {
    // Electron does not await Promises in will-navigate/will-redirect: cancel synchronously first.
    ev.preventDefault();
    assertAllowedPublicUrl(nextUrl)
      .then((safeUrl) => {
        if (!win.isDestroyed()) win.loadURL(safeUrl).catch(() => {});
      })
      .catch(() => {});
  };
  win.webContents.on('will-navigate', guardNavigation);
  win.webContents.on('will-redirect', guardNavigation);

  const cappedTimeout = Math.max(3000, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 25000));
  let timer = null;
  try {
    await Promise.race([
      (async () => {
        await win.loadURL(targetUrl);
        await new Promise((r) => setTimeout(r, 650));
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Browser fetch timed out')), cappedTimeout);
      }),
    ]);

    const finalUrl = win.webContents.getURL() || targetUrl;
    const html = await win.webContents.executeJavaScript(
      `document.documentElement ? document.documentElement.outerHTML.slice(0, ${MAX_HTML_BYTES}) : ''`,
      true
    );
    const title = await win.webContents.executeJavaScript('document.title || ""', true);
    return { status: 'success', url: finalUrl, title: String(title || ''), html: String(html || '') };
  } finally {
    if (timer) clearTimeout(timer);
    if (!win.isDestroyed()) win.destroy();
    await ses.clearStorageData().catch(() => {});
  }
}

function startBrowserFetchServer(expectedToken) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      if (req.method !== 'POST' || req.url !== '/browser-fetch') {
        res.writeHead(404).end();
        return;
      }
      const token = req.headers['x-mash-token'];
      if (!timingSafeTokenEqual(String(token || ''), expectedToken)) {
        res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Forbidden' }));
        return;
      }
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_BODY_BYTES) req.destroy();
      });
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          const result = await fetchWithSandboxedWindow(payload.url, payload.timeout_ms);
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ status: 'error', error: err?.message || 'Browser fetch failed' })
          );
        }
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/browser-fetch` });
    });
  });
}

module.exports = { startBrowserFetchServer, assertAllowedPublicUrl, isPrivateIp };
