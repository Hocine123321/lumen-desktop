import { globalShortcut } from 'electron';

export function registerShortcuts(send: (command: 'toggle' | 'stop') => void): { ok: boolean; detail: string } {
  if (process.env.LUMEN_E2E === '1' || process.env.LUMEN_DISABLE_GLOBAL_SHORTCUTS === '1') {
    return { ok: true, detail: 'Global shortcuts skipped in test mode.' };
  }
  try {
    const toggle = globalShortcut.register('CommandOrControl+Shift+Space', () => send('toggle'));
    const stop = globalShortcut.register('CommandOrControl+Shift+X', () => send('stop'));
    if (!toggle || !stop) {
      return {
        ok: false,
        detail: 'One global shortcut could not be registered; use the app controls or overlay Stop.'
      };
    }
    return { ok: true, detail: 'Global shortcuts registered: Ctrl/Cmd+Shift+Space (toggle), Ctrl/Cmd+Shift+X (stop).' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `Global shortcuts unavailable: ${message.slice(0, 160)}` };
  }
}

export function unregisterShortcuts(): void {
  globalShortcut.unregisterAll();
}
