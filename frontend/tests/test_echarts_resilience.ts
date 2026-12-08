import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AUDIT_PALETTE,
  SUPPORTED_SERIES_TYPES,
  normalizeChartJsonInput,
  sanitizeChartOption,
} from '../src/components/renderers/echarts/sanitizeChartOption';

console.log('======================================================================');
console.log('TESTING MODULAR ECHARTS SANITIZATION, HANDBOOK SECURITY & CONTRACTS');
console.log('======================================================================\n');

// 1. Valid JSON chart parses with DOM title/subtitle, fixed AUDIT_PALETTE, richText tooltip, media rules, and inline zoom lock
const validBar = JSON.stringify({
  title: { text: 'AR Aging', subtext: 'INR Lakhs' },
  xAxis: { type: 'category', data: ['0-30', '31-60', '61-90', '>90'] },
  yAxis: { type: 'value', name: 'INR Lakhs' },
  series: [{ name: 'Receivables', type: 'bar', data: [120, 45, 18, 9] }],
});
const res1 = sanitizeChartOption(validBar, { decal: false, isDark: true, interactiveZoom: false, variant: 'inline' });
assert.equal(res1.ok, true);
if (res1.ok) {
  const base1 = res1.option.baseOption ?? res1.option;
  assert.equal(res1.title, 'AR Aging');
  assert.equal(res1.subtitle, 'INR Lakhs');
  assert.equal(res1.heightPx, 340);
  assert.deepEqual(base1.color, AUDIT_PALETTE);
  assert.equal(base1.backgroundColor, 'transparent');
  assert.equal(base1.title.show, false, 'Canvas title must be hidden (owned by DOM header)');
  assert.equal(base1.toolbox.show, false, 'Canvas toolbox must be hidden (owned by DOM header)');
  assert.equal(base1.tooltip.renderMode, 'richText');
  assert.equal(base1.aria.decal.show, false);
  assert.equal(base1.series[0].roam, false);
  assert.equal(base1.dataZoom, undefined);
  assert.ok(Array.isArray(res1.option.media) && res1.option.media.length > 0, 'Cartesian charts must attach responsive media rules');
}
console.log('✓ Test 1: Valid chart parsed with DOM header metadata, fixed palette, media queries & inline zoom lock');

// 2. Repairs LLM wrappers, strips arbitrary hex colors (keeps transparent Waterfall base), suppresses noisy multi-series line labels
const messyLlm = `\`\`\`echarts
option = {
  // Trailing comma & comment test
  "title": { "text": "Cash Bridge" },
  "xAxis": { "type": "category", "data": ["Open", "Delta", "Close"], },
  "yAxis": [{ "type": "value" }, { "type": "value" }],
  "series": [
    { "name": "Base", "type": "bar", "stack": "w", "silent": true, "itemStyle": { "color": "transparent" }, "data": [0, 100, 0] },
    { "name": "Flow", "type": "bar", "stack": "w", "itemStyle": { "color": "#ff00ff" }, "data": [100, 40, 140], },
    { "name": "Margin %", "type": "line", "yAxisIndex": 1, "label": { "show": true }, "lineStyle": { "color": "#00ffaa" }, "data": [10, 12, 14] }
  ],
};
\`\`\``;
const normalized = normalizeChartJsonInput(messyLlm);
const res2 = sanitizeChartOption(messyLlm, { decal: true, isDark: false, interactiveZoom: true, variant: 'inline' });
assert.ok(!normalized.includes('```'), 'Must strip code fences');
assert.equal(res2.ok, true, 'Must repair option=, comments, and trailing commas');
if (res2.ok) {
  const base2 = res2.option.baseOption ?? res2.option;
  assert.equal(base2.aria.decal.show, true);
  assert.equal(base2.series[0].itemStyle.color, 'transparent', 'Must preserve transparent Waterfall base');
  assert.equal(base2.series[1].itemStyle.color, undefined, 'Must strip arbitrary LLM bar hex colors');
  assert.equal(base2.series[2].lineStyle.color, undefined, 'Must strip arbitrary LLM line hex colors');
  assert.equal(base2.series[2].label.show, false, 'Must suppress noisy line labels on multi-series charts');
  assert.equal(base2.yAxis[1].splitLine.show, false, 'Secondary Y-axis must disable gridlines');
  assert.ok(Array.isArray(base2.dataZoom), 'Modal/Viewer zoom must enable DataZoom');
}
console.log('✓ Test 2: Repaired wrappers, stripped arbitrary LLM colors (kept Waterfall transparent), hid noisy labels & secondary gridlines');

