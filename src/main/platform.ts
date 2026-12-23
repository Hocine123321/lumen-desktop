import type { DesktopWindow } from '../shared/types';
import { probeActiveWindow } from './accessibility';
import { getActiveWindow as getActiveWindowX11 } from './desktop';
import { getSwayActiveWindow } from './sway';

export type PlatformSession = 'x11' | 'wayland' | 'fixture';

export function detectPlatformSession(): PlatformSession {
  const forced = process.env.LUMEN_PLATFORM?.trim().toLowerCase();
  if (forced === 'x11' || forced === 'wayland' || forced === 'fixture') return forced;
  if (process.env.LUMEN_CAPTURE === 'fixture') return 'fixture';
  if (process.env.XDG_SESSION_TYPE === 'wayland' || process.env.WAYLAND_DISPLAY) return 'wayland';
  if (process.env.DISPLAY) return 'x11';
  return 'fixture';
}

export function isWaylandSession(): boolean {
  return detectPlatformSession() === 'wayland';
}

export function overlaySupportedForPlatform(): boolean {
  return detectPlatformSession() === 'x11';
}

export async function getPlatformActiveWindow(): Promise<DesktopWindow | null> {
  const platform = detectPlatformSession();
  if (platform === 'wayland') {
    const swayWindow = await getSwayActiveWindow().catch(() => null);
    if (swayWindow) return swayWindow;
    return probeActiveWindow();
  }
  if (platform === 'x11') return getActiveWindowX11();
  return null;
}
