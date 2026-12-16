import { Contents, ServerConnection } from '@jupyterlab/services';
import { ISignal, Signal } from '@lumino/signaling';

import { modelToBlob, normalize } from './paths';
import { StoreDrive } from './store-drive';
import { isAuthError, isNotFound, isUnreachable } from './store';

export interface IPendingEntry {
  path: string;
  base?: number | null;
  since: number;
  stamp?: string;
}

export interface IFlushResult {
  sent: string[];
  copies: string[];
  failed: string[];
  skipped: string[];
}

export type LostReason = 'auth' | 'network';

function stored(fn: () => void): void {
  try {
    fn();
  } catch {
    return;
  }
}

export class SwitchDrive implements Contents.IDrive {
  readonly browser: Contents.IDrive;

  private _current: Contents.IDrive;
  private _remote: StoreDrive | null = null;
  private _baseKey: string;
  private _scope: string | null = null;
  private _flushing = false;
  private _requeued = new Set<string>();
  private _fileChanged = new Signal<Contents.IDrive, Contents.IChangedArgs>(this);
  private _pendingChanged = new Signal<this, number>(this);
  private _flushed = new Signal<this, IFlushResult>(this);
  private _lost = new Signal<this, LostReason>(this);
  private _isDisposed = false;

  constructor(browser: Contents.IDrive, baseKey: string) {
    this.browser = browser;
    this._current = browser;
    this._baseKey = baseKey;
    browser.fileChanged.connect(this._relay, this);
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => void this.flush());
      window.addEventListener('storage', e => {
        if (this._scope && e.key === this._key(this._scope)) {
          this._pendingChanged.emit(this.pending.length);
        }
      });
    }
  }

  get name(): string {
    return this.browser.name;
  }

  get serverSettings(): ServerConnection.ISettings {
    return this.browser.serverSettings;
  }

  get contentProviderRegistry(): Contents.IDrive['contentProviderRegistry'] {
    return this._current === this.browser ? this.browser.contentProviderRegistry : undefined;
  }

  get sharedModelFactory(): Contents.IDrive['sharedModelFactory'] {
    return this.browser.sharedModelFactory;
  }

  get fileChanged(): ISignal<Contents.IDrive, Contents.IChangedArgs> {
    return this._fileChanged;
  }

  get pendingChanged(): ISignal<this, number> {
    return this._pendingChanged;
  }

  get flushed(): ISignal<this, IFlushResult> {
    return this._flushed;
  }

  get lost(): ISignal<this, LostReason> {
    return this._lost;
  }

  get remote(): StoreDrive | null {
    return this._remote;
  }

  get isDisposed(): boolean {
    return this._isDisposed;
  }

  dispose(): void {
    if (!this._isDisposed) {
      this._isDisposed = true;
      Signal.clearData(this);
    }
  }

  get pending(): IPendingEntry[] {
    return this._scope ? this.pendingFor(this._scope) : [];
  }

  pendingFor(scope: string): IPendingEntry[] {
    try {
      const raw = JSON.parse(localStorage.getItem(this._key(scope)) || '[]');
      return Array.isArray(raw)
        ? raw
            .map((e: any) => (typeof e === 'string' ? { path: e, since: 0 } : e))
            .filter((e: any) => typeof e?.path === 'string')
        : [];
    } catch {
      return [];
    }
  }

  isFallbackCopy(path: string, lastModified: string): boolean {
    return this._fallbacks().includes(`${normalize(path)}@${lastModified}`);
  }

  isPending(path: string): boolean {
    if (!this._remote) {
      return false;
    }
    const p = normalize(path);
    return this.pending.some(e => normalize(e.path) === p);
  }

  useRemote(drive: StoreDrive, scope: string): void {
    if (this._remote && this._remote !== drive) {
      this._remote.fileChanged.disconnect(this._relay, this);
      this._remote.dispose();
    }
    this._remote = drive;
    this._scope = scope;
    drive.fileChanged.connect(this._relay, this);
    this._current = drive;
    this._pendingChanged.emit(this.pending.length);
    this._refreshAll();
    void this.flush();
  }

  useBrowser(): void {
    if (this._remote) {
      this._remote.fileChanged.disconnect(this._relay, this);
      this._remote.dispose();
      this._remote = null;
    }
    this._scope = null;
    this._current = this.browser;
    this._pendingChanged.emit(0);
    this._refreshAll();
  }

  async flush(): Promise<void> {
    const remote = this._remote;
    const scope = this._scope;
    if (!remote || !scope || this._current !== remote || this._flushing || !this.pending.length) {
      return;
    }
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!locks?.request) {
      return this._flush(remote);
    }
    await locks.request(`${this._key(scope)}:flush`, { ifAvailable: true }, async lock => {
      if (lock) {
        await this._flush(remote);
      }
    });
  }

  private async _flush(remote: StoreDrive): Promise<void> {
    if (remote !== this._remote || this._flushing || !this.pending.length) {
      return;
    }
    this._flushing = true;
    this._requeued.clear();
    const result: IFlushResult = { sent: [], copies: [], failed: [], skipped: [] };
    const done = new Set<string>();
    try {
      for (const entry of this.pending) {
        if (remote !== this._remote) {
          return;
        }
        if (!this.pending.some(e => e.path === entry.path)) {
          continue;
        }
        let model: Contents.IModel;
        try {
          model = await this.browser.get(entry.path, { content: true });
        } catch (e) {
          if (isNotFound(e)) {
            done.add(entry.path);
          }
          continue;
        }
        if (entry.stamp && model.last_modified !== entry.stamp) {
          result.skipped.push(entry.path);
          done.add(entry.path);
          continue;
        }
        try {
          const current = await remote.freshEntry(entry.path);
          if (!this.pending.some(e => e.path === entry.path)) {
            continue;
          }
          const changed =
            entry.base !== undefined
              ? (current?.modified ?? null) !== entry.base
              : !!current && current.modified > entry.since;
          if (changed && current) {
            result.copies.push(await remote.writeCopy(entry.path, modelToBlob(model), 'offline copy'));
          } else {
            await remote.save(entry.path, {
              type: model.type,
              format: model.format,
              content: model.content
            });
            result.sent.push(entry.path);
          }
          done.add(entry.path);
          await this._dropBrowserCopy(entry.path, model.last_modified);
        } catch (e) {
          if (isUnreachable(e)) {
            this._noteLost(e);
            break;
          }
          result.failed.push(entry.path);
        }
      }
    } finally {
      this._flushing = false;
      if (remote === this._remote) {
        this._setPending(this.pending.filter(e => !done.has(e.path) || this._requeued.has(e.path)));
      }
    }
    if (result.sent.length || result.copies.length || result.failed.length || result.skipped.length) {
      this._flushed.emit(result);
    }
  }

  get(path: string, options?: Contents.IFetchOptions): Promise<Contents.IModel> {
    if (this.isPending(path)) {
      return this.browser.get(path, options);
    }
    return this._guard(this._current.get(path, options));
  }

  getDownloadUrl(path: string): Promise<string> {
    if (this.isPending(path)) {
      return this.browser.getDownloadUrl(path);
    }
    return this._guard(this._current.getDownloadUrl(path));
  }

  newUntitled(options?: Contents.ICreateOptions): Promise<Contents.IModel> {
    return this._guard(this._current.newUntitled(options));
  }

  delete(path: string): Promise<void> {
    return this._guard(this._current.delete(path));
  }

  rename(oldPath: string, newPath: string): Promise<Contents.IModel> {
    return this._guard(this._current.rename(oldPath, newPath));
  }

  copy(path: string, toDir: string): Promise<Contents.IModel> {
    return this._guard(this._current.copy(path, toDir));
  }

  createCheckpoint(path: string): Promise<Contents.ICheckpointModel> {
    if (this.isPending(path)) {
      return this.browser.createCheckpoint(path);
    }
    return this._guard(this._current.createCheckpoint(path));
  }

  listCheckpoints(path: string): Promise<Contents.ICheckpointModel[]> {
    if (this.isPending(path)) {
      return this.browser.listCheckpoints(path);
    }
    return this._guard(this._current.listCheckpoints(path));
  }

  restoreCheckpoint(path: string, id: string): Promise<void> {
    return this._guard(this._current.restoreCheckpoint(path, id));
  }

  deleteCheckpoint(path: string, id: string): Promise<void> {
    return this._guard(this._current.deleteCheckpoint(path, id));
  }

  async save(
    path: string,
    options: Partial<Contents.IModel> & Contents.IContentProvisionOptions = {}
  ): Promise<Contents.IModel> {
    const remote = this._remote;
    if (!remote || this._current !== remote) {
      return this.browser.save(path, options);
    }
    try {
      const model = await remote.save(path, options);
      const p = normalize(model.path);
      const pending = this.pending;
      const left = pending.filter(e => normalize(e.path) !== p);
      if (left.length !== pending.length) {
        this._requeued.delete(p);
        this._setPending(left);
      }
      if (left.length) {
        void this.flush();
      }
      return model;
    } catch (e) {
      if (!isUnreachable(e) || options.chunk) {
        throw this._noteLost(e);
      }
      const base = remote.known(path);
      const model = await this.browser.save(path, options);
      const stamp = `${normalize(model.path)}@${model.last_modified}`;
      stored(() =>
        localStorage.setItem(`${this._baseKey}:fallbacks`, JSON.stringify([...this._fallbacks(), stamp].slice(-500)))
      );
      const pending = this.pending;
      if (!pending.some(x => x.path === model.path)) {
        this._setPending([...pending, { path: model.path, base, since: Date.now(), stamp: model.last_modified }]);
      } else {
        this._setPending(pending.map(x => (x.path === model.path ? { ...x, stamp: model.last_modified } : x)));
      }
      if (this._flushing) {
        this._requeued.add(model.path);
      }
      this._noteLost(e);
      return model;
    }
  }

  private async _dropBrowserCopy(path: string, lastModified: string): Promise<void> {
    if (this._requeued.has(path)) {
      return;
    }
    try {
      const now = await this.browser.get(path, { content: false });
      if (now.last_modified === lastModified && !this._requeued.has(path)) {
        await this.browser.delete(path);
      }
    } catch {
      return;
    }
  }

  private _fallbacks(): string[] {
    try {
      const raw = JSON.parse(localStorage.getItem(`${this._baseKey}:fallbacks`) || '[]');
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  }

  private _key(scope: string): string {
    return `${this._baseKey}:pending:${scope}`;
  }

  private async _guard<T>(promise: Promise<T>): Promise<T> {
    try {
      return await promise;
    } catch (e) {
      throw this._noteLost(e);
    }
  }

  private _noteLost(e: unknown): unknown {
    if (this._remote && isUnreachable(e)) {
      this._lost.emit(isAuthError(e) ? 'auth' : 'network');
    }
    return e;
  }

  private _setPending(entries: IPendingEntry[]): void {
    const scope = this._scope;
    if (!scope) {
      return;
    }
    stored(() =>
      entries.length
        ? localStorage.setItem(this._key(scope), JSON.stringify(entries))
        : localStorage.removeItem(this._key(scope))
    );
    this._pendingChanged.emit(entries.length);
  }

  private _relay(sender: Contents.IDrive, args: Contents.IChangedArgs): void {
    if (sender === this._current) {
      this._fileChanged.emit(args);
    }
  }

  private _refreshAll(): void {
    this._fileChanged.emit({
      type: 'new',
      oldValue: null,
      newValue: { path: '', type: 'directory' }
    });
  }
}
