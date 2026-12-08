"use client";

import React from 'react';
import { EChartsRenderer } from '@/components/renderers/echarts/EChartsRenderer';

export interface EChartsViewerCardProps {
  content: string;
}

/**
 * Right Sidebar host card for standalone `.echarts.json` files.
 */
export function EChartsViewerCard({ content }: EChartsViewerCardProps) {
  return (
    <div className="h-full w-full p-3 bg-[var(--bg-app)] overflow-hidden flex flex-col">
      <EChartsRenderer spec={content} variant="viewer" className="flex-1 min-h-0" />
    </div>
  );
}
