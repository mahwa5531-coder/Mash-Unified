export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    const GITHUB_REPO = env.GITHUB_REPO || "mahwa5531-coder/Mash-Unified";
    const GITHUB_TOKEN = env.GITHUB_TOKEN;

    const baseHeaders = {
      "User-Agent": "LedgerVouch-Desktop-Download-Proxy",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    const headers = GITHUB_TOKEN
      ? { ...baseHeaders, "Authorization": `Bearer ${GITHUB_TOKEN}` }
      : baseHeaders;

    const fetchWithOptionalAuth = async (targetUrl, extraHeaders = {}, redirect = "follow") => {
      const res = await fetch(targetUrl, { headers: { ...headers, ...extraHeaders }, redirect });
      // Public release repos should never break if a configured GITHUB_TOKEN expires or is revoked.
      if (res.status === 401 && GITHUB_TOKEN) {
        return fetch(targetUrl, { headers: { ...baseHeaders, ...extraHeaders }, redirect });
      }
      return res;
    };

    // 1. Fetch latest release metadata with 60s Cloudflare edge cache to protect GitHub rate limits
    const cache = typeof caches !== "undefined" ? caches.default : null;
    const releaseCacheKey = new Request(`https://cache.internal/releases/latest/${encodeURIComponent(GITHUB_REPO)}`);
    let release = null;

    if (cache) {
      const cachedRelease = await cache.match(releaseCacheKey);
      if (cachedRelease) {
        release = await cachedRelease.json();
      }
    }

    if (!release) {
      const releaseRes = await fetchWithOptionalAuth(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`);
      if (!releaseRes.ok) {
        const errText = await releaseRes.text();
        const status = releaseRes.status === 404 ? 404 : 502;
        return new Response(`Release not found in ${GITHUB_REPO}: ${releaseRes.status} ${errText}`, { status });
      }
      release = await releaseRes.json();
      if (cache) {
        await cache.put(
          releaseCacheKey,
          new Response(JSON.stringify(release), {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "public, max-age=60",
            },
          })
        );
      }
    }

    // 2. If requesting latest.yml (for auto-updater)
    if (path.endsWith("/latest.yml") || path === "/latest.yml") {
      const asset = release.assets.find(a => a.name === "latest.yml");
      if (!asset) return new Response("latest.yml not found in release", { status: 404 });
      
      const fileRes = await fetchWithOptionalAuth(asset.url, { "Accept": "application/octet-stream" }, "follow");
      return new Response(fileRes.body, {
        headers: {
          "Content-Type": "text/yaml; charset=utf-8",
          "Cache-Control": "public, max-age=60",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    // 3. If requesting the installer (.exe) or root download
    let targetAsset = null;
    if (path === "/" || path === "/download" || path === "/latest" || path.endsWith(".exe")) {
      targetAsset = release.assets.find(a => a.name.endsWith(".exe"));
    } else {
      const requestedFilename = path.split("/").pop();
      targetAsset = release.assets.find(a => a.name === requestedFilename);
    }

    if (!targetAsset) {
      return new Response(`Asset not found for path '${path}'. Available assets: ${release.assets.map(a => a.name).join(", ")}`, { status: 404 });
    }

    // 4. Request the asset URL with redirect: "manual" so GitHub returns the 302 redirect with the presigned S3/Azure URL
    const assetRedirectRes = await fetchWithOptionalAuth(targetAsset.url, { "Accept": "application/octet-stream" }, "manual");

    const s3Location = assetRedirectRes.headers.get("Location");
    if (s3Location) {
      return Response.redirect(s3Location, 302);
    }

    return new Response("Unable to retrieve download location from GitHub", { status: 502 });
  }
};
