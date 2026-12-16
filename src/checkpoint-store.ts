import { basename } from './paths';
import { IEntry, IFileStore, StoreError } from './store';

interface IKeyValue {
  getItem<T>(key: string): Promise<T | null>;
  setItem<T>(key: string, value: T): Promise<T>;
  removeItem(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

interface IRecord {
  data: Blob;
  modified: number;
}

export class CheckpointStore implements IFileStore {
  constructor(private kv: IKeyValue, private scope: string) {}

  private key(path: string): string {
    return `${this.scope}:${path}`;
  }

  async stat(path: string): Promise<IEntry> {
    const rec = await this.kv.getItem<IRecord>(this.key(path));
    if (!rec) {
      throw new StoreError(`No checkpoint for ${path}`, 'not_found');
    }
    return { name: basename(path), isDir: false, size: rec.data.size, modified: rec.modified };
  }

  async read(path: string): Promise<Blob> {
    const rec = await this.kv.getItem<IRecord>(this.key(path));
    if (!rec) {
      throw new StoreError(`No checkpoint for ${path}`, 'not_found');
    }
    return rec.data;
  }

  async write(path: string, data: Blob): Promise<IEntry> {
    const rec: IRecord = { data, modified: Date.now() };
    await this.kv.setItem(this.key(path), rec);
    return { name: basename(path), isDir: false, size: data.size, modified: rec.modified };
  }

  async remove(path: string): Promise<void> {
    await this.kv.removeItem(this.key(path));
  }

  async clear(): Promise<void> {
    const prefix = `${this.scope}:`;
    for (const key of await this.kv.keys()) {
      if (key.startsWith(prefix)) {
        await this.kv.removeItem(key);
      }
    }
  }

  async list(): Promise<IEntry[]> {
    return [];
  }

  mkdir(path: string): Promise<IEntry> {
    return Promise.resolve({ name: basename(path), isDir: true, size: 0, modified: Date.now() });
  }

  move(from: string): Promise<IEntry> {
    return Promise.reject(new StoreError(`Checkpoints can't be moved: ${from}`, 'error'));
  }
}
