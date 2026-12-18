export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    const GITHUB_REPO = env.GITHUB_REPO || "mahwa5531-coder/Mash-Unified";
    const GITHUB_TOKEN = env.GITHUB_TOKEN;

    if (!GITHUB_TOKEN) {
      return new Response("Server error: GITHUB_TOKEN secret not configured on Worker", { status: 500 });
    }

    const headers = {
      "User-Agent": "LedgerVouch-Desktop-Download-Proxy",
      "Authorization": `Bearer ${GITHUB_TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };

    // 1. Fetch latest release metadata with 60s Cloudflare edge cache to protect GITHUB_TOKEN rate limits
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
      let releaseRes = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, { headers });
      if (!releaseRes.ok && GITHUB_REPO !== "mahwa5531-coder/mash-website") {
        const fallbackRes = await fetch(`https://api.github.com/repos/mahwa5531-coder/mash-website/releases/latest`, { headers });
        if (fallbackRes.ok) {
          releaseRes = fallbackRes;
        }
      }
      if (!releaseRes.ok) {
        const errText = await releaseRes.text();
        return new Response(`Release not found in release repos: ${releaseRes.status} ${errText}`, { status: 404 });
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
      
      const fileRes = await fetch(asset.url, {
        headers: { ...headers, "Accept": "application/octet-stream" },
        redirect: "follow",
      });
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
    const assetRedirectRes = await fetch(targetAsset.url, {
      headers: { ...headers, "Accept": "application/octet-stream" },
      redirect: "manual",
    });

    const s3Location = assetRedirectRes.headers.get("Location");
    if (s3Location) {
      return Response.redirect(s3Location, 302);
    }

    return new Response("Unable to retrieve download location from GitHub", { status: 502 });
  }
};
