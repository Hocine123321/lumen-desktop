import { desktopCapturer } from 'electron';
import type { CaptureFrame } from '../shared/types';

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
  private mode: 'screen' | 'fixture' = 'fixture';
  private ticks = 0;

  constructor(private readonly onFrame: (frame: CaptureFrame) => void) {}

  start(requested: 'auto' | 'fixture' = 'auto'): { ok: boolean; detail: string } {
    this.stop();
    this.mode =
      requested === 'fixture' || process.env.LUMEN_E2E === '1' || process.env.LUMEN_CAPTURE === 'fixture'
        ? 'fixture'
        : 'screen';
    this.ticks = 0;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), 1000);
    return {
      ok: true,
      detail: this.mode === 'fixture' ? 'Fixture capture started.' : 'Screen capture started.'
    };
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    this.ticks += 1;
    if (this.mode === 'fixture') {
      this.onFrame(this.fixtureFrame());
      return;
    }
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: 960, height: 540 }
      });
      const source = sources[0];
      if (!source) {
        this.onFrame(this.fixtureFrame('No X11 screen source returned; fixture fallback.'));
        return;
      }
      const size = source.thumbnail.getSize();
      this.onFrame({
        sourceName: source.name || 'Screen',
        dataUrl: source.thumbnail.toDataURL(),
        width: size.width,
        height: size.height,
        timestamp: Date.now(),
        mode: 'screen'
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.onFrame(this.fixtureFrame(`Screen capture unavailable: ${message.slice(0, 80)}`));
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
