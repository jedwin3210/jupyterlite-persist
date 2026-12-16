import { googleDriveIcon } from '../icons';
import { basename, dirname, join } from '../paths';
import { IEntry, IFileStore, StoreError, isAuthError, isNotFound } from '../store';
import { IBackend, IBackendContext, IConnection, Outcome } from './types';

const GIS_URL = 'https://accounts.google.com/gsi/client';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,mimeType,size,modifiedTime,createdTime';
const ROOT_KEY = 'jlp_root';

interface IToken {
  value: string;
  expires: number;
}

interface IDriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  createdTime?: string;
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const quote = (s: string): string => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

const isFolder = (f: IDriveFile): boolean => f.mimeType === FOLDER;

const toEntry = (f: IDriveFile): IEntry => ({
  name: f.name,
  isDir: isFolder(f),
  size: isFolder(f) ? 0 : Number(f.size ?? 0),
  modified: Date.parse(f.modifiedTime ?? '') || 0,
  created: Date.parse(f.createdTime ?? '') || undefined
});

let gisLoad: Promise<any> | null = null;

function loadGis(timeoutMs = 10000): Promise<any> {
  const g = globalThis as any;
  if (g.google?.accounts?.oauth2) {
    return Promise.resolve(g.google.accounts.oauth2);
  }
  if (!gisLoad) {
    gisLoad = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = GIS_URL;
      script.async = true;
      script.onload = () =>
        g.google?.accounts?.oauth2
          ? resolve(g.google.accounts.oauth2)
          : reject(new StoreError('Google sign-in did not load', 'error'));
      script.onerror = () => {
        script.remove();
        gisLoad = null;
        reject(new StoreError('Could not reach Google', 'network'));
      };
      document.head.append(script);
    });
    gisLoad.catch(() => undefined);
  }
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new StoreError('Google took too long to answer', 'network')), timeoutMs)
  );
  return Promise.race([gisLoad, timeout]);
}

class DriveApi {
  constructor(private token: () => string | null) {}

