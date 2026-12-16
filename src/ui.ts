import { Dialog, showDialog } from '@jupyterlab/apputils';
import { LabIcon, caretDownEmptyIcon, ellipsesIcon } from '@jupyterlab/ui-components';
import { Widget } from '@lumino/widgets';

import { IBackend } from './backends';
import { browserIcon, cloudOffIcon } from './icons';
import { IState, Persist } from './persist';

const CHOOSER_TITLE = 'Where should your work be saved?';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = ''
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text) {
    node.textContent = text;
  }
  return node;
}

function iconNode(icon: LabIcon, className = 'jp-Persist-icon'): HTMLElement {
  return icon.element({ className, tag: 'span', elementPosition: 'center' });
}

function statusIcon(icon: LabIcon): HTMLElement {
  const wrap = el('span', 'jp-Persist-iconWrap');
  wrap.append(iconNode(icon), el('span', 'jp-Persist-dot'));
  return wrap;
}

export class StatusButton extends Widget {
  private _button: HTMLButtonElement;
  private _more: HTMLButtonElement;

  constructor(private persist: Persist) {
    super();
    this.addClass('jp-Persist-status');
    this._button = el('button', 'jp-Persist-pill');
    this._button.type = 'button';
    this._more = el('button', 'jp-Persist-more');
    this._more.type = 'button';
    this._more.title = 'Choose where to save';
    this._more.setAttribute('aria-label', 'Choose where to save');
    this._more.append(iconNode(caretDownEmptyIcon, 'jp-Persist-caret'));
    this.node.append(this._button, this._more);
    this._button.addEventListener('click', () => {
      if (this.persist.state.status === 'action') {
        void this.persist.runAction();
      } else if (this.persist.state.status !== 'busy') {
        openChooser(this.persist);
      }
    });
    this._more.addEventListener('click', () => openChooser(this.persist));
    this._button.addEventListener('pointerenter', () => {
      const backend = this.persist.state.backend;
      if (backend && !backend.needsReload?.()) {
        backend.prepare?.();
      }
    });
    persist.changed.connect(this._render, this);
    this._render();
  }

  private _render(): void {
    const s = this.persist.state;
    const b = this._button;
    b.replaceChildren();
    b.dataset.status = s.status;
    this.node.dataset.status = s.status;
    const moreHadFocus = document.activeElement === this._more;
    if (s.status === 'busy') {
      b.setAttribute('aria-disabled', 'true');
    } else {
      b.removeAttribute('aria-disabled');
    }
    this._more.hidden = s.status !== 'action';
    if (moreHadFocus && this._more.hidden) {
      b.focus();
    }
    const label = el('span', 'jp-Persist-label');
    let icon: LabIcon | null = s.backend?.icon ?? browserIcon;
    let title = '';
    switch (s.status) {
      case 'busy':
        icon = null;
        b.append(el('span', 'jp-Persist-spinner'));
        label.textContent = s.busyText ?? 'Connecting…';
        title = label.textContent;
        break;
      case 'action':
        label.textContent = s.action!.label;
        title = s.action!.hint;
        break;
      case 'offline':
        icon = cloudOffIcon;
        label.textContent = `Offline · ${s.pending} not synced`;
        title = `${s.backend!.label} can't be reached (${s.detail}). Your work is kept in this browser and will be sent when it's back.`;
        break;
      case 'connected':
        label.textContent = `Synced to ${s.backend!.short}`;
        title = `${s.backend!.label}: ${s.detail}. Click to change.`;
        break;
      default:
        label.textContent = 'This browser only';
        title = 'Your work is saved in this browser only. Click to choose where to save it.';
    }
    if (icon) {
      b.append(statusIcon(icon));
    }
    b.append(label);
    if (s.status !== 'busy' && s.status !== 'action') {
      b.append(iconNode(caretDownEmptyIcon, 'jp-Persist-caret'));
    }
    b.title = title;
  }
}

function preloadIsSafe(persist: Persist, backend: IBackend): boolean {
  if (!backend.needsReload) {
    return true;
  }
  const reloaders = persist.backends.filter(b => b.needsReload).length;
  return reloaders <= 1 || backend === persist.remembered || backend === persist.attached;
}

