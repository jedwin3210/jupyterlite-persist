import { PageConfig } from '@jupyterlab/coreutils';

export interface IPersistConfig {
  backends: string[] | 'all';
  folder: string;
  startWaitMs: number;
  copyCourse: boolean;
  privacy: string | null;
  settings: Record<string, Record<string, any>>;
}

export function readConfig(): IPersistConfig {
  let raw: any = PageConfig.getOption('persist');
  if (typeof raw === 'string') {
    try {
      raw = raw ? JSON.parse(raw) : {};
    } catch {
      console.warn('jupyterlite-persist: "persist" in jupyter-lite.json is not valid JSON');
      raw = {};
    }
  }
  if (!raw || typeof raw !== 'object') {
    raw = {};
  }
  const { backends, folder, startWaitMs, copyCourse, privacy, ...settings } = raw;
  return {
    backends:
      backends === 'all'
        ? 'all'
        : Array.isArray(backends)
          ? backends.filter((b: unknown): b is string => typeof b === 'string')
          : [],
    folder: typeof folder === 'string' && folder.trim() ? folder.trim().replace(/^\/+|\/+$/g, '') : 'JupyterLite',
    startWaitMs: Number.isFinite(Number(startWaitMs)) ? Number(startWaitMs) : 8000,
    copyCourse: copyCourse === true,
    privacy: typeof privacy === 'string' && /^https?:\/\//.test(privacy) ? privacy : null,
    settings
  };
}
