import { desktopCapturer, screen } from 'electron';
import type { CaptureFrame } from '../shared/types';

const FIXTURE_INTERVAL_MS = 900;
const SCREEN_INTERVAL_MS = 450;
const PREVIEW_MAX_WIDTH = 960;
const PREVIEW_MAX_HEIGHT = 540;

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export class CaptureService {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private mode: 'screen' | 'fixture' = 'fixture';
  private ticks = 0;

  constructor(private readonly onFrame: (frame: CaptureFrame) => void) {}

  start(requested: 'auto' | 'fixture' = 'auto'): { ok: boolean; detail: string } {
    this.stop();
    this.mode =
      requested === 'fixture' || process.env.LUMEN_CAPTURE === 'fixture' ? 'fixture' : 'screen';
    this.running = true;
    this.ticks = 0;
    this.schedule(0);
    return {
      ok: true,
      detail: this.mode === 'fixture' ? 'Fixture capture started.' : 'Continuous screen capture started.'
    };
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, delayMs);
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    this.ticks += 1;
    if (this.mode === 'fixture') {
      this.onFrame(this.fixtureFrame());
      this.schedule(FIXTURE_INTERVAL_MS);
      return;
    }
    try {
      const display = screen.getPrimaryDisplay();
      const bounds = display.bounds;
      const scale = Math.min(
        PREVIEW_MAX_WIDTH / Math.max(1, bounds.width),
        PREVIEW_MAX_HEIGHT / Math.max(1, bounds.height),
        1
      );
      const width = Math.max(1, Math.round(bounds.width * scale));
      const height = Math.max(1, Math.round(bounds.height * scale));
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width, height }
      });
      const source =
        sources.find((entry) => entry.display_id === String(display.id)) ?? sources[0];
      if (!source || source.thumbnail.isEmpty()) {
        throw new Error('No X11 screen source returned.');
      }
      if (!this.running) return;
      const size = source.thumbnail.getSize();
      const jpeg = source.thumbnail.toJPEG(72);
      this.onFrame({
        sourceName: source.name || 'Screen',
        dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
        width: size.width,
        height: size.height,
        timestamp: Date.now(),
        mode: 'screen'
      });
      this.schedule(SCREEN_INTERVAL_MS);
    } catch (error) {
      if (!this.running) return;
      const message = error instanceof Error ? error.message : String(error);
      this.onFrame(this.fixtureFrame(`Screen capture unavailable: ${message.slice(0, 80)}`));
      this.schedule(FIXTURE_INTERVAL_MS);
    }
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
