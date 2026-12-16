import { Contents } from '@jupyterlab/services';

export function normalize(path: string): string {
  const raw = String(path ?? '');
  const parts = raw.split('/').filter(p => p !== '' && p !== '.');
  if (parts.includes('..')) {
    throw new Error(`Invalid path: ${raw}`);
  }
  return parts.join('/');
}

export async function siblingName(
  path: string,
  tag: string,
  taken: (p: string) => Promise<boolean>
): Promise<string> {
  const name = basename(path);
  const ext = extname(path) ? name.slice(-extname(path).length) : '';
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let i = 1; ; i++) {
    const candidate = join(dirname(path), `${stem} (${tag}${i > 1 ? ` ${i}` : ''})${ext}`);
    if (!(await taken(candidate))) {
      return candidate;
    }
  }
}

export const basename = (path: string): string =>
  path.slice(path.lastIndexOf('/') + 1);

export const dirname = (path: string): string => {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
};

export const extname = (path: string): string => {
  const name = basename(path);
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i).toLowerCase() : '';
};

export const join = (...parts: string[]): string =>
  parts.filter(p => p !== '' && p != null).join('/');

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.py', '.csv', '.tsv', '.json', '.geojson',
  '.yml', '.yaml', '.toml', '.ini', '.cfg', '.html', '.htm', '.css', '.js',
  '.mjs', '.ts', '.svg', '.xml', '.r', '.sh', '.tex', '.rst', '.sql', '.log'
]);

const MIME_TYPES: Record<string, string> = {
  '.ipynb': 'application/x-ipynb+json',
  '.json': 'application/json',
  '.geojson': 'application/geo+json',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.py': 'text/x-python',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml',
  '.yml': 'text/x-yaml',
  '.yaml': 'text/x-yaml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip'
};

export interface IKind {
  type: Contents.ContentType;
  format: Contents.FileFormat;
  mimetype: string;
}

export function kindOf(path: string, isDir: boolean): IKind {
  if (isDir) {
    return { type: 'directory', format: 'json', mimetype: '' };
  }
  const ext = extname(path);
  if (ext === '.ipynb') {
    return { type: 'notebook', format: 'json', mimetype: MIME_TYPES[ext] };
  }
  const text = TEXT_EXTENSIONS.has(ext);
  return {
    type: 'file',
    format: text ? 'text' : 'base64',
    mimetype: MIME_TYPES[ext] ?? (text ? 'text/plain' : 'application/octet-stream')
  };
}

export const iso = (ms: number | undefined): string =>
  new Date(Number.isFinite(ms) && (ms as number) > 0 ? (ms as number) : 0).toISOString();

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

export const fromBase64 = (b64: string): Uint8Array =>
  Uint8Array.from(atob(b64 || ''), c => c.charCodeAt(0));

const sorted = (_: string, value: unknown): unknown =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : value;

export async function sameContent(a: Blob, b: Blob): Promise<boolean> {
  const [x, y] = await Promise.all([a.arrayBuffer(), b.arrayBuffer()]);
  if (x.byteLength === y.byteLength) {
    const u = new Uint8Array(x);
    const v = new Uint8Array(y);
    if (u.every((byte, i) => byte === v[i])) {
      return true;
    }
  }
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    return (
      JSON.stringify(JSON.parse(decoder.decode(x)), sorted) === JSON.stringify(JSON.parse(decoder.decode(y)), sorted)
    );
  } catch {
    return false;
  }
}

export function modelToBlob(model: Partial<Contents.IModel>): Blob {
  const { format, content, mimetype } = model;
  const type = mimetype || 'application/octet-stream';
  if (content == null) {
    return new Blob([''], { type });
  }
  if (format === 'json' || (typeof content === 'object' && !(content instanceof Uint8Array))) {
    return new Blob([JSON.stringify(content, null, 1) + '\n'], { type });
  }
  if (format === 'base64') {
    return new Blob([fromBase64(content as string) as BlobPart], { type });
  }
  return new Blob([String(content)], { type });
}
