// File content: LRU-cached reads, in-flight dedup, paged Excel access.

import { BASE_URL, safeFetch } from './client';
import { normalizePath } from '@/utils/normalizePath';

// Client-side in-memory cache with LRU eviction: keeps active working-set tabs instantly accessible with 0ms network latency
export const MAX_FILE_CACHE_SIZE = 25;
const fileContentMemoryCache = new Map<string, string>();
const fileTruncationMemoryCache = new Map<string, boolean>();
const fileEtagMemoryCache = new Map<string, string>();
const inFlightFileFetches = new Map<string, Promise<string>>();

export function makeCacheKey(filePath: string, sessionId?: string): string {
  const clean = normalizePath(filePath);
  const isAbs = clean.startsWith('/') || /^[a-zA-Z]:[/\\]/.test(clean);
  if (!isAbs && sessionId) {
    return `${sessionId}:${clean}`;
  }
  return clean;
}

export function cacheFileContent(cacheKey: string, content: string, isTruncated: boolean = false, etag?: string): void {
  if (fileContentMemoryCache.has(cacheKey)) {
    fileContentMemoryCache.delete(cacheKey);
    fileTruncationMemoryCache.delete(cacheKey);
    fileEtagMemoryCache.delete(cacheKey);
  } else if (fileContentMemoryCache.size >= MAX_FILE_CACHE_SIZE) {
    const oldestKey = fileContentMemoryCache.keys().next().value;
    if (oldestKey) {
      fileContentMemoryCache.delete(oldestKey);
      fileTruncationMemoryCache.delete(oldestKey);
      fileEtagMemoryCache.delete(oldestKey);
    }
  }
  fileContentMemoryCache.set(cacheKey, content);
  fileTruncationMemoryCache.set(cacheKey, isTruncated);
  if (etag) fileEtagMemoryCache.set(cacheKey, etag);
}

export function getCachedFileSignature(filePath: string, sessionId?: string): string | undefined {
  return fileEtagMemoryCache.get(makeCacheKey(filePath, sessionId));
}

export function extractResponseSignature(res: Response, fallbackLength?: number): string {
  const etag = res.headers.get('etag');
  if (etag) return etag;
  const lastMod = res.headers.get('last-modified') || '';
  const len = res.headers.get('content-length') || (fallbackLength !== undefined ? String(fallbackLength) : '');
  return lastMod || len ? `${lastMod}:${len}` : '';
}

export async function getRemoteFileSignature(filePath: string, sessionId?: string, isRaw: boolean = false): Promise<string | null> {
  const cleanKey = normalizePath(filePath);
  const qs = sessionId ? `&session_id=${encodeURIComponent(sessionId)}` : '';
  const url = `${BASE_URL}/files/content?path=${encodeURIComponent(cleanKey)}${isRaw ? '&raw=true' : ''}${qs}`;
  const res = await safeFetch(url, { method: 'HEAD', cache: 'no-store' });
  if (!res.ok) return null;
  const sig = extractResponseSignature(res);
  return sig || null;
}

