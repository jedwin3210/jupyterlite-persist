import { Dialog, InputDialog } from '@jupyterlab/apputils';
import { PageConfig } from '@jupyterlab/coreutils';
import { Widget } from '@lumino/widgets';

import { githubIcon } from '../icons';
import { basename, dirname, join, toBase64 } from '../paths';
import { IEntry, IFileStore, StoreError, isAuthError, isNotFound } from '../store';
import { IAction, IBackend, IBackendContext, IConnection, Outcome } from './types';

const API = 'https://api.github.com';
const AUTHORIZE = 'https://github.com/login/oauth/authorize';
const CHANNEL = 'jupyterlite-persist:github';
const KEEP = '.gitkeep';
const CALLBACK_PATH = 'extensions/jupyterlite-persist/static/github-callback.html';

export interface IGitHubSettings {
  clientId: string;
  appSlug: string;
  relay: string;
  repo?: string;
  template?: string;
  callbackUrl?: string;
}

interface IToken {
  value: string;
  expires: number;
}

interface IRepo {
  id: number;
  name: string;
  full_name: string;
  default_branch: string;
  owner: { login: string };
  permissions?: { push?: boolean };
}

interface ITreeItem {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const encodePath = (p: string): string => p.split('/').map(encodeURIComponent).join('/');

function randomString(bytes: number): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return toBase64(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return toBase64(new Uint8Array(digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function popupFeatures(width: number, height: number): string {
  const left = Math.max(0, (window.screenX ?? 0) + (window.outerWidth - width) / 2);
  const top = Math.max(0, (window.screenY ?? 0) + (window.outerHeight - height) / 2);
  return `popup,width=${width},height=${height},left=${Math.round(left)},top=${Math.round(top)}`;
}

class GitHubApi {
  constructor(private token: () => string | null) {}

  async call(method: string, path: string, body: unknown, what: string, accept = 'application/vnd.github+json'): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const token = this.token();
      if (!token) {
        throw new StoreError(`${what}: your GitHub sign-in expired`, 'auth');
      }
      let res: Response;
      try {
        res = await fetch(`${API}${path}`, {
          method,
          cache: 'no-store',
          credentials: 'omit',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: accept,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
          },
          body: body === undefined ? undefined : JSON.stringify(body)
        });
      } catch {
        throw new StoreError(`${what}: could not reach GitHub`, 'network');
      }
      if (res.ok) {
        return res;
      }
      const detail = await res
        .json()
        .then((j: any) => j?.message ?? '')
        .catch(() => '');
      const retryAfter = Number(res.headers.get('retry-after'));
      const limited =
        res.status === 429 ||
        (res.status === 403 && (retryAfter > 0 || res.headers.get('x-ratelimit-remaining') === '0'));
      if (attempt < 2 && ((limited && retryAfter > 0 && retryAfter <= 60) || res.status >= 500)) {
        await sleep(limited ? retryAfter * 1000 : 2 ** attempt * 1000 + Math.random() * 500);
        continue;
      }
      const text = `${what}: ${detail || `error ${res.status}`}`;
      if (res.status === 401) {
        throw new StoreError(`${what}: your GitHub sign-in expired`, 'auth');
      }
      if (limited || res.status >= 500) {
        throw new StoreError(`${what}: GitHub is busy, try again in a minute`, 'network');
      }
      if (res.status === 404) {
        throw new StoreError(text, 'not_found');
      }
      if (res.status === 409) {
        throw new StoreError(text, 'exists');
      }
      if (res.status === 422) {
        throw new StoreError(text, 'bad_request');
      }
      throw new StoreError(text, res.status === 403 ? 'permission' : 'error');
    }
  }

  async json<T = any>(method: string, path: string, body: unknown, what: string): Promise<T> {
    return (await this.call(method, path, body, what)).json();
  }
}

class GitHubStore implements IFileStore {
  private shas = new Map<string, string>();
  private times: Map<string, { sha: string; time: number }>;
  private headTime = Date.now();
  private chain: Promise<unknown> = Promise.resolve();
  private saving = false;

