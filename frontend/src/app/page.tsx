"use client";

import { useState, useEffect, useCallback, useRef } from 'react';
import Sidebar from '@/features/sessions/components/Sidebar';
import ChatCanvas from '@/features/chat/components/ChatCanvas';
import { useRightSidebarController } from '@/features/viewer/components/RightSidebar';
import ConversationHistory from '@/features/sessions/components/ConversationHistory';
import SettingsModal from '@/features/settings/components/SettingsModal';
import DesktopSignInView from '@/features/auth/components/DesktopSignInView';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { fetchSessions, fetchSessionsDetailed, deleteSession, unmarkSessionDeleted, cleanupSessionStorage, SessionItem, DeleteSessionResult } from '@/services/sessions';
import { evictRightSidebarMemory } from '@/features/viewer/hooks/useViewerTabs';
import { invalidateFileCache } from '@/services/files';
import { FailedToDeleteCard } from '@/features/sessions/components/FailedToDeleteCard';
import { fetchAuthMe, getSiteUrls, syncAuthUsage, AuthUser } from '@/services/auth';
import { TooltipProvider } from '@/components/ui/tooltip';
import { sessionStore } from '@/features/chat';
import { WindowTitleBar } from '@/components/layout/WindowTitleBar';
import { ChatToolbar } from '@/components/layout/ChatToolbar';
import { OfflineToast } from '@/components/layout/OfflineToast';
import { useOfflineStatus } from '@/hooks/useOfflineStatus';
import { WorkbenchShell } from '@/primitives';
import { MashBrandIcon } from '@/primitives/MashBrandIcon';
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from '@/features/sessions/hooks/useSidebarResize';

