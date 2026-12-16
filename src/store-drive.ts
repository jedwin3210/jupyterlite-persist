import { Contents, ServerConnection } from '@jupyterlab/services';
import { ISignal, Signal } from '@lumino/signaling';

import { CourseFiles } from './course';
import {
  basename,
  dirname,
  extname,
  fromBase64,
  iso,
  join,
  kindOf,
  modelToBlob,
  normalize,
  siblingName,
  toBase64
} from './paths';
import { IEntry, IFileStore, StoreError, isNotFound, isUnreachable } from './store';

const META_DIR = '.persist';
const LIST_TTL_MS = 5000;

export interface IStoreDriveOptions {
  store: IFileStore;
  course: CourseFiles;
  serverSettings: ServerConnection.ISettings;
  name: string;
  checkpoints?: IFileStore;
}

export class StoreDrive implements Contents.IDrive {
  readonly store: IFileStore;
  readonly course: CourseFiles;
  readonly serverSettings: ServerConnection.ISettings;
  readonly name: string;
  readonly checkpoints: IFileStore;

  private _checkpointRoot: string;
  private _lastGood = new Map<string, IEntry[] | null>();
  private _fileChanged = new Signal<Contents.IDrive, Contents.IChangedArgs>(this);
  private _lists = new Map<string, { at: number; items: Promise<IEntry[] | null> }>();
  private _chunks = new Map<string, Uint8Array[]>();
  private _isDisposed = false;

  constructor(options: IStoreDriveOptions) {
    this.store = options.store;
    this.course = options.course;
    this.serverSettings = options.serverSettings;
    this.name = options.name;
    this.checkpoints = options.checkpoints ?? options.store;
    this._checkpointRoot = options.checkpoints ? '' : join(META_DIR, 'checkpoints');
  }