  constructor(private api: GitHubApi, private repo: IRepo, private timesKey?: string) {
    this.times = this.loadTimes();
  }

  private loadTimes(): Map<string, { sha: string; time: number }> {
    try {
      const raw = this.timesKey ? JSON.parse(localStorage.getItem(this.timesKey) || '{}') : {};
      return new Map(
        Object.entries(raw).filter(
          (e): e is [string, { sha: string; time: number }] =>
            typeof (e[1] as any)?.sha === 'string' && typeof (e[1] as any)?.time === 'number'
        )
      );
    } catch {
      return new Map();
    }
  }

  private saveTimes(): void {
    if (!this.timesKey || this.saving) {
      return;
    }
    this.saving = true;
    queueMicrotask(() => {
      this.saving = false;
      try {
        const entries = [...this.times.entries()].slice(-5000);
        localStorage.setItem(this.timesKey!, JSON.stringify(Object.fromEntries(entries)));
      } catch {
        return;
      }
    });
  }

  private setTime(path: string, sha: string, time: number): void {
    this.times.delete(path);
    this.times.set(path, { sha, time });
    this.saveTimes();
  }

  private get base(): string {
    return `/repos/${encodeURIComponent(this.repo.owner.login)}/${encodeURIComponent(this.repo.name)}`;
  }

  private get branch(): string {
    return this.repo.default_branch;
  }

  private contents(path: string): string {
    return `${this.base}/contents/${encodePath(path)}`;
  }

  async init(): Promise<void> {
    try {
      const head = await this.api.json('GET', `${this.base}/commits/${encodePath(this.branch)}`, undefined, 'open your repository');
      this.headTime = Date.parse(head?.commit?.committer?.date ?? '') || Date.now();
    } catch (e) {
      if (!(e instanceof StoreError) || (e.code !== 'exists' && e.code !== 'not_found')) {
        throw e;
      }
    }
  }

  async list(dir: string): Promise<IEntry[]> {
    let items: any;
    try {
      items = await this.api.json('GET', `${this.contents(dir)}?ref=${encodeURIComponent(this.branch)}`, undefined, `list ${dir || '/'}`);
    } catch (e) {
      if (isNotFound(e) && !dir) {
        return [];
      }
      throw e;
    }
    if (!Array.isArray(items)) {
      throw new StoreError(`list ${dir}: not a folder`, 'not_found');
    }
    const out: IEntry[] = [];
    for (const item of items) {
      if (item.type === 'dir') {
        out.push({ name: item.name, isDir: true, size: 0, modified: 0 });
      } else if ((item.type === 'file' || item.type === 'symlink') && item.name !== KEEP) {
        const path = join(dir, item.name);
        this.shas.set(path, item.sha);
        out.push({ name: item.name, isDir: false, size: Number(item.size ?? 0), modified: this.timeFor(path, item.sha) });
      }
    }
    return out;
  }

  async stat(path: string): Promise<IEntry> {
    if (!path) {
      return { name: '', isDir: true, size: 0, modified: 0 };
    }
    const found = (await this.list(dirname(path))).find(e => e.name === basename(path));
    if (!found) {
      throw new StoreError(`stat ${path}: not found`, 'not_found');
    }
    return found;
  }

  async read(path: string): Promise<Blob> {
    const res = await this.api.call(
      'GET',
      `${this.contents(path)}?ref=${encodeURIComponent(this.branch)}`,
      undefined,
      `read ${path}`,
      'application/vnd.github.raw+json'
    );
    return res.blob();
  }

  write(path: string, data: Blob): Promise<IEntry> {
    return this.serial(() => this.put(path, data));
  }

  mkdir(path: string): Promise<IEntry> {
    return this.serial(async () => {
      try {
        await this.list(path);
      } catch (e) {
        if (!isNotFound(e)) {
          throw e;
        }
        await this.put(join(path, KEEP), new Blob(['']));
      }
      return { name: basename(path), isDir: true, size: 0, modified: Date.now() };
    });
  }

