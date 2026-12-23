import { app } from 'electron';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { settingsSchema } from '../shared/schemas';
import { DEFAULT_OPENCODE_MODEL } from '../shared/opencode';
import type { Settings } from '../shared/types';

export function defaultSettings(): Settings {
  return {
    provider: 'gemini',
    mode: 'read-only',
    driver: 'auto',
    overlayEnabled: true,
    budgetMinutes: 20,
    geminiApiKey: '',
    opencodeApiKey: '',
    opencodeModel: DEFAULT_OPENCODE_MODEL,
    customProviders: [],
    customProviderId: '',
    updateChannel: 'stable',
    autoUpdate: true
  };
}

export class SettingsStore {
  private readonly file = path.join(app.getPath('userData'), 'settings.json');

  async load(): Promise<Settings> {
    try {
      const raw = await readFile(this.file, 'utf8');
      return settingsSchema.parse(JSON.parse(raw));
    } catch {
      return defaultSettings();
    }
  }

  async save(input: Settings): Promise<Settings> {
    const settings = settingsSchema.parse(input);
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      await chmod(this.file, 0o600);
    } catch {
      // Best effort; the file is still written.
    }
    return settings;
  }
}
