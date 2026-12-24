import { buildFrameGrid, diffFrameGrids, type FrameGrid } from '../../shared/frameDiff';
import type {
  CaptureWorkerConfig,
  CaptureWorkerMeta,
  CaptureWorkerSnapshot
} from '../../shared/types';

const FPS_LADDER = [30, 20, 12, 8];
const CHANGE_GRID_WIDTH = 64;
const CHANGE_GRID_HEIGHT = 36;

let stream: MediaStream | null = null;
let video: HTMLVideoElement | null = null;
let gridCanvas: HTMLCanvasElement | null = null;
let gridContext: CanvasRenderingContext2D | null = null;
let snapshotCanvas: HTMLCanvasElement | null = null;
let snapshotContext: CanvasRenderingContext2D | null = null;
let timer: number | null = null;
let running = false;
let config: CaptureWorkerConfig = {
  fps: 30,
  maxSnapshotWidth: 1920,
  snapshotIntervalMs: 200,
  gridWidth: CHANGE_GRID_WIDTH,
  gridHeight: CHANGE_GRID_HEIGHT
};
let previousGrid: FrameGrid | null = null;
let targetFps = 30;
let droppedFrames = 0;
let lastTickAt = 0;
let lastSnapshotAt = 0;
let snapshotEncoding = false;
let pendingSnapshotRequest = false;
let frameTimestamps: number[] = [];
let frameDurations: number[] = [];
let lastAdaptAt = 0;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return window.btoa(binary);
}

function clearTimer(): void {
  if (timer !== null) {
    window.clearTimeout(timer);
    timer = null;
  }
}

function releaseStream(): void {
  if (stream) {
    for (const track of stream.getTracks()) track.stop();
  }
  stream = null;
  if (video) {
    video.srcObject = null;
  }
}

function scheduleTick(): void {
  if (!running) return;
  const interval = Math.max(16, Math.round(1000 / Math.max(1, targetFps)));
  timer = window.setTimeout(() => {
    timer = null;
    tick();
  }, interval);
}

function nextLowerFps(): number {
  const currentIndex = FPS_LADDER.findIndex((value) => value <= targetFps);
  const index = currentIndex === -1 ? FPS_LADDER.length - 1 : currentIndex;
  return FPS_LADDER[Math.min(FPS_LADDER.length - 1, index + 1)];
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function sendSnapshot(now: number, width: number, height: number): void {
  if (!video || !snapshotContext || !snapshotCanvas) return;
  const videoWidth = Math.max(1, video.videoWidth);
  const videoHeight = Math.max(1, video.videoHeight);
  const scale = Math.min(1, config.maxSnapshotWidth / videoWidth);
  const targetWidth = Math.max(1, Math.round(videoWidth * scale));
  const targetHeight = Math.max(1, Math.round(videoHeight * scale));
  if (snapshotCanvas.width !== targetWidth || snapshotCanvas.height !== targetHeight) {
    snapshotCanvas.width = targetWidth;
    snapshotCanvas.height = targetHeight;
  }
  snapshotEncoding = true;
  lastSnapshotAt = now;
  snapshotContext.drawImage(video, 0, 0, targetWidth, targetHeight);
  snapshotCanvas.toBlob(
    (blob) => {
      if (!blob) {
        snapshotEncoding = false;
        return;
      }
      void blob
        .arrayBuffer()
        .then((buffer) => {
          if (!running) return;
          const bytes = new Uint8Array(buffer);
          const snapshot: CaptureWorkerSnapshot = {
            timestamp: Date.now(),
            width: targetWidth,
            height: targetHeight,
            jpegBase64: bytesToBase64(bytes)
          };
          window.lumen.captureWorkerSnapshot(snapshot);
        })
        .catch((error: unknown) => {
          window.lumen.captureWorkerError(`Snapshot encoding failed: ${errorMessage(error)}`);
        })
        .finally(() => {
          snapshotEncoding = false;
          if (pendingSnapshotRequest && running && video && video.readyState >= 2) {
            pendingSnapshotRequest = false;
            sendSnapshot(Date.now(), video.videoWidth, video.videoHeight);
          }
        });
    },
    'image/jpeg',
    0.8
  );
  void width;
  void height;
}

function tick(): void {
  if (!running) return;
  if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    scheduleTick();
    return;
  }
  const tickStart = performance.now();
  const now = Date.now();
  const interval = 1000 / Math.max(1, targetFps);
  if (lastTickAt > 0 && now - lastTickAt > interval * 1.8) droppedFrames += 1;
  lastTickAt = now;

  try {
    if (!gridContext || !gridCanvas) {
      gridCanvas = document.createElement('canvas');
      gridCanvas.width = CHANGE_GRID_WIDTH;
      gridCanvas.height = CHANGE_GRID_HEIGHT;
      gridContext = gridCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!snapshotCanvas || !snapshotContext) {
      snapshotCanvas = document.createElement('canvas');
      snapshotContext = snapshotCanvas.getContext('2d');
    }
    if (!gridContext) throw new Error('Change-detection canvas is unavailable.');
    gridContext.drawImage(video, 0, 0, CHANGE_GRID_WIDTH, CHANGE_GRID_HEIGHT);
    const image = gridContext.getImageData(0, 0, CHANGE_GRID_WIDTH, CHANGE_GRID_HEIGHT);
    const grid = buildFrameGrid(
      image.data,
      CHANGE_GRID_WIDTH,
      CHANGE_GRID_HEIGHT,
      CHANGE_GRID_WIDTH,
      CHANGE_GRID_HEIGHT
    );
    const diff = diffFrameGrids(previousGrid, grid, { maxRegions: 32 });
    previousGrid = grid;
    const frameMs = performance.now() - tickStart;
    frameTimestamps.push(now);
    frameDurations.push(frameMs);
    const cutoff = now - 1000;
    while (frameTimestamps.length > 0 && frameTimestamps[0] < cutoff) frameTimestamps.shift();
    while (frameDurations.length > 120) frameDurations.shift();
    const fps = frameTimestamps.length;
    const meta: CaptureWorkerMeta = {
      timestamp: now,
      width: video.videoWidth,
      height: video.videoHeight,
      changeRatio: diff.ratio,
      significant: diff.significant,
      regions: diff.regions,
      gridWidth: grid.width,
      gridHeight: grid.height,
      fps: Math.round(fps * 10) / 10,
      targetFps,
      droppedFrames,
      frameMs: Math.round(frameMs * 10) / 10
    };
    window.lumen.captureWorkerMeta(meta);

    if (!snapshotEncoding && now - lastSnapshotAt >= config.snapshotIntervalMs) {
      sendSnapshot(now, video.videoWidth, video.videoHeight);
    } else if (snapshotEncoding && now - lastSnapshotAt >= config.snapshotIntervalMs * 2) {
      droppedFrames += 1;
    }

    if (now - lastAdaptAt >= 1200) {
      lastAdaptAt = now;
      const measured = average(frameDurations);
      if (
        measured > 0 &&
        measured > interval * 0.9 &&
        targetFps > FPS_LADDER[FPS_LADDER.length - 1]
      ) {
        targetFps = nextLowerFps();
        const track = stream?.getVideoTracks()[0];
        if (track) {
          void track
            .applyConstraints({ frameRate: { ideal: targetFps, max: targetFps } })
            .catch(() => undefined);
        }
      }
    }
  } catch (error) {
    window.lumen.captureWorkerError(`Frame processing failed: ${errorMessage(error)}`);
  }
  scheduleTick();
}