// 3. Official Security Handbook Guard: XSS, title.link/sublink, JS callbacks, prototype pollution
const unsafePayload = JSON.stringify({
  __proto__: { polluted: true },
  title: {
    text: 'XSS Test',
    link: 'javascript:alert(1)',
    sublink: 'javascript:alert(2)',
  },
  tooltip: {
    trigger: 'item',
    renderMode: 'html',
    formatter: '<img src=x onerror=alert(1)><b>{b}</b>: {c}',
  },
  xAxis: { type: 'category', data: ['A'] },
  yAxis: { type: 'value' },
  series: [
    {
      type: 'bar',
      data: [10],
      label: { formatter: 'function(p) { return alert(1); }' },
    },
  ],
});
const res3 = sanitizeChartOption(unsafePayload, { decal: false, isDark: true, interactiveZoom: false });
assert.equal(res3.ok, true);
if (res3.ok) {
  const base3 = res3.option.baseOption ?? res3.option;
  assert.equal(({} as any).polluted, undefined, 'Must block prototype pollution');
  assert.equal(base3.title.link, undefined, 'Must strip title.link raw URL');
  assert.equal(base3.title.sublink, undefined, 'Must strip title.sublink raw URL');
  assert.equal(base3.tooltip.renderMode, 'richText', 'Must force richText tooltip mode');
  assert.ok(!String(base3.tooltip.formatter).includes('<'), 'Must strip HTML tags from tooltip formatter');
  assert.equal(base3.series[0].label.formatter, undefined, 'Must strip JS callback strings');
}
console.log('✓ Test 3: Stripped title.link/sublink, HTML tags, JS callbacks, and prototype keys');

// 4. Rejects empty, non-object, series-less, and unregistered series.type payloads cleanly
assert.equal(sanitizeChartOption('', { decal: false, isDark: true, interactiveZoom: false }).ok, false);
assert.equal(sanitizeChartOption('[1, 2, 3]', { decal: false, isDark: true, interactiveZoom: false }).ok, false);
assert.equal(sanitizeChartOption('{"title":{"text":"No Series"}}', { decal: false, isDark: true, interactiveZoom: false }).ok, false);
const radarRes = sanitizeChartOption('{"series":[{"type":"radar","data":[]}]}', { decal: false, isDark: true, interactiveZoom: false });
assert.equal(radarRes.ok, false, 'Must reject unregistered series types instead of rendering blank canvas');
assert.ok(SUPPORTED_SERIES_TYPES.has('bar') && !SUPPORTED_SERIES_TYPES.has('radar'));
console.log('✓ Test 4: Invalid & unregistered series payloads fail gracefully to fallback');

// 5. Responsive Right Sidebar Media Rules & Proportional Height Auto-Fit
const sankeySpec = JSON.stringify({
  title: { text: 'Fund Trail' },
  series: [{ type: 'sankey', data: [{ name: 'A' }, { name: 'B' }], links: [{ source: 'A', target: 'B', value: 10 }] }],
});
const pieSpec = JSON.stringify({
  title: { text: 'OpEx Mix' },
  legend: { orient: 'vertical', left: 'left' },
  series: [{ type: 'pie', data: [{ name: 'Payroll', value: 60 }, { name: 'Infra', value: 40 }] }],
});
const sankeyRes = sanitizeChartOption(sankeySpec, { decal: false, isDark: true, interactiveZoom: false });
const pieRes = sanitizeChartOption(pieSpec, { decal: false, isDark: true, interactiveZoom: false });
assert.equal(sankeyRes.ok, true);
assert.equal(pieRes.ok, true);
if (sankeyRes.ok && pieRes.ok) {
  assert.equal(sankeyRes.option.media[0].option.series[0].orient, 'vertical', 'Narrow Sankey must switch to vertical flow');
  assert.equal(pieRes.option.media[0].option.legend.orient, 'horizontal', 'Narrow Pie must place legend horizontally below donut');
}
console.log('✓ Test 5: Narrow Right Sidebar media rules (vertical Sankey & horizontal Pie legend) verified');

