# Required runtime checks

The [shared workflow](workflows/runtime-checks.yml) runs for pull requests and pushes to `main` and `master`. The [release workflow](workflows/release.yml) calls the full [CI workflow](workflows/ci.yml) and waits for it before building the Windows installer.

| Job | Coverage |
| --- | --- |
| Context and stream runtime | Python syntax and undefined names, the required-test runner, context budgets, compaction, agent execution, provider streaming, persisted history, and Connector stream contracts. Required pytest cases must run and pass. Skips and expected failures fail the job. |
| Frontend build and runtime checks | ESLint with zero warnings, frontend suites, stream recovery, download proxy tests, TypeScript and production build, Electron JavaScript syntax, and Playwright workflows. Playwright skips and expected failures fail the job. |
| Windows desktop context runtime | Builds the exported frontend and exercises browser and Electron sessions against an isolated Connector and scripted model. Checks concurrent compaction and reconnection to the same run. |

The existing Python backend job also runs the broader harness and Connector tests. The `CI required gate` succeeds only when the shared runtime checks and backend job succeed. Whether merges require that check depends on the repository settings. These workflow files do not change those settings.

## Run locally

Install the Python dependencies with `python -m pip install -r requirements.txt` and `python -m pip install ruff pytest pytest-asyncio pytest-timeout respx httpx anyio`. Install Node dependencies with `npm ci` and `npm --prefix frontend ci`.

From the repository root in PowerShell, set `PYTHONPATH` to `connector;NexAU` and `MASH_ENV` to `test`. The exact Python test lists are in the shared workflow. To check the frontend and desktop paths, run

```powershell
npm --prefix frontend run lint -- --max-warnings=0
npm --prefix frontend test
npm --prefix frontend run test:stream-recovery
node --test services/download-proxy/test/index.test.mjs
npm --prefix frontend run build
npx --prefix frontend playwright install chromium
npm --prefix frontend run test:e2e
node tests/test_context_runtime_live.mjs
node tests/test_context_runtime_live.mjs --desktop
```

The desktop runtime test requires Windows. It uses an isolated profile and a scripted model. It does not verify a real provider, an installed update, or a signed installer.