  remove(path: string): Promise<void> {
    return this.serial(async () => {
      const blobs = await this.blobsUnder(path);
      if (!blobs.length) {
        throw new StoreError(`delete ${path}: not found`, 'not_found');
      }
      await this.commit(
        `Delete ${path}`,
        blobs.map(b => ({ path: b.path, mode: b.mode, type: 'blob', sha: null }))
      );
      this.forget(path);
    });
  }

  move(from: string, to: string): Promise<IEntry> {
    return this.serial(async () => {
      const blobs = await this.blobsUnder(from);
      if (!blobs.length) {
        throw new StoreError(`rename ${from}: not found`, 'not_found');
      }
      const isDir = !(blobs.length === 1 && blobs[0].path === from);
      const moved = blobs.map(b => ({ ...b, path: to + b.path.slice(from.length) }));
      await this.commit(`Rename ${from} to ${to}`, [
        ...moved.map(b => ({ path: b.path, mode: b.mode, type: 'blob', sha: b.sha })),
        ...blobs.map(b => ({ path: b.path, mode: b.mode, type: 'blob', sha: null }))
      ]);
      this.forget(from);
      const now = Date.now();
      for (const b of moved) {
        this.shas.set(b.path, b.sha);
        this.setTime(b.path, b.sha, now);
      }
      return { name: basename(to), isDir, size: 0, modified: now };
    });
  }

  private async put(path: string, data: Blob): Promise<IEntry> {
    const content = toBase64(new Uint8Array(await data.arrayBuffer()));
    for (let attempt = 0; ; attempt++) {
      if (!this.shas.has(path)) {
        await this.list(dirname(path)).catch(e => {
          if (!isNotFound(e)) {
            throw e;
          }
        });
      }
      const sha = this.shas.get(path);
      try {
        const res = await this.api.json('PUT', this.contents(path), {
          message: `Save ${path}`,
          content,
          branch: this.branch,
          ...(sha ? { sha } : {})
        }, `save ${path}`);
        const now = Date.now();
        this.shas.set(path, res.content.sha);
        this.setTime(path, res.content.sha, now);
        return { name: basename(path), isDir: false, size: Number(res.content.size ?? data.size), modified: now };
      } catch (e) {
        const stale = e instanceof StoreError && (e.code === 'exists' || e.code === 'bad_request');
        if (attempt > 0 || !stale) {
          throw e;
        }
        this.shas.delete(path);
      }
    }
  }

  private timeFor(path: string, sha: string): number {
    const known = this.times.get(path);
    if (known?.sha === sha) {
      return known.time;
    }
    const time = known ? Date.now() : this.headTime;
    this.setTime(path, sha, time);
    return time;
  }

  private async blobsUnder(path: string): Promise<ITreeItem[]> {
    const tree = await this.api.json<{ tree: ITreeItem[] }>(
      'GET',
      `${this.base}/git/trees/${encodePath(this.branch)}?recursive=1`,
      undefined,
      `read ${path}`
    );
    return tree.tree.filter(
      t => t.type === 'blob' && (t.path === path || t.path.startsWith(`${path}/`))
    );
  }