export default function Home() {
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [selectedSessionTitle, setSelectedSessionTitle] = useState<string>('New Conversation');
  const [selectedSessionRepo, setSelectedSessionRepo] = useState<string>('No Repo');
  const [pendingWorkspacePath, setPendingWorkspacePath] = useState<string | null>(null);
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('mash_sidebar_width');
        if (saved) {
          const parsed = parseInt(saved, 10);
          if (!isNaN(parsed)) return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, parsed));
        }
      } catch {}
    }
    return SIDEBAR_DEFAULT_WIDTH;
  });
  const [isRightSidebarOpen, setIsRightSidebarOpen] = useState(false);
  const [isRightSidebarMaximized, setIsRightSidebarMaximized] = useState(false);
  const [fileToOpen, setFileToOpen] = useState<string | null>(null);
  const [isDark, setIsDark] = useState(() => {
    if (typeof window === 'undefined') return true;
    try {
      const saved = localStorage.getItem('mash_theme_settings');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed.mode === 'light') return false;
        if (parsed.mode === 'system') return window.matchMedia('(prefers-color-scheme: dark)').matches;
      }
    } catch {}
    return true;
  });
  const [isHistoryActive, setIsHistoryActive] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<string>('appearance');
  const [allSessions, setAllSessions] = useState<SessionItem[]>([]);
  const [deleteError, setDeleteError] = useState<{ title: string; message: string } | null>(null);
  const backendStatusRef = useRef<BackendStatusPayload>(
    typeof window !== 'undefined' && window.electronAPI?.getBackendStatus
      ? window.electronAPI.getBackendStatus()
      : { status: 'ready' }
  );

  useEffect(() => {
    let isMounted = true;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    const hasElectronSupervisor = typeof window !== 'undefined' && Boolean(window.electronAPI?.getBackendStatus);
    let readyStartTime: number | null =
      !hasElectronSupervisor || backendStatusRef.current.status === 'ready' ? Date.now() : null;
    const READY_GRACE_MS = 10000;

    const scheduleRetryOrFail = () => {
      if (pollTimer) clearTimeout(pollTimer);
      const st = backendStatusRef.current.status;
      // Trust Electron supervisor while sidecar is still starting or restarting; never drop to Sign-In mid-boot
      if (hasElectronSupervisor && (st === 'starting' || st === 'restarting')) {
        readyStartTime = null;
        pollTimer = setTimeout(checkAuthWithRetry, 250);
        return;
      }
      if (readyStartTime === null) {
        readyStartTime = Date.now();
      }
      if (Date.now() - readyStartTime < READY_GRACE_MS) {
        pollTimer = setTimeout(checkAuthWithRetry, 250);
      } else {
        setAuthUser(null);
        setIsAuthLoading(false);
      }
    };

    const checkAuthWithRetry = async () => {
      if (!isMounted) return;
      if (backendStatusRef.current.status === 'error') {
        setIsAuthLoading(false);
        return;
      }

      try {
        const user = await fetchAuthMe();
        if (!isMounted) return;

        if (user !== null) {
          if (user.authenticated || user.offline) {
            setAuthUser(user);
            // ponytail: stale-while-revalidate on boot so cached vault quota never stays stale across restarts
            if (user.authenticated) void syncAuthUsage();
          } else {
            setAuthUser(null);
          }
          setIsAuthLoading(false);
          return;
        }

        scheduleRetryOrFail();
      } catch {
        if (!isMounted) return;
        scheduleRetryOrFail();
      }
    };

    const unsubBackend = window.electronAPI?.onBackendStatus?.((st) => {
      if (!isMounted) return;
      backendStatusRef.current = st;
      if (st.status === 'ready') {
        if (readyStartTime === null) readyStartTime = Date.now();
        checkAuthWithRetry();
      } else if (st.status === 'starting' || st.status === 'restarting') {
        readyStartTime = null;
      } else if (st.status === 'error') {
        setIsAuthLoading(false);
      }
    });

    checkAuthWithRetry();

    const handleAuthExpired = () => {
      if (isMounted) {
        setAuthUser(null);
      }
    };
    window.addEventListener('mash:auth_expired', handleAuthExpired);

    return () => {
      isMounted = false;
      if (pollTimer) clearTimeout(pollTimer);
      if (typeof unsubBackend === 'function') unsubBackend();
      window.removeEventListener('mash:auth_expired', handleAuthExpired);
    };
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (isDark) {
      root.classList.add('dark');
      root.setAttribute('data-theme', 'dark');
    } else {
      root.classList.remove('dark');
      root.setAttribute('data-theme', 'light');
    }
  }, [isDark]);

  // Support ?file=... and ?session=... query parameters, or sessionStorage on reload (F-6, F-5)
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      let sessionParam = params.get('session') || params.get('sessionId');
      if (!sessionParam) {
        try {
          sessionParam = sessionStorage.getItem('mash_active_session_id');
        } catch {}
      }
      if (sessionParam) {
        setSelectedSessionId(sessionParam);
        // Hydrate session metadata (title, repo/workspace) for deep links and F5 reloads (F-6, F-5)
        fetchSessionsDetailed().then((res) => {
          if (res.ok && res.data) {
            const match = res.data.find((s) => s.session_id === sessionParam);
            if (match) {
              if (match.custom_title || match.title) {
                setSelectedSessionTitle(match.custom_title || match.title);
              }
              const repoDisplayName = match.project_name || (
                match.workspace_uri && match.workspace_uri !== 'No Repo'
                  ? (match.workspace_uri.includes('/') || match.workspace_uri.includes('\\')
                      ? match.workspace_uri.split(/[/\\]/).filter(Boolean).pop() || match.workspace_uri
                      : match.workspace_uri)
                  : 'No Repo'
              );
              setSelectedSessionRepo(repoDisplayName);
            }
          }
        }).catch(() => {});
      }
      const fileParam = params.get('file');
      if (fileParam) {
        setIsRightSidebarOpen(true);
        setFileToOpen(fileParam);
        if (params.get('maximized') === 'true') {
          setIsRightSidebarMaximized(true);
        }
      } else {
        try {
          const savedOpen = sessionStorage.getItem('mash_right_sidebar_open');
          if (savedOpen === 'true') {
            setIsRightSidebarOpen(true);
          }
        } catch {}
      }
    }
  }, []);

  // remember active session and sidebar open state across F5 browser reloads (F-5)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      if (selectedSessionId) {
        sessionStorage.setItem('mash_active_session_id', selectedSessionId);
      } else {
        sessionStorage.removeItem('mash_active_session_id');
      }
    } catch {}
  }, [selectedSessionId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      sessionStorage.setItem('mash_right_sidebar_open', String(isRightSidebarOpen));
    } catch {}
  }, [isRightSidebarOpen]);

  // stable callbacks to prevent unneeded re-mounts/re-renders of ChatCanvas and Sidebar
  const handleSelectSession = useCallback((sessionId: string, title?: string, repoName?: string) => {
    setSelectedSessionId(sessionId);
    if (title) setSelectedSessionTitle(title);
    setSelectedSessionRepo(repoName || 'No Repo');
    setPendingWorkspacePath(null);
    setIsHistoryActive(false);
  }, []);

  const handleRenameSession = useCallback((sessionId: string, newTitle: string) => {
    if (sessionId === selectedSessionId) {
      setSelectedSessionTitle(newTitle);
    }
  }, [selectedSessionId]);

  const handleNewSession = useCallback((repoName: string = 'No Repo', folderPath?: string) => {
    setSelectedSessionId(null);
    setSelectedSessionTitle('New Conversation');
    setSelectedSessionRepo(repoName || 'No Repo');
    setPendingWorkspacePath(folderPath || null);
    setIsHistoryActive(false);
    // brand new conversation starts clean without leaking previous session's open right sidebar
    setIsRightSidebarOpen(false);
    setIsRightSidebarMaximized(false);
    setFileToOpen(null);
  }, []);

  const lastHistoryFetchRef = useRef<number>(0);

  const refreshHistory = useCallback(async (force = false) => {
    const now = Date.now();
    if (!force && now - lastHistoryFetchRef.current < 30000 && allSessions.length > 0) {
      return;
    }
    lastHistoryFetchRef.current = now;
    const list = await fetchSessions();
    setAllSessions(list);
  }, [allSessions.length]);

  const handleOpenHistory = useCallback(async () => {
    setIsHistoryActive(true);
    await refreshHistory();
  }, [refreshHistory]);

  useEffect(() => {
    if (!isHistoryActive) return;
    const onFocus = () => { refreshHistory(true); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [isHistoryActive, refreshHistory]);

  const handleDeleteSession = useCallback(async (sessionId: string, showToast: boolean = true): Promise<DeleteSessionResult> => {
    const state = sessionStore.get(sessionId);
    if (state?.abortController) {
      try {
        state.abortController.abort();
      } catch (_) {}
    }
    const previousSessions = [...allSessions];
    const targetSession = allSessions.find((s) => s.session_id === sessionId);
    setAllSessions((prev) => prev.filter((s) => s.session_id !== sessionId));
    sessionStore.delete(sessionId);
    if (selectedSessionId === sessionId) {
      const fallbackRepo = targetSession?.workspace_uri && targetSession.workspace_uri !== 'No Repo'
        ? targetSession.workspace_uri
        : (selectedSessionRepo && selectedSessionRepo !== 'No Repo' ? selectedSessionRepo : 'No Repo');
      handleNewSession(fallbackRepo, pendingWorkspacePath || undefined);
    }

    try {
      const res = await deleteSession(sessionId);
      if (!res.success) {
        unmarkSessionDeleted(sessionId);
        setAllSessions(previousSessions);
        if (showToast) {
          setDeleteError({
            title: "Failed to delete",
            message: res.message || `Session "${targetSession?.custom_title || targetSession?.title || sessionId}" could not be deleted on the server.`,
          });
        }
        return res;
      }
      evictRightSidebarMemory(sessionId);
      invalidateFileCache();
      cleanupSessionStorage(sessionId);
      return res;
    } catch (err: any) {
      unmarkSessionDeleted(sessionId);
      setAllSessions(previousSessions);
      const errMsg = err?.message || `Session "${targetSession?.custom_title || targetSession?.title || sessionId}" could not be deleted on the server.`;
      if (showToast) {
        setDeleteError({
          title: "Failed to delete",
          message: errMsg,
        });
      }
      return { success: false, message: errMsg };
    }
  }, [selectedSessionId, handleNewSession, allSessions]);

  const [archivedSessionIds, setArchivedSessionIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    try {
      const stored = localStorage.getItem('mash_archived_session_ids');
      if (stored) {
        setArchivedSessionIds(new Set(JSON.parse(stored)));
      }
    } catch {}
  }, []);

  const handleToggleArchive = useCallback((sessionId: string) => {
    setArchivedSessionIds((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      try {
        const val = JSON.stringify(Array.from(next));
        localStorage.setItem('mash_archived_session_ids', val);
      } catch {}
      return next;
    });
  }, []);

  const handleSidebarWidthChange = useCallback((newWidth: number) => {
    setSidebarWidth(newWidth);
  }, []);

  const handleOpenFile = useCallback((path: string) => {
    setIsRightSidebarOpen(true);
    setFileToOpen(path);
  }, []);

  useEffect(() => {
    const handleGlobalOpenFile = (e: any) => {
      if (e.detail?.path) handleOpenFile(e.detail.path);
    };
    window.addEventListener('mash:open-file', handleGlobalOpenFile);
    return () => window.removeEventListener('mash:open-file', handleGlobalOpenFile);
  }, [handleOpenFile]);

  const shellRef = useRef<HTMLDivElement>(null);

  const handleCloseRightSidebar = useCallback(() => {
    setIsRightSidebarOpen(false);
    setIsRightSidebarMaximized(false);
  }, []);
  const handleFileOpened = useCallback(() => setFileToOpen(null), []);
  const handleToggleRightMaximize = useCallback(() => setIsRightSidebarMaximized(prev => !prev), []);

  useEffect(() => {
    void getSiteUrls();
    let pendingPlanSync = false;
    const onPricingOpened = () => {
      pendingPlanSync = true;
    };
    const triggerLivePlanSync = () => {
      void syncAuthUsage().then((user) => {
        if (user && (user.authenticated || user.offline)) {
          setAuthUser(user);
        }
      });
    };
    const onWindowFocus = () => {
      if (!pendingPlanSync) return;
      pendingPlanSync = false;
      triggerLivePlanSync();
    };
    const onAuthUpdated = (e: Event) => {
      const detail = (e as CustomEvent<AuthUser>).detail;
      if (detail && (detail.authenticated || detail.offline)) {
        setAuthUser(detail);
      }
    };
    const unlistenPlanRefresh = (window as any).electronAPI?.onPlanRefresh?.(() => {
      pendingPlanSync = false;
      triggerLivePlanSync();
    });
    window.addEventListener('mash:pricing_opened', onPricingOpened);
    window.addEventListener('mash:auth_updated', onAuthUpdated);
    window.addEventListener('focus', onWindowFocus);
    return () => {
      unlistenPlanRefresh?.();
      window.removeEventListener('mash:pricing_opened', onPricingOpened);
      window.removeEventListener('mash:auth_updated', onAuthUpdated);
      window.removeEventListener('focus', onWindowFocus);
    };
  }, []);

  const {
    isOffline,
    showToast: showOfflineToast,
    dismissToast: dismissOfflineToast,
    retryConnection: retryOfflineConnection,
  } = useOfflineStatus(authUser, setAuthUser);

  const rightPanel = useRightSidebarController({
    enabled: Boolean((authUser?.authenticated || authUser?.offline) && !isAuthLoading && isRightSidebarOpen),
    shellRef,
    onToggle: handleCloseRightSidebar,
    fileToOpen,
    onFileOpened: handleFileOpened,
    sessionId: selectedSessionId || undefined,
    isMaximized: isRightSidebarMaximized,
    onToggleMaximize: handleToggleRightMaximize,
  });

  const titleBar = (
    <WindowTitleBar
      onToggleFullscreen={() => {
        if (typeof document !== 'undefined') {
          if (document.fullscreenElement) {
            document.exitFullscreen().catch(() => {});
          } else {
            document.documentElement.requestFullscreen().catch(() => {});
          }
        }
      }}
    />
  );

  if (isAuthLoading) {
    return (
      <div className="flex flex-col h-screen w-full bg-[var(--bg-app)] overflow-hidden">
        {titleBar}
        <div className="flex flex-1 min-h-0 items-center justify-center">
          <MashBrandIcon size={44} className="lv-boot-pulse" />
        </div>
      </div>
    );
  }

  if (!authUser || (!authUser.authenticated && !authUser.offline)) {
    return (
      <div className="flex flex-col h-screen w-full bg-[#FAF9F6] dark:bg-[#0e0e11] overflow-hidden">
        {titleBar}
        <DesktopSignInView
          onAuthSuccess={(user) => setAuthUser(user)}
          className="min-h-0 flex-1 overflow-y-auto"
        />
      </div>
    );
  }

  return (
    <ErrorBoundary
      scope="workbench-root"
      fallbackRender={(error, reset) => (
        <div className="flex flex-col h-screen w-full bg-[var(--bg-sidebar)] overflow-hidden text-[var(--text-primary)] font-sans">
          {titleBar}
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-[var(--bg-app)]">
            <div className="max-w-md p-6 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-xl">
              <h2 className="text-base font-semibold text-[var(--text-primary)] mb-2">LedgerVouch Recovered From Error</h2>
              <p className="text-xs text-[var(--text-secondary)] mb-4 font-mono break-all">{error.message}</p>
              <button
                type="button"
                onClick={reset}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium rounded-lg shadow-sm transition-colors cursor-pointer"
              >
                Restore Workspace
              </button>
            </div>
          </div>
        </div>
      )}
    >
      <TooltipProvider delayDuration={150}>
        <WorkbenchShell
          shellRef={shellRef}
          titleBar={titleBar}
          isSidebarOpen={isSidebarOpen}
          onOpenSidebar={() => setIsSidebarOpen(true)}
          sidebar={
            <Sidebar
              selectedSessionId={selectedSessionId}
              selectedSessionTitle={selectedSessionTitle}
              selectedSessionRepo={selectedSessionRepo}
              onSelectSession={handleSelectSession}
              onNewSession={handleNewSession}
              onToggle={() => setIsSidebarOpen(false)}
              isHistoryActive={isHistoryActive}
              onOpenHistory={handleOpenHistory}
              onOpenSettings={(tab?: string) => { setSettingsTab(tab || 'appearance'); setIsSettingsOpen(true); }}
              width={sidebarWidth}
              onWidthChange={handleSidebarWidthChange}
              archivedSessionIds={archivedSessionIds}
              onToggleArchive={handleToggleArchive}
              onDeleteSession={handleDeleteSession}
              onRenameSession={handleRenameSession}
              authUser={authUser}
            />
          }
          chatToolbar={
            <ChatToolbar
              isSidebarOpen={isSidebarOpen}
              onOpenSidebar={() => setIsSidebarOpen(true)}
              isRightSidebarOpen={isRightSidebarOpen}
              onOpenRightSidebar={() => setIsRightSidebarOpen(true)}
              isHistoryActive={isHistoryActive}
              sessionRepo={selectedSessionRepo}
              sessionTitle={selectedSessionTitle}
              selectedSessionId={selectedSessionId}
              isOffline={isOffline}
              onRetryOffline={retryOfflineConnection}
            />
          }
          rightHeader={rightPanel.headerNode}
          mainOverlay={
            <OfflineToast
              visible={showOfflineToast}
              onDismiss={dismissOfflineToast}
            />
          }
          mainContent={
            isHistoryActive ? (
              <ConversationHistory
                sessions={allSessions}
                onSelectSession={handleSelectSession}
                onDeleteSession={handleDeleteSession}
                archivedSessionIds={archivedSessionIds}
                onToggleArchive={handleToggleArchive}
              />
            ) : (
              <ChatCanvas
                sessionId={selectedSessionId}
                sessionTitle={selectedSessionTitle}
                sessionRepo={selectedSessionRepo}
                pendingWorkspacePath={pendingWorkspacePath}
                onSelectProject={handleNewSession}
                onSessionCreated={(id, title, repo) => {
                  setSelectedSessionId(id);
                  if (title) setSelectedSessionTitle(title);
                  if (repo) setSelectedSessionRepo(repo);
                  setPendingWorkspacePath(null);
                  if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('nexau:projects-updated'));
                  }
                }}
                onToggleRightSidebar={() => setIsRightSidebarOpen(prev => !prev)}
                isRightSidebarOpen={isRightSidebarOpen}
                onOpenFile={handleOpenFile}
                onOpenSettings={(tab?: string) => { setSettingsTab(tab || 'account'); setIsSettingsOpen(true); }}
                authUser={authUser}
              />
            )
          }
          rightContent={rightPanel.bodyNode}
          rightResizeHandle={rightPanel.resizeHandleNode}
          isRightOpen={isRightSidebarOpen}
          isRightMaximized={isRightSidebarMaximized}
          rightWidth={rightPanel.width}
          isRightResizing={rightPanel.isResizing}
        />
      </TooltipProvider>

      <SettingsModal
        isOpen={isSettingsOpen}
        initialTab={settingsTab}
        onClose={() => setIsSettingsOpen(false)}
        onThemeChange={setIsDark}
        onSignOut={() => setAuthUser(null)}
      />
      {deleteError && (
        <div className="fixed bottom-4 right-4 z-50 max-w-sm w-full animate-in fade-in slide-in-from-bottom-2 duration-200">
          <FailedToDeleteCard
            title={deleteError.title}
            message={deleteError.message}
            onClose={() => setDeleteError(null)}
          />
        </div>
      )}
    </ErrorBoundary>
  );
}
