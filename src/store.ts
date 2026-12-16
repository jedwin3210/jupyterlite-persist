export interface IEntry {
  name: string;
  isDir: boolean;
  size: number;
  modified: number;
  created?: number;
}

export interface IFileStore {
  list(dir: string): Promise<IEntry[]>;
  stat(path: string): Promise<IEntry>;
  read(path: string): Promise<Blob>;
  write(path: string, data: Blob): Promise<IEntry>;
  mkdir(path: string): Promise<IEntry>;
  remove(path: string): Promise<void>;
  move(from: string, to: string): Promise<IEntry>;
  clear?(): Promise<void>;
}

export type StoreErrorCode =
  | 'not_found'
  | 'exists'
  | 'network'
  | 'auth'
  | 'permission'
  | 'bad_request'
  | 'error';

const STATUS: Partial<Record<StoreErrorCode, number>> = {
  not_found: 404,
  exists: 409,
  permission: 403,
  bad_request: 400
};

export class StoreError extends Error {
  readonly response?: Response;

  constructor(message: string, readonly code: StoreErrorCode = 'error') {
    super(message);
    this.name = 'StoreError';
    const status = STATUS[code];
    if (status && typeof Response !== 'undefined') {
      this.response = new Response(null, { status });
    }
  }
}

export const isNotFound = (e: unknown): boolean =>
  (e instanceof StoreError && e.code === 'not_found') ||
  (e as { response?: Response })?.response?.status === 404;

export const isAuthError = (e: unknown): boolean =>
  e instanceof StoreError && e.code === 'auth';

export function isNetworkError(e: unknown): boolean {
  if (e instanceof StoreError) {
    return e.code === 'network';
  }
  const msg = `${(e as Error)?.message ?? ''}`;
  return (
    (typeof navigator !== 'undefined' && navigator.onLine === false) ||
    /failed to fetch|networkerror|network error|load failed|timed? ?out/i.test(msg)
  );
}

export const isUnreachable = (e: unknown): boolean => isNetworkError(e) || isAuthError(e);
