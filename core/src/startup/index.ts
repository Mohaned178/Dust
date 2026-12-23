import { createFsFolderStore, resolveStartupFolderPaths } from './folders';
import type { ShortcutResolver } from './folders';
import { createMachineRegistryStore, createPowerShellRegistryStore } from './registry';
import type { StartupStore } from './startup';

export interface WindowsStartupStoreOptions {
  env?: NodeJS.ProcessEnv;
  resolveShortcut?: ShortcutResolver;
  windowsDir?: string | undefined;
}

export function createWindowsStartupStore(options: WindowsStartupStoreOptions = {}): StartupStore {
  return {
    registry: createPowerShellRegistryStore(),
    folders: createFsFolderStore({
      env: options.env,
      resolveShortcut: options.resolveShortcut,
    }),
    windowsDir: options.windowsDir,
  };
}

/**
 * Only the startup entries that belong to the whole PC, for the administrator helper. Entries and backups of the
 * signed-in user are left out, because a program running as that user could have written them.
 */
export function createMachineStartupStore(options: {
  windowsDir: string;
  programData: string;
  resolveShortcut?: ShortcutResolver;
}): StartupStore {
  return {
    registry: createMachineRegistryStore(),
    folders: createFsFolderStore({
      paths: { ...resolveStartupFolderPaths({ PROGRAMDATA: options.programData }), user: '', backup: '' },
      resolveShortcut: options.resolveShortcut,
    }),
    windowsDir: options.windowsDir,
  };
}
