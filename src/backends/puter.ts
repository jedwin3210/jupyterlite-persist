import { LabIcon } from '@jupyterlab/ui-components';

import { cloudIcon, exosphereIcon, jetstreamIcon } from '../icons';
import { IEntry, IFileStore, StoreError, StoreErrorCode } from '../store';
import { IBackend, IBackendContext, IConnection, Outcome } from './types';

export interface IPuterSettings {
  label: string;
  short?: string;
  icon?: LabIcon;
  description: string;
  guiOrigin: string;
  apiOrigin: string;
  puterJs: string;
  loadTimeoutMs?: number;
}

export const PUTER_PRESETS: Record<string, IPuterSettings> = {
  exosphere: {
    label: 'Exosphere Workspace',
    short: 'Exosphere',
    icon: exosphereIcon,
    description: 'Free account with your email. Have one already? Pick “Log In” in the window that opens.',
    guiOrigin: 'https://ws.exosphere.app',
    apiOrigin: 'https://api.ws.exosphere.app',
    puterJs: 'https://js.ws.exosphere.app/v2/'
  },
  jetstream: {
    label: 'Jetstream',
    short: 'Jetstream',
    icon: jetstreamIcon,
    description: 'Your js2.cloud files. Needs a Jetstream2 account.',
    guiOrigin: 'https://js2.cloud',
    apiOrigin: 'https://api.js2.cloud',
    puterJs: 'https://js.js2.cloud/v2/'
  }
};

const ACCOUNT_GATES: Record<string, string> = {
  requires_email_confirmation: 'confirm your email',
  requires_phone_verification: 'verify your phone number',
  requires_card_verification: 'verify a payment card',
  requires_password_change: 'change your password'
};

let loadedFrom: string | null = null;
let scriptLoad: Promise<any> | null = null;

function loadPuter(settings: IPuterSettings): Promise<any> {
  const g = globalThis as any;
  if (loadedFrom && loadedFrom !== settings.puterJs) {
    return Promise.reject(new StoreError(`Reload the page to use ${settings.label}`, 'error'));
  }
  if (!scriptLoad) {
    loadedFrom = settings.puterJs;
    g.PUTER_ORIGIN = settings.guiOrigin;
    g.PUTER_API_ORIGIN = settings.apiOrigin;
    scriptLoad = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = settings.puterJs;
      script.async = true;
      script.onload = () => {
        if (g.puter?.fs) {
          g.puter.quiet = true;
          resolve(g.puter);
        } else {
          reject(new StoreError(`${settings.label} did not load`, 'error'));
        }
      };
      script.onerror = () => {
        script.remove();
        loadedFrom = null;
        scriptLoad = null;
        reject(new StoreError(`Could not reach ${settings.label}`, 'network'));
      };
      document.head.append(script);
    });
    scriptLoad.catch(() => undefined);
  }
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new StoreError(`${settings.label} took too long to answer`, 'network')),
      settings.loadTimeoutMs ?? 10000
    )
  );
  return Promise.race([scriptLoad, timeout]);
}

function toStoreError(e: any, what: string): StoreError {
  if (e instanceof StoreError) {
    return e;
  }
  const code = e?.code ?? e?.error?.code;
  const status = e?.status ?? e?.error?.status;
  const message = e?.message ?? e?.error?.message ?? e?.msg ?? (typeof e === 'string' ? e : 'request failed');
  if (
    (typeof XMLHttpRequest !== 'undefined' && e instanceof XMLHttpRequest) ||
    status === 0 ||
    code === 'request_timeout' ||
    code === 'network_error' ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  ) {
    return new StoreError(`${what}: could not reach the server`, 'network');
  }
  if (status === 401 || code === 'token_auth_failed' || /authentication failed|unauthori[sz]ed/i.test(message)) {
    return new StoreError(`${what}: your sign-in expired`, 'auth');
  }
  let kind: StoreErrorCode = 'error';
  if (
    code === 'subject_does_not_exist' ||
    code === 'not_found' ||
    code === 'dest_does_not_exist' ||
    status === 404 ||
    /does not exist|not found/i.test(message)
  ) {
    kind = 'not_found';
  } else if (code === 'item_with_same_name_exists') {
    kind = 'exists';
  } else if (status === 401 || status === 403 || /forbidden|permission|access denied/i.test(message)) {
    kind = 'permission';
  } else if (e instanceof TypeError || /failed to fetch|network/i.test(message)) {
    kind = 'network';
  }
  return new StoreError(`${what}: ${message}`, kind);
}

const toMs = (t: unknown): number => {
  const n = Number(t);
  return !Number.isFinite(n) || n <= 0 ? 0 : n < 1e11 ? n * 1000 : n;
};

const toEntry = (item: any): IEntry => ({
  name: item?.name ?? '',
  isDir: !!item?.is_dir,
  size: item?.is_dir ? 0 : Number(item?.size ?? 0),
  modified: toMs(item?.modified),
  created: toMs(item?.created ?? item?.modified)
});

class PuterStore implements IFileStore {
  constructor(private puter: any, private root: string) {}

  private abs(p: string): string {
    return p ? `${this.root}/${p}` : this.root;
  }

