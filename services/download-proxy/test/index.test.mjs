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

function makeReleasePayload(assets = []) {
  return {
    tag_name: "v0.1.0",
    assets,
  };
}

const SAMPLE_ASSETS = [
  {
    name: "LedgerVouch-Setup-0.1.0.exe",
    url: "https://api.github.com/repos/mahwa5531-coder/Mash-Unified/releases/assets/101",
  },
  {
    name: "LedgerVouch-Setup-0.1.0.exe.blockmap",
    url: "https://api.github.com/repos/mahwa5531-coder/Mash-Unified/releases/assets/102",
  },
  {
    name: "latest.yml",
    url: "https://api.github.com/repos/mahwa5531-coder/Mash-Unified/releases/assets/103",
  },
];

describe("download-proxy Cloudflare Worker", () => {
  it("returns 500 when GITHUB_TOKEN is missing", async () => {
    const res = await worker.fetch(new Request("https://download.ledgervouch.com/"), {});
    assert.equal(res.status, 500);
    assert.match(await res.text(), /GITHUB_TOKEN/);
  });

  it("falls back to mash-website when primary GITHUB_REPO returns 404", async () => {
    const requestedUrls = [];
    globalThis.fetch = async (url) => {
      requestedUrls.push(String(url));
      if (String(url).includes("Mash-Unified/releases/latest")) {
        return new Response("Not Found", { status: 404 });
      }
      if (String(url).includes("mash-website/releases/latest")) {
        return Response.json(makeReleasePayload(SAMPLE_ASSETS));
      }
      if (String(url).endsWith("/assets/101")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://objects.githubusercontent.com/presigned-exe" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const res = await worker.fetch(
      new Request("https://download.ledgervouch.com/download"),
      { GITHUB_REPO: "mahwa5531-coder/Mash-Unified", GITHUB_TOKEN: "test-token" }
    );

    assert.equal(res.status, 302);
    assert.equal(res.headers.get("Location"), "https://objects.githubusercontent.com/presigned-exe");
    assert.equal(requestedUrls.length, 3);
  });

  it("returns 404 when both primary and fallback repos fail", async () => {
    globalThis.fetch = async () => new Response("Not Found", { status: 404 });

    const res = await worker.fetch(
      new Request("https://download.ledgervouch.com/"),
      { GITHUB_REPO: "mahwa5531-coder/Mash-Unified", GITHUB_TOKEN: "test-token" }
    );

    assert.equal(res.status, 404);
    assert.match(await res.text(), /Release not found/);
  });

  it("serves latest.yml with YAML content-type, cache, and CORS headers", async () => {
    const yamlBody = "version: 0.1.0\npath: LedgerVouch-Setup-0.1.0.exe\n";
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith("/releases/latest")) {
        return Response.json(makeReleasePayload(SAMPLE_ASSETS));
      }
      if (String(url).endsWith("/assets/103")) {
        assert.equal(init.headers.Accept, "application/octet-stream");
        assert.equal(init.redirect, "follow");
        return new Response(yamlBody, { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const res = await worker.fetch(
      new Request("https://download.ledgervouch.com/latest.yml"),
      { GITHUB_REPO: "mahwa5531-coder/Mash-Unified", GITHUB_TOKEN: "test-token" }
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "text/yaml; charset=utf-8");
    assert.equal(res.headers.get("Cache-Control"), "public, max-age=60");
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(await res.text(), yamlBody);
  });

  it("returns 404 when latest.yml is missing from release assets", async () => {
    globalThis.fetch = async () =>
      Response.json(makeReleasePayload([SAMPLE_ASSETS[0]]));

    const res = await worker.fetch(
      new Request("https://download.ledgervouch.com/latest.yml"),
      { GITHUB_REPO: "mahwa5531-coder/Mash-Unified", GITHUB_TOKEN: "test-token" }
    );

    assert.equal(res.status, 404);
    assert.match(await res.text(), /latest\.yml not found/);
  });

  for (const path of ["/", "/download", "/latest", "/LedgerVouch-Setup-0.1.0.exe"]) {
    it(`redirects ${path} to the presigned .exe URL`, async () => {
      globalThis.fetch = async (url, init) => {
        if (String(url).endsWith("/releases/latest")) {
          return Response.json(makeReleasePayload(SAMPLE_ASSETS));
        }
        if (String(url).endsWith("/assets/101")) {
          assert.equal(init.redirect, "manual");
          assert.equal(init.headers.Accept, "application/octet-stream");
          return new Response(null, {
            status: 302,
            headers: { Location: "https://objects.githubusercontent.com/exe-url" },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      };

      const res = await worker.fetch(
        new Request(`https://download.ledgervouch.com${path}`),
        { GITHUB_REPO: "mahwa5531-coder/Mash-Unified", GITHUB_TOKEN: "test-token" }
      );

      assert.equal(res.status, 302);
      assert.equal(res.headers.get("Location"), "https://objects.githubusercontent.com/exe-url");
    });
  }

  it("redirects exact non-exe asset filenames such as .blockmap", async () => {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/releases/latest")) {
        return Response.json(makeReleasePayload(SAMPLE_ASSETS));
      }
      if (String(url).endsWith("/assets/102")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://objects.githubusercontent.com/blockmap-url" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const res = await worker.fetch(
      new Request("https://download.ledgervouch.com/LedgerVouch-Setup-0.1.0.exe.blockmap"),
      { GITHUB_REPO: "mahwa5531-coder/Mash-Unified", GITHUB_TOKEN: "test-token" }
    );

    assert.equal(res.status, 302);
    assert.equal(res.headers.get("Location"), "https://objects.githubusercontent.com/blockmap-url");
  });

  it("returns 404 with available assets when requested file does not exist", async () => {
    globalThis.fetch = async () => Response.json(makeReleasePayload(SAMPLE_ASSETS));

    const res = await worker.fetch(
      new Request("https://download.ledgervouch.com/missing.zip"),
      { GITHUB_REPO: "mahwa5531-coder/Mash-Unified", GITHUB_TOKEN: "test-token" }
    );

    assert.equal(res.status, 404);
    const body = await res.text();
    assert.match(body, /Asset not found/);
    assert.match(body, /LedgerVouch-Setup-0\.1\.0\.exe/);
  });

  it("returns 502 when GitHub asset response lacks a Location header", async () => {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/releases/latest")) {
        return Response.json(makeReleasePayload(SAMPLE_ASSETS));
      }
      return new Response("Forbidden", { status: 403 });
    };

    const res = await worker.fetch(
      new Request("https://download.ledgervouch.com/download"),
      { GITHUB_REPO: "mahwa5531-coder/Mash-Unified", GITHUB_TOKEN: "test-token" }
    );

    assert.equal(res.status, 502);
    assert.match(await res.text(), /Unable to retrieve download location/);
  });

  it("caches GitHub releases/latest metadata in caches.default for 60s", async () => {
    const store = new Map();
    let releaseApiCalls = 0;

    globalThis.caches = {
      default: {
        async match(req) {
          const hit = store.get(req.url);
          return hit ? hit.clone() : undefined;
        },
        async put(req, res) {
          store.set(req.url, res.clone());
        },
      },
    };

    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/releases/latest")) {
        releaseApiCalls += 1;
        return Response.json(makeReleasePayload(SAMPLE_ASSETS));
      }
      if (String(url).endsWith("/assets/101")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://objects.githubusercontent.com/cached-exe" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const first = await worker.fetch(
      new Request("https://download.ledgervouch.com/download"),
      { GITHUB_REPO: "mahwa5531-coder/Mash-Unified", GITHUB_TOKEN: "test-token" }
    );
    const second = await worker.fetch(
      new Request("https://download.ledgervouch.com/download"),
      { GITHUB_REPO: "mahwa5531-coder/Mash-Unified", GITHUB_TOKEN: "test-token" }
    );

    assert.equal(first.status, 302);
    assert.equal(second.status, 302);
    assert.equal(releaseApiCalls, 1);
  });
});
