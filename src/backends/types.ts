import { LabIcon } from '@jupyterlab/ui-components';

import { IFileStore } from '../store';

export interface IConnection {
  store: IFileStore;
  checkpoints?: IFileStore;
  account: string;
  location: string;
  detail: string;
  tip?: string;
}

export interface IAction {
  label: string;
  hint: string;
  run(): Promise<IConnection | IAction>;
}

export type Outcome = IConnection | IAction;

export const isAction = (o: Outcome | null): o is IAction =>
  !!o && typeof (o as IAction).run === 'function';

export interface IBackend {
  readonly id: string;
  readonly label: string;
  readonly short: string;
  readonly provider?: string;
  readonly description: string;
  readonly icon: LabIcon;
  unsupportedReason(): string | null;
  needsReload?(): boolean;
  prepare?(): void;
  resume(): Promise<Outcome | null>;
  connect(): Promise<Outcome>;
  disconnect(): Promise<void>;
}

export interface IHandleStore {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface IBackendContext {
  folder: string;
  settings: Record<string, any>;
  handles: IHandleStore;
  checkpoints(scope: string): IFileStore;
  keyPrefix: string;
}