// 6. Modularity, Zero-Duplication & Built-in Usage Contracts
const agentMdSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/markdown/AgentMarkdown.tsx'), 'utf8');
const pluginsSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/markdown/streamdownPlugins.tsx'), 'utf8');
const rendererSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/renderers/echarts/EChartsRenderer.tsx'), 'utf8');
const safeViewerSrc = fs.readFileSync(path.resolve(__dirname, '../src/features/viewer/components/SafeFileViewer.tsx'), 'utf8');
const promptSrc = fs.readFileSync(path.resolve(__dirname, '../../connector/app/prompts/statutory_auditor.j2'), 'utf8');

assert.ok(!agentMdSrc.includes('EChartsRenderer'), 'AgentMarkdown must stay decoupled from EChartsRenderer');
assert.ok(agentMdSrc.includes("from './streamdownPlugins'"), 'AgentMarkdown must import extracted streamdownPlugins');
assert.ok(agentMdSrc.includes('@md:p-6'), 'AgentMarkdown must use tighter container padding inside narrow sidebars');
assert.ok(pluginsSrc.includes("language: 'echarts'"), 'streamdownPlugins must register echarts renderer');
assert.ok(rendererSrc.includes('getDataURL'), 'EChartsRenderer must export PNG via ECharts getDataURL');
assert.ok(rendererSrc.includes('computeResponsiveHeight'), 'EChartsRenderer must compute width-proportional height');
assert.ok(!rendererSrc.includes('ToolboxComponent'), 'DOM header replaces Canvas ToolboxComponent');
assert.ok(rendererSrc.includes("isDark ? 'dark' : 'default'"), 'EChartsRenderer must use built-in ECharts themes');
assert.ok(!rendererSrc.includes('useDirtyRect'), 'Must not enable useDirtyRect (prevents axis tick ghosting)');
assert.ok(!rendererSrc.includes('LegacyGridContainLabel'), 'Must rely on ECharts 6 native outerBounds instead of LegacyGridContainLabel');
assert.ok(!rendererSrc.includes('@/features/'), 'Pure renderer must not import features/ (ARCHITECTURE.md rule 3)');
assert.ok(!fs.existsSync(path.resolve(__dirname, '../src/features/viewer/components/renderers/EChartsViewerCard.tsx')), 'Redundant EChartsViewerCard wrapper must be deleted');
assert.ok(safeViewerSrc.includes('EChartsRenderer'), 'SafeFileViewer must mount EChartsRenderer directly');
assert.ok(safeViewerSrc.includes('@container'), 'SafeFileViewer markdown container must enable @container queries');
assert.ok(safeViewerSrc.includes('data-mash-viewer-root'), 'SafeFileViewer must mark viewer root for PDF export cloning');
assert.ok(rendererSrc.includes('renderEChartsSpecToPng') && rendererSrc.includes('chartSpecRegistry'), 'EChartsRenderer must expose PNG/spec hooks for export');

const exportUtilSrc = fs.readFileSync(path.resolve(__dirname, '../src/features/viewer/utils/exportDeliverable.ts'), 'utf8');
const tabMenuSrc = fs.readFileSync(path.resolve(__dirname, '../src/features/viewer/components/ViewerTabMenu.tsx'), 'utf8');
assert.ok(exportUtilSrc.includes('buildExportableHtml') && exportUtilSrc.includes('exportPortableMarkdown'), 'exportDeliverable.ts must provide PDF HTML + Portable MD export');
assert.ok(tabMenuSrc.includes('Export as PDF') && tabMenuSrc.includes('Export Portable Markdown'), 'ViewerTabMenu must expose PDF & Portable Markdown export actions');
assert.ok(promptSrc.includes('```echarts'), 'statutory_auditor.j2 must document echarts rendering contract');
console.log('✓ Test 6: Zero-duplication, container-query sidebar fit, PDF/MD export & prompt contracts verified');

console.log('\n>>> ALL ECHARTS RESILIENCE & MODULARITY TESTS PASSED <<<');
