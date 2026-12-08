import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SUPPORTED_SERIES_TYPES,
  normalizeChartJsonInput,
  sanitizeChartOption,
} from '../src/components/renderers/echarts/sanitizeChartOption';

console.log('======================================================================');
console.log('TESTING MODULAR ECHARTS SANITIZATION, HANDBOOK SECURITY & CONTRACTS');
console.log('======================================================================\n');

// 1. Valid JSON chart parses and wires built-in toolbox.saveAsImage, richText tooltip, and inline zoom lock
const validBar = JSON.stringify({
  title: { text: 'AR Aging ($ Lakhs)' },
  xAxis: { type: 'category', data: ['0-30', '31-60', '61-90', '>90'] },
  yAxis: { type: 'value' },
  series: [{ name: 'Receivables', type: 'bar', data: [120, 45, 18, 9] }],
});
const res1 = sanitizeChartOption(validBar, { decal: false, isDark: true, interactiveZoom: false, variant: 'inline' });
assert.equal(res1.ok, true);
if (res1.ok) {
  assert.equal(res1.title, 'AR Aging ($ Lakhs)');
  assert.equal(res1.heightPx, 310);
  assert.equal(res1.option.backgroundColor, 'transparent');
  assert.equal(res1.option.tooltip.renderMode, 'richText');
  assert.equal(res1.option.aria.decal.show, false);
  assert.equal(res1.option.toolbox.feature.saveAsImage.type, 'png');
  assert.equal(res1.option.series[0].roam, false);
  assert.equal(res1.option.dataZoom, undefined);
}
console.log('✓ Test 1: Valid chart parsed with built-in saveAsImage, richText tooltip, and inline zoom lock');

// 2. Repairs LLM wrappers (```echarts, option =, // comments, trailing commas)
const messyLlm = `\`\`\`echarts
option = {
  // Trailing comma & comment test
  "title": { "text": "Cash Bridge" },
  "xAxis": { "type": "category", "data": ["Open", "Close"], },
  "yAxis": { "type": "value" },
  "series": [{ "type": "bar", "data": [100, 140], }],
};
\`\`\``;
const normalized = normalizeChartJsonInput(messyLlm);
const res2 = sanitizeChartOption(messyLlm, { decal: true, isDark: false, interactiveZoom: true, variant: 'inline' });
assert.ok(!normalized.includes('```'), 'Must strip code fences');
assert.equal(res2.ok, true, 'Must repair option=, comments, and trailing commas');
if (res2.ok) {
  assert.equal(res2.option.aria.decal.show, true);
  assert.equal(res2.option.toolbox.feature.saveAsImage.backgroundColor, '#ffffff');
  assert.ok(Array.isArray(res2.option.dataZoom), 'Modal/Viewer zoom must enable DataZoom');
}
console.log('✓ Test 2: Repaired fences, option=, comments, trailing commas & enabled Decal/DataZoom');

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
  assert.equal(({} as any).polluted, undefined, 'Must block prototype pollution');
  assert.equal(res3.option.title.link, undefined, 'Must strip title.link raw URL');
  assert.equal(res3.option.title.sublink, undefined, 'Must strip title.sublink raw URL');
  assert.equal(res3.option.tooltip.renderMode, 'richText', 'Must force richText tooltip mode');
  assert.ok(!String(res3.option.tooltip.formatter).includes('<'), 'Must strip HTML tags from tooltip formatter');
  assert.equal(res3.option.series[0].label.formatter, undefined, 'Must strip JS callback strings');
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

// 5. Modularity, Zero-Duplication & Built-in Usage Contracts
const agentMdSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/markdown/AgentMarkdown.tsx'), 'utf8');
const pluginsSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/markdown/streamdownPlugins.tsx'), 'utf8');
const rendererSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/renderers/echarts/EChartsRenderer.tsx'), 'utf8');
const safeViewerSrc = fs.readFileSync(path.resolve(__dirname, '../src/features/viewer/components/SafeFileViewer.tsx'), 'utf8');
const promptSrc = fs.readFileSync(path.resolve(__dirname, '../../connector/app/prompts/statutory_auditor.j2'), 'utf8');

assert.ok(!agentMdSrc.includes('EChartsRenderer'), 'AgentMarkdown must stay decoupled from EChartsRenderer');
assert.ok(agentMdSrc.includes("from './streamdownPlugins'"), 'AgentMarkdown must import extracted streamdownPlugins');
assert.ok(pluginsSrc.includes("language: 'echarts'"), 'streamdownPlugins must register echarts renderer');
assert.ok(rendererSrc.includes('ToolboxComponent'), 'EChartsRenderer must use built-in ToolboxComponent');
assert.ok(rendererSrc.includes("isDark ? 'dark' : 'default'"), 'EChartsRenderer must use built-in ECharts themes');
assert.ok(rendererSrc.includes('useDirtyRect: true'), 'EChartsRenderer must enable built-in useDirtyRect optimization');
assert.ok(!rendererSrc.includes('LegacyGridContainLabel'), 'Must rely on ECharts 6 native outerBounds instead of LegacyGridContainLabel');
assert.ok(!rendererSrc.includes('@/features/'), 'Pure renderer must not import features/ (ARCHITECTURE.md rule 3)');
assert.ok(!fs.existsSync(path.resolve(__dirname, '../src/features/viewer/components/renderers/EChartsViewerCard.tsx')), 'Redundant EChartsViewerCard wrapper must be deleted');
assert.ok(safeViewerSrc.includes('EChartsRenderer'), 'SafeFileViewer must mount EChartsRenderer directly');
assert.ok(promptSrc.includes('```echarts'), 'statutory_auditor.j2 must document echarts rendering contract');
console.log('✓ Test 5: Zero-duplication, layer boundary, built-in ECharts 6 & prompt contracts verified');

console.log('\n>>> ALL ECHARTS RESILIENCE & MODULARITY TESTS PASSED <<<');
