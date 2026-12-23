# Context runtime validation

## Runtime sequence

1. The desktop sends a turn to the local connector. The connector runs the agent and stores session history locally.
2. Before a model call, context middleware estimates the messages and tool definitions. The default threshold is 75% of the configured context limit. The default retention window is three iterations.
3. When there is older history to compact, the configured summary strategy makes a separate model call. The runtime retains recent iterations and uses the summary only when it reduces the estimated context.
4. A final assistant answer is preserved. After a tool call, the middleware can check context again. Large tool results can be shortened by the tool-output middleware.
5. A local budget limit or a provider context-length error can invoke emergency compaction. A request that still cannot fit is reported as an error.
6. A disconnected stream can reattach to the active run using its request identity and event cursor. A terminal provider failure requires a new run using the saved history.
7. A provider stream that ends without a finish reason is treated as incomplete. The runtime retries according to its configured attempts or reports an error. A stopped run does not execute an incomplete tool call.
8. The model context and visible transcript have separate projections. Compaction may replace old model context, while the UI rebuilds the visible conversation from append records and omits internal compaction summaries.
9. If a run has a start record but no finish record, the transcript marks it running only while its stream remains active. After the runtime is gone, it is marked interrupted and offers manual Continue. Continue starts a new run from persisted session history; it does not replay the prior run ID.
10. A persisted tool call without a persisted result is shown as an unknown outcome. The model receives guidance to check current state before repeating it; the runtime cannot infer whether an external side effect completed.

The defaults live in [the connector manifest](../connector/app/resources/main_agent.yaml) and [the connector configuration](../connector/app/main.py). The configured context limit may differ from the provider's actual limit.

## Automated checks

From the repository root, with the Python dependencies and frontend dependencies installed, run the following commands.

```powershell
python scripts/run_required_pytest.py NexAU/tests/unit/test_context_compaction_matrix.py NexAU/tests/unit/test_context_compaction.py NexAU/tests/integration/test_stream_compaction_recovery.py NexAU/tests/integration/test_wrap_emergency_compaction_integration.py
npm run test:stream-recovery --prefix frontend
npm test --prefix frontend
npm run lint --prefix frontend -- --max-warnings=0
npm run build --prefix frontend
node tests/test_context_runtime_live.mjs
```

The unit matrix checks threshold boundaries, enabled and disabled compaction, local and reported token counts, tool calls, and failed-summary reporting. The HTTP integration checks use a local scripted model with memory and SQLite storage. They exercise tool output, reconnect, provider failure and continuation, interrupted provider streams, stopping, reopening completed SQLite history, and manual Continue after replacing the runtime. SQLite transcript tests cover unknown tool results after an interrupted write.

The browser test runs two concurrent sessions through the exported UI and real connector. It deliberately interrupts a stream during compaction, checks that the same active run resumes without another model request, then reloads each page and verifies that the original visible history returns while internal summary text stays hidden. It does not launch Electron or the desktop executable.

## Remaining release checks

These tests use a scripted model and a test account fixture. They verify replacement-runtime continuation at the agent runtime level, but do not establish real-provider behavior, an actual desktop process crash and reopen, or installed-update behavior. Test the signed installer and actual gateway with a disposable account and data before claiming those release paths are verified.
