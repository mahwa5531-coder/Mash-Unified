"use client";

import React, { useState } from 'react';
import { EChartsRenderer } from '@/components/renderers/echarts/EChartsRenderer';
import { AgentMarkdown } from '@/components/markdown/AgentMarkdown';

const SAMPLE_CHARTS = {
  variance: JSON.stringify(
    {
      title: { text: 'Quarterly Revenue vs. Audit Materiality', subtext: 'Amounts in INR Lakhs' },
      tooltip: { trigger: 'axis' },
      legend: {},
      xAxis: { type: 'category', data: ['Q1 FY26', 'Q2 FY26', 'Q3 FY26', 'Q4 FY26'] },
      yAxis: { type: 'value' },
      series: [
        { name: 'Reported Books', type: 'bar', data: [410, 465, 520, 690] },
        { name: 'Vouched & Verified', type: 'bar', data: [405, 458, 495, 612] },
        {
          name: 'Growth %',
          type: 'line',
          data: [380, 420, 470, 540],
          markLine: { data: [{ yAxis: 500, name: 'Threshold' }] },
        },
      ],
    },
    null,
    2
  ),
  waterfall: JSON.stringify(
    {
      title: { text: 'Cash & Bank Reconciliation Bridge', subtext: 'INR Lakhs' },
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      xAxis: { type: 'category', data: ['Opening', 'Receipts', 'Vendors', 'Unreconciled', 'Closing'] },
      yAxis: { type: 'value' },
      series: [
        {
          name: 'Base',
          type: 'bar',
          stack: 'total',
          silent: true,
          itemStyle: { borderColor: 'transparent', color: 'transparent' },
          data: [0, 120, 145, 130, 0],
        },
        {
          name: 'Additions',
          type: 'bar',
          stack: 'total',
          data: [120, 65, '-', '-', 130],
        },
        {
          name: 'Deductions',
          type: 'bar',
          stack: 'total',
          data: ['-', '-', 40, 15, '-'],
        },
      ],
    },
    null,
    2
  ),
  sankey: JSON.stringify(
    {
      title: { text: 'Inter-Entity Fund Trail (Ind AS 24)', subtext: 'INR Crores' },
      tooltip: { trigger: 'item' },
      series: [
        {
          type: 'sankey',
          emphasis: { focus: 'adjacency' },
          data: [
            { name: 'Holding Co' },
            { name: 'Subsidiary A' },
            { name: 'Subsidiary B' },
            { name: 'Vendor X (Related)' },
            { name: 'Capex Escrow' },
          ],
          links: [
            { source: 'Holding Co', target: 'Subsidiary A', value: 45 },
            { source: 'Holding Co', target: 'Subsidiary B', value: 25 },
            { source: 'Subsidiary A', target: 'Vendor X (Related)', value: 30 },
            { source: 'Subsidiary A', target: 'Capex Escrow', value: 15 },
            { source: 'Subsidiary B', target: 'Capex Escrow', value: 25 },
          ],
        },
      ],
    },
    null,
    2
  ),
};

export function Unit16BECharts() {
  const [selected, setSelected] = useState<'variance' | 'waterfall' | 'sankey'>('variance');

  const markdownSample = `### Inline Markdown ECharts Verification\n\n\`\`\`echarts\n${SAMPLE_CHARTS[selected]}\n\`\`\``;

  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-base font-semibold text-[var(--m-text-primary)] flex items-center gap-2">
          <span className="w-5 h-5 rounded-md bg-[var(--m-accent-soft)] text-[var(--m-accent)] flex items-center justify-center text-xs font-mono">16B</span>
          <span>Apache ECharts Interactive Financial Charts (`&lt;EChartsRenderer /&gt;`)</span>
        </h2>
        <span className="font-mono text-xs text-[var(--m-text-muted)]">`components/renderers/echarts/EChartsRenderer.tsx`</span>
      </div>

      <div className="p-5 rounded-xl border border-[var(--m-border)] bg-[var(--m-bg-surface)] space-y-4">
        <div className="flex items-center gap-2 border-b border-[var(--m-border-subtle)] pb-2 text-xs">
          {(['variance', 'waterfall', 'sankey'] as const).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setSelected(key)}
              className={`px-3 py-1 rounded-md transition-colors cursor-pointer capitalize ${
                selected === key
                  ? 'bg-zinc-200 dark:bg-zinc-800 text-foreground font-medium'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {key === 'variance' ? 'Bar + Line Variance' : key === 'waterfall' ? 'Cash Bridge Waterfall' : 'Fund Trail Sankey'}
            </button>
          ))}
        </div>

        <EChartsRenderer spec={SAMPLE_CHARTS[selected]} variant="inline" />

        <div className="pt-2 border-t border-[var(--m-border-subtle)]">
          <AgentMarkdown content={markdownSample} mode="chat" />
        </div>
      </div>
    </section>
  );
}
