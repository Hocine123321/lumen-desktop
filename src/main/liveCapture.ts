import { BrowserWindow, ipcMain, nativeImage, screen } from 'electron';
import path from 'node:path';
import type {
  CaptureFrame,
  CaptureWorkerConfig,
  CaptureWorkerMeta,
  CaptureWorkerSnapshot,
  LivePerceptionState,
  Rect
} from '../shared/types';
import { captureScreenshot as desktopCapturerScreenshot } from './desktop';
import { detectPlatformSession, overlaySupportedForPlatform } from './platform';

const FIXTURE_INTERVAL_MS = 900;
const FALLBACK_INTERVAL_MS = 450;
const PREVIEW_MAX_WIDTH = 960;
const PREVIEW_MAX_HEIGHT = 540;
const WORKER_START_TIMEOUT_MS = 7000;
const WORKER_RESTART_DELAY_MS = 300;
const MAX_WORKER_ATTEMPTS = 2;
const SNAPSHOT_RING_SIZE = 2;
const SIGNIFICANT_RATIO = 0.02;

export interface SnapshotFrame {
  image: Electron.NativeImage;
  width: number;
  height: number;
  timestamp: number;
}

export interface CaptureAccess {
  snapshot(): Promise<SnapshotFrame>;
  snapshotAfter(since: number, timeoutMs?: number): Promise<SnapshotFrame>;
  state(): LivePerceptionState;
}

export interface LiveCaptureOptions {
  onPreview: (frame: CaptureFrame) => void;
  onState: (state: LivePerceptionState) => void;
  getExcludeRects?: () => Rect[];
  preloadPath?: string;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRect(value: unknown): value is Rect {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.x === 'number' &&
    typeof record.y === 'number' &&
    typeof record.width === 'number' &&
    typeof record.height === 'number'
  );
}

function overlapRatio(a: Rect, b: Rect): number {
  const left = Math.max(a.x, b.x);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const top = Math.max(a.y, b.y);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return 0;
  const intersection = (right - left) * (bottom - top);
  const area = Math.max(1, a.width * a.height);
  return intersection / area;
}

export class LiveCaptureService implements CaptureAccess {
  private running = false;
  private mode: 'screen' | 'fixture' = 'fixture';
  private ticks = 0;
  private fixtureTimer: NodeJS.Timeout | null = null;
  private fallbackTimer: NodeJS.Timeout | null = null;
  private workerStartTimer: NodeJS.Timeout | null = null;
  private workerRestartTimer: NodeJS.Timeout | null = null;
  private workerAttempts = 0;
  private worker: BrowserWindow | null = null;
  private stoppingWorker = false;
  private latestSnapshot: SnapshotFrame | null = null;
  private snapshotRing: SnapshotFrame[] = [];
  private changeEpisode = false;
  private quietMetaCount = 0;
  private lastStateEmitAt = 0;
  private baseNotice = '';
  private extraNotice = '';

  private stateValue: LivePerceptionState = {
    status: 'idle',
    backend: 'fixture',
    platform: 'fixture',
    fps: 0,
    targetFps: 30,
    frameAgeMs: 0,
    droppedFrames: 0,
    changeSequence: 0,
    lastChangeAt: null,
    lastFrameAt: null,
    changeRatio: 0,
    overlaySupported: false
  };

  private readonly onWorkerMeta = (event: Electron.IpcMainEvent, input: unknown): void => {
    if (!this.isWorkerSender(event.sender)) return;
    this.handleMeta(input);
  };

  private readonly onWorkerSnapshot = (event: Electron.IpcMainEvent, input: unknown): void => {
    if (!this.isWorkerSender(event.sender)) return;
    this.handleSnapshot(input);
  };

  private readonly onWorkerError = (event: Electron.IpcMainEvent, input: unknown): void => {
    if (!this.isWorkerSender(event.sender)) return;
    this.handleWorkerError(typeof input === 'string' ? input : 'Unknown capture worker error.');
  };

