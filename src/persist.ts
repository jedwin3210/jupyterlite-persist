import { Notification } from '@jupyterlab/apputils';
import { PageConfig } from '@jupyterlab/coreutils';
import { ISignal, Signal } from '@lumino/signaling';

import { IAction, IBackend, IConnection, Outcome, isAction } from './backends';
import { CourseFiles } from './course';
import { basename, modelToBlob, normalize, sameContent } from './paths';
import { StoreDrive } from './store-drive';
import { IFileStore, isNetworkError, isNotFound } from './store';
import { IFlushResult, LostReason, SwitchDrive } from './switch-drive';
import { CourseUpdates, localBases, remoteBases } from './updates';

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
  updated?(path: string): void;
}

export interface IPersistOptions {
  backends: IBackend[];
  drive: SwitchDrive;
  course: CourseFiles;
  keyPrefix: string;
  copyCourse?: boolean;
  privacy?: string | null;
}

interface IAttached {
  backend: IBackend;
  patch: Partial<IState>;
  scope: string;
  checkpoints?: IFileStore;
}

type BrowserItem = [string, any];

interface IImportResult {
  copied: number;
  copies: string[];
  failed: number;
}

const message = (e: unknown): string =>
  (e as Error)?.message ?? (typeof e === 'string' ? e : 'Something went wrong');

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

const SITE_FILE = '.persist/site.json';

const thisSite = (): string => {
  const url = new URL(PageConfig.getBaseUrl(), window.location.href);
  return `${url.host}${url.pathname}`.replace(/\/+$/, '');
};

export class Persist {
  readonly backends: IBackend[];
  readonly drive: SwitchDrive;
  readonly copyCourse: boolean;
  readonly privacy: string | null;
  hooks: IHooks = {};

  private _course: CourseFiles;
  private _keyPrefix: string;
  private _state: IState = { status: 'browser', backend: null, pending: 0 };
  private _changed = new Signal<this, IState>(this);
  private _op = 0;
  private _attached: IAttached | null = null;
  private _warnedBrowserSave = false;
  private _uiReady = false;
  private _otherTabNotice: string | null = null;
  private _queued: (() => void)[] = [];
  private _updates: CourseUpdates;