export function openChooser(persist: Persist): void {
  const body = new Widget();
  body.addClass('jp-Persist-chooser');
  const list = el('ul', 'jp-Persist-options');
  list.setAttribute('role', 'list');
  list.tabIndex = -1;
  body.node.append(list);
  if (persist.privacy) {
    const privacy = el('a', 'jp-Persist-privacy');
    privacy.href = persist.privacy;
    privacy.target = '_blank';
    privacy.rel = 'noopener';
    privacy.textContent = 'Privacy';
    body.node.append(privacy);
  }
  const dialog = new Dialog({
    title: CHOOSER_TITLE,
    body,
    buttons: [Dialog.cancelButton({ label: 'Close' })],
    hasClose: true,
    focusNodeSelector: '.jp-Persist-options'
  });
  dialog.addClass('jp-Persist-dialog');
  dialog.node.setAttribute('aria-label', CHOOSER_TITLE);
  const close = (): void => dialog.resolve(0);

  const render = (s: IState): void => {
    const active = document.activeElement as HTMLElement | null;
    const focusKey = active && list.contains(active) ? active.dataset.key : undefined;
    const busy = s.status === 'busy';
    const attached = persist.attached;
    const rows: HTMLLIElement[] = [];

    rows.push(
      option({
        key: 'browser',
        icon: browserIcon,
        title: 'This browser',
        description: 'Only on this device. Clearing browser data erases it.',
        current: !attached && !busy,
        button: busy || !attached ? null : { label: 'Use', run: () => (close(), void persist.disconnect()) }
      })
    );

    for (const backend of persist.backends) {
      const unsupported = backend.unsupportedReason();
      const isAttached = backend === attached;
      const hasAction = s.status === 'action' && s.backend === backend;
      let meta = '';
      let button: IOptionButton | null = null;
      const menu: IOptionButton[] = [];
      if (unsupported) {
        meta = unsupported;
      } else if (busy) {
        meta = s.backend === backend ? s.busyText ?? 'Connecting…' : '';
      } else if (hasAction) {
        meta = s.action!.hint;
        button = { label: s.action!.label, accent: true, run: () => (close(), void persist.runAction()) };
        if (backend.id === 'local-folder') {
          menu.push({ label: 'Pick another folder', run: () => (close(), void persist.choose(backend.id, true)) });
        }
        menu.push({ label: `Stop using ${backend.short}`, run: () => (close(), void persist.disconnect()) });
      } else if (isAttached) {
        meta = s.status === 'offline' ? `Offline · ${s.pending} not synced · ${s.detail}` : s.detail ?? '';
        button = { label: 'Disconnect', run: () => (close(), void persist.disconnect()) };
        if (backend.id === 'local-folder' && s.status === 'connected') {
          menu.push({ label: 'Change folder', run: () => (close(), void persist.choose(backend.id, true)) });
          if (persist.copyCourse) {
            menu.push({ label: 'Copy whole course', run: () => (close(), void confirmCopyAll(persist, s.location ?? backend.short)) });
          }
        }
      } else {
        button = {
          label: 'Use',
          run: () => (close(), void persist.choose(backend.id)),
          prepare: preloadIsSafe(persist, backend) ? () => backend.prepare?.() : undefined
        };
      }
      rows.push(
        option({
          key: backend.id,
          icon: backend.icon,
          title: backend.label,
          description: backend.description,
          meta,
          current: isAttached && !busy,
          disabled: !!unsupported,
          button,
          menu
        })
      );
    }
    list.replaceChildren(...rows);
    if (focusKey) {
      const target = list.querySelector<HTMLElement>(`[data-key="${CSS.escape(focusKey)}"]`);
      (target ?? list).focus();
    }
  };

  render(persist.state);
  const onChange = (_: Persist, s: IState): void => render(s);
  persist.changed.connect(onChange);
  const swallow = (e: MouseEvent): void => {
    if (e.detail > 1) {
      e.stopPropagation();
    }
  };
  window.addEventListener('click', swallow, true);
  setTimeout(() => window.removeEventListener('click', swallow, true), 500);
  void dialog.launch().then(() => persist.changed.disconnect(onChange));
}

