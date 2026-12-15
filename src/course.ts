import { PageConfig, URLExt } from '@jupyterlab/coreutils';
import { Contents } from '@jupyterlab/services';

export class CourseFiles {
  private _dirs = new Map<string, Promise<Map<string, Contents.IModel>>>();

  list(dir: string): Promise<Map<string, Contents.IModel>> {
    let found = this._dirs.get(dir);
    if (!found) {
      found = this._fetchDir(dir);
      this._dirs.set(dir, found);
    }
    return found;
  }

  async stat(path: string): Promise<Contents.IModel | null> {
    if (!path) {
      return null;
    }
    const i = path.lastIndexOf('/');
    const parent = i < 0 ? '' : path.slice(0, i);
    return (await this.list(parent)).get(path.slice(i + 1)) ?? null;
  }

  async read(path: string): Promise<Blob> {
    const url = URLExt.join(PageConfig.getBaseUrl(), 'files', URLExt.encodeParts(path));
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Could not load course file ${path} (${response.status})`);
    }
    return response.blob();
  }

  private async _fetchDir(dir: string): Promise<Map<string, Contents.IModel>> {
    const entries = new Map<string, Contents.IModel>();
    const allJson = PageConfig.getOption('contentsAllJsonFile');
    if (!allJson) {
      return entries;
    }
    const url = URLExt.join(
      PageConfig.getBaseUrl(),
      'api/contents',
      URLExt.encodeParts(dir),
      allJson
    );
    try {
      const response = await fetch(url);
      if (response.ok) {
        const json = await response.json();
        for (const item of json?.content ?? []) {
          entries.set(item.name, item);
        }
      }
    } catch {
      // a folder without an index has no course files
    }
    return entries;
  }
}
