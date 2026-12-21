export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    const GITHUB_REPO = env.GITHUB_REPO || "mahwa5531-coder/ledgervouch-releases";
    const latestBase = `https://github.com/${GITHUB_REPO}/releases/latest/download`;
    const cache = typeof caches !== "undefined" ? caches.default : null;

    // Fetch latest.yml directly from GitHub Releases web CDN (no api.github.com 60/hr IP limit, no expiring token).
    const fetchLatestYaml = async () => {
      const cacheKey = new Request(`https://cache.internal/releases/latest-yml/${encodeURIComponent(GITHUB_REPO)}`);
      if (cache) {
        const cached = await cache.match(cacheKey);
        if (cached) return cached;
      }
      const res = await fetch(`${latestBase}/latest.yml`, {
        headers: { "User-Agent": "LedgerVouch-Desktop-Download-Proxy" },
        redirect: "follow",
      });
      if (!res.ok) return res;
      const body = await res.text();
      const response = new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "text/yaml; charset=utf-8",
          "Cache-Control": "public, max-age=60",
          "Access-Control-Allow-Origin": "*",
        },
      });
      if (cache) {
        await cache.put(cacheKey, response.clone());
      }
      return response;
    };

    // 1. Auto-updater manifest
    if (path === "/latest.yml" || path.endsWith("/latest.yml")) {
      const res = await fetchLatestYaml();
      if (!res.ok) {
        return new Response(`latest.yml unavailable from ${GITHUB_REPO}: ${res.status}`, {
          status: res.status === 404 ? 404 : 502,
        });
      }
      return res;
    }

    // 2. Installer download (resolve current versioned filename from latest.yml)
    if (path === "/" || path === "/download" || path === "/latest") {
      const ymlRes = await fetchLatestYaml();
      if (!ymlRes.ok) {
        return new Response(`Release unavailable from ${GITHUB_REPO}: ${ymlRes.status}`, {
          status: ymlRes.status === 404 ? 404 : 502,
        });
      }
      const yml = await ymlRes.text();
      const match = yml.match(/^path:\s*([^\r\n]+)/m);
      const filename = match ? match[1].trim().replace(/^['"]|['"]$/g, "") : "";
      if (!filename || filename.includes("/") || filename.includes("..")) {
        return new Response("Invalid installer filename in latest.yml", { status: 502 });
      }
      return Response.redirect(`${latestBase}/${encodeURIComponent(filename)}`, 302);
    }

    // 3. Direct named asset (e.g. /LedgerVouch-Setup-0.1.0.exe, /LedgerVouch-Setup-0.1.0.exe.blockmap)
    const requestedFilename = path.split("/").pop();
    if (!requestedFilename || requestedFilename.includes("..")) {
      return new Response("Invalid asset path", { status: 400 });
    }
    return Response.redirect(`${latestBase}/${encodeURIComponent(requestedFilename)}`, 302);
  },
};
