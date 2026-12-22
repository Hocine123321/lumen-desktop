import { BrowserWindow, screen } from 'electron';
import type { OverlayState } from '../shared/types';

const OVERLAY_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; width: 100%; height: 100%; background: transparent; overflow: hidden; }
  #pill {
    position: fixed; left: 24px; top: 24px; display: none; align-items: center; gap: 10px;
    padding: 10px 14px; border-radius: 999px; background: rgba(12, 16, 25, 0.92);
    color: #e9eef8; border: 1px solid rgba(124, 92, 255, 0.65);
    font: 13px ui-monospace, SFMono-Regular, Menlo, monospace;
    box-shadow: 0 8px 30px rgba(0, 0, 0, 0.35);
  }
  #dot { width: 8px; height: 8px; border-radius: 50%; background: #7c5cff; }
  #box {
    position: fixed; display: none; border: 2px solid #7c5cff;
    border-radius: 12px; background: rgba(124, 92, 255, 0.10);
    box-shadow: 0 0 0 99999px rgba(3, 5, 10, 0.10), 0 0 24px rgba(124, 92, 255, 0.45);
    box-sizing: border-box;
  }
  #label {
    position: absolute; left: 10px; top: -34px; white-space: nowrap;
    padding: 7px 10px; border-radius: 8px; background: #7c5cff; color: white;
    font: 13px ui-sans-serif, system-ui, sans-serif;
  }
</style>
</head>
<body>
  <div id="pill"><span id="dot"></span><span id="pillText">Lumen</span></div>
  <div id="box"><span id="label"></span></div>
  <script>
    window.renderOverlay = function (state) {
      const pill = document.getElementById('pill');
      const box = document.getElementById('box');
      const pillText = document.getElementById('pillText');
      const label = document.getElementById('label');
      if (!state || !state.visible) {
        pill.style.display = 'none';
        box.style.display = 'none';
        return;
      }
      pill.style.display = 'flex';
      pillText.textContent = state.label || 'Lumen is watching';
      if (state.rect) {
        box.style.display = 'block';
        box.style.left = Math.round(state.rect.x) + 'px';
        box.style.top = Math.round(state.rect.y) + 'px';
        box.style.width = Math.round(state.rect.width) + 'px';
        box.style.height = Math.round(state.rect.height) + 'px';
        label.textContent = state.label || 'Target';
      } else {
        box.style.display = 'none';
      }
    };
  </script>
</body>
</html>`;

export class OverlayController {
  private win: BrowserWindow | null = null;

  constructor(private readonly preloadPath: string) {}

  private async ensureWindow(): Promise<BrowserWindow> {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const bounds = screen.getPrimaryDisplay().bounds;
    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      show: false,
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });
    win.setIgnoreMouseEvents(true);
    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch {
      // Some X11 window managers do not support this; the overlay still works on the current workspace.
    }
    try {
      win.setAlwaysOnTop(true, 'screen-saver');
    } catch {
      // The alwaysOnTop flag above is enough on compositors without levels.
    }
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(OVERLAY_HTML)}`);
    win.setIgnoreMouseEvents(true);
    win.on('closed', () => {
      if (this.win === win) this.win = null;
    });
    this.win = win;
    return win;
  }

  async update(state: OverlayState): Promise<void> {
    const win = await this.ensureWindow();
    const bounds = screen.getPrimaryDisplay().bounds;
    win.setBounds(bounds);
    const shifted: OverlayState = state.rect
      ? {
          ...state,
          rect: {
            x: state.rect.x - bounds.x,
            y: state.rect.y - bounds.y,
            width: state.rect.width,
            height: state.rect.height
          }
        }
      : state;
    const payload = JSON.stringify(shifted).replaceAll('<', '\\u003c');
    await win.webContents.executeJavaScript(`window.renderOverlay(${payload})`);
    if (state.visible) {
      win.showInactive();
    } else {
      win.hide();
    }
  }

  dispose(): void {
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}
