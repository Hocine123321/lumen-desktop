import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { DriverAction, DriverResult } from '../../shared/types';
import type { ComputerDriver } from './types';

const execFileAsync = promisify(execFile);

export async function runXdotool(args: string[], timeout = 3000): Promise<string> {
  const { stdout } = await execFileAsync('xdotool', args, { timeout });
  return String(stdout);
}

const BUTTONS: Record<'left' | 'right' | 'middle', string> = {
  left: '1',
  right: '3',
  middle: '2'
};

export function buildXdotoolArgs(action: DriverAction): string[] {
  switch (action.type) {
    case 'move':
      return ['mousemove', String(Math.round(action.x)), String(Math.round(action.y))];
    case 'click': {
      const args: string[] = [];
      if (typeof action.x === 'number' && typeof action.y === 'number') {
        args.push('mousemove', String(Math.round(action.x)), String(Math.round(action.y)));
      }
      args.push('click', BUTTONS[action.button ?? 'left']);
      return args;
    }
    case 'type':
      return ['type', '--delay', '20', '--', action.text];
    case 'key':
      return ['key', '--', action.key];
    case 'scroll': {
      const amount = Math.trunc(action.amount);
      if (amount === 0) return ['sleep', '0.01'];
      return ['click', '--repeat', String(Math.abs(amount)), amount > 0 ? '5' : '4'];
    }
    default:
      return [];
  }
}

export class XdotoolDriver implements ComputerDriver {
  readonly name = 'xdotool' as const;

  async isAvailable(): Promise<boolean> {
    try {
      await execFileAsync('xdotool', ['version'], { timeout: 2000 });
      return true;
    } catch {
      return false;
    }
  }

  async run(action: DriverAction): Promise<DriverResult> {
    if (!process.env.DISPLAY) {
      return {
        ok: false,
        detail: 'No X11 DISPLAY is available for xdotool.',
        driver: 'xdotool'
      };
    }
    const args = buildXdotoolArgs(action);
    if (args.length === 0) {
      return { ok: false, detail: 'Unknown driver action.', driver: 'xdotool' };
    }
    try {
      await execFileAsync('xdotool', args, { timeout: 3000 });
      return { ok: true, detail: `xdotool ${action.type}`, driver: 'xdotool' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, detail: message.slice(0, 220), driver: 'xdotool' };
    }
  }
}
