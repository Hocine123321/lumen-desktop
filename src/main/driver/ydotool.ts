import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { DriverAction, DriverResult } from '../../shared/types';
import type { ComputerDriver } from './types';

const execFileAsync = promisify(execFile);

const BUTTON_MASKS: Record<'left' | 'right' | 'middle', string> = {
  left: '0xC0',
  right: '0xC1',
  middle: '0xC2'
};

const KEY_CODES: Record<string, number> = {
  return: 28,
  enter: 28,
  escape: 1,
  esc: 1,
  backspace: 14,
  tab: 15,
  delete: 111,
  del: 111,
  insert: 110,
  home: 102,
  end: 107,
  pageup: 104,
  page_up: 104,
  pagedown: 109,
  page_down: 109,
  up: 103,
  down: 108,
  left: 105,
  right: 106,
  space: 57,
  a: 30,
  b: 48,
  c: 46,
  d: 32,
  e: 18,
  f: 33,
  g: 34,
  h: 35,
  i: 23,
  j: 36,
  k: 37,
  l: 38,
  m: 50,
  n: 49,
  o: 24,
  p: 25,
  q: 16,
  r: 19,
  s: 31,
  t: 20,
  u: 22,
  v: 47,
  w: 17,
  x: 45,
  y: 21,
  z: 44,
  '0': 11,
  '1': 2,
  '2': 3,
  '3': 4,
  '4': 5,
  '5': 6,
  '6': 7,
  '7': 8,
  '8': 9,
  '9': 10
};

function round(value: number): string {
  return String(Math.round(value));
}

function keyTokens(key: string): number[] | null {
  const parts = key.split('+').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const tokens: number[] = [];
  const modifierCodes: Record<string, number> = {
    ctrl: 29,
    control: 29,
    alt: 56,
    shift: 42,
    super: 125,
    meta: 125
  };
  for (const part of parts) {
    const lower = part.toLowerCase();
    const code = KEY_CODES[lower] ?? modifierCodes[lower];
    if (code === undefined) return null;
    tokens.push(code);
  }
  return tokens;
}

/**
 * ydotool cannot chain commands, so a single driver action becomes one or more
 * invocations. The pure builder is unit-tested against the documented syntax.
 */
export function buildYdotoolCommands(action: DriverAction): string[][] {
  switch (action.type) {
    case 'move':
      return [['mousemove', '--absolute', '-x', round(action.x), '-y', round(action.y)]];
    case 'click': {
      const commands: string[][] = [];
      if (typeof action.x === 'number' && typeof action.y === 'number') {
        commands.push(['mousemove', '--absolute', '-x', round(action.x), '-y', round(action.y)]);
      }
      commands.push(['click', BUTTON_MASKS[action.button ?? 'left']]);
      return commands;
    }
    case 'type':
      return [['type', '--', action.text]];
    case 'key': {
      const codes = keyTokens(action.key);
      if (!codes) return [];
      const events: string[] = ['key'];
      for (const code of codes) events.push(`${code}:1`);
      for (const code of [...codes].reverse()) events.push(`${code}:0`);
      return [events];
    }
    case 'scroll': {
      const amount = Math.trunc(action.amount);
      if (amount === 0) return [['mousemove', '--wheel', '-x', '0', '-y', '0']];
      // Linux REL_WHEEL is positive on wheel-up; Lumen's positive amount scrolls down.
      return [['mousemove', '--wheel', '-x', '0', '-y', String(-amount)]];
    }
    default:
      return [];
  }
}

export function ydotoolKeyCode(key: string): number | null {
  const tokens = keyTokens(key);
  if (!tokens || tokens.length === 0) return null;
  return tokens[tokens.length - 1];
}

function socketPath(): string {
  return process.env.YDOTOOL_SOCKET?.trim() || '/tmp/.ydotool_socket';
}

export class YdotoolDriver implements ComputerDriver {
  readonly name = 'ydotool' as const;

  async isAvailable(): Promise<boolean> {
    try {
      await execFileAsync('ydotool', ['--version'], { timeout: 2000 });
    } catch {
      try {
        await execFileAsync('ydotool', ['--help'], { timeout: 2000 });
      } catch {
        return false;
      }
    }
    try {
      await access(socketPath());
      await access('/dev/uinput');
      return true;
    } catch {
      return false;
    }
  }

  async run(action: DriverAction): Promise<DriverResult> {
    const commands = buildYdotoolCommands(action);
    if (commands.length === 0) {
      return {
        ok: false,
        detail: action.type === 'key' ? `Unsupported ydotool key "${action.key}".` : 'Unknown driver action.',
        driver: 'ydotool'
      };
    }
    for (const args of commands) {
      try {
        await execFileAsync('ydotool', args, { timeout: 3000 });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, detail: message.slice(0, 220), driver: 'ydotool' };
      }
    }
    return { ok: true, detail: `ydotool ${action.type}`, driver: 'ydotool' };
  }
}