  private readonly onWorkerState = (event: Electron.IpcMainEvent, input: unknown): void => {
    if (!this.isWorkerSender(event.sender)) return;
    if (input === 'stopped' && this.running && !this.stoppingWorker && !this.latestSnapshot) {
      this.startFallback('Live capture worker stopped before a frame arrived.');
    }
  };

  constructor(private readonly options: LiveCaptureOptions) {
    ipcMain.on('capture:worker-meta', this.onWorkerMeta);
    ipcMain.on('capture:worker-snapshot', this.onWorkerSnapshot);
    ipcMain.on('capture:worker-error', this.onWorkerError);
    ipcMain.on('capture:worker-state', this.onWorkerState);
  }

  start(requested: 'auto' | 'fixture' = 'auto'): { ok: boolean; detail: string } {
    this.stop();
    this.mode =
      requested === 'fixture' || process.env.LUMEN_CAPTURE === 'fixture' ? 'fixture' : 'screen';
    this.running = true;
    this.ticks = 0;
    this.workerAttempts = 0;
    this.changeEpisode = false;
    this.quietMetaCount = 0;
    this.baseNotice = '';
    this.extraNotice = '';
    this.latestSnapshot = null;
    this.snapshotRing = [];
    this.stateValue = {
      status: 'starting',
      backend: 'fixture',
      platform: 'fixture',
      fps: 0,
      targetFps: 30,
      frameAgeMs: 0,
      droppedFrames: 0,
      changeSequence: 0,
      lastChangeAt: null,
      lastFrameAt: null,
      changeRatio: 0,
      overlaySupported: false
    };

    if (this.mode === 'fixture') {
      this.stateValue = {
        ...this.stateValue,
        status: 'live',
        backend: 'fixture',
        platform: 'fixture',
        targetFps: 1,
        overlaySupported: true
      };
      this.emitState(true);
      this.scheduleFixture(0);
      this.options.onLog?.('info', 'Fixture capture started.');
      return { ok: true, detail: 'Fixture capture started.' };
    }

    const platform = detectPlatformSession();
    this.stateValue = {
      ...this.stateValue,
      status: 'starting',
      backend: 'display-media',
      platform: platform === 'wayland' ? 'wayland' : platform === 'x11' ? 'x11' : 'fixture',
      targetFps: 30,
      overlaySupported: overlaySupportedForPlatform()
    };
    if (platform === 'wayland' && !overlaySupportedForPlatform()) {
      this.baseNotice = 'Native Wayland capture: overlay positioning is best-effort.';
    }
    this.refreshNotice();
    this.emitState(true);
    this.startWorker();
    const detail =
      platform === 'wayland'
        ? 'Native Wayland PipeWire portal capture starting.'
        : 'Continuous live screen capture starting.';
    this.options.onLog?.('info', detail);
    return { ok: true, detail };
  }

  stop(): void {
    const wasRunning = this.running;
    this.running = false;
    this.clearTimers();
    this.stopWorker();
    this.latestSnapshot = null;
    this.snapshotRing = [];
    if (this.stateValue.status !== 'idle') {
      this.stateValue = {
        ...this.stateValue,
        status: 'idle',
        fps: 0,
        frameAgeMs: 0,
        changeRatio: 0
      };
      this.emitState(true);
    }
    if (wasRunning) this.options.onLog?.('info', 'Capture stopped.');
  }

  dispose(): void {
    this.stop();
    ipcMain.removeListener('capture:worker-meta', this.onWorkerMeta);
    ipcMain.removeListener('capture:worker-snapshot', this.onWorkerSnapshot);
    ipcMain.removeListener('capture:worker-error', this.onWorkerError);
    ipcMain.removeListener('capture:worker-state', this.onWorkerState);
  }

  state(): LivePerceptionState {
    const age = this.stateValue.lastFrameAt ? Math.max(0, Date.now() - this.stateValue.lastFrameAt) : 0;
    const copy: LivePerceptionState = { ...this.stateValue, frameAgeMs: age };
    if (
      this.running &&
      this.mode === 'screen' &&
      this.stateValue.backend === 'display-media' &&
      this.stateValue.status === 'live' &&
      age > 2500
    ) {
      copy.status = 'degraded';
      copy.notice = [this.baseNotice, this.extraNotice, 'Live frames are stale.'].filter(Boolean).join(' · ');
    }
    return copy;
  }

