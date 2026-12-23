import net from 'node:net';
import type { DesktopWindow } from '../shared/types';
import { parseSwayWindows, type WaylandWindowInfo } from '../shared/wayland';

const SWAY_IPC_RUN_COMMAND = 0;
const SWAY_IPC_GET_TREE = 4;
const SWAY_IPC_MAGIC = Buffer.from('i3-ipc', 'ascii');
const SWAY_TIMEOUT_MS = 900;
const SWAY_CACHE_MS = 250;

let cache: { at: number; windows: WaylandWindowInfo[] } | null = null;

export function swaySocketPath(): string | null {
  const socketPath = process.env.SWAYSOCK?.trim();
  return socketPath ? socketPath : null;
}

function swayRequest(type: number, payload = ''): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socketPath = swaySocketPath();
    if (!socketPath) {
      reject(new Error('SWAYSOCK is not set.'));
      return;
    }
    const socket = net.createConnection(socketPath);
    let buffer = Buffer.alloc(0);
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.destroy();
      outcome();
    };
    timer = setTimeout(() => {
      finish(() => reject(new Error('sway IPC timed out.')));
    }, SWAY_TIMEOUT_MS);
    socket.on('connect', () => {
      const payloadBuffer = Buffer.from(payload, 'utf8');
      const header = Buffer.alloc(14);
      SWAY_IPC_MAGIC.copy(header, 0);
      header.writeUInt32LE(payloadBuffer.length, 6);
      header.writeUInt32LE(type, 10);
      socket.write(Buffer.concat([header, payloadBuffer]));
    });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 14) return;
      if (!buffer.subarray(0, 6).equals(SWAY_IPC_MAGIC)) {
        finish(() => reject(new Error('Unexpected sway IPC reply.')));
        return;
      }
      const length = buffer.readUInt32LE(6);
      if (buffer.length < 14 + length) return;
      const payload = buffer.subarray(14, 14 + length).toString('utf8');
      finish(() => {
        try {
          resolve(JSON.parse(payload));
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
    socket.on('error', (error) => {
      finish(() => reject(error));
    });
    socket.on('close', () => {
      if (!settled) finish(() => reject(new Error('sway IPC connection closed.')));
    });
  });
}

export async function getSwayWindows(force = false): Promise<WaylandWindowInfo[]> {
  if (!swaySocketPath()) return [];
  const now = Date.now();
  if (!force && cache && now - cache.at <= SWAY_CACHE_MS) return cache.windows;
  try {
    const tree = await swayRequest(SWAY_IPC_GET_TREE);
    const windows = parseSwayWindows(tree);
    cache = { at: Date.now(), windows };
    return windows;
  } catch {
    cache = { at: Date.now(), windows: [] };
    return [];
  }
}

export async function getSwayActiveWindow(): Promise<DesktopWindow | null> {
  const windows = await getSwayWindows();
  const focused = windows.find((window) => window.focused);
  if (!focused) return null;
  return {
    id: `sway:${focused.id}`,
    pid: focused.pid,
    title: focused.title || focused.appId || 'Untitled window',
    app: focused.appId || focused.title || 'Unknown app',
    bounds: focused.bounds
  };
}

export async function getSwayWindowByPid(
  pid: number,
  preferredTitle?: string
): Promise<WaylandWindowInfo | null> {
  const windows = await getSwayWindows();
  const own = windows.filter((window) => window.pid === pid);
  if (own.length === 0) return null;
  if (preferredTitle) {
    const titled = own.find((window) => window.title === preferredTitle);
    if (titled) return titled;
  }
  return own.find((window) => window.focused) ?? own[0];
}

/**
 * Run a sway command over IPC. Returns false when sway is unavailable, the
 * command failed, or (for criteria commands) nothing matched.
 */
export async function runSwayCommand(command: string): Promise<boolean> {
  if (!swaySocketPath()) return false;
  try {
    const reply = await swayRequest(SWAY_IPC_RUN_COMMAND, command);
    cache = null;
    if (!Array.isArray(reply) || reply.length === 0) return false;
    return reply.every(
      (entry) => Boolean(entry) && (entry as { success?: boolean }).success !== false
    );
  } catch {
    return false;
  }
}
