"use client";

import React from 'react';
import { ArrowRight, ChevronDown, ChevronUp, Pencil, Play, Trash2, X } from 'lucide-react';

interface SteeringQueueBannerProps {
  queuedMessages?: string[];
  queuedMessage?: string | null;
  isQueueExpanded: boolean;
  isPaused?: boolean;
  onResumeQueue?: () => void;
  onToggleExpand: () => void;
  onInject: (index?: number) => void;
  onEdit: (index?: number) => void;
  onDiscard: (index?: number) => void;
}

export function SteeringQueueBanner({
  queuedMessages,
  queuedMessage,
  isQueueExpanded,
  isPaused = false,
  onResumeQueue,
  onToggleExpand,
  onInject,
  onEdit,
  onDiscard,
}: SteeringQueueBannerProps) {
  const items: string[] = queuedMessages && queuedMessages.length > 0
    ? queuedMessages
    : queuedMessage
      ? [queuedMessage]
      : [];

  if (items.length === 0) return null;

  // Compact single-row bar when only 1 item is queued and not paused
  if (items.length === 1 && !isPaused) {
    return (
      <div className="w-full bg-zinc-50/95 dark:bg-[#16171b]/95 border border-zinc-200 dark:border-[#2a2b32] rounded-xl px-3 py-1.5 mb-1.5 backdrop-blur-md">
        <div className="flex items-center justify-between gap-2 min-h-[24px]">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 shrink-0">
              Queued
            </span>
            <span className="text-[12.5px] text-zinc-800 dark:text-zinc-200 truncate min-w-0">
              {items[0]}
            </span>
          </div>
          <div className="flex items-center gap-1 text-zinc-500 dark:text-zinc-400 shrink-0">
            <button
              type="button"
              onClick={() => onInject(0)}
              className="px-2 py-0.5 text-[11px] font-medium text-zinc-700 dark:text-zinc-200 bg-zinc-200/70 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 rounded-md flex items-center gap-1 transition-colors cursor-pointer group"
              aria-label="Send now to inject message #1 into active agent"
              title="Send now (inject into running agent)"
            >
              <span>Send now</span>
              <ArrowRight size={12} className="group-hover:translate-x-0.5 transition-transform" />
            </button>
            <button
              type="button"
              onClick={() => onEdit(0)}
              className="p-1 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 rounded transition-colors cursor-pointer"
              aria-label="Edit message #1"
              title="Edit message"
            >
              <Pencil size={12.5} />
            </button>
            <button
              type="button"
              onClick={() => onDiscard(0)}
              className="p-1 hover:text-red-500 dark:hover:text-red-400 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 rounded transition-colors cursor-pointer"
              aria-label="Delete message #1 from queue"
              title="Delete from queue"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`w-full bg-zinc-50/95 dark:bg-[#16171b]/95 border border-zinc-200 dark:border-[#2a2b32] rounded-xl mb-1.5 backdrop-blur-md overflow-hidden ${
        isPaused ? 'border-l-2 border-l-amber-500/70' : ''
      }`}
    >
      {/* Fixed compact header */}
      <div className="flex items-center justify-between px-3 py-1.5 min-h-[32px]">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[12px] font-medium text-zinc-800 dark:text-zinc-200">
            {isPaused ? 'Paused' : 'Queued'}
          </span>
          <span className="px-1.5 py-0.5 rounded-full bg-zinc-200/70 dark:bg-zinc-800 text-[10.5px] text-zinc-600 dark:text-zinc-300 font-mono tabular-nums leading-none font-semibold">
            {items.length}
          </span>
          {!isPaused && (
            <span className="text-[11px] text-zinc-500 dark:text-zinc-400 hidden sm:inline truncate">
              Runs in order when idle
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {isPaused && (
            <button
              type="button"
              onClick={onResumeQueue || (() => onInject(0))}
              className="px-2 py-0.5 bg-zinc-800 hover:bg-zinc-900 dark:bg-zinc-200 dark:hover:bg-white text-white dark:text-zinc-900 rounded-md text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer"
              title="Resume queue execution"
            >
              <Play size={10} className="fill-current" />
              Resume
            </button>
          )}
          <button
            type="button"
            onClick={() => onDiscard()}
            className="px-1.5 py-0.5 text-[11px] font-medium text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 rounded transition-colors cursor-pointer flex items-center gap-1"
            title="Clear all queued messages"
          >
            {isPaused && <Trash2 size={11} />}
            <span>Clear all</span>
          </button>
          <button
            type="button"
            onClick={onToggleExpand}
            aria-expanded={isQueueExpanded}
            aria-label={isQueueExpanded ? "Collapse queued messages" : "Expand queued messages"}
            className="text-zinc-400 dark:text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300 p-0.5 rounded transition-colors cursor-pointer"
            title={isQueueExpanded ? "Collapse" : "Expand"}
          >
            {isQueueExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        </div>
      </div>

      {/* Bounded scrollable messages list (4 visible rows max) */}
      {isQueueExpanded && (
        <div className="max-h-[144px] overflow-y-auto border-t border-zinc-200 dark:border-zinc-800/80 divide-y divide-zinc-200/60 dark:divide-zinc-800/50">
          {items.map((msg, idx) => (
            <div
              key={idx}
              className="flex items-center justify-between gap-2 px-3 py-1.5 min-h-[36px] hover:bg-zinc-100/70 dark:hover:bg-white/[0.03] transition-colors"
            >
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <span className="w-6 text-right text-[10.5px] font-mono tabular-nums text-zinc-400 dark:text-zinc-500 shrink-0 select-none">
                  {idx + 1}
                </span>
                <span className="text-[12.5px] text-zinc-800 dark:text-zinc-200 truncate min-w-0">
                  {msg}
                </span>
              </div>
              <div className="flex items-center gap-1 text-zinc-400 dark:text-zinc-500 shrink-0">
                <button
                  type="button"
                  onClick={() => onInject(idx)}
                  className="p-1 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/70 dark:hover:bg-zinc-800 rounded transition-colors cursor-pointer group"
                  aria-label={`Send now to inject message #${idx + 1} into active agent`}
                  title="Send now (inject into running agent)"
                >
                  <ArrowRight size={13} className="group-hover:translate-x-0.5 transition-transform" />
                </button>
                <button
                  type="button"
                  onClick={() => onEdit(idx)}
                  className="p-1 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/70 dark:hover:bg-zinc-800 rounded transition-colors cursor-pointer"
                  aria-label={`Edit message #${idx + 1}`}
                  title="Edit message"
                >
                  <Pencil size={12.5} />
                </button>
                <button
                  type="button"
                  onClick={() => onDiscard(idx)}
                  className="p-1 hover:text-red-500 dark:hover:text-red-400 hover:bg-zinc-200/70 dark:hover:bg-zinc-800 rounded transition-colors cursor-pointer"
                  aria-label={`Delete message #${idx + 1} from queue`}
                  title="Delete from queue"
                >
                  <Trash2 size={12.5} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
