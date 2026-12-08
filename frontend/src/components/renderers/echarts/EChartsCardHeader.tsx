"use client";

import React from 'react';
import { BarChart3, Download, Grid2x2, Maximize2 } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface EChartsCardHeaderProps {
  title: string;
  subtitle?: string | null;
  decalEnabled: boolean;
  onToggleDecal: () => void;
  onDownloadPng: () => void;
  onExpand?: () => void;
  disabled?: boolean;
}

/**
 * Slim 34px card toolbar matching CodeBlock styling:
 * Title on left; Decal Pattern toggle, Download PNG, and Expand Modal on right.
 */
export function EChartsCardHeader({
  title,
  subtitle,
  decalEnabled,
  onToggleDecal,
  onDownloadPng,
  onExpand,
  disabled = false,
}: EChartsCardHeaderProps) {
  return (
    <div className="flex items-center justify-between px-3 py-1.5 bg-zinc-100/90 dark:bg-white/[0.04] border-b border-[var(--border-subtle)] text-xs select-none gap-2">
      <div className="flex items-center gap-1.5 min-w-0">
        <BarChart3 size={13} className="shrink-0 text-sky-500" />
        <span className="font-medium text-[11.5px] text-zinc-700 dark:text-zinc-300 truncate">
          {title}
        </span>
        {subtitle && (
          <span className="text-[10.5px] text-[var(--text-muted)] truncate hidden sm:inline">
            · {subtitle}
          </span>
        )}
      </div>
      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          disabled={disabled}
          onClick={onToggleDecal}
          aria-pressed={decalEnabled}
          className={cn(
            "flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed",
            decalEnabled
              ? "bg-sky-500/15 text-sky-600 dark:text-sky-400"
              : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          )}
          title="Toggle Decal Pattern (B&W print / color-blind accessibility)"
        >
          <Grid2x2 size={12} />
          <span className="hidden sm:inline">Decal</span>
        </button>

        <button
          type="button"
          disabled={disabled}
          onClick={onDownloadPng}
          className="flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          title="Download PNG (2x DPI)"
        >
          <Download size={12} />
          <span className="hidden sm:inline">PNG</span>
        </button>

        {onExpand && (
          <button
            type="button"
            disabled={disabled}
            onClick={onExpand}
            className="flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            title="Expand Chart (Zoom & Pan)"
          >
            <Maximize2 size={12} />
          </button>
        )}
      </div>
    </div>
  );
}
