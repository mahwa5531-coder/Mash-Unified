// Mash Desktop Protocol Handlers & Asset Security
// Handles custom privileged schemes, Next.js static asset routing, and path traversal defense.

const fs = require('fs');
const path = require('path');
const { app, protocol } = require('electron');
const { getAppOutDir } = require('./paths');

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

// 1. Privileged scheme registration must run synchronously BEFORE app.whenReady()
function registerPrivilegedSchemes() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'app',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
      },
    },
  ]);
}

// 2. Custom deep link protocol registration: ledgervouch://, coauditz://, and legacy mash://
function setupDefaultProtocolClient() {
  for (const scheme of ['ledgervouch', 'coauditz', 'mash']) {
    if (process.defaultApp) {
      if (process.argv.length >= 2) {
        app.setAsDefaultProtocolClient(scheme, process.execPath, [path.resolve(process.argv[1])]);
      }
    } else {
      app.setAsDefaultProtocolClient(scheme);
    }
  }
}

async function statSafe(p) {
  try {
    return await fs.promises.stat(p);
  } catch (_) {
    return null;
  }
}

// 3. Application protocol handler routing app://mash/* to frontend/out/*
function registerCustomProtocolHandlers() {
  const outDir = getAppOutDir();
  const normalizedOutDir = path.resolve(outDir);

  protocol.handle('app', async (request) => {
    try {
      const parsed = new URL(request.url);
      let decodedPath = decodeURIComponent(parsed.pathname);
      if (decodedPath === '/' || decodedPath === '') {
        decodedPath = '/index.html';
      }
      let target = path.join(outDir, decodedPath);

      // Clean HTML routing for Next.js static exports without masking missing static assets (.js/.css/.png)
      const directStat = await statSafe(target);
      if (!directStat || directStat.isDirectory()) {
        if (path.extname(decodedPath)) {
          return new Response('Not Found', { status: 404 });
        }
        const cleanPath = decodedPath.replace(/\/+$/, '');
        const htmlCandidate = path.join(outDir, `${cleanPath}.html`);
        const indexCandidate = path.join(outDir, cleanPath, 'index.html');
        if (await statSafe(htmlCandidate)) {
          target = htmlCandidate;
        } else if (await statSafe(indexCandidate)) {
          target = indexCandidate;
        } else {
          target = path.join(outDir, 'index.html');
        }
      }

      // Hard path traversal containment: target must resolve strictly within frontend/out
      const resolvedTarget = path.resolve(target);
      if (
        !resolvedTarget.startsWith(normalizedOutDir + path.sep) &&
        resolvedTarget !== normalizedOutDir &&
        resolvedTarget !== path.join(normalizedOutDir, 'index.html')
      ) {
        console.warn('[Protocol:app] Traversal attempt blocked:', request.url);
        return new Response('Forbidden', { status: 403 });
      }

      const data = await fs.promises.readFile(resolvedTarget);
      const ext = path.extname(resolvedTarget).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      return new Response(data, {
        status: 200,
        headers: { 'Content-Type': contentType },
      });
    } catch (e) {
      console.error('[Protocol:app] Error resolving:', request.url, e);
      return new Response('Not Found', { status: 404 });
    }
  });
}

module.exports = {
  registerPrivilegedSchemes,
  setupDefaultProtocolClient,
  registerCustomProtocolHandlers,
};
