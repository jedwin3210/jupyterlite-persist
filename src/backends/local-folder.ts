import { folderIcon } from '../icons';
import { IEntry, IFileStore, StoreError } from '../store';
import { IBackend, IBackendContext, IConnection, Outcome } from './types';

type DirHandle = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
  queryPermission(o: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission(o: { mode: 'readwrite' }): Promise<PermissionState>;
};

const HANDLE_KEY = 'local-folder';
const PARENT_KEY = 'local-folder-parent';

function wrap(e: any, what: string): StoreError {
  if (e instanceof StoreError) {
    return e;
  }
  const name = e?.name;
  if (name === 'NotFoundError' || name === 'TypeMismatchError') {
    return new StoreError(`${what}: not found`, 'not_found');
  }
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new StoreError(`${what}: the browser no longer allows access to this folder`, 'permission');
  }
  if (name === 'InvalidModificationError') {
    return new StoreError(`${what}: already exists`, 'exists');
  }
  return new StoreError(`${what}: ${e?.message ?? e}`, 'error');
}

async function exists(dir: DirHandle, name: string): Promise<boolean> {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (e: any) {
    if (e?.name === 'NotFoundError') {
      return false;
    }
    if (e?.name !== 'TypeMismatchError') {
      throw e;
    }
  }
  return true;
}

async function reachable(handle: DirHandle): Promise<boolean> {
  try {
    await handle.entries().next();
    return true;
  } catch (e: any) {
    if (e?.name === 'NotFoundError') {
      return false;
    }
    throw wrap(e, 'open folder');
  }
}

async function fileEntry(name: string, handle: FileSystemFileHandle): Promise<IEntry> {
  const file = await handle.getFile();
  return { name, isDir: false, size: file.size, modified: file.lastModified };
}

class FolderStore implements IFileStore {
  constructor(private root: DirHandle) {}

  private async dir(path: string, create = false): Promise<DirHandle> {
    let handle = this.root;
    for (const part of path.split('/').filter(Boolean)) {
      handle = (await handle.getDirectoryHandle(part, { create })) as DirHandle;
    }
    return handle;
  }

  private split(path: string): [string, string] {
    const i = path.lastIndexOf('/');
    return [i < 0 ? '' : path.slice(0, i), path.slice(i + 1)];
  }

  async list(path: string): Promise<IEntry[]> {
    try {
      const out: IEntry[] = [];
      for await (const [name, handle] of (await this.dir(path)).entries()) {
        if (handle.kind === 'directory') {
          out.push({ name, isDir: true, size: 0, modified: 0 });
          continue;
        }
        if (name.endsWith('.crswap')) {
          continue;
        }
        try {
          out.push(await fileEntry(name, handle as FileSystemFileHandle));
        } catch (e: any) {
          if (e?.name !== 'NotFoundError') {
            throw e;
          }
        }
      }
      return out;
    } catch (e) {
      throw wrap(e, `list ${path || '/'}`);
    }
  }

  async stat(path: string): Promise<IEntry> {
    const [parent, name] = this.split(path);
    try {
      const dir = await this.dir(parent);
      try {
        return await fileEntry(name, await dir.getFileHandle(name));
      } catch (e: any) {
        if (e?.name !== 'TypeMismatchError') {
          throw e;
        }
        await dir.getDirectoryHandle(name);
        return { name, isDir: true, size: 0, modified: 0 };
      }
    } catch (e) {
      throw wrap(e, `stat ${path}`);
    }
  }

  async read(path: string): Promise<Blob> {
    const [parent, name] = this.split(path);
    try {
      return await (await (await this.dir(parent)).getFileHandle(name)).getFile();
    } catch (e) {
      throw wrap(e, `read ${path}`);
    }
  }

  async write(path: string, data: Blob): Promise<IEntry> {
    const [parent, name] = this.split(path);
    try {
      const handle = await (await this.dir(parent, true)).getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      await writable.write(data);
      await writable.close();
      return await fileEntry(name, handle);
    } catch (e) {
      throw wrap(e, `save ${path}`);
    }
  }

  async mkdir(path: string): Promise<IEntry> {
    try {
      await this.dir(path, true);
      return { name: this.split(path)[1], isDir: true, size: 0, modified: Date.now() };
    } catch (e) {
      throw wrap(e, `create folder ${path}`);
    }
  }

  async remove(path: string): Promise<void> {
    const [parent, name] = this.split(path);
    try {
      await (await this.dir(parent)).removeEntry(name, { recursive: true });
    } catch (e) {
      throw wrap(e, `delete ${path}`);
    }
  }

