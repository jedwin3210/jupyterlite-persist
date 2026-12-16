import { Notification } from '@jupyterlab/apputils';
import { Contents } from '@jupyterlab/services';

import { CourseFiles } from './course';
import { basename, siblingName, toBase64 } from './paths';
import { StoreDrive } from './store-drive';
import { isNotFound } from './store';

export interface IBase {
  hash: string;
  cells?: Record<string, string>;
  copy?: string;
  copySig?: string;
}

type Bases = Record<string, IBase>;

export interface IBaseStore {
  load(): Promise<Bases>;
  save(bases: Bases): Promise<void>;
}

interface ICell {
  id?: string;
  cell_type?: string;
  source?: string | string[];
  [key: string]: unknown;
}

interface IChange {
  path: string;
  base: IBase;
  blob: Blob;
}

const BASE_FILE = '.persist/course.json';

const clean = (raw: any): Bases =>
  Object.fromEntries(
    Object.entries(raw?.files ?? {}).filter(
      (e): e is [string, IBase] => typeof (e[1] as IBase | null)?.hash === 'string'
    )
  );

const encode = (bases: Bases): string => JSON.stringify({ files: bases }, null, 1) + '\n';

export const remoteBases = (remote: StoreDrive): IBaseStore => ({
  async load() {
    try {
      return clean(JSON.parse(await (await remote.store.read(BASE_FILE)).text()));
    } catch (e) {
      if (isNotFound(e) || e instanceof SyntaxError) {
        return {};
      }
      throw e;
    }
  },
  async save(bases) {
    await remote.store.mkdir('.persist').catch(() => undefined);
    await remote.store.write(BASE_FILE, new Blob([encode(bases)], { type: 'application/json' }));
  }
});

export const localBases = (key: string): IBaseStore => ({
  async load() {
    try {
      return clean(JSON.parse(localStorage.getItem(key) ?? '{}'));
    } catch {
      return {};
    }
  },
  async save(bases) {
    try {
      localStorage.setItem(key, encode(bases));
    } catch {
      return;
    }
  }
});