  private async call<T>(what: string, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e: any) {
        const status = e?.status ?? e?.error?.status;
        const code = e?.code ?? e?.error?.code;
        const retry =
          attempt === 0 &&
          (status === 429 || code === 'too_many_requests' || (status >= 500 && status < 600));
        if (!retry) {
          throw toStoreError(e, what);
        }
        await new Promise(r => setTimeout(r, 1500));
      }
    }
  }

  async list(dir: string): Promise<IEntry[]> {
    const items = await this.call(`list ${dir || '/'}`, () => this.puter.fs.readdir(this.abs(dir)));
    return (Array.isArray(items) ? items : (items as any)?.items ?? []).map(toEntry);
  }

  async stat(p: string): Promise<IEntry> {
    return toEntry(await this.call(`stat ${p}`, () => this.puter.fs.stat(this.abs(p))));
  }

  read(p: string): Promise<Blob> {
    return this.call(`read ${p}`, () => this.puter.fs.read(this.abs(p)));
  }

  async write(p: string, data: Blob): Promise<IEntry> {
    const item = await this.call(`save ${p}`, () =>
      this.puter.fs.write(this.abs(p), data, {
        overwrite: true,
        dedupeName: false,
        createMissingParents: true
      })
    );
    return { ...toEntry(item), size: Number((item as any)?.size ?? data.size), modified: toMs((item as any)?.modified) || Date.now() };
  }

  async mkdir(p: string): Promise<IEntry> {
    const item = await this.call(`create folder ${p}`, () =>
      this.puter.fs.mkdir(this.abs(p), { createMissingParents: true, overwrite: false, dedupeName: false })
    );
    return { ...toEntry(item), isDir: true, modified: toMs((item as any)?.modified) || Date.now() };
  }

  async remove(p: string): Promise<void> {
    await this.call(`delete ${p}`, () => this.puter.fs.delete(this.abs(p), { recursive: true }));
  }

  async move(from: string, to: string): Promise<IEntry> {
    const i = to.lastIndexOf('/');
    const destDir = i < 0 ? '' : to.slice(0, i);
    const newName = to.slice(i + 1);
    const item = await this.call(`rename ${from}`, () =>
      this.puter.fs.move(this.abs(from), this.abs(destDir), { newName, overwrite: false })
    );
    const moved = (item as any)?.moved ?? item;
    return moved?.is_dir !== undefined ? toEntry(moved) : this.stat(to);
  }
}

export class PuterBackend implements IBackend {
  readonly icon: LabIcon;
  readonly label: string;
  readonly short: string;
  readonly provider: string;
  readonly description: string;

  private settings: IPuterSettings;

  constructor(readonly id: string, private ctx: IBackendContext, settings: IPuterSettings) {
    this.settings = settings;
    this.icon = settings.icon ?? cloudIcon;
    this.label = settings.label;
    this.short = settings.short ?? settings.label;
    this.provider = this.short;
    this.description = settings.description;
  }

  unsupportedReason(): string | null {
    return null;
  }

  needsReload(): boolean {
    return loadedFrom !== null && loadedFrom !== this.settings.puterJs;
  }

  prepare(): void {
    if (!this.needsReload()) {
      void loadPuter(this.settings).catch(() => undefined);
    }
  }

  async resume(): Promise<Outcome | null> {
    const puter = await loadPuter(this.settings);
    if (!puter.auth.isSignedIn()) {
      return this.signInAction();
    }
    return this.afterSignIn(puter);
  }

  async connect(): Promise<Outcome> {
    const puter = await loadPuter(this.settings);
    if (!puter.auth.isSignedIn()) {
      await puter.auth.signIn().catch((e: any) => {
        const msg = `${e?.msg ?? e?.message ?? e?.error ?? ''}`;
        throw new StoreError(
          /close|cancel/i.test(msg) || !msg ? 'Sign-in was closed before it finished' : `Sign-in failed: ${msg}`,
          'error'
        );
      });
      if (!puter.auth.isSignedIn()) {
        throw new StoreError('Sign-in did not finish', 'error');
      }
    }
    return this.afterSignIn(puter);
  }

  async disconnect(): Promise<void> {
    const puter = (globalThis as any).puter;
    try {
      await puter?.auth?.signOut?.();
    } catch {
      // already signed out
    }
  }

  private signInAction(): Outcome {
    return {
      label: `Sign in to ${this.short}`,
      hint: `Sign in to keep saving to ${this.label}. Until then your work is saved in this browser.`,
      run: () => this.connect()
    };
  }

  private async afterSignIn(puter: any): Promise<Outcome> {
    const user = await puter.auth.getUser().catch((e: any) => {
      throw toStoreError(e, 'Could not read your account');
    });
    const gate = Object.keys(ACCOUNT_GATES).find(k => user?.[k]);
    if (gate) {
      await this.disconnect();
      throw new StoreError(
        `Your ${this.label} account isn't ready yet: ${ACCOUNT_GATES[gate]} at ${this.settings.guiOrigin}, then try again.`,
        'permission'
      );
    }
    const root = `/${user.username}/${this.ctx.folder}`;
    const ok = await puter.fs.stat(root).then((i: any) => !!i?.is_dir, () => false);
    if (ok) {
      return this.connection(puter, user.username, root);
    }
    return {
      label: `Allow access to ${this.short}`,
      hint: `${this.label} will ask you to let this site use the ${this.ctx.folder} folder.`,
      run: async () => {
        const granted = await puter.ui
          .requestPermission({ permissions: [`fs:${root}:write`], create: 'dir' })
          .catch((e: any) => {
            throw toStoreError(e, 'The permission request failed');
          });
        if (!granted) {
          throw new StoreError(`Access to ~/${this.ctx.folder} was not allowed`, 'permission');
        }
        return this.connection(puter, user.username, root);
      }
    };
  }

  private connection(puter: any, username: string, root: string): IConnection {
    return {
      store: new PuterStore(puter, root),
      account: username,
      location: `~/${this.ctx.folder}`,
      detail: `Signed in as ${username} · saving to ~/${this.ctx.folder}`
    };
  }
}
