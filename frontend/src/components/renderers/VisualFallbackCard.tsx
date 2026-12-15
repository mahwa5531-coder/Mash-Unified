"use client";

import React from 'react';
import { RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface VisualFallbackCardProps {
  icon: React.ReactNode;
  title: string;
  description: string;
  onRetry?: () => void;
  className?: string;
}

/**
 * Calm, non-technical neutral placeholder card for charts and diagrams that fail to render.
 * Matches LedgerVouch's neutral surface, soft elevation shadow, and pill controls.
 */
export function VisualFallbackCard({
  icon,
  title,
  description,
  onRetry,
  className,
}: VisualFallbackCardProps) {
  return (
    <div
      role="status"
      className={cn(
        "my-3 rounded-xl border border-zinc-200/80 dark:border-white/[0.08] bg-zinc-50/70 dark:bg-[#111113] shadow-sm dark:shadow-[0_8px_24px_rgba(0,0,0,0.45)] px-5 py-6 flex flex-col items-center justify-center text-center select-none font-sans",
        className
      )}
    >
      <div className="w-10 h-10 rounded-xl bg-zinc-200/70 dark:bg-white/[0.05] border border-zinc-300/60 dark:border-white/[0.08] flex items-center justify-center text-zinc-500 dark:text-zinc-400 mb-2.5 shadow-2xs">
        {icon}
      </div>
      <div className="text-[13px] font-medium text-zinc-800 dark:text-zinc-200 tracking-tight">
        {title}
      </div>
      <p className="text-[12px] text-zinc-500 dark:text-zinc-400 mt-1 max-w-xs leading-relaxed">
        {description}
      </p>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="mt-3.5 group inline-flex items-center gap-1.5 h-[23px] px-3 py-0 rounded-full font-sans text-[11px] font-medium leading-none select-none outline-none transition-all duration-150 cursor-pointer active:scale-[0.97] bg-white hover:bg-zinc-100 dark:bg-white/[0.06] dark:hover:bg-white/[0.12] text-zinc-700 hover:text-zinc-950 dark:text-zinc-200 dark:hover:text-white border border-zinc-200/90 hover:border-zinc-300 dark:border-white/[0.08] dark:hover:border-white/[0.20] shadow-2xs"
          title="Retry"
        >
          <RefreshCw size={10} className="text-zinc-400 group-hover:rotate-45 transition-transform" />
          <span>Retry</span>
        </button>
      )}
    </div>
  );
}
