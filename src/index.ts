import { JupyterFrontEnd, JupyterFrontEndPlugin } from '@jupyterlab/application';
import { ICommandPalette, Notification } from '@jupyterlab/apputils';
import { PageConfig } from '@jupyterlab/coreutils';
import { Contents, IDefaultDrive, ServiceManagerPlugin } from '@jupyterlab/services';
import { ILocalForage } from '@jupyterlite/localforage';
import { BrowserStorageDrive } from '@jupyterlite/services';
import { IDefaultFileBrowser } from '@jupyterlab/filebrowser';

import { createBackends } from './backends';
import { CheckpointStore } from './checkpoint-store';
import { readConfig } from './config';
import { CourseFiles } from './course';
import { Persist } from './persist';
import { SwitchDrive } from './switch-drive';
import { StatusButton, openChooser } from './ui';

const shared: { persist: Persist | null } = { persist: null };

const drivePlugin: ServiceManagerPlugin<Contents.IDrive> = {
  id: 'jupyterlite-persist:drive',
  description: 'Browser storage until a student picks somewhere else to keep their work.',
  autoStart: true,
  provides: IDefaultDrive,
  requires: [ILocalForage],
  activate: async (_: null, forage: ILocalForage): Promise<Contents.IDrive> => {
    const baseUrl = PageConfig.getOption('baseUrl');
    const browser = new BrowserStorageDrive({
      storageName: PageConfig.getOption('contentsStorageName') || `JupyterLite Storage - ${baseUrl}`,
      storageDrivers: JSON.parse(PageConfig.getOption('contentsStorageDrivers') || 'null'),
      localforage: forage.localforage
    });
    const keyPrefix = `jupyterlite-persist:${PageConfig.getBaseUrl()}`;
    const drive = new SwitchDrive(browser, keyPrefix);
    const config = readConfig();
    const handleStore = forage.localforage.createInstance({
      name: 'jupyterlite-persist',
      storeName: 'handles',
      driver: forage.localforage.INDEXEDDB
    });
    const checkpointStore = forage.localforage.createInstance({
      name: 'jupyterlite-persist',
      storeName: 'checkpoints',
      driver: forage.localforage.INDEXEDDB
    });
    const handles = {
      get: async <T>(key: string) => ((await handleStore.getItem(`${keyPrefix}:${key}`)) as T) ?? null,
      set: async <T>(key: string, value: T) => {
        await handleStore.setItem(`${keyPrefix}:${key}`, value);
      },
      remove: (key: string) => handleStore.removeItem(`${keyPrefix}:${key}`)
    };
    const persist = new Persist({
      backends: createBackends(config, {
        handles,
        keyPrefix,
        checkpoints: scope => new CheckpointStore(checkpointStore, `${keyPrefix}:${scope}`)
      }),
      drive,
      course: new CourseFiles(),
      keyPrefix,
      copyCourse: config.copyCourse,
      privacy: config.privacy
    });
    shared.persist = persist;
    if (persist.remembered) {
      await Promise.race([
        persist.resume(),
        new Promise(resolve => setTimeout(resolve, config.startWaitMs))
      ]);
    }
    return drive;
  }
};

const uiPlugin: JupyterFrontEndPlugin<void> = {
  id: 'jupyterlite-persist:ui',
  description: 'The "where is my work saved" control in the top bar.',
  autoStart: true,
  optional: [ICommandPalette, IDefaultFileBrowser],
  activate: (app: JupyterFrontEnd, palette: ICommandPalette | null, files: IDefaultFileBrowser | null) => {
    const persist = shared.persist;
    if (!persist || !persist.backends.length) {
      return;
    }
    const openDocs = (): any[] =>
      [...app.shell.widgets('main')].filter((w: any) => w.context?.path !== undefined);
    persist.hooks = {
      updated: path => {
        for (const w of openDocs()) {
          if (w.context.path === path && !w.context.model.dirty) {
            void w.context.revert();
          }
        }
      },
      beforeSwitch: async () => {
        const unsaved: string[] = [];
        for (const w of openDocs()) {
          if (w.context.model.dirty) {
            await w.context.save().catch(() => unsaved.push(w.context.path));
          }
        }
        if (unsaved.length) {
          Notification.warning(
            `Could not save ${unsaved.map(p => `“${p.split('/').pop()}”`).join(', ')} before switching. Your changes are still open; save again after the switch.`,
            { autoClose: false }
          );
        }
      },
      afterSwitch: async () => {
        for (const w of openDocs()) {
          if (!w.context.model.dirty) {
            await w.context.revert().catch(() => undefined);
          }
        }
        await app.commands.execute('filebrowser:refresh').catch(() => undefined);
      }
    };

    const category = 'Saving';
    app.commands.addCommand('jupyterlite-persist:choose', {
      label: 'Choose Where to Save Your Work…',
      isEnabled: () => persist.state.status !== 'busy',
      execute: () => openChooser(persist)
    });
    app.commands.addCommand('jupyterlite-persist:browser-only', {
      label: 'Save to This Browser Only',
      isEnabled: () => persist.state.status !== 'browser' && persist.state.status !== 'busy',
      execute: () => persist.disconnect()
    });
    app.commands.addCommand('jupyterlite-persist:copy-to-folder', {
      label: 'Copy to Your Folder',
      caption: 'Copy the selected course files or folders into the folder you save to',
      isVisible: () => !!files && persist.attached?.id === 'local-folder' && persist.state.status === 'connected',
      execute: () => persist.copyCourseFiles(files ? [...files.selectedItems()].map(item => item.path) : [])
    });
    app.contextMenu.addItem({ command: 'jupyterlite-persist:copy-to-folder', selector: '.jp-DirListing-item', rank: 11 });
    persist.changed.connect(() => app.commands.notifyCommandChanged());
    palette?.addItem({ command: 'jupyterlite-persist:choose', category });
    palette?.addItem({ command: 'jupyterlite-persist:browser-only', category });

    const status = new StatusButton(persist);
    status.id = 'jupyterlite-persist-status';
    app.shell.add(status, 'top', { rank: 900 });

    if (persist.state.status === 'connected') {
      void persist.hooks.afterSwitch?.();
    }
    void app.restored.then(() => persist.uiReady());
  }
};

export default [drivePlugin, uiPlugin];