  get fileChanged(): ISignal<Contents.IDrive, Contents.IChangedArgs> {
    return this._fileChanged;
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

  entry(path: string): Promise<IEntry | null> {
    return this._stat(normalize(path));
  }

  async freshEntry(path: string): Promise<IEntry | null> {
    const p = normalize(path);
    this._lists.delete(dirname(p));
    return this._stat(p);
  }

  known(path: string): number | null | undefined {
    const p = normalize(path);
    const siblings = this._lastGood.get(dirname(p));
    if (siblings === undefined) {
      return undefined;
    }
    return siblings?.find(e => e.name === basename(p))?.modified ?? null;
  }

  async copyCourse(path: string): Promise<number> {
    let copied = 0;
    const visit = async (p: string, isDir: boolean): Promise<void> => {
      if (isDir) {
        for (const item of (await this.course.list(p)).values()) {
          await visit(p ? `${p}/${item.name}` : item.name, item.type === 'directory');
        }
        return;
      }
      if (!(await this._stat(p))) {
        await this._write(p, await this.course.read(p), 'save');
        copied++;
      }
    };
    const p = normalize(path);
    const course = p ? await this.course.stat(p) : null;
    if (!p || course) {
      await visit(p, !p || course!.type === 'directory');
    }
    return copied;
  }

  async writeCopy(path: string, blob: Blob, tag: string): Promise<string> {
    const target = await siblingName(normalize(path), tag, p => this._exists(p));
    await this._write(target, blob, 'new');
    return target;
  }

  async get(path: string, options: Contents.IFetchOptions = {}): Promise<Contents.IModel> {
    const p = normalize(path);
    const entry = p ? await (options.hash ? this.freshEntry(p) : this._stat(p)) : ROOT;
    const course = entry ? null : await this.course.stat(p);
    if (!entry && !course) {
      throw new StoreError(`No such file or folder: ${p}`, 'not_found');
    }
    const base = entry ? this._model(p, entry) : this._courseModel(p, course!);
    if (!options.content) {
      return options.format ? { ...base, format: options.format } : base;
    }
    if (base.type === 'directory') {
      return { ...base, content: await this._mergedList(p) };
    }
    const blob = entry ? await this.store.read(p) : await this.course.read(p);
    return decode(base, blob, options.format ?? base.format, !!options.format);
  }

  async getDownloadUrl(path: string): Promise<string> {
    const p = normalize(path);
    const blob = (await this._stat(p)) ? await this.store.read(p) : await this.course.read(p);
    return URL.createObjectURL(blob);
  }

  async save(
    path: string,
    options: Partial<Contents.IModel> & Contents.IContentProvisionOptions = {}
  ): Promise<Contents.IModel> {
    const p = normalize(path);
    if (!p) {
      throw new StoreError('Cannot save the top folder', 'error');
    }
    if (options.type === 'directory') {
      const entry = await this.store.mkdir(p);
      this._dropLists(p);
      const model = this._model(p, entry);
      this._emit('save', null, model);
      return model;
    }
    if (options.chunk) {
      return this._saveChunk(p, options);
    }
    if (options.content === undefined && (await this._exists(p))) {
      return this.get(p);
    }
    return this._write(p, modelToBlob(options), 'save');
  }

  async newUntitled(options: Contents.ICreateOptions = {}): Promise<Contents.IModel> {
    const dir = normalize(options.path ?? '');
    const type = options.type ?? 'notebook';
    const taken = new Set((await this._mergedList(dir)).map(m => m.name));
    if (type === 'directory') {
      const name = freeName(taken, 'Untitled Folder', '', ' ');
      const entry = await this.store.mkdir(join(dir, name));
      this._dropLists(join(dir, name));
      const model = this._model(join(dir, name), entry);
      this._emit('new', null, model);
      return model;
    }
    if (type === 'notebook') {
      const name = freeName(taken, 'Untitled', '.ipynb');
      return this._write(join(dir, name), modelToBlob({ format: 'json', content: EMPTY_NOTEBOOK }), 'new');
    }
    let ext = options.ext ?? '.txt';
    if (ext && !ext.startsWith('.')) {
      ext = `.${ext}`;
    }
    return this._write(join(dir, freeName(taken, 'untitled', ext)), new Blob(['']), 'new');
  }

  async delete(path: string): Promise<void> {
    const p = normalize(path);
    if (!p) {
      throw new StoreError('Cannot delete the top folder', 'error');
    }
    if (await this._stat(p)) {
      await this.store.remove(p);
      await this.checkpoints.remove(this._checkpointPath(p)).catch(() => undefined);
      this._forget(p);
      this._emit('delete', p, null);
      return;
    }
    if (await this.course.stat(p)) {
      throw new StoreError(
        `"${basename(p)}" is part of the course, so it can't be deleted. Files you create or edit can be.`,
        'permission'
      );
    }
    throw new StoreError(`No such file or folder: ${p}`, 'not_found');
  }

  async rename(oldPath: string, newPath: string): Promise<Contents.IModel> {
    const from = normalize(oldPath);
    const to = normalize(newPath);
    if (!from || !to) {
      throw new StoreError('Cannot rename the top folder', 'error');
    }
    if (from === to) {
      return this.get(to);
    }
    if (await this._exists(to)) {
      throw new StoreError(`A file named "${basename(to)}" already exists`, 'exists');
    }
    let model: Contents.IModel;
    if (await this._stat(from)) {
      const parent = dirname(to);
      if (parent && !(await this._stat(parent))) {
        await this.store.mkdir(parent);
      }
      const entry = await this.store.move(from, to);
      await this.checkpoints.remove(this._checkpointPath(from)).catch(() => undefined);
      this._forget(from);
      this._dropLists(to);
      model = this._model(to, entry);
    } else {
      const course = await this.course.stat(from);
      if (!course) {
        throw new StoreError(`No such file or folder: ${from}`, 'not_found');
      }
      if (course.type === 'directory') {
        throw new StoreError('Course folders can\'t be renamed', 'permission');
      }
      const entry = await this.store.write(to, await this.course.read(from));
      this._dropLists(to);
      model = this._model(to, entry);
    }
    this._emit('rename', from, model);
    return model;
  }

  async copy(path: string, toDir: string): Promise<Contents.IModel> {
    const from = normalize(path);
    const dir = normalize(toDir);
    const source = await this.get(from);
    if (source.type === 'directory') {
      throw new StoreError('Folders can\'t be copied', 'error');
    }
    const ext = extname(from);
    const stem = ext ? basename(from).slice(0, -ext.length) : basename(from);
    const taken = new Set((await this._mergedList(dir)).map(m => m.name));
    const name = freeName(taken, `${stem}-Copy`, ext, '', 1);
    const blob = (await this._stat(from)) ? await this.store.read(from) : await this.course.read(from);
    return this._write(join(dir, name), blob, 'new');
  }

  async createCheckpoint(path: string): Promise<Contents.ICheckpointModel> {
    const p = normalize(path);
    const blob = (await this._stat(p)) ? await this.store.read(p) : await this.course.read(p);
    const entry = await this.checkpoints.write(this._checkpointPath(p), blob);
    return { id: 'checkpoint', last_modified: iso(entry.modified) };
  }

  async listCheckpoints(path: string): Promise<Contents.ICheckpointModel[]> {
    try {
      const entry = await this.checkpoints.stat(this._checkpointPath(normalize(path)));
      return [{ id: 'checkpoint', last_modified: iso(entry.modified) }];
    } catch (e) {
      if (isNotFound(e)) {
        return [];
      }
      throw e;
    }
  }

  async restoreCheckpoint(path: string, _checkpointID: string): Promise<void> {
    const p = normalize(path);
    const blob = await this.checkpoints.read(this._checkpointPath(p));
    await this._write(p, blob, 'save');
  }

  async deleteCheckpoint(path: string, _checkpointID: string): Promise<void> {
    await this.checkpoints.remove(this._checkpointPath(normalize(path))).catch(e => {
      if (!isNotFound(e)) {
        throw e;
      }
    });
  }

  invalidate(): void {
    this._lists.clear();
  }

  private _checkpointPath(p: string): string {
    return join(this._checkpointRoot, p);
  }

  private async _write(
    p: string,
    blob: Blob,
    kind: 'save' | 'new'
  ): Promise<Contents.IModel> {
    const entry = await this.store.write(p, blob);
    this._dropLists(p);
    const model = this._model(p, { ...entry, size: entry.size || blob.size });
    this._emit(kind, null, model);
    return model;
  }

  private async _saveChunk(
    p: string,
    options: Partial<Contents.IModel> & Contents.IContentProvisionOptions
  ): Promise<Contents.IModel> {
    const parts = options.chunk === 1 ? [] : this._chunks.get(p) ?? [];
    parts.push(fromBase64(options.content as string));
    if (options.chunk !== -1) {
      this._chunks.set(p, parts);
      const size = parts.reduce((n, b) => n + b.length, 0);
      return this._model(p, { name: basename(p), isDir: false, size, modified: Date.now() });
    }
    this._chunks.delete(p);
    return this._write(p, new Blob(parts as BlobPart[]), 'save');
  }

  private _list(dir: string): Promise<IEntry[] | null> {
    const cached = this._lists.get(dir);
    if (cached && Date.now() - cached.at < LIST_TTL_MS) {
      return cached.items;
    }
    const items = this.store.list(dir).then(
      found => {
        this._lastGood.set(dir, found);
        return found;
      },
      e => {
        if (isNotFound(e)) {
          this._lastGood.set(dir, null);
          return null;
        }
        this._lists.delete(dir);
        if (isUnreachable(e) && this._lastGood.has(dir)) {
          return this._lastGood.get(dir)!;
        }
        throw e;
      }
    );
    this._lists.set(dir, { at: Date.now(), items });
    return items;
  }

  private async _stat(p: string): Promise<IEntry | null> {
    if (!p) {
      return ROOT;
    }
    const siblings = await this._list(dirname(p));
    return siblings?.find(e => e.name === basename(p)) ?? null;
  }

  private async _exists(p: string): Promise<boolean> {
    return !!(await this._stat(p)) || !!(await this.course.stat(p));
  }

  private async _mergedList(dir: string): Promise<Contents.IModel[]> {
    const merged = new Map<string, Contents.IModel>();
    for (const [name, item] of await this.course.list(dir)) {
      merged.set(name, this._courseModel(join(dir, name), item));
    }
    for (const entry of (await this._list(dir)) ?? []) {
      if (dir === '' && entry.name === META_DIR) {
        continue;
      }
      merged.set(entry.name, this._model(join(dir, entry.name), entry));
    }
    return [...merged.values()];
  }

  private _model(p: string, entry: IEntry): Contents.IModel {
    return {
      name: p ? basename(p) : '',
      path: p,
      ...kindOf(p, entry.isDir),
      created: iso(entry.created ?? entry.modified),
      last_modified: iso(entry.modified),
      size: entry.isDir ? undefined : entry.size,
      writable: true,
      content: null
    };
  }

  private _courseModel(p: string, item: Contents.IModel): Contents.IModel {
    const kind = kindOf(p, item.type === 'directory');
    return {
      name: basename(p),
      path: p,
      ...kind,
      mimetype: item.mimetype || kind.mimetype,
      created: item.created,
      last_modified: item.last_modified,
      size: item.size ?? undefined,
      writable: true,
      content: null
    };
  }

  private _dropLists(p: string): void {
    for (let d = dirname(p); ; d = dirname(d)) {
      this._lists.delete(d);
      if (d === '') {
        break;
      }
    }
  }

  private _forget(p: string): void {
    this._dropLists(p);
    for (const key of [...this._lists.keys()]) {
      if (key === p || key.startsWith(`${p}/`)) {
        this._lists.delete(key);
      }
    }
  }

  private _emit(
    type: Contents.IChangedArgs['type'],
    oldPath: string | null,
    newValue: Contents.IModel | null
  ): void {
    this._fileChanged.emit({
      type,
      oldValue: oldPath == null ? null : { path: oldPath },
      newValue
    });
  }
}

const ROOT: IEntry = { name: '', isDir: true, size: 0, modified: 0 };

const EMPTY_NOTEBOOK = {
  metadata: { orig_nbformat: 4 },
  nbformat_minor: 5,
  nbformat: 4,
  cells: []
};

const utf8 = new TextDecoder('utf-8', { fatal: true });

async function decode(
  base: Contents.IModel,
  blob: Blob,
  format: Contents.FileFormat,
  requested: boolean
): Promise<Contents.IModel> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (format === 'json' || format === 'text') {
    let text: string | null = null;
    try {
      text = utf8.decode(bytes);
    } catch {
      if (requested && format === 'text') {
        throw new StoreError(`${base.path} is not UTF-8 encoded text`, 'bad_request');
      }
    }
    if (text !== null && format === 'json') {
      try {
        return { ...base, format: 'json', content: JSON.parse(text), size: bytes.length };
      } catch {
        throw new StoreError(`${base.path} is not valid JSON`, 'bad_request');
      }
    }
    if (text !== null) {
      return { ...base, format: 'text', content: text, size: bytes.length };
    }
    return {
      ...base,
      format: 'base64',
      mimetype: 'application/octet-stream',
      content: toBase64(bytes),
      size: bytes.length
    };
  }
  return { ...base, format: 'base64', content: toBase64(bytes), size: bytes.length };
}

function freeName(
  taken: Set<string>,
  stem: string,
  ext: string,
  sep = '',
  start = 0
): string {
  for (let i = start; ; i++) {
    const name = `${stem}${i ? `${sep}${i}` : ''}${ext}`;
    if (!taken.has(name)) {
      return name;
    }
  }
}
