import assert from 'node:assert/strict';
import { groupTimelineEntries, partitionStreamingTimeline } from '../src/features/chat/components/work-log/toolTimeline';
import type { TimelineEntry } from '../src/features/chat/components/work-log/types';

const thought = (id: string): TimelineEntry => ({ id, type: 'thought', data: { text: `thinking ${id}` } });
const cmd = (id: string): TimelineEntry => ({ id, type: 'command', data: { cmd: `echo ${id}`, tool: { id, name: 'run_shell_command', status: 'completed' } } });
const edit = (id: string): TimelineEntry => ({ id, type: 'edit', data: { filename: `${id}.py`, added: 3, deleted: 1, tool: { id, name: 'replace_file_content', status: 'completed' } } });
const read = (id: string): TimelineEntry => ({ id, type: 'file_read', data: { filename: `${id}.pdf`, tool: { id, name: 'view_file', status: 'completed' } } });
const search = (id: string): TimelineEntry => ({ id, type: 'code_search', data: { query: id, tool: { id, name: 'search_file_content', status: 'completed' } } });
const approval = (id: string): TimelineEntry => ({ id, type: 'approval', data: { toolCallId: id, command: `rm ${id}`, status: 'pending', tool: { id, name: 'run_shell_command', status: 'pending_approval' } } });

// 1. Commands bridged over thoughts; leading & trailing thoughts preserved
{
  const out = groupTimelineEntries([thought('t1'), cmd('c1'), thought('t2'), cmd('c2'), thought('t3'), cmd('c3'), thought('t4')]);
  assert.equal(out.length, 3);
  assert.equal(out[0].type, 'thought');
  assert.equal(out[1].type, 'command_group');
  assert.equal(out[1].data.count, 3);
  assert.equal(out[2].type, 'thought');
  assert.equal(out[2].id, 't4');
  console.log('  [PASS] 1. Thought -> Cmd -> Thought -> Cmd -> Thought groups commands and preserves trailing thought.');
}

// 2. Edits bridged over thoughts sum added/deleted cleanly
{
  const out = groupTimelineEntries([thought('t1'), edit('e1'), thought('t2'), edit('e2')]);
  assert.equal(out.length, 2);
  assert.equal(out[1].type, 'edit_group');
  assert.equal(out[1].data.count, 2);
  assert.equal(out[1].data.added, 6);
  assert.equal(out[1].data.deleted, 2);
  console.log('  [PASS] 2. Edits bridged over thoughts group cleanly with accurate line totals.');
}

// 3. Exploration reads/searches bridged over thoughts
{
  const out = groupTimelineEntries([read('r1'), thought('t1'), search('s1'), thought('t2'), read('r2')]);
  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'exploration_group');
  assert.equal(out[0].data.count, 3);
  console.log('  [PASS] 3. Mixed reads/searches bridged over thoughts group cleanly.');
}

// 4. Approval card is NEVER swallowed or crossed
{
  const out = groupTimelineEntries([cmd('c1'), thought('t1'), approval('a1'), thought('t2'), cmd('c2')]);
  assert.equal(out.some((e) => e.type === 'command_group'), false);
  assert.equal(out.some((e) => e.type === 'approval'), true);
  console.log('  [PASS] 4. Approval card strictly breaks grouping.');
}

// 5. Different tool categories never mix
{
  const out = groupTimelineEntries([cmd('c1'), thought('t1'), edit('e1')]);
  assert.equal(out.length, 3);
  assert.equal(out[0].type, 'command');
  assert.equal(out[1].type, 'thought');
  assert.equal(out[2].type, 'edit');
  console.log('  [PASS] 5. Different tool categories stay strictly separate and sequential.');
}

// 6. Streaming partition: single entry never folds
{
  const p = partitionStreamingTimeline([cmd('c1')], 1);
  assert.equal(p.foldableEarlier.length, 0);
  assert.equal(p.pendingApprovals.length, 0);
  assert.equal(p.activeTail.length, 1);
  assert.equal(p.foldLabel, '');
  console.log('  [PASS] 6. Single streaming entry does not render an empty fold header.');
}

// 7. Streaming partition: mixed 4-step turn folds immediately with accurate label
{
  const p = partitionStreamingTimeline([thought('t1'), cmd('c1'), read('r1'), edit('e1')], 1);
  assert.equal(p.foldableEarlier.length, 3);
  assert.equal(p.activeTail.length, 1);
  assert.equal(p.activeTail[0].id, 'e1');
  assert.equal(p.foldLabel, 'Working · 1 command, 1 file');
  console.log('  [PASS] 7. Mixed 4-step streaming turn folds immediately behind concise summary.');
}

// 8. Streaming partition: sums real counts across grouped entries
{
  const grouped = groupTimelineEntries([
    cmd('c1'), thought('t1'), cmd('c2'), thought('t2'), cmd('c3'), thought('t3'), cmd('c4'),
    read('r1'), thought('t4'), read('r2'),
    edit('e1'),
    thought('t5'),
  ]);
  const p = partitionStreamingTimeline(grouped, 1);
  assert.equal(p.foldLabel, 'Working · 4 commands, 2 files, 1 edit');
  assert.equal(p.activeTail[0].id, 't5');
  console.log('  [PASS] 8. Streaming fold sums real counts inside grouped entries.');
}

// 9. Streaming partition: pending approval in earlier region stays pinned outside fold
{
  const p = partitionStreamingTimeline([cmd('c1'), approval('a1'), thought('t1')], 1);
  assert.equal(p.foldableEarlier.length, 1);
  assert.equal(p.foldableEarlier[0].id, 'c1');
  assert.equal(p.pendingApprovals.length, 1);
  assert.equal(p.pendingApprovals[0].id, 'a1');
  assert.equal(p.activeTail[0].id, 't1');
  console.log('  [PASS] 9. Pending approval card is always pinned outside the streaming fold.');
}

// 10. Streaming partition: thought-only earlier entries fall back cleanly (singular/plural)
{
  const p1 = partitionStreamingTimeline([thought('t1'), cmd('c1')], 1);
  assert.equal(p1.foldLabel, 'Working · 1 earlier step');
  const p2 = partitionStreamingTimeline([thought('t1'), thought('t2'), cmd('c1')], 1);
  assert.equal(p2.foldLabel, 'Working · 2 earlier steps');
  console.log('  [PASS] 10. Thought-only streaming fold uses clean singular/plural fallback.');
}

console.log('\n[SUCCESS] ALL 10 SEQUENTIAL THOUGHT-BRIDGING & STREAMING FOLD TESTS PASSED');
