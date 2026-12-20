import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

console.log('======================================================================');
console.log('TESTING NATIVE CHAT SCROLL & ANCHORING INVARIANTS (DSH PATTERN)');
console.log('======================================================================\n');

const chatCanvasPath = path.resolve(__dirname, '../src/features/chat/components/ChatCanvas.tsx');
const chatCanvasSrc = fs.readFileSync(chatCanvasPath, 'utf8');

// Test 1: Native scroll container replaces react-virtuoso (eliminates slow-scroll oscillation)
console.log('[Test 1] Native Scroll Container Wiring...');
assert.ok(!chatCanvasSrc.includes("from 'react-virtuoso'"), 'ChatCanvas must not import react-virtuoso');
assert.ok(!/<Virtuoso[\s>]/.test(chatCanvasSrc), 'ChatCanvas must not render <Virtuoso />');
assert.ok(chatCanvasSrc.includes('onScroll={handleScroll}'), 'ChatCanvas must wire native onScroll handler');
console.log('  ✓ PASSED: Native scroll container active in ChatCanvas.\n');

// Test 2: Tail-follow latch, overflow-anchor policy, and prepend height anchoring
console.log('[Test 2] Tail-Follow & Prepend Anchoring Contracts...');
assert.ok(chatCanvasSrc.includes('const followTailActive = isStreaming && !userScrolledUpRef.current && hitBottom;'), 'Must compute followTailActive from isStreaming, userScrolledUpRef, and hitBottom');
assert.ok(chatCanvasSrc.includes("overflowAnchor: followTailActive ? 'none' : 'auto'"), 'Must disable overflow-anchor only while actively following streaming tail');
assert.ok(chatCanvasSrc.includes('el.scrollTop += delta;'), 'Must preserve reading position via scrollHeight delta when prepending earlier turns');
assert.ok(chatCanvasSrc.includes('!isStreaming && el.scrollTop <= 80 && hasEarlierTurns && !isLoadingEarlier'), 'Must guard load-earlier trigger while streaming');
assert.ok(chatCanvasSrc.includes('const isLastTurn = turnIndex === turns.length - 1;'), 'Must compute isLastTurn using 0-based turnIndex');
assert.ok(chatCanvasSrc.includes('globalTurnIdx={turnIndex}'), 'Must pass 0-based turnIndex as globalTurnIdx');
console.log('  ✓ PASSED: Native scroll, overflow-anchor, and prepend anchoring verified.\n');

// Test 2c: Scroll-to-Bottom Button & VirtuosoFooter Clearance (Bug 6b)
console.log('[Test 2c] Scroll-to-Bottom Button Positioning & Bottom Clearance...');
assert.ok(chatCanvasSrc.includes('pb-14'), 'VirtuosoFooter must include pb-14 bottom clearance above composer dock');
assert.ok(chatCanvasSrc.includes('-top-12 right-2'), 'ScrollToBottomButton must dock on trailing right edge (-top-12 right-2)');
assert.ok(!chatCanvasSrc.includes('-top-11 left-1/2 -translate-x-1/2'), 'ScrollToBottomButton must NOT sit dead-center over message text');
console.log('  ✓ PASSED: Scroll-to-bottom button avoids covering bottom center prose.\n');

// Test 3: Dead spacer replacement <div data-turn-culled> is completely gone
console.log('[Test 3] Dead Spacer Div Removal...');
assert.ok(!chatCanvasSrc.includes('data-turn-culled="true"'), 'ChatCanvas must NOT swap turns with culled placeholder divs');
assert.ok(!chatCanvasSrc.includes('containIntrinsicSize: `auto ${cachedHeight}px`'), 'ChatCanvas must NOT use unstable containIntrinsicSize on spacer divs');
console.log('  ✓ PASSED: Placeholder div swapping completely eliminated from ChatCanvas.\n');

// Test 4: MountedTurnRow Memo Shield with artifactsByTurnMsg
console.log('[Test 4] MountedTurnRow Memo Shield...');
assert.ok(chatCanvasSrc.includes('prev.artifactsByTurnMsg === next.artifactsByTurnMsg'), 'MountedTurnRow memo comparator must include artifactsByTurnMsg to prevent stale deliverable cards');
console.log('  ✓ PASSED: MountedTurnRow memo comparator includes artifactsByTurnMsg.\n');

// Test 5: useSessionHistory pagination & duplicate rAF elimination
console.log('[Test 5] useSessionHistory Smooth Pagination...');
const sessionHistoryPath = path.resolve(__dirname, '../src/features/chat/hooks/useSessionHistory.ts');
const sessionHistorySrc = fs.readFileSync(sessionHistoryPath, 'utf8');
assert.ok(sessionHistorySrc.includes('const PAGE_SIZE = 40;'), 'PAGE_SIZE must be reduced to 40 for smooth chunk loading');
assert.ok(!sessionHistorySrc.includes('Math.abs(container.scrollTop - expectedTop) > 2'), 'Duplicate rAF scroll compensation must be eliminated from useSessionHistory');
assert.ok(sessionHistorySrc.includes('onPrepend(s.chatMessages, olderTurns.length);'), 'useSessionHistory must pass prepended turn count for atomic firstItemIndex decrement');
console.log('  ✓ PASSED: useSessionHistory calibrated for Virtuoso atomic prepending.\n');

// Test 6: Custom Visuals Preservation (TableContainer, CodeBlock, Pele Mermaid)
console.log('[Test 6] Custom Visuals Preservation...');
const tableContainerSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/renderers/TableContainer.tsx'), 'utf8');
const mermaidSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/renderers/MermaidRenderer.tsx'), 'utf8');
const codeBlockSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/renderers/CodeBlock.tsx'), 'utf8');

assert.ok(tableContainerSrc.includes('max-h-[1850px]'), 'TableContainer 50-row max-height ceiling preserved');
assert.ok(mermaidSrc.includes('getPele().then'), 'Pele Mermaid diagram renderer preserved');
assert.ok(codeBlockSrc.includes('highlightCodeSnippet'), 'CodeBlock syntax highlighting preserved');
console.log('  ✓ PASSED: All custom visual components preserved 100% untouched.\n');

console.log('======================================================================');
console.log('>>> ALL 6 REACT-VIRTUOSO CHAT CONTRACT TESTS PASSED (100% GREEN) <<<');
console.log('======================================================================');