  constructor(options: IPersistOptions) {
    this.backends = options.backends;
    this.drive = options.drive;
    this._course = options.course;
    this._keyPrefix = options.keyPrefix;
    this.copyCourse = !!options.copyCourse;
    this.privacy = options.privacy ?? null;
    this._updates = new CourseUpdates(this._course, this.drive, show => this._notify(show));
    this._updates.onUpdated = path => this.hooks.updated?.(path);
    this._updates.use(this._localBases(), false);
    this.drive.pendingChanged.connect((_, pending) => {
      const live = this._state.status === 'connected' || this._state.status === 'offline';
      this._set({ pending, ...(live ? { status: pending ? 'offline' : 'connected' } : {}) });
    });
    this.drive.lost.connect((_, reason) => this._onLost(reason));
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', e => this._onOtherTab(e));
    }
    this.drive.flushed.connect((_, result) => this._onFlushed(result));
    this.drive.fileChanged.connect((_, args) => {
      if (args.type === 'save' && args.newValue?.path) {
        this._updates.saved(args.newValue.path);
      }
      if ((args.type === 'delete' || args.type === 'rename') && args.oldValue?.path) {
        this._updates.dropped(args.oldValue.path);
      }
      if (args.type === 'save' && this._state.status === 'action' && !this.drive.remote) {
        this._warnBrowserSave();
      }
    });
  }

  uiReady(): void {
    this._uiReady = true;
    if (!this.drive.remote && this._state.status !== 'busy') {
      this._updates.use(this._localBases(), true);
    }
    for (const show of this._queued.splice(0)) {
      show();
    }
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
          hint: isNetworkError(e) ? `${backend.short} couldn't be reached.` : message(e),
          run: () => backend.connect()
        }
      });
    }
  }

  async choose(id: string, again = false): Promise<void> {
    const backend = this.backends.find(b => b.id === id);
    if (!backend || this._state.status === 'busy') {
      return;
    }
    if (backend === this.attached && this._state.status !== 'action' && !again) {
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
        this._notify(() => Notification.error(message(e), { autoClose: 8000 }));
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
        this._notify(() => Notification.error(message(e), { autoClose: 8000 }));
      }
    }
  }

  async disconnect(options: { fromOtherTab?: boolean } = {}): Promise<void> {
    if (this._state.status === 'busy') {
      return;
    }
    ++this._op;
    const attached = this._attached;
    const backend = attached?.backend ?? this._state.backend;
    const account = this._state.account;
    this._set({ status: 'busy', busyText: backend?.provider ? 'Signing out…' : 'Switching to this browser…' });
    await this.hooks.beforeSwitch?.();
    if (attached && this.drive.remote) {
      await this.drive.flush();
    }
    const unsent = this.drive.pending.length;
    this.drive.useBrowser();
    this._updates.use(this._localBases(), true);
    this._attached = null;
    if (this.remembered === backend) {
      this._forget();
    }
    if (attached) {
      this._remove(`imported:${attached.scope}`);
      await attached.checkpoints?.clear?.().catch(() => undefined);
    }
    await backend?.disconnect().catch(() => undefined);
    this._set({
      status: 'browser',
      backend: null,
      account: undefined,
      location: undefined,
      detail: undefined,
      action: undefined,
      pending: 0
    });
    await this.hooks.afterSwitch?.();
    if (options.fromOtherTab) {
      this._notify(() =>
        Notification.info(`Signed out of ${backend?.short ?? 'your storage'} in another tab, so this tab signed out too.`, {
          autoClose: 12000
        })
      );
      return;
    }
    if (backend) {
      this._write('signout', backend.id);
      this._remove('signout');
    }
    this._notify(() => Notification.info(this._signedOutText(backend, account, unsent), { autoClose: 12000 }));
  }

  private _onOtherTab(e: StorageEvent): void {
    if (e.key === `${this._keyPrefix}:signout`) {
      if (e.newValue && this.attached?.id === e.newValue) {
        void this.disconnect({ fromOtherTab: true });
      }
      return;
    }
    if (e.key !== `${this._keyPrefix}:choice` || !e.newValue || e.newValue === this.attached?.id) {
      return;
    }
    const other = this.backends.find(b => b.id === e.newValue);
    if (!other || this._otherTabNotice === other.id) {
      return;
    }
    this._otherTabNotice = other.id;
    this._notify(() =>
      Notification.warning(`You switched to ${other.label} in another tab. Reload this tab to save there too.`, {
        autoClose: false,
        actions: [{ label: 'Reload', callback: () => window.location.reload(), displayType: 'accent' }]
      })
    );
  }

  private _signedOutText(backend: IBackend | null, account: string | undefined, unsent: number): string {
    if (!backend) {
      return 'Your work is now saved in this browser only.';
    }
    const parts = [backend.provider ? `Signed out of ${backend.short}.` : `Stopped saving to ${backend.short}.`];
    if (backend.provider) {
      parts.push(`On a shared computer, also sign out of ${backend.provider}.`);
    }
    parts.push(
      unsent
        ? `${plural(unsent, 'unsent change is', 'unsent changes are')} kept here until ${account && backend.provider ? account : 'you'} ${account && backend.provider ? 'signs' : 'sign'} in again.`
        : backend.provider
          ? `Your files stay in ${backend.label}.`
          : 'Its files stay there.'
    );
    return parts.join(' ');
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
    const { items, stale } = await this._browserWork(scope);
    const ask = (await this._seenOthers(scope)) || stale;
    const held = ask ? items : [];
    const imported = ask ? { copied: 0, copies: [], failed: 0 } : await this._copyBrowserWork(remote, scope, items);
    if (op !== this._op) {
      remote.dispose();
      return;
    }
    this.drive.useRemote(remote, scope);
    this._updates.use(remoteBases(remote), true);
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
    this._attached = { backend, patch, scope, checkpoints: conn.checkpoints };
    this._otherTabNotice = null;
    this._warnedBrowserSave = false;
    this._set(patch);
    await this.hooks.afterSwitch?.();
    this._reportImport(backend, conn.account, conn.location, imported, interactive, conn.tip);
    if (held.length) {
      this._offerHeld(backend, scope, held, conn.location);
    }
    void this._checkSite(remote, conn.location);
  }

  async copyCourseFiles(paths: string[]): Promise<number> {
    const remote = this.drive.remote;
    const attached = this._attached;
    if (!remote || !attached) {
      return 0;
    }
    const where = attached.patch.location ?? attached.backend.short;
    const run = (async () => {
      let copied = 0;
      for (const path of paths) {
        copied += await remote.copyCourse(path);
      }
      return copied;
    })();
    Notification.promise(run, {
      pending: { message: `Copying course files to ${where}…`, options: { autoClose: false } },
      success: {
        message: (result: unknown) =>
          result ? `Copied ${plural(Number(result), 'course file', 'course files')} to ${where}.` : `Those course files are already in ${where}.`,
        options: { autoClose: 6000 }
      },
      error: { message: (e: unknown) => `Could not copy course files: ${message(e)}`, options: { autoClose: 8000 } }
    });
    return run.catch(() => 0);
  }

  private async _checkSite(remote: StoreDrive, location: string): Promise<void> {
    const site = thisSite();
    let sites: string[] = [];
    try {
      const raw = JSON.parse(await (await remote.store.read(SITE_FILE)).text());
      sites = Array.isArray(raw?.sites) ? raw.sites.filter((s: unknown): s is string => typeof s === 'string') : [];
    } catch (e) {
      if (!isNotFound(e) && !(e instanceof SyntaxError)) {
        return;
      }
    }
    if (sites.includes(site)) {
      return;
    }
    if (!sites.length) {
      await this._writeSites(remote, [site]);
      return;
    }
    const others = sites.length > 1 ? `${sites[0]} and ${plural(sites.length - 1, 'other site', 'other sites')}` : sites[0];
    this._notify(() =>
      Notification.warning(`“${location}” is also used by ${others}. Files from both sites will mix there.`, {
        autoClose: false,
        actions: [{ label: "That's fine", callback: () => void this._writeSites(remote, [...sites, site]) }]
      })
    );
  }

  private async _writeSites(remote: StoreDrive, sites: string[]): Promise<void> {
    try {
      await remote.store.mkdir('.persist').catch(() => undefined);
      await remote.store.write(SITE_FILE, new Blob([JSON.stringify({ sites }, null, 1) + '\n'], { type: 'application/json' }));
    } catch {
      return;
    }
  }

  private _offerHeld(backend: IBackend, scope: string, items: BrowserItem[], location: string): void {
    const n = items.length;
    const where = backend.provider ? `your ${backend.label}` : location;
    this._notify(() => Notification.warning(
      `${plural(n, 'file', 'files')} in this browser ${n === 1 ? "isn't" : "aren't"} in ${where} yet. Copy ${n === 1 ? 'it' : 'them'} only if ${n === 1 ? "it's" : "they're"} yours; someone else may have left ${n === 1 ? 'it' : 'them'} here.`,
      {
        autoClose: false,
        actions: [
          { label: `Copy to ${backend.short}`, callback: () => void this._copyHeld(scope, items), displayType: 'accent' },
          { label: "Don't copy", callback: () => this._markImported(scope, items, false) }
        ]
      }
    ));
  }

  private async _copyHeld(scope: string, items: BrowserItem[]): Promise<void> {
    const attached = this._attached;
    const remote = this.drive.remote;
    if (!attached || attached.scope !== scope || !remote) {
      return;
    }
    const r = await this._copyBrowserWork(remote, scope, items);
    await this.hooks.afterSwitch?.();
    const { account, location } = attached.patch;
    this._reportImport(attached.backend, account ?? '', location ?? '', r, true);
  }

  private _reportImport(
    backend: IBackend,
    account: string,
    location: string,
    r: IImportResult,
    interactive: boolean,
    tip?: string
  ): void {
    const parts: string[] = [];
    if (r.copied) {
      parts.push(`Copied ${plural(r.copied, 'file', 'files')} from this browser.`);
    }
    if (r.copies.length) {
      parts.push(
        `Your browser version was saved as “${basename(r.copies[0])}”${r.copies.length > 1 ? ` and ${plural(r.copies.length - 1, 'other', 'others')}` : ''}.`
      );
    }
    if (r.failed) {
      parts.push(`${plural(r.failed, "file couldn't", "files couldn't")} be copied and ${r.failed === 1 ? 'stays' : 'stay'} in this browser.`);
    }
    if (tip) {
      parts.push(tip);
    }
    const confirmWho = !interactive && !!backend.provider;
    if (!interactive && !parts.length && !confirmWho) {
      return;
    }
    const who = backend.provider ? ` as ${account}` : '';
    const lead = backend.provider
      ? parts.length
        ? `Saving to ${backend.label}${who}.`
        : `Saving your work to ${backend.label}${who} (${location}).`
      : `Saving your work to ${location}.`;
    const text = [lead, ...parts].join(' ');
    const actions = confirmWho ? [{ label: 'Not you? Sign out', callback: () => void this.disconnect() }] : [];
    if (r.failed || r.copies.length) {
      this._notify(() => Notification.warning(text, { autoClose: false, actions }));
    } else if (confirmWho) {
      this._notify(() => Notification.info(text, { autoClose: 15000, actions }));
    } else {
      this._notify(() => Notification.success(text, { autoClose: 6000 }));
    }
  }

  private async _browserWork(scope: string): Promise<{ items: BrowserItem[]; stale: boolean }> {
    const storage = await (this.drive.browser as any).storage?.catch?.(() => null);
    if (!storage?.iterate) {
      return { items: [], stale: false };
    }
    const done = new Set([...this._list(`imported:${scope}`), ...this._list('imported')]);
    const pending = new Map(this.drive.pendingFor(scope).map(e => [normalize(e.path), e]));
    const items: BrowserItem[] = [];
    await storage.iterate((value: any, path: string) => {
      items.push([path, value]);
    });
    let stale = false;
    const work = items.filter(([path, model]) => {
      if (!model || model.type === 'directory') {
        return false;
      }
      const p = normalize(path);
      const queued = pending.get(p);
      if (queued) {
        if (!queued.stamp || queued.stamp === model.last_modified) {
          return false;
        }
        stale = true;
      }
      return !done.has(`${path}@${model.last_modified}`) && !this.drive.isFallbackCopy(p, model.last_modified);
    });
    return { items: work, stale };
  }

  private async _copyBrowserWork(remote: StoreDrive, scope: string, items: BrowserItem[]): Promise<IImportResult> {
    const result: IImportResult = { copied: 0, copies: [], failed: 0 };
    const handled: BrowserItem[] = [];
    for (const item of items) {
      const [path, model] = item;
      const p = normalize(path);
      try {
        const entry = await remote.entry(p);
        if (!entry) {
          await remote.store.write(p, modelToBlob(model));
          result.copied++;
        } else if (!entry.isDir) {
          const mine = modelToBlob(model);
          if (!(await sameContent(mine, await remote.store.read(p)))) {
            result.copies.push(await remote.writeCopy(p, mine, 'from this browser'));
          }
        }
        handled.push(item);
      } catch (e) {
        result.failed++;
        console.warn(`jupyterlite-persist: could not copy ${path}`, e);
      }
    }
    this._markImported(scope, handled, true);
    remote.invalidate();
    return result;
  }

  private _markImported(scope: string, items: BrowserItem[], everywhere: boolean): void {
    if (!items.length) {
      return;
    }
    const stamps = items.map(([path, model]) => `${path}@${model.last_modified}`);
    const key = `imported:${scope}`;
    this._write(key, JSON.stringify([...new Set([...this._list(key), ...stamps])]));
    if (everywhere) {
      this._write('imported', JSON.stringify([...new Set([...this._list('imported'), ...stamps])].slice(-2000)));
    }
  }

  private async _seenOthers(scope: string): Promise<boolean> {
    let id: string;
    try {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${this._keyPrefix}|${scope}`));
      id = Array.from(new Uint8Array(digest).slice(0, 12), b => b.toString(16).padStart(2, '0')).join('');
    } catch {
      return true;
    }
    const seen = this._list('seen');
    if (!seen.includes(id)) {
      this._write('seen', JSON.stringify([...seen, id].slice(-20)));
    }
    return seen.some(s => s !== id);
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
        hint: `Your ${backend.short} sign-in expired.`,
        run: () => backend.connect()
      }
    });
  }

  private _onFlushed(r: IFlushResult): void {
    const where = this.attached?.label ?? 'the storage you picked';
    if (r.copies.length) {
      this._notify(() => Notification.warning(
        `${plural(r.copies.length, 'file', 'files')} changed in ${where} while you were offline. Your version was saved as “${basename(r.copies[0])}”${r.copies.length > 1 ? ' and similar' : ''}.`,
        { autoClose: false }
      ));
    }
    if (r.skipped.length) {
      this._notify(() => Notification.warning(
        `${plural(r.skipped.length, 'queued change', 'queued changes')} for ${where} ${r.skipped.length === 1 ? "wasn't" : "weren't"} sent: ${r.skipped.length === 1 ? 'the file was' : 'the files were'} changed in this browser afterwards, maybe by someone else.`,
        { autoClose: false }
      ));
    }
    if (r.failed.length) {
      this._notify(() => Notification.error(
        `${plural(r.failed.length, 'file', 'files')} could not be sent to ${where}, for example “${basename(r.failed[0])}”. ${r.failed.length === 1 ? 'It is' : 'They are'} kept in this browser; save again to retry.`,
        { autoClose: false }
      ));
    }
  }

  private _warnBrowserSave(): void {
    if (this._warnedBrowserSave) {
      return;
    }
    this._warnedBrowserSave = true;
    const s = this._state;
    this._notify(() => Notification.warning(
      s.backend ? `Saved in this browser only, not in ${s.backend.label} yet.` : 'Saved in this browser only.',
      {
        autoClose: 10000,
        actions: s.action
          ? [{ label: s.action.label, callback: () => void this.runAction(), displayType: 'accent' }]
          : []
      }
    ));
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

  private _localBases() {
    return localBases(`${this._keyPrefix}:course-base`);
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

  private _notify(show: () => void): void {
    if (this._uiReady) {
      show();
    } else {
      this._queued.push(show);
    }
  }

  private _list(key: string): string[] {
    try {
      const raw = JSON.parse(this._read(key) || '[]');
      return Array.isArray(raw) ? raw.filter((x: unknown): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  private _remove(key: string): void {
    try {
      localStorage.removeItem(`${this._keyPrefix}:${key}`);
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
