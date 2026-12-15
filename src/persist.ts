import { Notification } from '@jupyterlab/apputils';
import { ISignal, Signal } from '@lumino/signaling';

import { IAction, IBackend, IConnection, Outcome, isAction } from './backends';
import { CourseFiles } from './course';
import { basename, modelToBlob, normalize } from './paths';
import { StoreDrive } from './store-drive';
import { isNetworkError } from './store';
import { IFlushResult, LostReason, SwitchDrive } from './switch-drive';

export type Status = 'browser' | 'busy' | 'connected' | 'action' | 'offline';

export interface IState {
  status: Status;
  backend: IBackend | null;
  account?: string;
  location?: string;
  detail?: string;
  action?: IAction;
  busyText?: string;
  pending: number;
}

export interface IHooks {
  beforeSwitch?(): Promise<void>;
  afterSwitch?(): Promise<void>;
}

export interface IPersistOptions {
  backends: IBackend[];
  drive: SwitchDrive;
  course: CourseFiles;
  keyPrefix: string;
}

interface IAttached {
  backend: IBackend;
  patch: Partial<IState>;
}

interface IImportResult {
  copied: number;
  copies: string[];
  failed: number;
}

const message = (e: unknown): string =>
  (e as Error)?.message ?? (typeof e === 'string' ? e : 'Something went wrong');

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export class Persist {
  readonly backends: IBackend[];
  readonly drive: SwitchDrive;
  hooks: IHooks = {};

  private _course: CourseFiles;
  private _keyPrefix: string;
  private _state: IState = { status: 'browser', backend: null, pending: 0 };
  private _changed = new Signal<this, IState>(this);
  private _op = 0;
  private _attached: IAttached | null = null;
  private _warnedBrowserSave = false;

  constructor(options: IPersistOptions) {
    this.backends = options.backends;
    this.drive = options.drive;
    this._course = options.course;
    this._keyPrefix = options.keyPrefix;
    this.drive.pendingChanged.connect((_, pending) => {
      const live = this._state.status === 'connected' || this._state.status === 'offline';
      this._set({ pending, ...(live ? { status: pending ? 'offline' : 'connected' } : {}) });
    });
    this.drive.lost.connect((_, reason) => this._onLost(reason));
    this.drive.flushed.connect((_, result) => this._onFlushed(result));
    this.drive.fileChanged.connect((_, args) => {
      if (args.type === 'save' && this._state.status === 'action' && !this.drive.remote) {
        this._warnBrowserSave();
      }
    });
  }

  get state(): IState {
    return this._state;
  }

  get changed(): ISignal<this, IState> {
    return this._changed;
  }

  get attached(): IBackend | null {
    return this._attached?.backend ?? null;
  }

  get remembered(): IBackend | null {
    const id = this._read('choice');
    return this.backends.find(b => b.id === id) ?? null;
  }

  async resume(): Promise<void> {
    const backend = this.remembered;
    if (!backend || backend.unsupportedReason()) {
      return;
    }
    const op = ++this._op;
    this._set({ status: 'busy', backend, busyText: `Connecting to ${backend.short}…` });
    try {
      const outcome = await backend.resume();
      if (op !== this._op) {
        return;
      }
      if (!outcome) {
        this._forget();
        this._set({ status: 'browser', backend: null });
        return;
      }
      await this._handle(op, backend, outcome, false);
    } catch (e) {
      if (op !== this._op) {
        return;
      }
      this._set({
        status: 'action',
        backend,
        action: {
          label: `Reconnect ${backend.short}`,
          hint: isNetworkError(e) ? `${backend.label} could not be reached.` : message(e),
          run: () => backend.connect()
        }
      });
    }
  }

  async choose(id: string): Promise<void> {
    const backend = this.backends.find(b => b.id === id);
    if (!backend || this._state.status === 'busy') {
      return;
    }
    if (backend === this.attached && this._state.status !== 'action') {
      return;
    }
    if (backend.needsReload?.()) {
      await this.hooks.beforeSwitch?.();
      window.addEventListener('pagehide', () => this._write('choice', backend.id), { once: true });
      window.location.reload();
      return;
    }
    const op = ++this._op;
    const before = this._state;
    this._set({ status: 'busy', backend, busyText: `Connecting to ${backend.short}…` });
    try {
      await this._handle(op, backend, await backend.connect(), true);
    } catch (e) {
      if (op === this._op) {
        this._restore(before);
        Notification.error(message(e), { autoClose: 8000 });
      }
    }
  }

  async runAction(): Promise<void> {
    const { action, backend } = this._state;
    if (!action || !backend || this._state.status !== 'action') {
      return;
    }
    const op = ++this._op;
    const before = this._state;
    this._set({ status: 'busy', busyText: 'Connecting…' });
    try {
      await this._handle(op, backend, await action.run(), true);
    } catch (e) {
      if (op === this._op) {
        this._restore(before);
        Notification.error(message(e), { autoClose: 8000 });
      }
    }
  }

  async disconnect(): Promise<void> {
    if (this._state.status === 'busy') {
      return;
    }
    ++this._op;
    const backend = this.attached ?? this._state.backend;
    const unsent = this.drive.pending.length;
    this._set({ status: 'busy', busyText: 'Switching to this browser…' });
    await this.hooks.beforeSwitch?.();
    this.drive.useBrowser();
    this._attached = null;
    this._forget();
    this._set({
      status: 'browser',
      backend: null,
      account: undefined,
      location: undefined,
      detail: undefined,
      action: undefined,
      pending: 0
    });
    await backend?.disconnect().catch(() => undefined);
    await this.hooks.afterSwitch?.();
    const extra = unsent
      ? ` ${plural(unsent, 'change', 'changes')} not yet sent to ${backend?.label} ${unsent === 1 ? 'is' : 'are'} kept here and will be sent when you reconnect.`
      : '';
    Notification.info(`Your work is now saved in this browser only.${extra}`, { autoClose: 6000 });
  }

  private async _handle(op: number, backend: IBackend, outcome: Outcome, interactive: boolean): Promise<void> {
    if (op !== this._op) {
      return;
    }
    if (isAction(outcome)) {
      this._set({ status: 'action', backend, action: outcome });
      return;
    }
    await this._attach(op, backend, outcome, interactive);
  }

  private async _attach(op: number, backend: IBackend, conn: IConnection, interactive: boolean): Promise<void> {
    this._set({ status: 'busy', backend, busyText: `Opening ${backend.short}…` });
    await this.hooks.beforeSwitch?.();
    if (op !== this._op) {
      return;
    }
    const remote = new StoreDrive({
      store: conn.store,
      checkpoints: conn.checkpoints,
      course: this._course,
      serverSettings: this.drive.serverSettings,
      name: this.drive.name
    });
    const scope = `${backend.id}:${conn.account}`;
    const imported = await this._importBrowserWork(remote, scope);
    if (op !== this._op) {
      remote.dispose();
      return;
    }
    this.drive.useRemote(remote, scope);
    this._write('choice', backend.id);
    const pending = this.drive.pending.length;
    const patch: Partial<IState> = {
      status: pending ? 'offline' : 'connected',
      backend,
      account: conn.account,
      location: conn.location,
      detail: conn.detail,
      action: undefined,
      pending
    };
    this._attached = { backend, patch };
    this._warnedBrowserSave = false;
    this._set(patch);
    await this.hooks.afterSwitch?.();
    this._reportImport(backend, conn, imported, interactive);
  }

  private _reportImport(backend: IBackend, conn: IConnection, r: IImportResult, interactive: boolean): void {
    const parts: string[] = [];
    if (r.copied) {
      parts.push(`${plural(r.copied, 'file', 'files')} from this browser ${r.copied === 1 ? 'was' : 'were'} copied there.`);
    }
    if (r.copies.length) {
      parts.push(
        `${plural(r.copies.length, 'file', 'files')} you changed in this browser ${r.copies.length === 1 ? 'was' : 'were'} saved next to the original as “${basename(r.copies[0])}”${r.copies.length > 1 ? ' and similar' : ''}.`
      );
    }
    if (r.failed) {
      parts.push(`${plural(r.failed, 'file', 'files')} could not be copied and ${r.failed === 1 ? 'is' : 'are'} still only in this browser.`);
    }
    if (!interactive && !parts.length) {
      return;
    }
    const text = [`Saving your work to ${backend.label} (${conn.location}).`, ...parts].join(' ');
    if (r.failed || r.copies.length) {
      Notification.warning(text, { autoClose: false });
    } else {
      Notification.success(text, { autoClose: 6000 });
    }
  }

  private async _importBrowserWork(remote: StoreDrive, scope: string): Promise<IImportResult> {
    const result: IImportResult = { copied: 0, copies: [], failed: 0 };
    const storage = await (this.drive.browser as any).storage?.catch?.(() => null);
    if (!storage?.iterate) {
      return result;
    }
    const key = `imported:${scope}`;
    const done = new Set<string>(JSON.parse(this._read(key) || '[]'));
    const pending = new Set(this.drive.pendingFor(scope).map(e => normalize(e.path)));
    const items: [string, any][] = [];
    await storage.iterate((value: any, path: string) => {
      items.push([path, value]);
    });
    for (const [path, model] of items) {
      if (!model || model.type === 'directory') {
        continue;
      }
      const stamp = `${path}@${model.last_modified}`;
      const p = normalize(path);
      if (done.has(stamp) || pending.has(p) || this.drive.isFallbackCopy(p, model.last_modified)) {
        continue;
      }
      try {
        const entry = await remote.entry(p);
        if (!entry) {
          await remote.store.write(p, modelToBlob(model));
          result.copied++;
        } else if (!entry.isDir && Date.parse(model.last_modified) > entry.modified) {
          result.copies.push(await remote.writeCopy(p, modelToBlob(model), 'from this browser'));
        }
        done.add(stamp);
      } catch (e) {
        result.failed++;
        console.warn(`jupyterlite-persist: could not copy ${path}`, e);
      }
    }
    this._write(key, JSON.stringify([...done]));
    remote.invalidate();
    return result;
  }

  private _onLost(reason: LostReason): void {
    const attached = this._attached;
    if (reason !== 'auth' || !attached) {
      return;
    }
    if (this._state.status !== 'connected' && this._state.status !== 'offline') {
      return;
    }
    const backend = attached.backend;
    this._set({
      status: 'action',
      backend,
      action: {
        label: `Sign in to ${backend.short}`,
        hint: `Your ${backend.short} sign-in expired. Changes are kept in this browser until you sign in.`,
        run: () => backend.connect()
      }
    });
  }

  private _onFlushed(r: IFlushResult): void {
    const where = this.attached?.label ?? 'the storage you picked';
    if (r.copies.length) {
      Notification.warning(
        `${plural(r.copies.length, 'file', 'files')} changed in ${where} while you were offline. Your version was saved as “${basename(r.copies[0])}”${r.copies.length > 1 ? ' and similar' : ''}.`,
        { autoClose: false }
      );
    }
    if (r.failed.length) {
      Notification.error(
        `${plural(r.failed.length, 'file', 'files')} could not be sent to ${where}, for example “${basename(r.failed[0])}”. ${r.failed.length === 1 ? 'It is' : 'They are'} kept in this browser; save again to retry.`,
        { autoClose: false }
      );
    }
  }

  private _warnBrowserSave(): void {
    if (this._warnedBrowserSave) {
      return;
    }
    this._warnedBrowserSave = true;
    const s = this._state;
    Notification.warning(
      s.backend ? `Saved in this browser only, not in ${s.backend.label} yet.` : 'Saved in this browser only.',
      {
        autoClose: 10000,
        actions: s.action
          ? [{ label: s.action.label, callback: () => void this.runAction(), displayType: 'accent' }]
          : []
      }
    );
  }

  private _restore(before: IState): void {
    const pending = this.drive.pending.length;
    const attached = this._attached;
    if (attached && this.drive.remote && (before.status === 'busy' || before.backend !== attached.backend)) {
      this._set({ ...attached.patch, action: undefined, pending, status: pending ? 'offline' : 'connected' });
      return;
    }
    if (before.status === 'busy') {
      this._set({ status: 'browser', backend: null, action: undefined, pending });
      return;
    }
    const live = before.status === 'connected' || before.status === 'offline';
    this._set({ ...before, pending, ...(live ? { status: pending ? 'offline' : 'connected' } : {}) });
  }

  private _set(patch: Partial<IState>): void {
    this._state = { ...this._state, ...patch };
    this._changed.emit(this._state);
  }

  private _read(key: string): string | null {
    try {
      return localStorage.getItem(`${this._keyPrefix}:${key}`);
    } catch {
      return null;
    }
  }

  private _write(key: string, value: string): void {
    try {
      localStorage.setItem(`${this._keyPrefix}:${key}`, value);
    } catch {
      return;
    }
  }

  private _forget(): void {
    try {
      localStorage.removeItem(`${this._keyPrefix}:choice`);
    } catch {
      return;
    }
  }
}
