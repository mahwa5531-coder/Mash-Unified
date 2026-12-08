// Global custom declarations
declare global {
  interface BackendStatusPayload {
    status: 'starting' | 'ready' | 'restarting' | 'error';
    port?: number;
  }

  interface Window {
    electronAPI?: {
      minimize: () => void;
      maximize: () => void;
      close: () => void;
      isMaximized: () => boolean;
      onMaximizeChange: (callback: (isMaximized: boolean) => void) => () => void;
      openPath: (path: string) => Promise<string | undefined>;
      exportPdf?: (payload: { html: string; defaultFilename: string }) => Promise<{ ok: boolean; filePath?: string; canceled?: boolean; error?: string }>;
      exportPortableMarkdown?: (payload: {
        markdown: string;
        defaultFilename: string;
        charts: Array<{ filename: string; base64: string }>;
      }) => Promise<{ ok: boolean; filePath?: string; canceled?: boolean; error?: string }>;
      getPathForFile: (file: File) => string | null;
      restartAndInstall: () => void;
      selectFolder?: () => Promise<string | null>;
      getBackendStatus?: () => BackendStatusPayload;
      onBackendStatus?: (callback: (data: BackendStatusPayload) => void) => () => void;
      onUpdateDownloading: (callback: (data: { progress: number }) => void) => () => void;
      onUpdateReady: (callback: (data: { version: string }) => void) => () => void;
    };
    __MASH_DESKTOP__?: {
      apiUrl: string;
      platform: string;
      isDesktop: boolean;
      version?: string;
      selectFolder?: () => Promise<string | null>;
    };
  }
}

export {};
