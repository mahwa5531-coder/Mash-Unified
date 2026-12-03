"use client";

import React from 'react';
import { RotateCw, ArrowUpRight } from 'lucide-react';
import { AuthUser, openPricingPage } from '@/services/auth';

interface SettingsUsageTabProps {
  authInfo: AuthUser | null;
  isRefreshing: boolean;
  onRefresh: () => void;
}

function formatResetDisplay(resetsAt: string, isFiveHour: boolean): { exact: string; relative: string } | null {
  const date = new Date(resetsAt);
  if (isNaN(date.getTime())) return null;

  const now = new Date();
  const diffMs = date.getTime() - now.getTime();
  let relative = '';
  if (diffMs <= 0) {
    relative = 'refreshing soon';
  } else {
    const totalMins = Math.floor(diffMs / 60000);
    const days = Math.floor(totalMins / (60 * 24));
    const hours = Math.floor((totalMins % (60 * 24)) / 60);
    const mins = totalMins % 60;
    if (days > 0) relative = `in ${days}d ${hours}h`;
    else if (hours > 0) relative = `in ${hours}h ${mins}m`;
    else relative = `in ${Math.max(1, mins)}m`;
  }

  const isSameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const exact =
    isFiveHour && isSameDay
      ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : date.toLocaleString([], {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        });

  return { exact, relative };
}

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
}

export function SettingsUsageTab({ authInfo, isRefreshing, onRefresh }: SettingsUsageTabProps) {
  const planName = (authInfo?.plan || 'Free').toUpperCase();
  const windows = authInfo?.quota?.windows ?? [];
  const hasLowQuota = windows.some((w) => (w.percent ?? w.used_percent ?? 0) >= 80);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between pb-2 border-b border-zinc-200 dark:border-[#242426]">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-zinc-900 dark:text-white">Usage Limits</h3>
          {authInfo?.authenticated && (
            <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-medium bg-zinc-200/80 dark:bg-white/[0.08] text-zinc-700 dark:text-zinc-300">
              {planName}
            </span>
          )}
          <button
            type="button"
            onClick={onRefresh}
            disabled={isRefreshing}
            className="p-1 rounded-md text-zinc-400 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-100 dark:hover:bg-white/[0.06] transition-colors cursor-pointer disabled:opacity-50"
            title="Sync live usage from cloud"
            aria-label="Sync live usage from cloud"
          >
            <RotateCw size={13} className={isRefreshing ? 'animate-spin' : ''} />
          </button>
        </div>

        {authInfo?.authenticated && (planName === 'FREE' || hasLowQuota) && (
          <button
            type="button"
            onClick={() => openPricingPage()}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-600 dark:text-sky-400 hover:underline cursor-pointer"
          >
            <span>Upgrade plan</span>
            <ArrowUpRight size={12} />
          </button>
        )}
      </div>

      {windows.length > 0 ? (
        <div className="border border-zinc-200 dark:border-[#28282b] bg-zinc-50/50 dark:bg-[#121214] rounded-xl overflow-hidden divide-y divide-zinc-200 dark:divide-[#242427]">
          {windows.map((win) => {
            const usedPct = win.percent ?? win.used_percent ?? 0;
            const remainingPct = Math.round(Math.max(0, Math.min(100, 100 - usedPct)));
            const isFiveHour = win.window === '5h';
            const strokeColor =
              remainingPct <= 10 ? '#dc2626' : remainingPct <= 30 ? '#d97706' : '#65a30d';
            const barClass =
              remainingPct <= 10
                ? 'bg-red-600'
                : remainingPct <= 30
                  ? 'bg-amber-500'
                  : 'bg-[#65a30d]';
            // Circumference for r=12 is ~75.4
            const strokeDashoffset = 75.4 * (1 - remainingPct / 100);
            const resetInfo = win.resets_at ? formatResetDisplay(win.resets_at, isFiveHour) : null;
            const hasTokens = typeof win.quota_tokens === 'number' && win.quota_tokens > 0;
            const usedTokens = typeof win.used_tokens === 'number' ? win.used_tokens : 0;

            return (
              <div key={win.window} className="p-3.5 space-y-2.5">
                <div className="flex items-start justify-between gap-4">
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-medium text-zinc-900 dark:text-white">
                        {isFiveHour ? 'Five Hour Limit Remaining' : 'Weekly Limit Remaining'}
                      </span>
                      {resetInfo && (
                        <span className="text-[10.5px] font-mono text-zinc-500 dark:text-zinc-400">
                          ({resetInfo.relative})
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-zinc-500 dark:text-zinc-400">
                      {resetInfo ? (
                        <span>
                          Resets {resetInfo.exact}.
                        </span>
                      ) : (
                        <span>
                          {isFiveHour ? '5-hour rolling burst allowance.' : '7-day rolling usage allowance.'}
                        </span>
                      )}
                      {hasTokens && (
                        <span className="ml-1.5 font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
                          · {formatTokenCount(usedTokens)} / {formatTokenCount(win.quota_tokens!)} tokens used
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-xs font-semibold font-mono text-zinc-900 dark:text-white">
                      {remainingPct}%
                    </span>
                    <div className="relative w-5 h-5 flex items-center justify-center">
                      <svg className="w-5 h-5 -rotate-90" viewBox="0 0 32 32">
                        <circle
                          cx="16"
                          cy="16"
                          r="12"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="3"
                          className="text-zinc-200 dark:text-[#28282c]"
                        />
                        <circle
                          cx="16"
                          cy="16"
                          r="12"
                          fill="none"
                          stroke={strokeColor}
                          strokeWidth="3"
                          strokeLinecap="round"
                          strokeDasharray="75.4"
                          strokeDashoffset={strokeDashoffset}
                          className="transition-all duration-500"
                        />
                      </svg>
                    </div>
                  </div>
                </div>

                <div className="h-1.5 w-full rounded-full bg-zinc-200/80 dark:bg-[#242428] overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${barClass}`}
                    style={{ width: `${remainingPct}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="border border-zinc-200 dark:border-[#28282b] bg-zinc-50/50 dark:bg-[#121214] rounded-xl p-4 text-center text-zinc-500 dark:text-zinc-400 text-xs">
          {authInfo?.authenticated ? 'No active quota restrictions on this account.' : 'Sign in to view live rolling token quotas.'}
        </div>
      )}
    </div>
  );
}
