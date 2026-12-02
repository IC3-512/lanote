import { type App, normalizePath } from 'obsidian';
import { isWithinSharedFolder } from './syncPaths';

type Settings = Record<string, unknown>;

// Obsidian's public API does not expose enabled community plugins or their
// settings. Keep the optional internal API access here.
interface PluginManager {
  enabledPlugins?: ReadonlySet<string>;
  plugins?: Record<string, { settings?: unknown } | undefined>;
}

function isRecord(value: unknown): value is Settings {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function containsPath(folder: string, path: string): boolean {
  return folder === '/' || isWithinSharedFolder(folder, path);
}

/** Advisory checks for known settings. Arbitrary plugin scripts require manual review. */
export function getPluginSafetyWarnings(app: App, sharedFolders: readonly string[]): string[] {
  const folders = sharedFolders.filter(Boolean).map(normalizePath);
  if (folders.length === 0) return [];

  const warnings: string[] = [];
  const isShared = (path: unknown) => typeof path === 'string' && path !== ''
    && folders.some(folder => containsPath(folder, normalizePath(path)));
  const overlapsShared = (path: unknown) => typeof path === 'string' && path !== ''
    && (isShared(path) || folders.some(folder => containsPath(normalizePath(path), folder)));

  if (overlapsShared(app.vault.configDir)) {
    warnings.push('Obsidian’s configuration folder overlaps a shared folder. Choose a folder that keeps plugin code and settings private.');
  }

  const manager = (app as App & { plugins?: PluginManager }).plugins;
  const plugins = manager?.plugins;
  if (!plugins) {
    warnings.push('LANote could not check the enabled community plugins. Review their code execution settings before syncing.');
    return warnings;
  }

  const unknownSettings = (name: string) => {
    warnings.push(`LANote could not check ${name} settings. Review that plugin’s code execution settings before syncing.`);
  };
  const settingsFor = (id: string, name: string) => {
    const plugin = plugins[id];
    if (!(manager.enabledPlugins?.has(id) ?? Boolean(plugin))) return;
    if (isRecord(plugin?.settings)) return plugin.settings;
    unknownSettings(name);
  };

  const dataview = settingsFor('dataview', 'Dataview');
  if (dataview) {
    if (dataview.enableDataviewJs === true) {
      warnings.push('Dataview can run JavaScript in shared notes. Turn off Enable JavaScript queries and Enable inline JavaScript queries in Dataview settings.');
    } else if (dataview.enableDataviewJs !== false) {
      unknownSettings('Dataview');
    }
  }

  const templater = settingsFor('templater-obsidian', 'Templater');
  if (templater) {
    let trigger = templater.trigger_on_file_creation;
    // Settings schema v2 moved execution switches to device-local storage.
    // In v1, assigning a startup template was enough to enable it.
    let startupEnabled = true;
    if (templater.data_version === 2) {
      try {
        const local: unknown = app.loadLocalStorage('templater-local-settings');
        trigger = isRecord(local) ? local.trigger_on_file_creation ?? false : false;
        startupEnabled = isRecord(local) && Boolean(local.enable_startup_templates);
      } catch {
        trigger = undefined;
      }
    }

    if (trigger === true) {
      const exclusions = Array.isArray(templater.ignore_folders_on_creation)
        ? templater.ignore_folders_on_creation
        : [];
      const allExcluded = folders.every(folder => exclusions.some((entry: unknown) => {
        if (!isRecord(entry) || typeof entry.folder !== 'string' || entry.folder === '') return false;
        const excluded = normalizePath(entry.folder);
        return excluded !== '/' && containsPath(excluded, folder);
      }));
      if (!allExcluded) {
        warnings.push('Templater can process new shared notes. Turn off Trigger Templater on new file creation or add the shared folders to Excluded folders.');
      }
    } else if (trigger !== false) {
      unknownSettings('Templater');
    }

    const mode = templater.trigger_on_file_creation_mode
      ?? (templater.enable_folder_templates === true ? 'folder' : templater.enable_file_templates === true ? 'regex' : 'none');
    const rules = mode === 'folder' ? templater.folder_templates : mode === 'regex' ? templater.file_templates : undefined;
    const usesSharedTemplate = trigger === true && Array.isArray(rules)
      && rules.some((rule: unknown) => isRecord(rule) && isShared(rule.template));
    if (usesSharedTemplate || overlapsShared(templater.templates_folder) || overlapsShared(templater.user_scripts_folder)) {
      warnings.push('Templater can load templates or user scripts from a shared folder. Move configured templates and script folders outside the shared folders.');
    }
    if (startupEnabled && Array.isArray(templater.startup_templates) && templater.startup_templates.some(isShared)) {
      warnings.push('A Templater startup template is in a shared folder. Move it out of the shared folder or disable startup templates.');
    }
  }

  const customJS = settingsFor('customjs', 'CustomJS');
  if (customJS) {
    const { jsFiles, jsFolder } = customJS;
    if (typeof jsFiles !== 'string' || typeof jsFolder !== 'string') {
      unknownSettings('CustomJS');
    } else {
      // CustomJS matches the configured folder using a raw path prefix.
      const loadsSharedFolder = jsFolder !== '' && folders.some(folder => {
        const prefix = folder === '/' ? '' : `${folder}/`;
        return prefix.startsWith(jsFolder) || jsFolder.startsWith(prefix);
      });
      const loadsSharedFile = jsFiles.split(',').map(path => path.trim())
        .some(path => path.endsWith('.js') && isShared(path));
      if (loadsSharedFolder || loadsSharedFile) {
        warnings.push('CustomJS can load scripts from a shared folder. Remove shared paths from Individual files and choose a separate script folder.');
      }
    }
  }

  const shellCommands = settingsFor('obsidian-shellcommands', 'Shell commands');
  if (shellCommands && shellCommands.enable_events !== false) {
    const commands = shellCommands.shell_commands;
    if (shellCommands.enable_events !== true || !Array.isArray(commands)) {
      unknownSettings('Shell commands');
    } else if (commands.some((command: unknown) => isRecord(command) && isRecord(command.events)
      && Object.values(command.events).some(event => isRecord(event) && event.enabled === true))) {
      warnings.push('Shell commands has automatic events enabled. Turn off Enable events or review which commands can act on shared notes.');
    }
  }

  return warnings;
}