  async call(url: string, init: RequestInit, what: string): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const token = this.token();
      if (!token) {
        throw new StoreError(`${what}: your Google sign-in expired`, 'auth');
      }
      let res: Response;
      try {
        res = await fetch(url, {
          ...init,
          cache: 'no-store',
          credentials: 'omit',
          headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` }
        });
      } catch {
        throw new StoreError(`${what}: could not reach Google Drive`, 'network');
      }
      if (res.ok) {
        return res;
      }
      let reason = '';
      let detail = '';
      try {
        const body = await res.json();
        reason = body?.error?.errors?.[0]?.reason ?? '';
        detail = body?.error?.message ?? '';
      } catch {
        detail = res.statusText;
      }
      const limited =
        res.status === 429 || (res.status === 403 && /rateLimitExceeded/i.test(reason));
      if ((limited || res.status >= 500) && attempt < 4) {
        await sleep(2 ** attempt * 500 + Math.random() * 500);
        continue;
      }
      const text = `${what}: ${detail || `error ${res.status}`}`;
      if (res.status === 401) {
        throw new StoreError(`${what}: your Google sign-in expired`, 'auth');
      }
      if (res.status === 404) {
        throw new StoreError(text, 'not_found');
      }
      if (limited || res.status >= 500) {
        throw new StoreError(text, 'network');
      }
      if (res.status === 403) {
        throw new StoreError(
          reason === 'storageQuotaExceeded' ? `${what}: your Google Drive is full` : text,
          'permission'
        );
      }
      throw new StoreError(text, res.status === 400 ? 'bad_request' : 'error');
    }
  }

  async json<T = any>(url: string, init: RequestInit, what: string): Promise<T> {
    return (await this.call(url, init, what)).json();
  }

  metadata<T = any>(url: string, method: string, body: unknown, what: string): Promise<T> {
    return this.json<T>(
      url,
      { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      what
    );
  }
}

class DriveStore implements IFileStore {
  private files = new Map<string, IDriveFile>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private api: DriveApi, private root: IDriveFile) {
    this.files.set('', root);
  }

  async list(dir: string): Promise<IEntry[]> {
    const folder = await this.resolve(dir);
    if (!folder || !isFolder(folder)) {
      throw new StoreError(`list ${dir || '/'}: not found`, 'not_found');
    }
    return (await this.refresh(dir, folder)).map(toEntry);
  }

  async stat(path: string): Promise<IEntry> {
    if (!path) {
      return toEntry(this.root);
    }
    const parent = await this.resolve(dirname(path));
    const found = parent && isFolder(parent) ? (await this.refresh(dirname(path), parent)).find(f => f.name === basename(path)) : null;
    if (!found) {
      throw new StoreError(`stat ${path}: not found`, 'not_found');
    }
    return toEntry(found);
  }

  async read(path: string): Promise<Blob> {
    const file = await this.resolve(path);
    if (!file || isFolder(file)) {
      throw new StoreError(`read ${path}: not found`, 'not_found');
    }
    return (await this.api.call(`${API}/files/${file.id}?alt=media`, {}, `read ${path}`)).blob();
  }

  write(path: string, data: Blob): Promise<IEntry> {
    return this.serial(async () => {
      const existing = await this.resolve(path);
      if (existing && isFolder(existing)) {
        throw new StoreError(`save ${path}: a folder has that name`, 'exists');
      }
      const type = data.type || 'application/octet-stream';
      if (existing) {
        try {
          const updated = await this.api.json<IDriveFile>(
            `${UPLOAD}/files/${existing.id}?uploadType=media&fields=${FIELDS}`,
            { method: 'PATCH', headers: { 'Content-Type': type }, body: data },
            `save ${path}`
          );
          this.files.set(path, updated);
          return toEntry(updated);
        } catch (e) {
          if (!isNotFound(e)) {
            throw e;
          }
          this.forget(path);
        }
      }
      const parent = await this.mkdirp(dirname(path));
      const boundary = `jlp${crypto.getRandomValues(new Uint32Array(2)).join('')}`;
      const meta = JSON.stringify({ name: basename(path), parents: [parent.id] });
      const body = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`,
        `--${boundary}\r\nContent-Type: ${type}\r\n\r\n`,
        data,
        `\r\n--${boundary}--`
      ]);
      const created = await this.api.json<IDriveFile>(
        `${UPLOAD}/files?uploadType=multipart&fields=${FIELDS}`,
        { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body },
        `save ${path}`
      );
      this.files.set(path, created);
      return toEntry(created);
    });
  }

  mkdir(path: string): Promise<IEntry> {
    return this.serial(async () => toEntry(await this.mkdirp(path)));
  }

  remove(path: string): Promise<void> {
    return this.serial(async () => {
      const file = await this.resolve(path);
      if (!file) {
        throw new StoreError(`delete ${path}: not found`, 'not_found');
      }
      await this.api.metadata(`${API}/files/${file.id}?fields=id`, 'PATCH', { trashed: true }, `delete ${path}`);
      this.forget(path);
    });
  }

  move(from: string, to: string): Promise<IEntry> {
    return this.serial(async () => {
      const file = await this.resolve(from);
      const oldParent = await this.resolve(dirname(from));
      if (!file || !oldParent) {
        throw new StoreError(`rename ${from}: not found`, 'not_found');
      }
      const newParent = await this.mkdirp(dirname(to));
      const params = new URLSearchParams({ fields: FIELDS });
      if (newParent.id !== oldParent.id) {
        params.set('addParents', newParent.id);
        params.set('removeParents', oldParent.id);
      }
      const moved = await this.api.metadata<IDriveFile>(
        `${API}/files/${file.id}?${params}`,
        'PATCH',
        { name: basename(to) },
        `rename ${from}`
      );
      this.forget(from);
      this.files.set(to, moved);
      return toEntry(moved);
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async resolve(path: string): Promise<IDriveFile | null> {
    const known = this.files.get(path);
    if (known) {
      return known;
    }
    const parent = await this.resolve(dirname(path));
    if (!parent || !isFolder(parent)) {
      return null;
    }
    await this.refresh(dirname(path), parent);
    return this.files.get(path) ?? null;
  }

  private async refresh(dir: string, folder: IDriveFile): Promise<IDriveFile[]> {
    const all: IDriveFile[] = [];
    let pageToken = '';
    do {
      const params = new URLSearchParams({
        q: `'${quote(folder.id)}' in parents and trashed = false`,
        fields: `nextPageToken,files(${FIELDS})`,
        pageSize: '1000',
        spaces: 'drive'
      });
      if (pageToken) {
        params.set('pageToken', pageToken);
      }
      const page = await this.api.json<{ files?: IDriveFile[]; nextPageToken?: string }>(
        `${API}/files?${params}`,
        {},
        `list ${dir || '/'}`
      );
      all.push(...(page.files ?? []));
      pageToken = page.nextPageToken ?? '';
    } while (pageToken);
    const byName = new Map<string, IDriveFile>();
    for (const f of all) {
      const prev = byName.get(f.name);
      if (!prev || newer(f, prev)) {
        byName.set(f.name, f);
      }
    }
    for (const key of [...this.files.keys()]) {
      if (key && dirname(key) === dir && !byName.has(basename(key))) {
        this.forget(key);
      }
    }
    for (const f of byName.values()) {
      this.files.set(join(dir, f.name), f);
    }
    return [...byName.values()];
  }

  private async mkdirp(path: string): Promise<IDriveFile> {
    if (!path) {
      return this.root;
    }
    const found = await this.resolve(path);
    if (found) {
      if (!isFolder(found)) {
        throw new StoreError(`create folder ${path}: a file has that name`, 'exists');
      }
      return found;
    }
    const parent = await this.mkdirp(dirname(path));
    const created = await this.api.metadata<IDriveFile>(
      `${API}/files?fields=${FIELDS}`,
      'POST',
      { name: basename(path), mimeType: FOLDER, parents: [parent.id] },
      `create folder ${path}`
    );
    this.files.set(path, created);
    return created;
  }

  private forget(path: string): void {
    for (const key of [...this.files.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) {
        this.files.delete(key);
      }
    }
  }
}

function newer(a: IDriveFile, b: IDriveFile): boolean {
  const ta = Date.parse(a.modifiedTime ?? '') || 0;
  const tb = Date.parse(b.modifiedTime ?? '') || 0;
  return ta !== tb ? ta > tb : a.id > b.id;
}

async function findRoot(api: DriveApi, folder: string): Promise<IDriveFile> {
  const params = new URLSearchParams({
    q: `mimeType = '${FOLDER}' and appProperties has { key='${ROOT_KEY}' and value='${quote(folder)}' } and trashed = false`,
    fields: `files(${FIELDS})`,
    orderBy: 'createdTime',
    pageSize: '10',
    spaces: 'drive'
  });
  const found = await api.json<{ files?: IDriveFile[] }>(`${API}/files?${params}`, {}, 'find your folder');
  if (found.files?.length) {
    return found.files[0];
  }
  return api.metadata<IDriveFile>(
    `${API}/files?fields=${FIELDS}`,
    'POST',
    { name: folder, mimeType: FOLDER, parents: ['root'], appProperties: { [ROOT_KEY]: folder } },
    'create your folder'
  );
}

export class GoogleDriveBackend implements IBackend {
  readonly id = 'google-drive';
  readonly label = 'Google Drive';
  readonly short = 'Drive';
  readonly provider = 'Google';
  readonly description: string;
  readonly icon = googleDriveIcon;

  private client: any = null;
  private memory: IToken | null = null;
  private waiting: { resolve(t: IToken): void; reject(e: unknown): void } | null = null;

  constructor(private ctx: IBackendContext) {
    this.description = `Saves to a “${ctx.folder}” folder in your Google Drive. This site can only see files it creates there.`;
  }

  unsupportedReason(): string | null {
    return null;
  }

  prepare(): void {
    void this.init().catch(() => undefined);
  }

  async resume(): Promise<Outcome | null> {
    if (this.token()) {
      try {
        return await this.open();
      } catch (e) {
        if (!isAuthError(e)) {
          throw e;
        }
        this.setToken(null);
      }
    }
    const last = this.read('google-account');
    return {
      label: 'Sign in to Drive',
      hint: last
        ? `Last used here by ${last}. Not you? Sign in with your own Google account, or pick “This browser”.`
        : 'Google asks you to sign in on each visit. Until then your work is saved in this browser.',
      run: () => this.connect()
    };
  }

  async connect(): Promise<Outcome> {
    await this.requestToken();
    return this.open();
  }

  async disconnect(): Promise<void> {
    const token = this.token();
    this.setToken(null);
    this.remove('google-account');
    this.setSession(false);
    if (token) {
      const oauth2 = (globalThis as any).google?.accounts?.oauth2;
      oauth2?.revoke?.(token, () => undefined);
    }
  }

  private async init(): Promise<any> {
    if (this.client) {
      return this.client;
    }
    const oauth2 = await loadGis();
    this.client = oauth2.initTokenClient({
      client_id: this.ctx.settings.clientId,
      scope: SCOPE,
      callback: (resp: any) => {
        const waiting = this.waiting;
        this.waiting = null;
        if (!waiting) {
          return;
        }
        if (resp?.error || !resp?.access_token) {
          waiting.reject(new StoreError(`Google sign-in failed: ${resp?.error_description ?? resp?.error ?? 'no access'}`, 'error'));
          return;
        }
        if (!oauth2.hasGrantedAllScopes(resp, SCOPE)) {
          waiting.reject(
            new StoreError('Google Drive access was not allowed. Tick the box that lets this site see the files it creates.', 'permission')
          );
          return;
        }
        const token = { value: resp.access_token, expires: Date.now() + Number(resp.expires_in ?? 3600) * 1000 };
        this.setToken(token);
        waiting.resolve(token);
      },
      error_callback: (err: any) => {
        const waiting = this.waiting;
        this.waiting = null;
        waiting?.reject(
          new StoreError(
            err?.type === 'popup_failed_to_open'
              ? 'Your browser blocked the Google sign-in window. Allow pop-ups for this site and try again.'
              : 'Sign-in was closed before it finished',
            'error'
          )
        );
      }
    });
    return this.client;
  }

  private async requestToken(): Promise<IToken> {
    const client = this.client ?? (await this.init());
    this.waiting?.reject(new StoreError('Sign-in was restarted', 'error'));
    return new Promise<IToken>((resolve, reject) => {
      this.waiting = { resolve, reject };
      const hint = this.inSession() ? this.read('google-account') : null;
      client.requestAccessToken(hint ? { prompt: '', login_hint: hint } : { prompt: 'select_account' });
    });
  }

  private async open(): Promise<IConnection> {
    const api = new DriveApi(() => this.token());
    const about = await api.json<{ user?: { emailAddress?: string } }>(
      `${API}/about?fields=user(emailAddress)`,
      {},
      'read your account'
    );
    const email = about.user?.emailAddress ?? 'Google account';
    this.write('google-account', email);
    this.setSession(true);
    const root = await findRoot(api, this.ctx.folder);
    return {
      store: new DriveStore(api, root),
      checkpoints: this.ctx.checkpoints(`google-drive:${email}`),
      account: email,
      location: this.ctx.folder,
      detail: `Signed in as ${email} · saving to My Drive/${this.ctx.folder}`
    };
  }

  private token(): string | null {
    let raw = this.memory;
    if (!raw) {
      try {
        raw = JSON.parse(sessionStorage.getItem(this.key('google-token')) || 'null') as IToken | null;
      } catch {
        raw = null;
      }
    }
    return raw && raw.expires - 60_000 > Date.now() ? raw.value : null;
  }

  private setToken(token: IToken | null): void {
    this.memory = token;
    try {
      if (token) {
        sessionStorage.setItem(this.key('google-token'), JSON.stringify(token));
      } else {
        sessionStorage.removeItem(this.key('google-token'));
      }
    } catch {
      return;
    }
  }

  private inSession(): boolean {
    try {
      return sessionStorage.getItem(this.key('google-session')) === '1';
    } catch {
      return false;
    }
  }

  private setSession(on: boolean): void {
    try {
      if (on) {
        sessionStorage.setItem(this.key('google-session'), '1');
      } else {
        sessionStorage.removeItem(this.key('google-session'));
      }
    } catch {
      return;
    }
  }

  private key(name: string): string {
    return `${this.ctx.keyPrefix}:${name}`;
  }

  private read(name: string): string | null {
    try {
      return localStorage.getItem(this.key(name));
    } catch {
      return null;
    }
  }

  private write(name: string, value: string): void {
    try {
      localStorage.setItem(this.key(name), value);
    } catch {
      return;
    }
  }

  private remove(name: string): void {
    try {
      localStorage.removeItem(this.key(name));
    } catch {
      return;
    }
  }
}