  async snapshot(): Promise<SnapshotFrame> {
    if (this.latestSnapshot && Date.now() - this.latestSnapshot.timestamp <= 400) {
      return this.latestSnapshot;
    }
    if (this.running && this.mode === 'screen') {
      const deadline = Date.now() + 550;
      let requestedAt = 0;
      while (Date.now() < deadline) {
        if (this.latestSnapshot && Date.now() - this.latestSnapshot.timestamp <= 250) {
          return this.latestSnapshot;
        }
        if (Date.now() - requestedAt >= 220) {
          requestedAt = Date.now();
          this.requestSnapshot();
        }
        await delay(25);
      }
      if (this.latestSnapshot) {
        if (detectPlatformSession() === 'wayland') return this.latestSnapshot;
        try {
          const shot = await desktopCapturerScreenshot();
          const fresh: SnapshotFrame = {
            image: shot.image,
            width: shot.width,
            height: shot.height,
            timestamp: Date.now()
          };
          this.latestSnapshot = fresh;
          return fresh;
        } catch {
          return this.latestSnapshot;
        }
      }
    }
    const shot = await desktopCapturerScreenshot();
    const snapshot: SnapshotFrame = {
      image: shot.image,
      width: shot.width,
      height: shot.height,
      timestamp: Date.now()
    };
    this.latestSnapshot = snapshot;
    return snapshot;
  }

  async snapshotAfter(since: number, timeoutMs = 1200): Promise<SnapshotFrame> {
    if (this.latestSnapshot && this.latestSnapshot.timestamp > since) {
      return this.latestSnapshot;
    }
    if (this.running && this.mode === 'screen') {
      const deadline = Date.now() + Math.max(50, timeoutMs);
      let requestedAt = 0;
      while (Date.now() < deadline) {
        if (this.latestSnapshot && this.latestSnapshot.timestamp > since) {
          return this.latestSnapshot;
        }
        if (Date.now() - requestedAt >= 220) {
          requestedAt = Date.now();
          this.requestSnapshot();
        }
        await delay(25);
      }
      if (this.latestSnapshot && this.latestSnapshot.timestamp > since) {
        return this.latestSnapshot;
      }
      if (detectPlatformSession() !== 'wayland') {
        try {
          const shot = await desktopCapturerScreenshot();
          const fresh: SnapshotFrame = {
            image: shot.image,
            width: shot.width,
            height: shot.height,
            timestamp: Date.now()
          };
          this.latestSnapshot = fresh;
          return fresh;
        } catch {
          // Fall through to the last available snapshot.
        }
      }
      if (this.latestSnapshot) return this.latestSnapshot;
      throw new Error('No fresh screen frame arrived in time.');
    }
    const shot = await desktopCapturerScreenshot();
    const snapshot: SnapshotFrame = {
      image: shot.image,
      width: shot.width,
      height: shot.height,
      timestamp: Date.now()
    };
    if (snapshot.timestamp > since) this.latestSnapshot = snapshot;
    return snapshot;
  }

  private requestSnapshot(): void {
    if (!this.worker || this.worker.isDestroyed()) return;
    try {
      this.worker.webContents.send('capture-worker:snapshot-request');
    } catch {
      // The worker may already be closing.
    }
  }

  private isWorkerSender(sender: Electron.WebContents): boolean {
    return (
      this.worker !== null &&
      !this.worker.isDestroyed() &&
      this.worker.webContents === sender
    );
  }

  private clearTimers(): void {
    if (this.fixtureTimer) {
      clearTimeout(this.fixtureTimer);
      this.fixtureTimer = null;
    }
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (this.workerStartTimer) {
      clearTimeout(this.workerStartTimer);
      this.workerStartTimer = null;
    }
    if (this.workerRestartTimer) {
      clearTimeout(this.workerRestartTimer);
      this.workerRestartTimer = null;
    }
  }

