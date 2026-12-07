"use client";

import React, { useMemo } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface QuotaBannerProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Title of the quota notification */
  title?: string;
  /** Dynamic refresh / renewal date or timestamp (e.g. ISO string or Date) */
  refreshDate?: string | Date;
  /** Custom description override (if not using dynamic refresh text) */
  description?: string;
  /** Action callbacks */
  onSeePlans?: () => void;
  onDismiss?: () => void;
  className?: string;
}

/**
 * QuotaBanner Primitive
 * 
 * Faithful implementation matching the Antigravity/Mash quota completion banner.
 * Sits directly above the chat composer dock.
 * Displays dynamic baseline quota refresh date/time and provides 'See Plans' action.
 */
export function QuotaBanner({
  open = true,
  onOpenChange,
  title = "Plan quota limit reached",
  refreshDate,
  description,
  onSeePlans,
  onDismiss,
  className,
}: QuotaBannerProps) {
  // Format real renewal date/time when provided by API; never invent a fake +24h fallback
  const formattedRefreshTime = useMemo(() => {
    if (!refreshDate) return null;
    const d = typeof refreshDate === 'string' ? new Date(refreshDate) : refreshDate;
    if (!isNaN(d.getTime())) {
      return d.toLocaleString([], {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      });
    }
    return typeof refreshDate === 'string' ? refreshDate : null;
  }, [refreshDate]);

  if (!open) return null;

  const handleDismiss = () => {
    onDismiss?.();
    onOpenChange?.(false);
  };

  const bodyText =
    description ||
    (formattedRefreshTime
      ? `Your plan's baseline quota will refresh on ${formattedRefreshTime}. To continue running autonomous turns now, upgrade your plan tier or wait for renewal.`
      : `Your plan's baseline quota has been reached. To continue running autonomous turns now, upgrade your plan tier or wait for your quota window to refresh.`);

  return (
    <div
      role="alert"
      aria-live="polite"
      className={cn(
        "w-full rounded-2xl p-4 sm:p-4.5 select-text font-sans text-left transition-all",
        "bg-white dark:bg-[#1a1a1c] border border-zinc-200 dark:border-white/[0.08] shadow-lg",
        className
      )}
    >
      {/* Top Header Row */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          {/* Subtle amber quota badge icon matching Antigravity screenshot */}
          <svg 
            width="15" 
            height="15" 
            viewBox="0 0 16 16" 
            fill="none" 
            xmlns="http://www.w3.org/2000/svg"
            className="text-amber-600 dark:text-amber-400 shrink-0 select-none"
          >
            <rect x="2" y="3" width="12" height="9" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
            <path d="M5 7h6M5 9h3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          </svg>

          <span className="text-[13.5px] font-medium text-zinc-900 dark:text-zinc-100 tracking-tight truncate">
            {title}
          </span>
        </div>

        <button
          type="button"
          onClick={handleDismiss}
          className="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 transition-colors p-0.5 cursor-pointer select-none rounded"
          title="Dismiss"
          aria-label="Dismiss banner"
        >
          <X size={14} />
        </button>
      </div>

      {/* Description text with dynamic renewal date/time */}
      <p suppressHydrationWarning className="text-[13px] text-zinc-600 dark:text-[#a1a1aa] leading-relaxed mt-1.5 mb-3.5">
        {bodyText}
      </p>

      {/* Action Buttons Row (Right Aligned) */}
      <div className="flex items-center justify-end gap-2 select-none">
        <button
          type="button"
          onClick={onSeePlans}
          className="px-4 py-1.5 rounded-lg text-xs font-medium text-zinc-900 dark:text-white bg-zinc-100 hover:bg-zinc-200 active:bg-zinc-300 dark:bg-white/10 dark:hover:bg-white/15 dark:active:bg-white/20 border border-zinc-200 dark:border-white/10 transition-colors cursor-pointer shadow-xs"
        >
          See Plans
        </button>
      </div>
    </div>
  );
}

export default QuotaBanner;
