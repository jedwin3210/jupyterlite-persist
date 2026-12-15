import { IPersistConfig } from '../config';
import { GitHubBackend } from './github';
import { GoogleDriveBackend } from './google-drive';
import { LocalFolderBackend } from './local-folder';
import { IPuterSettings, PUTER_PRESETS, PuterBackend } from './puter';
import { IBackend, IBackendContext } from './types';

export * from './types';

const KNOWN = ['github', 'google-drive', 'local-folder', ...Object.keys(PUTER_PRESETS)];

const REQUIRED: Record<string, string[]> = {
  github: ['clientId', 'appSlug', 'relay'],
  'google-drive': ['clientId']
};

export function createBackends(
  config: IPersistConfig,
  shared: Omit<IBackendContext, 'folder' | 'settings'>
): IBackend[] {
  const ids = config.backends === 'all' ? KNOWN : config.backends;
  const out: IBackend[] = [];
  for (const id of new Set(ids)) {
    const settings = config.settings[id] ?? {};
    const ctx: IBackendContext = { ...shared, folder: settings.folder ?? config.folder, settings };
    const missing = (REQUIRED[id] ?? []).filter(key => typeof settings[key] !== 'string' || !settings[key]);
    if (missing.length) {
      if (config.backends === 'all') {
        continue;
      }
      console.warn(`jupyterlite-persist: "${id}" needs ${missing.join(', ')} in jupyter-lite.json, so it was skipped`);
      continue;
    }
    if (id === 'github') {
      out.push(new GitHubBackend(ctx));
    } else if (id === 'google-drive') {
      out.push(new GoogleDriveBackend(ctx));
    } else if (id === 'local-folder') {
      out.push(new LocalFolderBackend(ctx));
    } else if (id in PUTER_PRESETS || (settings.guiOrigin && settings.apiOrigin && settings.puterJs)) {
      const { icon: _ignored, ...overrides } = settings;
      const preset: Partial<IPuterSettings> = PUTER_PRESETS[id] ?? {};
      out.push(
        new PuterBackend(id, ctx, {
          label: id,
          description: '',
          ...preset,
          ...overrides
        } as IPuterSettings)
      );
    } else {
      console.warn(`jupyterlite-persist: unknown storage option "${id}" was skipped`);
    }
  }
  return out;
}