async function start(next: CaptureWorkerConfig): Promise<void> {
  if (running) stop();
  config = {
    fps: Math.max(1, Math.min(60, Math.round(next.fps || 30))),
    maxSnapshotWidth: Math.max(320, Math.min(4096, Math.round(next.maxSnapshotWidth || 1920))),
    snapshotIntervalMs: Math.max(60, Math.min(2000, Math.round(next.snapshotIntervalMs || 200))),
    gridWidth: Math.max(16, Math.min(128, Math.round(next.gridWidth || CHANGE_GRID_WIDTH))),
    gridHeight: Math.max(16, Math.min(128, Math.round(next.gridHeight || CHANGE_GRID_HEIGHT)))
  };
  running = true;
  targetFps = config.fps;
  droppedFrames = 0;
  lastTickAt = 0;
  lastSnapshotAt = 0;
  lastAdaptAt = 0;
  snapshotEncoding = false;
  pendingSnapshotRequest = false;
  frameTimestamps = [];
  frameDurations = [];
  previousGrid = null;
  video = document.getElementById('video') as HTMLVideoElement | null;
  if (!video) {
    running = false;
    window.lumen.captureWorkerError('Capture worker video element is missing.');
    return;
  }
  try {
    const media = await navigator.mediaDevices.getDisplayMedia({
      video: {
        frameRate: { ideal: targetFps, max: targetFps },
        width: { ideal: 1920 },
        height: { ideal: 1080 }
      },
      audio: false
    });
    if (!running) {
      for (const track of media.getTracks()) track.stop();
      return;
    }
    stream = media;
    stream.getVideoTracks()[0]?.addEventListener('ended', () => {
      if (running) window.lumen.captureWorkerError('The screen capture stream ended.');
    });
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await video.play().catch(() => undefined);
    window.lumen.captureWorkerState('ready');
    scheduleTick();
  } catch (error) {
    running = false;
    releaseStream();
    window.lumen.captureWorkerError(errorMessage(error));
  }
}

function stop(): void {
  if (!running) return;
  running = false;
  clearTimer();
  releaseStream();
  window.lumen.captureWorkerState('stopped');
}

window.lumen.captureWorkerOnStart((next) => {
  void start(next);
});
window.lumen.captureWorkerOnStop(() => {
  stop();
});
window.lumen.captureWorkerOnSnapshotRequest(() => {
  if (!running || !video || video.readyState < 2 || video.videoWidth <= 0) return;
  if (snapshotEncoding) {
    pendingSnapshotRequest = true;
    return;
  }
  sendSnapshot(Date.now(), video.videoWidth, video.videoHeight);
});
window.addEventListener('beforeunload', () => {
  running = false;
  clearTimer();
  releaseStream();
});
