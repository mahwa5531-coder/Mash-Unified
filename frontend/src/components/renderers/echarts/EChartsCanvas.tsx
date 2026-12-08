"use client";

import React from 'react';
import { AlertCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface EChartsCanvasProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
  heightPx: number | string;
  loading: boolean;
  isStreaming: boolean;
  parseError: string | null;
  renderError: string | null;
  rawSpec: string;
  className?: string;
}

/**
 * Shared ECharts canvas mount surface with streaming placeholder and safe syntax preview fallback.
 */
export function EChartsCanvas({
  containerRef,
  heightPx,
  loading,
  isStreaming,
  parseError,
  renderError,
  rawSpec,
  className,
}: EChartsCanvasProps) {
  if (isStreaming) {
    return (
      <div className="p-3 text-xs font-mono text-muted-foreground flex items-center gap-2 select-none">
        <span className="w-3 h-3 rounded-full border-2 border-sky-500 border-t-transparent animate-spin" />
        <span>Generating chart...</span>
      </div>
    );
  }

  const errorMessage = parseError || renderError;
  if (errorMessage) {
    return (
      <div className="p-3 text-xs font-mono bg-amber-500/5 dark:bg-amber-950/20">
        <div className="flex items-center gap-1.5 mb-2 pb-1.5 border-b border-amber-500/15 text-amber-600 dark:text-amber-400">
          <AlertCircle size={14} />
          <span className="font-semibold text-[11px] uppercase tracking-wider">Chart JSON Preview</span>
          <span className="text-[11px] font-normal opacity-80 truncate">({errorMessage})</span>
        </div>
        <pre className="whitespace-pre-wrap text-foreground/80 overflow-x-auto text-[11px] leading-relaxed max-h-60">
          {rawSpec}
        </pre>
      </div>
    );
  }

  return (
    <div className={cn("relative w-full overflow-hidden", className)} style={{ height: heightPx }}>
      {loading && (
        <div className="absolute inset-0 flex items-center justify-center gap-2 text-muted-foreground text-xs font-mono select-none pointer-events-none">
          <span className="w-3.5 h-3.5 rounded-full border-2 border-sky-500 border-t-transparent animate-spin" />
          <span>Rendering chart...</span>
        </div>
      )}
      <div
        ref={containerRef}
        className={cn(
          "w-full h-full transition-opacity duration-150",
          loading ? "opacity-0" : "opacity-100"
        )}
      />
    </div>
  );
}