interface IOptionButton {
  label: string;
  accent?: boolean;
  run(): void;
  prepare?(): void;
}

interface IOption {
  key: string;
  icon: LabIcon;
  title: string;
  description: string;
  meta?: string;
  current?: boolean;
  disabled?: boolean;
  button: IOptionButton | null;
  menu?: IOptionButton[];
}

export async function confirmCopyAll(persist: Persist, where: string): Promise<void> {
  const result = await showDialog({
    title: 'Copy the whole course?',
    body: `Every course file is copied into ${where}, so the whole course is on this computer. Copied files won't get later fixes from the course.`,
    buttons: [Dialog.cancelButton(), Dialog.okButton({ label: 'Copy' })]
  });
  if (result.button.accept) {
    await persist.copyCourseFiles(['']);
  }
}

function option(o: IOption): HTMLLIElement {
  const row = el('li', 'jp-Persist-option');
  row.classList.toggle('jp-mod-current', !!o.current);
  row.classList.toggle('jp-mod-disabled', !!o.disabled);

  const text = el('div', 'jp-Persist-optionText');
  const heading = el('div', 'jp-Persist-optionTitle', o.title);
  if (o.current) {
    heading.append(el('span', 'jp-Persist-badge', 'In use'));
  }
  const description = el('div', 'jp-Persist-optionDescription', o.description);
  description.title = o.description;
  text.append(heading, description);
  if (o.meta) {
    const meta = el('div', 'jp-Persist-optionMeta', o.meta);
    meta.title = o.meta;
    text.append(meta);
  }
  row.append(iconNode(o.icon, 'jp-Persist-optionIcon'), text);

  const actions = el('div', 'jp-Persist-optionActions');
  if (o.button) {
    const btn = el('button', 'jp-Persist-optionButton', o.button.label);
    btn.type = 'button';
    btn.dataset.key = o.key;
    btn.setAttribute('aria-label', `${o.button.label}: ${o.title}`);
    btn.classList.toggle('jp-mod-accent', !!o.button.accent);
    btn.addEventListener('click', () => o.button!.run());
    if (o.button.prepare) {
      btn.addEventListener('pointerenter', o.button.prepare, { once: true });
      btn.addEventListener('focus', o.button.prepare, { once: true });
    }
    actions.append(btn);
  }
  if (o.menu?.length) {
    const more = el('button', 'jp-Persist-optionMore');
    more.type = 'button';
    more.dataset.key = `${o.key}:more`;
    more.title = 'More options';
    more.setAttribute('aria-label', `More options: ${o.title}`);
    more.setAttribute('aria-haspopup', 'menu');
    more.append(iconNode(ellipsesIcon, 'jp-Persist-optionMoreIcon'));
    const pop = el('div', 'jp-Persist-menu');
    pop.setAttribute('popover', 'auto');
    pop.setAttribute('role', 'menu');
    for (const item of o.menu) {
      const entry = el('button', 'jp-Persist-menuItem', item.label);
      entry.type = 'button';
      entry.setAttribute('role', 'menuitem');
      entry.addEventListener('click', () => {
        pop.hidePopover();
        item.run();
      });
      pop.append(entry);
    }
    pop.addEventListener('beforetoggle', (e: Event) => {
      if ((e as ToggleEvent).newState === 'open') {
        const r = more.getBoundingClientRect();
        pop.style.top = `${r.bottom + 4}px`;
        pop.style.left = `${r.right}px`;
      }
      more.setAttribute('aria-expanded', String((e as ToggleEvent).newState === 'open'));
    });
    const onEscape = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        pop.hidePopover();
        more.focus();
      }
    };
    pop.addEventListener('toggle', (e: Event) => {
      if ((e as ToggleEvent).newState === 'open') {
        window.addEventListener('keydown', onEscape, true);
        pop.querySelector<HTMLElement>('.jp-Persist-menuItem')?.focus();
      } else {
        window.removeEventListener('keydown', onEscape, true);
      }
    });
    more.popoverTargetElement = pop;
    actions.append(more, pop);
  }
  if (actions.childElementCount) {
    row.append(actions);
  }
  return row;
}