  private refreshNotice(): void {
    const notice = [this.baseNotice, this.extraNotice].filter(Boolean).join(' · ');
    this.stateValue = { ...this.stateValue, notice: notice || undefined };
  }

  private emitState(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastStateEmitAt < 400) return;
    this.lastStateEmitAt = now;
    try {
      this.options.onState(this.state());
    } catch {
      // Renderer delivery must not break capture handling.
    }
  }

  private startWorker(): void {
    this.stopWorker();
    this.stoppingWorker = false;
    this.workerAttempts += 1;
    const worker = new BrowserWindow({
      show: false,
      width: 320,
      height: 180,
      webPreferences: {
        preload: this.options.preloadPath ?? path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false
      }
    });
    this.worker = worker;
    worker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    worker.on('closed', () => {
      if (this.worker === worker) this.worker = null;
    });
    const failWorker = (detail: string): void => {
      if (this.worker !== worker || !this.running) return;
      this.startFallback(detail);
    };
    worker.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (isMainFrame === false) return;
      failWorker(`Capture worker failed to load (${description || code}).`);
    });
    worker.webContents.on('render-process-gone', (_event, details) => {
      failWorker(`Capture worker stopped (${details.reason}).`);
    });
    worker.webContents.once('did-finish-load', () => {
      if (!this.running || this.worker !== worker || worker.isDestroyed()) return;
      const config: CaptureWorkerConfig = {
        fps: 30,
        maxSnapshotWidth: 1920,
        snapshotIntervalMs: 250,
        gridWidth: 64,
        gridHeight: 36
      };
      worker.webContents.send('capture-worker:start', config);
    });
    try {
      if (process.env.ELECTRON_RENDERER_URL) {
        const base = process.env.ELECTRON_RENDERER_URL.replace(/\/+$/, '');
        void worker.loadURL(`${base}/capture.html`);
      } else {
        void worker.loadFile(path.join(__dirname, '../renderer/capture.html'));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failWorker(`Capture worker could not start: ${message.slice(0, 120)}`);
      return;
    }
    this.workerStartTimer = setTimeout(() => {
      this.workerStartTimer = null;
      if (
        this.running &&
        this.worker === worker &&
        this.stateValue.backend === 'display-media' &&
        !this.latestSnapshot
      ) {
        if (this.workerAttempts < MAX_WORKER_ATTEMPTS) {
          this.stopWorker();
          this.extraNotice = 'Restarting the live capture worker…';
          this.refreshNotice();
          this.emitState(true);
          this.workerRestartTimer = setTimeout(() => {
            this.workerRestartTimer = null;
            if (
              this.running &&
              this.stateValue.backend === 'display-media' &&
              !this.latestSnapshot
            ) {
              this.startWorker();
            }
          }, WORKER_RESTART_DELAY_MS);
          return;
        }
        this.startFallback('Live capture worker did not produce a frame in time.');
      }
    }, WORKER_START_TIMEOUT_MS);
  }

  private stopWorker(): void {
    if (this.workerStartTimer) {
      clearTimeout(this.workerStartTimer);
      this.workerStartTimer = null;
    }
    const worker = this.worker;
    this.worker = null;
    if (!worker || worker.isDestroyed()) return;
    this.stoppingWorker = true;
    try {
      worker.webContents.send('capture-worker:stop');
    } catch {
      // The worker may already be closing.
    }
    const timer = setTimeout(() => {
      this.stoppingWorker = false;
      if (!worker.isDestroyed()) worker.destroy();
    }, 80);
    if (typeof timer.unref === 'function') timer.unref();
  }

  private startFallback(notice: string): void {
    this.stopWorker();
    if (!this.running) return;
    this.stateValue = {
      ...this.stateValue,
      backend: 'desktop-capturer',
      status: 'degraded',
      fps: 0
    };
    this.extraNotice = notice;
    this.refreshNotice();
    this.emitState(true);
    this.options.onLog?.('warn', notice);
    this.scheduleFallback(0);
  }

  private scheduleFixture(delayMs: number): void {
    if (!this.running || this.mode !== 'fixture') return;
    this.fixtureTimer = setTimeout(() => {
      this.fixtureTimer = null;
      if (!this.running || this.mode !== 'fixture') return;
      const frame = this.fixtureFrame();
      this.ticks += 1;
      this.stateValue = {
        ...this.stateValue,
        status: 'live',
        backend: 'fixture',
        platform: 'fixture',
        fps: 1.1,
        targetFps: 1,
        lastFrameAt: frame.timestamp,
        changeRatio: 0,
        overlaySupported: true
      };
      this.emitState(true);
      this.options.onPreview(frame);
      this.scheduleFixture(FIXTURE_INTERVAL_MS);
    }, delayMs);
  }

  private scheduleFallback(delayMs: number): void {
    if (!this.running) return;
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = null;
      void this.fallbackTick();
    }, delayMs);
  }

  private async fallbackTick(): Promise<void> {
    if (!this.running) return;
    try {
      const shot = await desktopCapturerScreenshot();
      if (!this.running) return;
      const now = Date.now();
      const snapshot: SnapshotFrame = {
        image: shot.image,
        width: shot.width,
        height: shot.height,
        timestamp: now
      };
      this.storeSnapshot(snapshot);
      const previewScale = Math.min(
        PREVIEW_MAX_WIDTH / Math.max(1, shot.width),
        PREVIEW_MAX_HEIGHT / Math.max(1, shot.height),
        1
      );
      const preview =
        previewScale < 1
          ? shot.image.resize({
              width: Math.max(1, Math.round(shot.width * previewScale)),
              height: Math.max(1, Math.round(shot.height * previewScale)),
              quality: 'good'
            })
          : shot.image;
      const previewSize = preview.getSize();
      const jpeg = preview.toJPEG(72);
      this.stateValue = {
        ...this.stateValue,
        status: 'degraded',
        backend: 'desktop-capturer',
        fps: 2.2,
        lastFrameAt: now,
        changeRatio: 0
      };
      this.refreshNotice();
      this.emitState(true);
      this.options.onPreview({
        sourceName: 'Screen',
        dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
        width: previewSize.width,
        height: previewSize.height,
        timestamp: now,
        mode: 'screen'
      });
      this.scheduleFallback(FALLBACK_INTERVAL_MS);
    } catch (error) {
      if (!this.running) return;
      const message = error instanceof Error ? error.message : String(error);
      this.stateValue = {
        ...this.stateValue,
        status: 'error',
        backend: 'desktop-capturer',
        fps: 0,
        changeRatio: 0
      };
      this.extraNotice = `Screen capture unavailable: ${message.slice(0, 140)}`;
      this.refreshNotice();
      this.emitState(true);
      const frame = this.fixtureFrame(this.extraNotice);
      this.options.onPreview(frame);
      this.scheduleFallback(FIXTURE_INTERVAL_MS);
    }
  }

  private storeSnapshot(snapshot: SnapshotFrame): void {
    this.latestSnapshot = snapshot;
    this.snapshotRing.push(snapshot);
    while (this.snapshotRing.length > SNAPSHOT_RING_SIZE) this.snapshotRing.shift();
  }

  private handleMeta(input: unknown): void {
    if (!this.running || this.stateValue.backend !== 'display-media') return;
    if (!input || typeof input !== 'object') return;
    const meta = input as Partial<CaptureWorkerMeta>;
    if (
      typeof meta.gridWidth !== 'number' ||
      typeof meta.gridHeight !== 'number' ||
      meta.gridWidth <= 0 ||
      meta.gridHeight <= 0
    ) {
      return;
    }
    const gridWidth = Math.max(1, Math.round(meta.gridWidth));
    const gridHeight = Math.max(1, Math.round(meta.gridHeight));
    const rawRegions = Array.isArray(meta.regions) ? meta.regions.filter(isRect) : [];
    const excludeRects = this.options.getExcludeRects?.() ?? [];
    const display = screen.getPrimaryDisplay().bounds;
    const gridExcludes = excludeRects
      .map((rect) => this.screenRectToGrid(rect, display, gridWidth, gridHeight))
      .filter((rect): rect is Rect => rect !== null);
    let ratio = typeof meta.changeRatio === 'number' && Number.isFinite(meta.changeRatio) ? meta.changeRatio : 0;
    let significant = meta.significant === true;
    if (gridExcludes.length > 0) {
      if (rawRegions.length === 0) {
        ratio = 0;
        significant = false;
      } else {
        const kept = rawRegions.filter(
          (region) => !gridExcludes.some((excluded) => overlapRatio(region, excluded) > 0.4)
        );
        const area = kept.reduce(
          (sum, region) => sum + Math.max(0, region.width) * Math.max(0, region.height),
          0
        );
        ratio = area / Math.max(1, gridWidth * gridHeight);
        significant = ratio >= SIGNIFICANT_RATIO;
      }
    }
    const timestamp = typeof meta.timestamp === 'number' ? meta.timestamp : Date.now();
    if (significant) {
      this.quietMetaCount = 0;
      if (!this.changeEpisode) {
        this.changeEpisode = true;
        this.stateValue = {
          ...this.stateValue,
          changeSequence: this.stateValue.changeSequence + 1,
          lastChangeAt: timestamp
        };
      }
    } else {
      this.quietMetaCount += 1;
      if (this.changeEpisode && this.quietMetaCount >= 4) this.changeEpisode = false;
    }
    const fps = typeof meta.fps === 'number' && Number.isFinite(meta.fps) ? meta.fps : 0;
    const targetFps =
      typeof meta.targetFps === 'number' && Number.isFinite(meta.targetFps)
        ? meta.targetFps
        : this.stateValue.targetFps;
    const droppedFrames =
      typeof meta.droppedFrames === 'number' && Number.isFinite(meta.droppedFrames)
        ? Math.max(this.stateValue.droppedFrames, meta.droppedFrames)
        : this.stateValue.droppedFrames;
    this.stateValue = {
      ...this.stateValue,
      fps,
      targetFps,
      droppedFrames,
      changeRatio: Math.max(0, ratio),
      status: this.stateValue.status === 'starting' ? 'live' : this.stateValue.status
    };
    this.emitState();
  }

  private handleSnapshot(input: unknown): void {
    if (!this.running || this.stateValue.backend !== 'display-media') return;
    if (!input || typeof input !== 'object') return;
    const record = input as Partial<CaptureWorkerSnapshot>;
    if (typeof record.jpegBase64 !== 'string' || record.jpegBase64.length === 0) return;
    try {
      const image = nativeImage.createFromBuffer(Buffer.from(record.jpegBase64, 'base64'));
      if (image.isEmpty()) return;
      const size = image.getSize();
      const width = typeof record.width === 'number' && record.width > 0 ? record.width : size.width;
      const height = typeof record.height === 'number' && record.height > 0 ? record.height : size.height;
      const timestamp = typeof record.timestamp === 'number' ? record.timestamp : Date.now();
      const snapshot: SnapshotFrame = { image, width, height, timestamp };
      this.storeSnapshot(snapshot);
      if (this.workerStartTimer) {
        clearTimeout(this.workerStartTimer);
        this.workerStartTimer = null;
      }
      this.stateValue = {
        ...this.stateValue,
        status: 'live',
        backend: 'display-media',
        lastFrameAt: timestamp,
        frameAgeMs: Math.max(0, Date.now() - timestamp)
      };
      this.extraNotice = '';
      this.refreshNotice();
      this.emitState();
      const previewScale = Math.min(
        PREVIEW_MAX_WIDTH / Math.max(1, width),
        PREVIEW_MAX_HEIGHT / Math.max(1, height),
        1
      );
      const preview =
        previewScale < 1
          ? image.resize({
              width: Math.max(1, Math.round(width * previewScale)),
              height: Math.max(1, Math.round(height * previewScale)),
              quality: 'good'
            })
          : image;
      const previewSize = preview.getSize();
      const jpeg = preview.toJPEG(72);
      this.options.onPreview({
        sourceName: 'Live desktop',
        dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
        width: previewSize.width,
        height: previewSize.height,
        timestamp,
        mode: 'screen'
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.handleWorkerError(`Snapshot decode failed: ${message.slice(0, 120)}`);
    }
  }

  private handleWorkerError(message: string): void {
    if (!this.running) return;
    this.options.onLog?.('warn', message);
    if (!this.latestSnapshot) {
      this.startFallback(`Live capture failed: ${message.slice(0, 140)}`);
      return;
    }
    this.extraNotice = `Live capture error: ${message.slice(0, 140)}`;
    this.stateValue = { ...this.stateValue, status: 'degraded' };
    this.refreshNotice();
    this.emitState(true);
  }

  private screenRectToGrid(
    rect: Rect,
    display: Rect,
    gridWidth: number,
    gridHeight: number
  ): Rect | null {
    if (display.width <= 0 || display.height <= 0) return null;
    const left = Math.max(0, Math.min(gridWidth, ((rect.x - display.x) / display.width) * gridWidth));
    const top = Math.max(0, Math.min(gridHeight, ((rect.y - display.y) / display.height) * gridHeight));
    const right = Math.max(
      left,
      Math.min(gridWidth, ((rect.x + rect.width - display.x) / display.width) * gridWidth)
    );
    const bottom = Math.max(
      top,
      Math.min(gridHeight, ((rect.y + rect.height - display.y) / display.height) * gridHeight)
    );
    if (right <= left || bottom <= top) return null;
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  private fixtureFrame(reason = 'Fixture capture for CI/headless runs.'): CaptureFrame {
    const phase = (this.ticks % 8) * 22;
    const label = escapeXml(reason);
    const svg = [
      '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">',
      '<rect width="960" height="540" fill="#10141d"/>',
      '<rect x="0" y="0" width="960" height="42" fill="#181e2b"/>',
      '<circle cx="22" cy="21" r="6" fill="#ff6b6b"/><circle cx="42" cy="21" r="6" fill="#ffd166"/><circle cx="62" cy="21" r="6" fill="#5eead4"/>',
      '<text x="86" y="27" fill="#9aa7bd" font-family="monospace" font-size="15">Lumen fixture desktop</text>',
      '<rect x="40" y="80" width="250" height="420" rx="14" fill="#151b27" stroke="#293449"/>',
      '<rect x="320" y="80" width="600" height="420" rx="14" fill="#121824" stroke="#293449"/>',
      '<text x="62" y="116" fill="#dbe4f0" font-family="sans-serif" font-size="18">Workspace</text>',
      '<text x="62" y="150" fill="#8291a8" font-family="sans-serif" font-size="14">Mock capture · no media stored</text>',
      '<rect x="62" y="184" width="206" height="38" rx="9" fill="#1d2738"/>',
      '<rect x="62" y="234" width="206" height="38" rx="9" fill="#1d2738"/>',
      '<text x="342" y="120" fill="#dbe4f0" font-family="sans-serif" font-size="20">Desktop preview</text>',
      `<circle cx="${360 + phase}" cy="270" r="14" fill="#7c5cff" opacity="0.95"/>`,
      '<rect x="360" y="306" width="480" height="64" rx="10" fill="#1c2536" stroke="#33415a"/>',
      '<text x="378" y="344" fill="#aab8cc" font-family="monospace" font-size="14">A real X11 capture replaces this fixture in the app.</text>',
      `<text x="40" y="528" fill="#6f7f99" font-family="monospace" font-size="12">${label}</text>`,
      '</svg>'
    ].join('');
    return {
      sourceName: 'Fixture desktop',
      dataUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
      width: 960,
      height: 540,
      timestamp: Date.now(),
      mode: 'fixture'
    };
  }
}