export function subscribeFocusRefresh(onFocus: () => void, delayMs: number = 250): () => void {
  if (typeof window === 'undefined') return () => {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  const trigger = () => {
    if (document.hidden) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(onFocus, delayMs);
  };
  window.addEventListener('focus', trigger);
  document.addEventListener('visibilitychange', trigger);
  return () => {
    if (timer) clearTimeout(timer);
    window.removeEventListener('focus', trigger);
    document.removeEventListener('visibilitychange', trigger);
  };
}

export function getFileContentFromCache(filePath: string, sessionId?: string): string | undefined {
  const cacheKey = makeCacheKey(filePath, sessionId);
  return fileContentMemoryCache.get(cacheKey);
}

export function isFileTruncatedFromCache(filePath: string, sessionId?: string): boolean {
  const cacheKey = makeCacheKey(filePath, sessionId);
  return fileTruncationMemoryCache.get(cacheKey) ?? false;
}

export function invalidateFileCache(filePath?: string, sessionId?: string): void {
  if (filePath) {
    const cacheKey = makeCacheKey(filePath, sessionId);
    const cleanKey = normalizePath(filePath);
    fileContentMemoryCache.delete(cacheKey);
    fileTruncationMemoryCache.delete(cacheKey);
    fileEtagMemoryCache.delete(cacheKey);
    inFlightFileFetches.delete(cacheKey);
    if (cacheKey !== cleanKey) {
      fileContentMemoryCache.delete(cleanKey);
      fileTruncationMemoryCache.delete(cleanKey);
      fileEtagMemoryCache.delete(cleanKey);
      inFlightFileFetches.delete(cleanKey);
    }
  } else {
    fileContentMemoryCache.clear();
    fileTruncationMemoryCache.clear();
    fileEtagMemoryCache.clear();
    inFlightFileFetches.clear();
  }
}

export async function fetchFileContent(filePath: string, sessionId?: string, bypassCache: boolean = false): Promise<string> {
  const cleanKey = normalizePath(filePath);
  const cacheKey = makeCacheKey(filePath, sessionId);

  if (!bypassCache && fileContentMemoryCache.has(cacheKey)) {
    return fileContentMemoryCache.get(cacheKey)!;
  }
  if (!bypassCache && inFlightFileFetches.has(cacheKey)) {
    return inFlightFileFetches.get(cacheKey)!;
  }

  const fetchPromise = (async () => {
    try {
      const isCsv = /\.csv$/i.test(cleanKey);
      const qs = sessionId ? `&session_id=${encodeURIComponent(sessionId)}` : '';
      const url = `${BASE_URL}/files/content?path=${encodeURIComponent(cleanKey)}${qs}${isCsv ? '&raw=true' : ''}`;
      const res = await safeFetch(url, { cache: 'no-store' });
      if (!res.ok) {
        try {
          const errData = await res.json();
          if (errData && errData.detail) {
            return String(errData.detail);
          }
        } catch {}
        if (res.status === 404) {
          return `File '${cleanKey}' not found on local disk.`;
        }
        if (res.status === 403) {
          return "Access denied: permission denied by operating system.";
        }
        return "Failed to load file content.";
      }
      const sig = extractResponseSignature(res);
      if (isCsv) {
        const csvContent = await res.text();
        cacheFileContent(cacheKey, csvContent, false, sig);
        return csvContent;
      }
      const isBinaryMedia = /\.(png|jpg|jpeg|svg|gif|webp|ico|bmp|pdf)$/i.test(cleanKey);
      if (isBinaryMedia) {
        cacheFileContent(cacheKey, "", false, sig);
        return "";
      }
      const data = await res.json();
      if (data.type === 'excel') {
        const serialized = JSON.stringify(data);
        cacheFileContent(cacheKey, serialized, false, sig);
        return serialized;
      }
      const content = data.content !== undefined ? data.content : "";
      if (data.error || content.includes('not found on local disk')) {
        return content || "File not found on local disk.";
      }
      const isTruncated = Boolean(data.is_truncated);
      cacheFileContent(cacheKey, content, isTruncated, sig);
      return content;
    } catch (err) {
      console.warn("Failed to fetch file content:", err);
      return "Error fetching file content.";
    } finally {
      inFlightFileFetches.delete(cacheKey);
    }
  })();

  inFlightFileFetches.set(cacheKey, fetchPromise);
  return fetchPromise;
}

export async function openSystemFile(filePath: string, sessionId?: string): Promise<boolean> {
  try {
    const res = await safeFetch(`${BASE_URL}/api/system/open-file`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_path: filePath, session_id: sessionId }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data.status === 'success';
  } catch (err) {
    console.warn("Failed to open file in system application:", err);
    return false;
  }
}