async function sha256(data: Blob | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : await data.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const isNotebook = (path: string): boolean => path.endsWith('.ipynb');

const text = (source: ICell['source']): string => (Array.isArray(source) ? source.join('') : source ?? '');

const cellSig = (cell: ICell): Promise<string> => sha256(`${cell.cell_type}\n${text(cell.source)}`);

async function cellSigs(cells: ICell[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const cell of cells) {
    if (cell.id) {
      out[cell.id] = await cellSig(cell);
    }
  }
  return out;
}

const modelSig = (model: Partial<Contents.IModel>): Promise<string> =>
  sha256(
    model.type === 'notebook'
      ? JSON.stringify(((model.content as { cells?: ICell[] })?.cells ?? []).map(c => [c.cell_type, text(c.source)]))
      : String(model.content ?? '')
  );

async function toModel(path: string, blob: Blob): Promise<Partial<Contents.IModel>> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (isNotebook(path)) {
    return { type: 'notebook', format: 'json', content: JSON.parse(new TextDecoder().decode(bytes)) };
  }
  try {
    return { type: 'file', format: 'text', content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { type: 'file', format: 'base64', content: toBase64(bytes) };
  }
}

export async function mergeCells(base: Record<string, string>, mine: ICell[], next: ICell[]): Promise<ICell[] | null> {
  const nextById = new Map(next.filter(c => c.id).map(c => [c.id!, c]));
  const out: ICell[] = [];
  for (const cell of mine) {
    const id = cell.id;
    if (!id || !(id in base)) {
      out.push(cell);
      continue;
    }
    const edited = (await cellSig(cell)) !== base[id];
    const theirs = nextById.get(id);
    if (!theirs) {
      if (edited) {
        out.push(cell);
      }
      continue;
    }
    const changed = (await cellSig(theirs)) !== base[id];
    if (!changed) {
      out.push(cell);
    } else if (!edited) {
      out.push(theirs);
    } else {
      return null;
    }
  }
  const have = new Set(mine.map(c => c.id));
  next.forEach((cell, i) => {
    if (!cell.id || cell.id in base || have.has(cell.id)) {
      return;
    }
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = out.findIndex(c => c.id && c.id === next[j].id);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    out.splice(at, 0, cell);
  });
  return out;
}

function names(paths: string[]): string {
  const shown = paths.slice(0, 2).map(p => basename(p));
  const rest = paths.length - shown.length;
  if (rest > 0) {
    return `${shown.join(', ')} and ${rest} more`;
  }
  return shown.join(' and ');
}

export class CourseUpdates {
  onUpdated: ((path: string) => void) | null = null;

  private _store: IBaseStore | null = null;
  private _bases: Promise<Bases | null> = Promise.resolve(null);
  private _chain: Promise<void> = Promise.resolve();

  constructor(
    private _course: CourseFiles,
    private _drive: Contents.IDrive,
    private _notify: (show: () => void) => void
  ) {}

  use(store: IBaseStore, check: boolean): void {
    this._store = store;
    this._bases = store.load().catch(() => null);
    if (check) {
      this._queue(() => this._check(store));
    }
  }

  saved(path: string): void {
    const store = this._store;
    if (store) {
      this._queue(() => this._record(store, path));
    }
  }

  dropped(path: string): void {
    const store = this._store;
    if (store) {
      this._queue(async () => {
        const bases = await this._bases;
        if (bases && path in bases && this._store === store) {
          delete bases[path];
          await store.save(bases);
        }
      });
    }
  }

  private _queue(task: () => Promise<void>): void {
    this._chain = this._chain.then(task).catch(() => undefined);
  }

  private async _describe(path: string, blob: Blob): Promise<IBase> {
    const base: IBase = { hash: await sha256(blob) };
    if (isNotebook(path)) {
      try {
        base.cells = await cellSigs(JSON.parse(await blob.text()).cells ?? []);
      } catch {
        return base;
      }
    }
    return base;
  }

  private async _record(store: IBaseStore, path: string): Promise<void> {
    const bases = await this._bases;
    if (!bases || path in bases) {
      return;
    }
    const course = await this._course.stat(path);
    if (!course || course.type === 'directory') {
      return;
    }
    bases[path] = await this._describe(path, await this._course.read(path));
    if (this._store === store) {
      await store.save(bases);
    }
  }

  private async _check(store: IBaseStore): Promise<void> {
    const bases = await this._bases;
    if (!bases) {
      return;
    }
    const changed: IChange[] = [];
    for (const [path, base] of Object.entries(bases)) {
      try {
        if (!(await this._course.stat(path))) {
          continue;
        }
        const blob = await this._course.read(path);
        if ((await sha256(blob)) !== base.hash) {
          changed.push({ path, base, blob });
        }
      } catch {
        continue;
      }
    }
    if (!changed.length || this._store !== store) {
      return;
    }
    const n = changed.length;
    const which = names(changed.map(c => c.path));
    const accept = async (extra: Record<string, Partial<IBase>> = {}): Promise<void> => {
      for (const { path, blob } of changed) {
        const { copy, copySig } = bases[path] ?? {};
        bases[path] = { ...(await this._describe(path, blob)), copy, copySig, ...extra[path] };
      }
      if (this._store === store) {
        await store.save(bases);
      }
    };
    this._notify(() =>
      Notification.info(`The course updated ${which} since you started ${n === 1 ? 'it' : 'them'}.`, {
        autoClose: false,
        actions: [
          {
            label: n === 1 ? 'Get update' : 'Get updates',
            displayType: 'accent',
            callback: () => this._queue(() => this._apply(changed, accept))
          },
          { label: 'Ignore', callback: () => this._queue(() => accept()) }
        ]
      })
    );
  }

  private async _apply(
    changed: IChange[],
    accept: (extra: Record<string, Partial<IBase>>) => Promise<void>
  ): Promise<void> {
    const merged: string[] = [];
    const copies: string[] = [];
    const extra: Record<string, Partial<IBase>> = {};
    let failed = 0;
    for (const change of changed) {
      try {
        if (await this._merge(change)) {
          merged.push(change.path);
        } else {
          const copy = await this._copy(change);
          copies.push(copy.copy!);
          extra[change.path] = copy;
        }
      } catch {
        failed++;
      }
    }
    if (merged.length || copies.length) {
      await accept(extra);
    }
    const parts: string[] = [];
    if (merged.length) {
      parts.push(`Updated ${names(merged)}. Your answers are kept.`);
    }
    if (copies.length === 1) {
      parts.push(`You edited the same part, so the new version is in “${basename(copies[0])}”.`);
    } else if (copies.length) {
      parts.push(`${copies.length} files clash with your edits; the new versions are saved next to yours.`);
    }
    if (failed) {
      parts.push(`Could not get ${failed === 1 ? 'one update' : `${failed} updates`}.`);
    }
    const ok = merged.length + copies.length > 0;
    this._notify(() => (ok ? Notification.success : Notification.error)(parts.join(' '), { autoClose: 8000 }));
  }

  private async _merge({ path, base, blob }: IChange): Promise<boolean> {
    if (!isNotebook(path) || !base.cells) {
      return false;
    }
    const mine = await this._drive.get(path, { content: true, type: 'notebook' });
    const next = JSON.parse(await blob.text());
    const cells = await mergeCells(base.cells, mine.content?.cells ?? [], next.cells ?? []);
    if (!cells) {
      return false;
    }
    await this._drive.createCheckpoint(path).catch(() => undefined);
    await this._drive.save(path, { type: 'notebook', format: 'json', content: { ...mine.content, cells } });
    this.onUpdated?.(path);
    return true;
  }

  private async _copy({ path, base, blob }: IChange): Promise<Partial<IBase>> {
    let target: string | null = null;
    if (base.copy && base.copySig) {
      const old = await this._drive.get(base.copy, { content: true }).catch(() => null);
      if (old && (await modelSig(old)) === base.copySig) {
        target = base.copy;
      }
    }
    target ??= await siblingName(path, 'course update', p =>
      this._drive.get(p, { content: false }).then(
        () => true,
        () => false
      )
    );
    const model = await toModel(path, blob);
    await this._drive.save(target, model);
    this.onUpdated?.(target);
    return { copy: target, copySig: await modelSig(model) };
  }
}
