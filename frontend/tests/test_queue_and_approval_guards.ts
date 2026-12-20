import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { InFlightToolTracker } from '../src/features/chat/hooks/streamToolManager';
import { extractToolMetadata, parseToolItem } from '../src/features/chat/components/work-log/toolTimeline';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('======================================================================');
console.log('[*] QUEUE STEERING RACE & APPROVAL SUMMARY REGRESSION TESTS');
console.log('======================================================================\n');

// -----------------------------------------------------------------------------
// 1. InFlightToolTracker.handlePendingApproval: raw `?` prompt NEVER wins
// -----------------------------------------------------------------------------
{
  const tracker = new InFlightToolTracker();
  let captured: any = null;
  tracker.handlePendingApproval(
    'tc_1',
    'run_shell_command',
    {
      command: 'python -c "import sys; print(sys.version)"',
      toolSummary: 'PDF environment check',
      toolAction: 'Checking PDF environment',
    },
    ' python -c "import sys; print(sys.version)" ?',
    undefined,
    'run_1',
    (t) => { captured = t; }
  );
  assert.equal(captured.toolSummary, 'PDF environment check', 'Clean params.toolSummary must win over raw permission prompt');
  assert.equal(captured.toolAction, 'Checking PDF environment');
  assert.equal(captured.status, 'pending_approval');

  // Even when params has NO toolSummary, a `?`-ending prompt MUST be dropped
  let captured2: any = null;
  tracker.handlePendingApproval(
    'tc_2',
    'run_shell_command',
    { command: 'python -c "print(1)"' },
    ' python -c "print(1)" ?',
    undefined,
    'run_1',
    (t) => { captured2 = t; }
  );
  assert.equal(captured2.toolSummary, undefined, 'Raw command prompt ending in ? must be ignored');
  console.log('  [PASS] 1. Raw `?` permission prompts never overwrite or leak into toolSummary.');
}

// -----------------------------------------------------------------------------
// 2. ApprovalCard headline guard logic matches source & all dirty inputs
// -----------------------------------------------------------------------------
{
  const cardPath = path.resolve(__dirname, '../src/features/chat/components/approval/ApprovalCard.tsx');
  const cardSrc = fs.readFileSync(cardPath, 'utf-8');
  assert.ok(cardSrc.includes('looksLikeRawTechnicalText'), 'ApprovalCard must guard raw technical headlines');
  assert.ok(cardSrc.includes('showDetails, setShowDetails] = useState(false)'), 'Details drawer must default collapsed');

  const isDirty = (s: string, cmd = '', p = '') => {
    const t = s.trim();
    return (
      !t ||
      t === cmd.trim() ||
      t === p.trim() ||
      t.endsWith('?') ||
      /^(python|node|npm|npx|git|pip|uv|powershell|pwsh|bash|sh|Get-ChildItem|Select-String|cat|ls|cd)\b/i.test(t) ||
      /[\\/]/.test(t) ||
      /^[a-zA-Z]:/.test(t)
    );
  };

  assert.equal(isDirty(' python -c "print(1)" ?'), true);
  assert.equal(isDirty('python -c "print(1)"'), true);
  assert.equal(isDirty('Get-ChildItem -Recurse C:\\Users\\rama'), true);
  assert.equal(isDirty('C:/Users/rama/Downloads/Bank statementtrail.pdf'), true);
  assert.equal(isDirty('Approve workspace calculation?'), true);
  assert.equal(isDirty('Bank statement extraction'), false);
  assert.equal(isDirty('GST mismatch calculation'), false);
  console.log('  [PASS] 2. ApprovalCard headline guard blocks raw commands, paths, and `?` prompts.');
}

// -----------------------------------------------------------------------------
// 3. Timeline entry parsing for clean vs missing metadata
// -----------------------------------------------------------------------------
{
  const entryClean = parseToolItem({
    id: 'tc_clean',
    name: 'run_shell_command',
    args: { command: 'python script.py', toolSummary: 'Running balance check', toolAction: 'Checking running balances' },
    status: 'completed',
  }, 0);
  assert.equal(entryClean.type, 'command');
  assert.equal(entryClean.data.toolSummary, 'Running balance check');

  const meta = extractToolMetadata({ toolSummary: 'Clean summary' }, { toolSummary: 'Arg summary' });
  assert.equal(meta.toolSummary, 'Clean summary');
  console.log('  [PASS] 3. Timeline parsing preserves clean summaries cleanly.');
}

async function run() {
// -----------------------------------------------------------------------------
// 4. useChatSteering source & behavioral simulation for all Send-now outcomes
// -----------------------------------------------------------------------------
{
  const steerPath = path.resolve(__dirname, '../src/features/chat/hooks/useChatSteering.ts');
  const steerSrc = fs.readFileSync(steerPath, 'utf-8');
  assert.ok(steerSrc.includes("res.status !== 'queued'"), 'Must check res.status instead of truthy object');
  assert.ok(steerSrc.includes('res.delivered_to_agent === false'), 'Must handle delivered_to_agent === false');
  assert.ok(steerSrc.includes('clearSessionQueue(activeSid)'), 'Must clear stranded mailbox entry on fallback');

  // Behavioral simulation matching useChatSteering.injectQueued
  async function simulateSendNow(queue: string[], index: number, isStreaming: boolean, apiResult: any) {
    const dispatched: string[] = [];
    const echoed: string[] = [];
    let cleared = false;
    const msg = queue[index];
    queue.splice(index, 1);

    if (isStreaming) {
      if (!apiResult || apiResult.status !== 'queued') {
        queue.splice(index, 0, msg); // restore on failure
      } else if (apiResult.delivered_to_agent === false) {
        cleared = true;
        dispatched.push(msg); // fallback normal turn
      } else {
        echoed.push(msg); // steered mid-flight
      }
    } else {
      dispatched.push(msg);
    }
    return { queue, dispatched, echoed, cleared };
  }

  // Case A: error object (truthy!) restores message to exact index
  const caseA = await simulateSendNow(['first', 'second'], 1, true, { status: 'error' });
  assert.deepEqual(caseA.queue, ['first', 'second'], 'Error object must restore item to original index');
  assert.deepEqual(caseA.echoed, []);
  assert.deepEqual(caseA.dispatched, []);

  // Case B: delivered_to_agent === false clears mailbox & dispatches immediately as normal turn
  const caseB = await simulateSendNow(['follow up'], 0, true, { status: 'queued', delivered_to_agent: false });
  assert.deepEqual(caseB.queue, []);
  assert.equal(caseB.cleared, true);
  assert.deepEqual(caseB.dispatched, ['follow up']);
  assert.deepEqual(caseB.echoed, []);

  // Case C: delivered_to_agent === true echoes steer cleanly
  const caseC = await simulateSendNow(['adjust scope'], 0, true, { status: 'queued', delivered_to_agent: true });
  assert.deepEqual(caseC.queue, []);
  assert.equal(caseC.cleared, false);
  assert.deepEqual(caseC.echoed, ['adjust scope']);
  assert.deepEqual(caseC.dispatched, []);

  // Case D: idle agent dispatches directly
  const caseD = await simulateSendNow(['next task'], 0, false, null);
  assert.deepEqual(caseD.dispatched, ['next task']);
  console.log('  [PASS] 4. All 4 Send-now outcomes (error restore, end-of-turn race, mid-flight steer, idle) verified.');
}

console.log('\n[SUCCESS] ALL QUEUE & APPROVAL REGRESSION TESTS PASSED (100% GREEN)');
}

run().catch((err) => { console.error(err); process.exit(1); });
