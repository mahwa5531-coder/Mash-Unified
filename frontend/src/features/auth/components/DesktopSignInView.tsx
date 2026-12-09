"use client";

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Copy, Check, Loader2 } from 'lucide-react';
import { fetchAuthMe, AuthUser } from '@/services/auth';
import { BASE_URL, safeFetch } from '@/services/client';
import { MashBrandIcon } from '@/primitives/MashBrandIcon';
import { cn } from '@/lib/utils';

export interface DesktopSignInViewProps {
  onAuthSuccess: (user: AuthUser) => void;
  className?: string;
}

export default function DesktopSignInView({ onAuthSuccess, className }: DesktopSignInViewProps) {
  const [isLaunching, setIsLaunching] = useState(false);
  const [isAuthorizing, setIsAuthorizing] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const pollTimerRef = useRef<NodeJS.Timeout | null>(null);
  const copyTimerRef = useRef<NodeJS.Timeout | null>(null);
  const launchInFlightRef = useRef(false);
  const isMountedRef = useRef(true);
  const didNotifySuccessRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const notifyAuthSuccessOnce = useCallback((user: AuthUser) => {
    if (didNotifySuccessRef.current) return;
    didNotifySuccessRef.current = true;
    onAuthSuccess(user);
  }, [onAuthSuccess]);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    setIsAuthorizing(false);
  }, []);

  const checkAuthStatus = useCallback(async () => {
    try {
      const user = await fetchAuthMe();
      if (user && user.authenticated) {
        stopPolling();
        setAuthError(null);
        notifyAuthSuccessOnce(user);
        return true;
      }
    } catch {
      // Backend request error
    }
    return false;
  }, [stopPolling, notifyAuthSuccessOnce]);

  // Auto-check auth immediately when returning from browser login
  useEffect(() => {
    if (!isAuthorizing) return;
    const handleWindowFocus = () => {
      void checkAuthStatus();
    };
    window.addEventListener('focus', handleWindowFocus);
    return () => window.removeEventListener('focus', handleWindowFocus);
  }, [isAuthorizing, checkAuthStatus]);

  // Background polling while waiting for browser sign-in
  useEffect(() => {
    if (!isAuthorizing) return;

    const startTime = Date.now();
    pollTimerRef.current = setInterval(async () => {
      if (Date.now() - startTime > 600000) {
        stopPolling();
        setAuthError("Sign-in timed out or was not completed in the browser. Please try again.");
        return;
      }

      const succeeded = await checkAuthStatus();
      if (succeeded) {
        stopPolling();
      }
    }, 1500);

    return () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [isAuthorizing, checkAuthStatus, stopPolling]);

  const resolveGoogleOAuthUrl = useCallback(async (reuse = false): Promise<string | null> => {
    const res = await safeFetch(`${BASE_URL}/api/auth/oauth/start?reuse=${reuse ? 'true' : 'false'}`, {
      method: 'POST',
    });
    if (res.status === 503) {
      setAuthError("Unable to reach local LedgerVouch connector. Ensure backend is running.");
      return null;
    }
    if (res.ok) {
      try {
        const data = await res.json();
        if (data.oauth_url) return data.oauth_url;
      } catch {}
    }
    setAuthError("Unable to start Google sign-in. Please try again.");
    return null;
  }, []);

  const launchBrowserAuth = async (reuse: boolean) => {
    if (launchInFlightRef.current) return;
    launchInFlightRef.current = true;
    setAuthError(null);
    setCopiedLink(false);
    setIsLaunching(true);
    try {
      const oauthUrl = await resolveGoogleOAuthUrl(reuse);
      if (!oauthUrl || !isMountedRef.current) return;

      try {
        window.open(oauthUrl, '_blank');
      } catch (err) {
        console.warn("Failed to open browser:", err);
      }

      setIsAuthorizing(true);
    } finally {
      launchInFlightRef.current = false;
      if (isMountedRef.current) {
        setIsLaunching(false);
      }
    }
  };

  const handleLaunchGoogleAuth = () => launchBrowserAuth(false);
  const handleReopenBrowser = () => launchBrowserAuth(true);

  const handleCopySignInLink = async () => {
    setAuthError(null);
    const oauthUrl = await resolveGoogleOAuthUrl(true);
    if (!oauthUrl) return;

    try {
      await navigator.clipboard.writeText(oauthUrl);
      setCopiedLink(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedLink(false), 3000);
    } catch {
      setAuthError("Could not copy sign-in link to clipboard.");
    }
  };

  const handleCancelSignIn = () => {
    launchInFlightRef.current = false;
    setIsLaunching(false);
    stopPolling();
    setCopiedLink(false);
    setAuthError(null);
  };

  return (
    <div
      className={cn(
        "relative flex flex-col min-h-screen w-full items-center justify-center bg-[#FAF9F6] dark:bg-[#0e0e11] text-slate-900 dark:text-white p-6 font-sans select-none transition-colors",
        className
      )}
    >
      {/* Top 3-second toast notification on Copy */}
      {copiedLink && (
        <div className="fixed top-12 left-1/2 -translate-x-1/2 z-50 px-3.5 py-1.5 rounded-full bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700/80 text-slate-800 dark:text-zinc-200 text-xs font-medium shadow-lg flex items-center gap-1.5 animate-in fade-in slide-in-from-top-2 duration-150">
          <Check size={13} className="text-slate-600 dark:text-zinc-300 shrink-0" />
          <span>Copied sign-in link</span>
        </div>
      )}

      <div className="flex flex-col items-center w-full max-w-[340px] text-center">
        {/* LedgerVouch Brand Logo (auto-switches gradient in light mode / crisp white in dark mode) */}
        <div className="mb-4">
          <MashBrandIcon size={40} />
        </div>

        {!isAuthorizing ? (
          /* STATE 1: INITIAL SIGN-IN */
          <>
            <h1 className="text-[22px] sm:text-[24px] font-medium text-slate-900 dark:text-white tracking-tight mb-6">
              Welcome to LedgerVouch
            </h1>

            <button
              key="google-signin-btn"
              type="button"
              onClick={handleLaunchGoogleAuth}
              disabled={isLaunching}
              aria-busy={isLaunching}
              className="w-full h-11 rounded-full bg-white hover:bg-slate-50 border border-slate-300 dark:border-transparent dark:bg-zinc-100 dark:hover:bg-white text-slate-900 dark:text-zinc-950 text-[13px] font-medium transition-colors flex items-center justify-center gap-2.5 cursor-pointer disabled:opacity-75 disabled:cursor-wait shadow-sm active:scale-[0.99]"
            >
              {isLaunching ? (
                <>
                  <Loader2 size={15} className="animate-spin text-slate-700 dark:text-zinc-900 shrink-0" />
                  <span>Opening browser...</span>
                </>
              ) : (
                <>
                  {/* Google 4-Color G icon */}
                  <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24">
                    <path
                      fill="#4285F4"
                      d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.66-5.17 3.66-9.17z"
                    />
                    <path
                      fill="#34A853"
                      d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.1-6.72-4.93H1.25v3.15C3.26 21.36 7.33 24 12 24z"
                    />
                    <path
                      fill="#FBBC05"
                      d="M5.28 14.27c-.25-.72-.38-1.49-.38-2.27s.13-1.55.38-2.27V6.58H1.25C.45 8.18 0 9.99 0 12s.45 3.82 1.25 5.42l4.03-3.15z"
                    />
                    <path
                      fill="#EA4335"
                      d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.33 0 3.26 2.64 1.25 6.58l4.03 3.15c.95-2.83 3.6-4.98 6.72-4.98z"
                    />
                  </svg>
                  <span>Continue with Google</span>
                </>
              )}
            </button>
          </>
        ) : (
          /* STATE 2: WAITING FOR BROWSER SIGN-IN */
          <>
            <div className="mb-5 flex flex-col items-center gap-1.5" role="status" aria-live="polite">
              <div className="inline-flex items-center gap-2 text-[13px] font-medium text-slate-800 dark:text-zinc-200">
                <Loader2 size={15} className="animate-spin text-slate-600 dark:text-zinc-300 shrink-0" />
                <span>Waiting for browser sign-in...</span>
              </div>
              <p className="text-[12px] text-slate-500 dark:text-zinc-400">
                Complete Google sign-in in your browser, then return here.
              </p>
            </div>

            <button
              key="cancel-signin-btn"
              type="button"
              onClick={handleCancelSignIn}
              className="w-full h-11 rounded-full bg-transparent hover:bg-slate-100 dark:hover:bg-zinc-900 border border-slate-300 dark:border-zinc-800 text-slate-700 dark:text-zinc-200 text-[13px] font-medium transition-colors flex items-center justify-center cursor-pointer active:scale-[0.99]"
            >
              Cancel sign-in
            </button>

            <div className="mt-5 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-[12px] text-slate-500 dark:text-zinc-500">
              <span>Browser didn&apos;t open?</span>
              <button
                type="button"
                onClick={handleReopenBrowser}
                disabled={isLaunching}
                className="inline-flex items-center gap-1 text-slate-700 hover:text-slate-950 dark:text-zinc-300 dark:hover:text-white font-medium transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-wait"
              >
                <span>{isLaunching ? 'Opening...' : 'Open again'}</span>
              </button>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                onClick={handleCopySignInLink}
                className="inline-flex items-center gap-1 text-slate-700 hover:text-slate-950 dark:text-zinc-300 dark:hover:text-white font-medium transition-colors cursor-pointer"
              >
                <Copy size={12} className="shrink-0" />
                <span>Copy link</span>
              </button>
            </div>
          </>
        )}

        {authError && (
          <div className="mt-4 w-full p-2.5 rounded-lg bg-red-500/10 border border-red-500/20 text-red-600 dark:text-red-400 text-[11px] leading-tight text-center">
            {authError}
          </div>
        )}
      </div>
    </div>
  );
}
