"use client";

// One session row in the sidebar list: title (or rename input), streaming
// spinner / unread dot / relative time, hover vertical 3-dots button.
import React, { MouseEvent as ReactMouseEvent } from 'react';
import { Loader2, MoreVertical } from 'lucide-react';
import { sessionStore, isSessionStreaming } from '@/features/chat';
import { formatRelativeTime } from '@/utils/formatting';
import { generateCleanSessionTitle } from '@/utils/sessionTitle';
import type { SessionItem } from '@/services/sessions';

interface SessionItemRowProps {
  s: SessionItem;
  isPinnedContext?: boolean;
  isSelected: boolean;
  isEditing: boolean;
  renameInput: string;
  setRenameInput: React.Dispatch<React.SetStateAction<string>>;
  onSessionClick: (s: SessionItem) => void;
  onOpenMenu: (e: ReactMouseEvent, sessionId: string) => void;
  onRenameSubmit: (sessionId: string) => void;
  onCancelRename?: () => void;
  isSelectionResolved?: boolean;
  isStreaming?: boolean;
  hasStoreUnread?: boolean;
}

export const SessionItemRow = React.memo(function SessionItemRow({
  s,
  isPinnedContext = false,
  isSelected,
  isEditing,
  renameInput,
  setRenameInput,
  onSessionClick,
  onOpenMenu,
  onRenameSubmit,
  onCancelRename,
  isSelectionResolved,
  isStreaming: propIsStreaming,
  hasStoreUnread: propHasStoreUnread,
}: SessionItemRowProps) {
  const resolved = isSelectionResolved ?? true;
  const storeState = sessionStore.get(s.session_id);
  const isStreaming = propIsStreaming ?? isSessionStreaming(s.session_id);
  const hasStoreUnread = propHasStoreUnread ?? Boolean(storeState?.hasUnread);
  const showUnread = Boolean(resolved && !isSelected && (s.has_unread || hasStoreUnread));

  return (
    <div
      key={`${isPinnedContext ? 'pin_' : ''}${s.session_id}`}
      data-session-item={s.session_id}
      data-testid="session-item"
      onClick={() => onSessionClick(s)}
      onContextMenu={(e) => onOpenMenu(e, s.session_id)}
      className={`group/item relative h-[34px] my-0.5 mx-1.5 px-2.5 rounded-lg cursor-pointer flex justify-between items-center select-none transition-colors ${
        isSelected
          ? 'bg-zinc-200/90 dark:bg-white/[0.08] text-zinc-950 dark:text-white font-medium border border-zinc-300/40 dark:border-white/[0.06] shadow-2xs'
          : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-black/[0.04] dark:hover:bg-white/[0.04]'
      }`}
    >
      {isEditing ? (
        <input
          type="text"
          value={renameInput}
          onChange={(e) => setRenameInput(e.target.value)}
          onBlur={() => onRenameSubmit(s.session_id)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onRenameSubmit(s.session_id);
            if (e.key === 'Escape') onCancelRename?.();
          }}
          autoFocus
          className="bg-white dark:bg-[#18181b] border border-zinc-300 dark:border-zinc-700 rounded px-1.5 py-0.5 text-[13px] text-zinc-900 dark:text-white outline-none w-full min-w-0"
        />
      ) : (
        <div className="flex items-center min-w-0 flex-1 mr-2 overflow-hidden">
          <span className={`truncate leading-snug transition-colors text-[13px] ${
            isSelected ? 'text-zinc-950 dark:text-white font-medium' : 'text-zinc-700 dark:text-zinc-300 group-hover/item:text-zinc-950 dark:group-hover/item:text-white'
          }`}>
            {generateCleanSessionTitle(s.custom_title || s.title || '', s.session_id)}
          </span>
        </div>
      )}

      {!isEditing && (
        <div className="relative flex items-center justify-end shrink-0 w-[30px] h-[20px]">
          {/* Default Status Slot: Streaming spinner / Unread badge / Relative Time */}
          <div className="flex items-center justify-end w-full group-hover/item:opacity-0 transition-opacity duration-150">
            {isStreaming ? (
              <span
                className="inline-flex items-center justify-center shrink-0"
                title="Working..."
                aria-label="Session is working"
              >
                <Loader2
                  size={13.5}
                  strokeWidth={2.25}
                  className="text-sky-600 dark:text-sky-400 animate-spin"
                />
              </span>
            ) : showUnread ? (
              <div
                className="w-4 h-4 rounded-full bg-blue-100 dark:bg-[#182433] flex items-center justify-center shrink-0 select-none"
                title="Completed — unread activity"
              >
                <span className="w-[7px] h-[7px] rounded-full bg-[#2f81f7] shadow-[0_0_6px_rgba(47,129,247,0.55)] shrink-0" />
              </div>
            ) : (
              <span className={`text-[11px] font-mono shrink-0 tabular-nums ${isSelected ? 'text-zinc-700 dark:text-zinc-400' : 'text-zinc-400 dark:text-zinc-500'}`}>
                {formatRelativeTime(s.updated_at)}
              </span>
            )}
          </div>

          {/* Smooth Fade Overlay: 3-dots button covers the timestamp without shifting text */}
          <div className="absolute right-0 flex items-center justify-center opacity-0 group-hover/item:opacity-100 transition-opacity duration-150">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenMenu(e, s.session_id);
              }}
              className="text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white transition-colors cursor-pointer p-0.5 rounded hover:bg-black/[0.08] dark:hover:bg-white/[0.12]"
              title="More options"
              aria-label="More options"
            >
              <MoreVertical size={13.5} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}, (prev, next) => {
  return (
    prev.s.session_id === next.s.session_id &&
    prev.s.title === next.s.title &&
    prev.s.custom_title === next.s.custom_title &&
    prev.s.updated_at === next.s.updated_at &&
    prev.s.has_unread === next.s.has_unread &&
    prev.isSelected === next.isSelected &&
    prev.isEditing === next.isEditing &&
    (!next.isEditing || prev.renameInput === next.renameInput) &&
    prev.isPinnedContext === next.isPinnedContext &&
    prev.isSelectionResolved === next.isSelectionResolved &&
    prev.isStreaming === next.isStreaming &&
    prev.hasStoreUnread === next.hasStoreUnread &&
    prev.onSessionClick === next.onSessionClick &&
    prev.onOpenMenu === next.onOpenMenu &&
    prev.onRenameSubmit === next.onRenameSubmit &&
    prev.onCancelRename === next.onCancelRename &&
    prev.setRenameInput === next.setRenameInput
  );
});

export default SessionItemRow;