  private async commit(message: string, changes: { path: string; mode: string; type: string; sha: string | null }[]): Promise<void> {
    const ref = `${this.base}/git/refs/heads/${encodePath(this.branch)}`;
    for (let attempt = 0; ; attempt++) {
      const head = await this.api.json('GET', `${this.base}/git/ref/heads/${encodePath(this.branch)}`, undefined, message);
      const parent = await this.api.json('GET', `${this.base}/git/commits/${head.object.sha}`, undefined, message);
      const tree = await this.api.json('POST', `${this.base}/git/trees`, { base_tree: parent.tree.sha, tree: changes }, message);
      const commit = await this.api.json('POST', `${this.base}/git/commits`, { message, tree: tree.sha, parents: [head.object.sha] }, message);
      try {
        await this.api.json('PATCH', ref, { sha: commit.sha, force: false }, message);
        return;
      } catch (e) {
        if (attempt > 0 || !(e instanceof StoreError) || e.code !== 'bad_request') {
          throw e;
        }
      }
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private forget(path: string): void {
    for (const map of [this.shas, this.times]) {
      for (const key of [...map.keys()]) {
        if (key === path || key.startsWith(`${path}/`)) {
          map.delete(key);
        }
      }
    }
    this.saveTimes();
  }
}

export class GitHubBackend implements IBackend {
  readonly id = 'github';
  readonly label = 'GitHub';
  readonly short = 'GitHub';
  readonly provider = 'GitHub';
  readonly description = 'A private repository you choose.';
  readonly icon = githubIcon;

  private settings: IGitHubSettings;
  private memory: IToken | null = null;

  constructor(private ctx: IBackendContext) {
    this.settings = ctx.settings as IGitHubSettings;
  }

  unsupportedReason(): string | null {
    return typeof BroadcastChannel === 'function' && !!crypto?.subtle ? null : 'Needs a newer browser';
  }

  async resume(): Promise<Outcome | null> {
    if (this.token()) {
      try {
        return await this.afterSignIn();
      } catch (e) {
        if (!isAuthError(e)) {
          throw e;
        }
        this.setToken(null);
      }
    }
    const last = this.read('github-login');
    return {
      label: 'Sign in to GitHub',
      hint: last
        ? `Last used here by ${last}`
        : 'Sign in to keep saving to GitHub.',
      run: () => this.connect()
    };
  }

  async connect(): Promise<Outcome> {
    await this.signIn();
    return this.afterSignIn();
  }

  async disconnect(): Promise<void> {
    const token = this.token();
    this.setToken(null);
    try {
      const repo = JSON.parse(this.read('github-repo') || 'null');
      if (repo?.id) {
        this.remove(`github-times:${repo.id}`);
      }
    } catch {
      this.remove('github-repo');
    }
    this.remove('github-repo');
    this.remove('github-login');
    this.setSession(false);
    if (token) {
      await fetch(`${this.relay}/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ access_token: token }),
        credentials: 'omit'
      }).catch(() => undefined);
    }
  }

  private get relay(): string {
    return this.settings.relay.replace(/\/+$/, '');
  }

  private get callbackUrl(): string {
    return this.settings.callbackUrl ?? new URL(CALLBACK_PATH, new URL(PageConfig.getBaseUrl(), location.href)).href;
  }

  private get repoName(): string {
    return this.settings.repo ?? `${this.ctx.folder.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}-work`;
  }

  private async signIn(): Promise<void> {
    const popup = window.open('about:blank', 'jupyterlite-persist-github', popupFeatures(620, 760));
    if (!popup) {
      throw new StoreError('Your browser blocked the GitHub sign-in window. Allow pop-ups for this site and try again.', 'error');
    }
    try {
      const state = randomString(32);
      const verifier = randomString(48);
      const url = new URL(AUTHORIZE);
      url.searchParams.set('client_id', this.settings.clientId);
      url.searchParams.set('redirect_uri', this.callbackUrl);
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', await s256(verifier));
      url.searchParams.set('code_challenge_method', 'S256');
      const login = this.inSession() ? this.read('github-login') : null;
      if (login) {
        url.searchParams.set('login', login);
      } else {
        url.searchParams.set('prompt', 'select_account');
      }
      const reply = waitForReply(popup, data => data?.type === 'oauth' && data.state === state);
      popup.location.href = url.href;
      const msg = await reply;
      if (msg.error || !msg.code) {
        throw new StoreError(
          msg.error === 'access_denied' ? 'GitHub sign-in was cancelled' : `GitHub sign-in failed: ${msg.error_description ?? msg.error ?? 'no code'}`,
          'error'
        );
      }
      await this.exchange(msg.code, verifier);
    } finally {
      if (!popup.closed) {
        popup.close();
      }
    }
  }

  private async exchange(code: string, verifier: string): Promise<void> {
    const remembered = this.rememberedRepo();
    let res: Response;
    try {
      res = await fetch(`${this.relay}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'omit',
        cache: 'no-store',
        body: JSON.stringify({
          code,
          code_verifier: verifier,
          redirect_uri: this.callbackUrl,
          ...(remembered ? { repository_id: remembered.id } : {})
        })
      });
    } catch {
      throw new StoreError('Could not reach the sign-in service', 'network');
    }
    const body: any = await res.json().catch(() => null);
    if (!body || typeof body !== 'object' || body.error || typeof body.access_token !== 'string') {
      if (remembered) {
        this.remove('github-repo');
      }
      throw new StoreError(`GitHub sign-in failed: ${body?.error_description ?? body?.error ?? `error ${res.status}`}. Please try again.`, 'error');
    }
    this.setToken({ value: body.access_token, expires: Date.now() + (Number(body.expires_in) || 8 * 3600) * 1000 });
  }

  private async afterSignIn(): Promise<Outcome> {
    const api = new GitHubApi(() => this.token());
    const user = await api.json<{ login: string }>('GET', '/user', undefined, 'read your account');
    this.write('github-login', user.login);
    this.setSession(true);
    const repos = await this.installedRepos(api);
    if (!repos.length) {
      return this.setupAction(user.login);
    }
    const repo = await this.pickRepo(repos);
    this.write('github-repo', JSON.stringify({ id: repo.id, full_name: repo.full_name }));
    const store = new GitHubStore(api, repo, this.key(`github-times:${repo.id}`));
    await store.init();
    return {
      store,
      checkpoints: this.ctx.checkpoints(`github:${repo.full_name}`),
      account: user.login,
      location: repo.name,
      detail: `${user.login} · ${repo.full_name}`
    } as IConnection;
  }

  private async installedRepos(api: GitHubApi): Promise<IRepo[]> {
    const { installations = [] } = await api.json<{ installations?: { id: number; app_slug?: string }[] }>(
      'GET',
      '/user/installations?per_page=100',
      undefined,
      'find where this site may save'
    );
    const repos: IRepo[] = [];
    for (const inst of installations) {
      if (inst.app_slug && inst.app_slug !== this.settings.appSlug) {
        continue;
      }
      const { repositories = [] } = await api.json<{ repositories?: IRepo[] }>(
        'GET',
        `/user/installations/${inst.id}/repositories?per_page=100`,
        undefined,
        'list your repositories'
      );
      repos.push(...repositories.filter(r => r.permissions?.push !== false));
    }
    return repos;
  }

  private async pickRepo(repos: IRepo[]): Promise<IRepo> {
    const remembered = this.rememberedRepo();
    const match =
      repos.find(r => r.id === remembered?.id) ??
      (repos.length === 1 ? repos[0] : undefined) ??
      repos.find(r => r.name === this.repoName);
    if (match) {
      return match;
    }
    const picked = await InputDialog.getItem({
      title: 'Which repository should your work be saved to?',
      items: repos.map(r => r.full_name),
      okLabel: 'Use'
    });
    const repo = repos.find(r => r.full_name === picked.value);
    if (!picked.button.accept || !repo) {
      throw new StoreError('No repository was picked', 'error');
    }
    return repo;
  }

  private setupAction(login: string): IAction {
    return {
      label: 'Set up GitHub',
      hint: 'Pick or create a private repository.',
      run: async () => {
        if (!(await this.setupDialog(login))) {
          throw new StoreError('GitHub setup was not finished', 'error');
        }
        return this.afterSignIn();
      }
    };
  }

  private async setupDialog(login: string): Promise<boolean> {
    const create = new URL('https://github.com/new');
    create.searchParams.set('name', this.repoName);
    create.searchParams.set('visibility', 'private');
    create.searchParams.set('owner', login);
    create.searchParams.set('description', 'My course work, saved from JupyterLite');
    const [templateOwner, templateName] = (this.settings.template ?? '').split('/');
    if (templateOwner && templateName) {
      create.searchParams.set('template_owner', templateOwner);
      create.searchParams.set('template_name', templateName);
    }
    const install = `https://github.com/apps/${encodeURIComponent(this.settings.appSlug)}/installations/new`;

    const body = new Widget();
    body.addClass('jp-Persist-setup');
    const steps = document.createElement('ol');
    steps.className = 'jp-Persist-steps';
    steps.append(
      step(
        'Create a private repository',
        `Already have one you want to use? Skip this step.`,
        'Create repository',
        () => window.open(create.href, '_blank', 'noopener')
      ),
      step(
        'Let this site save to it',
        'Choose “Only select repositories”, pick your repository, then press Install.',
        'Choose repository',
        () => window.open(install, '_blank', 'noopener')
      )
    );
    const note = document.createElement('p');
    note.className = 'jp-Persist-setupNote';
    note.textContent = 'This window continues on its own once GitHub says the repository is ready.';

    const dialog = new Dialog({
      title: 'Save your work to GitHub',
      body,
      buttons: [Dialog.cancelButton(), Dialog.okButton({ label: 'I’m done' })],
      hasClose: true
    });
    body.node.append(steps, note);
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = e => {
      if (e.data?.type === 'installed') {
        dialog.resolve(1);
      }
    };
    try {
      return (await dialog.launch()).button.accept;
    } finally {
      channel.close();
    }
  }

  private rememberedRepo(): { id: number; full_name: string } | null {
    try {
      const raw = JSON.parse(this.read('github-repo') || 'null');
      return raw && typeof raw.id === 'number' ? raw : null;
    } catch {
      return null;
    }
  }

  private token(): string | null {
    let raw = this.memory;
    if (!raw) {
      try {
        raw = JSON.parse(sessionStorage.getItem(this.key('github-token')) || 'null') as IToken | null;
      } catch {
        raw = null;
      }
    }
    return raw && raw.expires - 60_000 > Date.now() ? raw.value : null;
  }

  private setToken(token: IToken | null): void {
    this.memory = token;
    try {
      if (token) {
        sessionStorage.setItem(this.key('github-token'), JSON.stringify(token));
      } else {
        sessionStorage.removeItem(this.key('github-token'));
      }
    } catch {
      return;
    }
  }

  private inSession(): boolean {
    try {
      return sessionStorage.getItem(this.key('github-session')) === '1';
    } catch {
      return false;
    }
  }

  private setSession(on: boolean): void {
    try {
      if (on) {
        sessionStorage.setItem(this.key('github-session'), '1');
      } else {
        sessionStorage.removeItem(this.key('github-session'));
      }
    } catch {
      return;
    }
  }

  private key(name: string): string {
    return `${this.ctx.keyPrefix}:${name}`;
  }

  private read(name: string): string | null {
    try {
      return localStorage.getItem(this.key(name));
    } catch {
      return null;
    }
  }

  private write(name: string, value: string): void {
    try {
      localStorage.setItem(this.key(name), value);
    } catch {
      return;
    }
  }

  private remove(name: string): void {
    try {
      localStorage.removeItem(this.key(name));
    } catch {
      return;
    }
  }
}

function step(title: string, text: string, button: string, run: () => void): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'jp-Persist-step';
  const words = document.createElement('div');
  const heading = document.createElement('div');
  heading.className = 'jp-Persist-optionTitle';
  heading.textContent = title;
  const detail = document.createElement('div');
  detail.className = 'jp-Persist-optionDescription';
  detail.textContent = text;
  words.append(heading, detail);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'jp-Persist-optionButton';
  btn.textContent = `${button} ↗`;
  btn.addEventListener('click', run);
  li.append(words, btn);
  return li;
}

function waitForReply(popup: Window, accept: (data: any) => boolean): Promise<any> {
  const channel = new BroadcastChannel(CHANNEL);
  return new Promise((resolve, reject) => {
    let closedSince = 0;
    const finish = (): void => {
      channel.close();
      clearInterval(poll);
      clearTimeout(timer);
    };
    channel.onmessage = e => {
      if (accept(e.data)) {
        finish();
        resolve(e.data);
      }
    };
    const poll = setInterval(() => {
      if (!popup.closed) {
        closedSince = 0;
        return;
      }
      closedSince ||= Date.now();
      if (Date.now() - closedSince > 1500) {
        finish();
        reject(new StoreError('Sign-in was closed before it finished', 'error'));
      }
    }, 300);
    const timer = setTimeout(() => {
      finish();
      reject(new StoreError('GitHub sign-in took too long. Please try again.', 'error'));
    }, 10 * 60 * 1000);
  });
}