  async move(from: string, to: string): Promise<IEntry> {
    const source = await this.stat(from);
    const [toParent, toName] = this.split(to);
    const [fromParent, fromName] = this.split(from);
    const caseOnly = toParent === fromParent && toName.toLowerCase() === fromName.toLowerCase();
    if (!caseOnly && (await exists(await this.dir(toParent, true), toName))) {
      throw new StoreError(`rename ${from}: “${toName}” already exists`, 'exists');
    }
    try {
      const parent = await this.dir(fromParent);
      const handle: any = source.isDir
        ? await parent.getDirectoryHandle(fromName)
        : await parent.getFileHandle(fromName);
      if (typeof handle.move === 'function') {
        await handle.move(await this.dir(toParent, true), toName);
        return this.stat(to);
      }
    } catch (e: any) {
      if (e?.name !== 'NotSupportedError') {
        throw wrap(e, `rename ${from}`);
      }
    }
    if (caseOnly) {
      throw new StoreError(`rename ${from}: this browser can't change only the capital letters of a name`, 'error');
    }
    await this.copyTree(from, to, source.isDir);
    await this.remove(from);
    return this.stat(to);
  }

  private async copyTree(from: string, to: string, isDir: boolean): Promise<void> {
    if (!isDir) {
      await this.write(to, await this.read(from));
      return;
    }
    await this.mkdir(to);
    for (const entry of await this.list(from)) {
      await this.copyTree(`${from}/${entry.name}`, `${to}/${entry.name}`, entry.isDir);
    }
  }
}

export class LocalFolderBackend implements IBackend {
  readonly id = 'local-folder';
  readonly label = 'A folder on this computer';
  readonly short = 'your folder';
  get description(): string {
    return 'A folder on this computer. Works offline.';
  }
  readonly icon = folderIcon;

  constructor(private ctx: IBackendContext) {}

  unsupportedReason(): string | null {
    return typeof (window as any).showDirectoryPicker === 'function'
      ? null
      : 'Needs Chrome or Edge on a computer';
  }

  async resume(): Promise<Outcome | null> {
    const handle = await this.ctx.handles.get<DirHandle>(HANDLE_KEY);
    if (!handle) {
      return null;
    }
    const parent = await this.ctx.handles.get<string>(PARENT_KEY);
    if ((await handle.queryPermission({ mode: 'readwrite' })) === 'granted') {
      return this.checked(handle, parent);
    }
    return {
      label: 'Reconnect your folder',
      hint: 'Your browser needs permission again.',
      run: async () => {
        if ((await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') {
          throw new StoreError(`Access to “${handle.name}” was not allowed`, 'permission');
        }
        return this.checked(handle, parent);
      }
    };
  }

  private async checked(handle: DirHandle, parent: string | null): Promise<Outcome> {
    if (await reachable(handle)) {
      return this.connection(handle, parent);
    }
    return {
      label: 'Pick your folder again',
      hint: `“${handle.name}” can't be found.`,
      run: () => this.connect()
    };
  }

  async connect(): Promise<Outcome> {
    let handle: DirHandle;
    let parent: string | null = null;
    try {
      const picked: DirHandle = await (window as any).showDirectoryPicker({
        id: 'jupyterlite-persist',
        mode: 'readwrite',
        startIn: 'documents'
      });
      handle = picked;
      if (picked.name !== this.ctx.folder) {
        handle = (await picked.getDirectoryHandle(this.ctx.folder, { create: true })) as DirHandle;
        parent = picked.name || null;
      }
    } catch (e: any) {
      throw new StoreError(
        e?.name === 'AbortError' ? 'No folder was picked' : `Could not open the folder: ${e?.message ?? e}`,
        'error'
      );
    }
    await this.ctx.handles.set(HANDLE_KEY, handle);
    if (parent) {
      await this.ctx.handles.set(PARENT_KEY, parent);
    } else {
      await this.ctx.handles.remove(PARENT_KEY);
    }
    return this.connection(handle, parent);
  }

  async disconnect(): Promise<void> {
    await this.ctx.handles.remove(HANDLE_KEY);
    await this.ctx.handles.remove(PARENT_KEY);
  }

  private connection(handle: DirHandle, parent: string | null): IConnection {
    const where = parent ? `${parent} › ${handle.name}` : handle.name;
    return {
      store: new FolderStore(handle),
      account: handle.name,
      location: where,
      detail: where
    };
  }
}
