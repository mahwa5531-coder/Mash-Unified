import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const originalFetch = globalThis.fetch;
const originalCaches = globalThis.caches;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalCaches === undefined) {
    delete globalThis.caches;
  } else {
    globalThis.caches = originalCaches;
  }
});

const SAMPLE_YML = "version: 0.1.0\npath: LedgerVouch-Setup-0.1.0.exe\n";

describe("download-proxy Cloudflare Worker (zero-rate-limit web CDN)", () => {
  it("serves latest.yml directly from releases/latest/download without api.github.com", async () => {
    const requested = [];
    globalThis.fetch = async (url) => {
      requested.push(String(url));
      return new Response(SAMPLE_YML, { status: 200 });
    };

    const res = await worker.fetch(
      new Request("https://download.ledgervouch.com/latest.yml"),
      { GITHUB_REPO: "mahwa5531-coder/ledgervouch-releases" }
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "text/yaml; charset=utf-8");
    assert.equal(res.headers.get("Cache-Control"), "public, max-age=60");
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(await res.text(), SAMPLE_YML);
    assert.equal(requested[0], "https://github.com/mahwa5531-coder/ledgervouch-releases/releases/latest/download/latest.yml");
  });

  for (const path of ["/", "/download", "/latest"]) {
    it(`redirects ${path} to the versioned installer listed in latest.yml`, async () => {
      globalThis.fetch = async () => new Response(SAMPLE_YML, { status: 200 });
      const res = await worker.fetch(
        new Request(`https://download.ledgervouch.com${path}`),
        { GITHUB_REPO: "mahwa5531-coder/ledgervouch-releases" }
      );
      assert.equal(res.status, 302);
      assert.equal(
        res.headers.get("Location"),
        "https://github.com/mahwa5531-coder/ledgervouch-releases/releases/latest/download/LedgerVouch-Setup-0.1.0.exe"
      );
    });
  }

  it("redirects named assets directly without fetching latest.yml", async () => {
    let called = false;
    globalThis.fetch = async () => { called = true; return new Response("", { status: 500 }); };
    const res = await worker.fetch(
      new Request("https://download.ledgervouch.com/LedgerVouch-Setup-0.1.0.exe.blockmap"),
      { GITHUB_REPO: "mahwa5531-coder/ledgervouch-releases" }
    );
    assert.equal(called, false);
    assert.equal(res.status, 302);
    assert.equal(
      res.headers.get("Location"),
      "https://github.com/mahwa5531-coder/ledgervouch-releases/releases/latest/download/LedgerVouch-Setup-0.1.0.exe.blockmap"
    );
  });

  it("returns 502 on upstream non-404 errors and 404 when latest.yml is missing", async () => {
    globalThis.fetch = async () => new Response("error", { status: 503 });
    const r502 = await worker.fetch(new Request("https://download.ledgervouch.com/latest.yml"), {});
    assert.equal(r502.status, 502);

    globalThis.fetch = async () => new Response("not found", { status: 404 });
    const r404 = await worker.fetch(new Request("https://download.ledgervouch.com/latest.yml"), {});
    assert.equal(r404.status, 404);
  });

  it("caches latest.yml in caches.default for 60s", async () => {
    const store = new Map();
    globalThis.caches = {
      default: {
        match: async (k) => store.get(k.url)?.clone(),
        put: async (k, v) => { store.set(k.url, v.clone()); },
      },
    };
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount++;
      return new Response(SAMPLE_YML, { status: 200 });
    };

    await worker.fetch(new Request("https://download.ledgervouch.com/latest.yml"), {});
    await worker.fetch(new Request("https://download.ledgervouch.com/download"), {});
    assert.equal(fetchCount, 1);
  });
});
