"use client";

import React, { useEffect } from 'react';
import { X } from 'lucide-react';

interface DeleteConfirmBaseDialogProps {
  isOpen: boolean;
  title: string;
  onConfirm: () => void;
  onCancel: () => void;
  confirmLabel?: string;
  confirmClassName?: string;
  confirmIcon?: React.ReactNode;
  allowEnterConfirm?: boolean;
  children: React.ReactNode;
}

/**
 * Shared accessible confirmation modal for session & project deletions.
 * Centralizes backdrop, escape/enter key handling, and button styling.
 */
function DeleteConfirmBaseDialog({
  isOpen,
  title,
  onConfirm,
  onCancel,
  confirmLabel = 'Delete',
  confirmClassName = 'bg-[#1d70e2] hover:bg-[#1a64cb]',
  confirmIcon,
  allowEnterConfirm = true,
  children,
}: DeleteConfirmBaseDialogProps) {
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      } else if (e.key === 'Enter' && allowEnterConfirm) {
        e.preventDefault();
        onConfirm();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onCancel, onConfirm, allowEnterConfirm]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[100000] flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-100"
      onClick={(e) => {
        e.stopPropagation();
        onCancel();
      }}
    >
      <div
        className="w-full max-w-[380px] rounded-xl p-5 bg-white dark:bg-[#18181b] border border-zinc-200 dark:border-white/[0.08] shadow-2xl text-left select-none animate-in zoom-in-95 duration-100 font-sans"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header: Title and Close [X] */}
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-[14px] font-semibold text-zinc-900 dark:text-zinc-100">
            {title}
          </h2>
          <button
            type="button"
            onClick={onCancel}
            className="text-zinc-400 hover:text-zinc-700 dark:text-zinc-500 dark:hover:text-zinc-300 transition-colors p-1 -mr-1 -mt-1 rounded-md cursor-pointer"
            aria-label="Close"
          >
            <X size={14} />
          </button>
        </div>

        {/* Body Text */}
        <div className="text-[13px] text-zinc-600 dark:text-zinc-400 leading-relaxed mb-5 space-y-2">
          {children}
        </div>

        {/* Actions (Bottom-right aligned) */}
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-zinc-700 dark:text-zinc-300 bg-zinc-100 hover:bg-zinc-200 dark:bg-[#27272a] dark:hover:bg-[#323236] transition-colors cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-medium text-white active:scale-[0.98] transition-all cursor-pointer flex items-center gap-1.5 shadow-sm ${confirmClassName}`}
          >
            <span>{confirmLabel}</span>
            {confirmIcon}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface DeleteSessionConfirmDialogProps {
  isOpen: boolean;
  sessionTitle?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function DeleteSessionConfirmDialog({
  isOpen,
  sessionTitle,
  onConfirm,
  onCancel,
}: DeleteSessionConfirmDialogProps) {
  return (
    <DeleteConfirmBaseDialog
      isOpen={isOpen}
      title="Delete Conversation"
      confirmLabel="Delete"
      confirmClassName="bg-[#1d70e2] hover:bg-[#1a64cb]"
      confirmIcon={<span className="text-[11px] opacity-80 font-mono">↵</span>}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <p>
        Are you sure you want to delete {sessionTitle ? <span className="font-medium text-zinc-900 dark:text-zinc-200">&quot;{sessionTitle}&quot;</span> : "this conversation"}? This action cannot be undone.
      </p>
    </DeleteConfirmBaseDialog>
  );
}

export interface DeleteProjectConfirmDialogProps {
  isOpen: boolean;
  projectName: string;
  projectPath?: string;
  sessionCount: number;
  onConfirm: () => void;
  onCancel: () => void;
}

export function DeleteProjectConfirmDialog({
  isOpen,
  projectName,
  projectPath,
  sessionCount,
  onConfirm,
  onCancel,
}: DeleteProjectConfirmDialogProps) {
  return (
    <DeleteConfirmBaseDialog
      isOpen={isOpen}
      title="Delete Project"
      confirmLabel="Delete"
      confirmClassName="bg-red-600 hover:bg-red-700"
      allowEnterConfirm={false}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <div>
        <p className="text-zinc-700 dark:text-zinc-300">
          Remove <span className="font-semibold text-zinc-900 dark:text-zinc-100">{projectName}</span> from LedgerVouch?
        </p>
        {projectPath && (
          <p className="mt-1 text-[11.5px] font-mono text-zinc-500 dark:text-zinc-400 truncate" title={projectPath}>
            {projectPath}
          </p>
        )}
      </div>
      <p className="text-[12px] text-zinc-500 dark:text-zinc-400">
        {sessionCount > 0
          ? `Removes ${sessionCount} conversation${sessionCount === 1 ? '' : 's'} and workspace metadata. Local files on disk are not deleted.`
          : 'Local files on disk are not deleted.'}
      </p>
    </DeleteConfirmBaseDialog>
  );
}
