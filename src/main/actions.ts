import { screen } from 'electron';
import type {
  ActionResult,
  DesktopObservation,
  DriverAction,
  DriverResult,
  PlanStep,
  Rect,
  ResolvedTarget,
  SemanticTarget,
  VerificationSpec
} from '../shared/types';
import {
  describeTarget,
  describeVerification,
  isScratchTarget,
  normalizeText,
  roleLabel,
  sourceLabel,
  truncate
} from '../shared/targets';
import type { ComputerDriver } from './driver/types';
import { captureScreenshot, getActiveWindow, imageDifference, type Screenshot } from './desktop';
import { ocrCrop, ocrImage } from './ocr';
import { resolveTargetFromTargets } from './resolver';

export interface ActionContext {
  getDriver(): Promise<ComputerDriver>;
  observe(): Promise<DesktopObservation>;
  invalidateObservation(): void;
  focusScratch(): Promise<void>;
  scratchTarget(): ResolvedTarget;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function centerX(rect: Rect): number {
  return Math.round(rect.x + rect.width / 2);
}

function centerY(rect: Rect): number {
  return Math.round(rect.y + rect.height / 2);
}

function expandRect(rect: Rect, margin: number): Rect {
  return {
    x: Math.round(rect.x - margin),
    y: Math.round(rect.y - margin),
    width: Math.round(rect.width + margin * 2),
    height: Math.round(rect.height + margin * 2)
  };
}

function imageRectFor(
  area: Rect,
  display: Rect,
  image: { width: number; height: number }
): Rect | null {
  if (
    area.x + area.width <= display.x ||
    area.x >= display.x + display.width ||
    area.y + area.height <= display.y ||
    area.y >= display.y + display.height
  ) {
    return null;
  }
  const scaleX = image.width / Math.max(1, display.width);
  const scaleY = image.height / Math.max(1, display.height);
  const left = clamp(Math.floor((area.x - display.x) * scaleX), 0, Math.max(0, image.width - 1));
  const top = clamp(Math.floor((area.y - display.y) * scaleY), 0, Math.max(0, image.height - 1));
  const right = clamp(
    Math.ceil((area.x + area.width - display.x) * scaleX),
    left + 1,
    image.width
  );
  const bottom = clamp(
    Math.ceil((area.y + area.height - display.y) * scaleY),
    top + 1,
    image.height
  );
  if (right - left < 2 || bottom - top < 2) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function fixtureTarget(target: SemanticTarget): ResolvedTarget {
  const label = target.label?.trim() || target.text?.trim() || 'Fixture target';
  return {
    role: target.role ?? 'other',
    rawRole: 'fixture',
    label: truncate(label, 160),
    text: target.text ? truncate(target.text, 200) : undefined,
    app: target.app ?? 'Fixture',
    window: target.window ?? 'Fixture desktop',
    bounds: { x: 140, y: 120, width: 160, height: 36 },
    source: 'accessibility',
    confidence: 1
  };
}

function needsScratchVerification(step: PlanStep): boolean {
  return (
    step.verification?.kind === 'targetText' &&
    isScratchTarget(step.verification.target ?? step.target)
  );
}

export class ActionExecutor {
  constructor(private readonly context: ActionContext) {}

  async resolveTarget(
    target: SemanticTarget | undefined,
    driver?: ComputerDriver
  ): Promise<ResolvedTarget | null> {
    if (!target) return null;
    if (isScratchTarget(target)) return this.context.scratchTarget();
    const effectiveDriver = driver ?? (await this.context.getDriver());
    if (effectiveDriver.name === 'fixture') return fixtureTarget(target);

    const cached = await this.context.observe();
    const firstTry = resolveTargetFromTargets(target, cached.targets);
    if (firstTry) return firstTry;

    this.context.invalidateObservation();
    const fresh = await this.context.observe();
    return resolveTargetFromTargets(target, fresh.targets);
  }

  async execute(step: PlanStep): Promise<ActionResult> {
    const driver = await this.context.getDriver();
    const fixture = driver.name === 'fixture';

    if (step.kind === 'wait') {
      const ms =
        typeof step.amount === 'number' && step.amount > 0
          ? Math.min(20, Math.round(step.amount)) * 1000
          : 800;
      await delay(ms);
      return {
        ok: true,
        verified: true,
        detail: `Waited ${ms >= 1000 ? `${ms / 1000}s` : `${ms}ms`}.`,
        driver: driver.name
      };
    }

    if (step.kind === 'highlight') {
      const target = await this.resolveTarget(step.target, driver);
      return {
        ok: true,
        verified: true,
        detail: target
          ? `Resolved "${truncate(target.label, 80)}" (${roleLabel(target.role)}, ${sourceLabel(target.source)}).`
          : 'No target resolved for the highlight.',
        driver: driver.name,
        target: target ?? undefined,
        source: target?.source
      };
    }

    if (step.kind === 'click' && !step.target) {
      return {
        ok: false,
        verified: false,
        detail: 'Click needs a semantic target, but the step has none.',
        driver: driver.name
      };
    }
    if (step.kind === 'key' && !step.key?.trim()) {
      return {
        ok: false,
        verified: false,
        detail: 'Key step has no key specified.',
        driver: driver.name
      };
    }
    if (step.kind === 'type' && !step.text) {
      return {
        ok: false,
        verified: false,
        detail: 'Type step has no text to type.',
        driver: driver.name
      };
    }

    let resolved: ResolvedTarget | null = null;
    if (step.target) {
      resolved = await this.resolveTarget(step.target, driver);
      if (!resolved) {
        return {
          ok: false,
          verified: false,
          detail: `Could not resolve ${describeTarget(step.target)} via accessibility or OCR.`,
          driver: driver.name
        };
      }
    }

    const scratchType = step.kind === 'type' && isScratchTarget(step.target);
    const verification = step.verification;
    const scratchVerify = needsScratchVerification(step);

    let beforeShot: Screenshot | null = null;
    let beforeError = '';
    if (verification?.kind === 'changed' && !fixture) {
      try {
        beforeShot = await captureScreenshot();
      } catch (error) {
        beforeError = errorMessage(error);
      }
    }

    const results: DriverResult[] = [];
    const run = async (action: DriverAction): Promise<boolean> => {
      const result = await driver.run(action);
      results.push(result);
      return result.ok;
    };
    const failFromLast = (): string => results[results.length - 1]?.detail ?? 'Driver action failed.';

    let ok = true;
    let failDetail = '';

    if (step.kind === 'type') {
      const text = step.text ?? '';
      if (scratchType) {
        await this.context.focusScratch();
        await delay(120);
        if (!(await run({ type: 'type', text, focusScratch: true }))) {
          ok = false;
          failDetail = failFromLast();
        }
      } else {
        if (resolved) {
          if (
            !(await run({
              type: 'click',
              x: centerX(resolved.bounds),
              y: centerY(resolved.bounds),
              button: 'left'
            }))
          ) {
            ok = false;
            failDetail = failFromLast();
          }
          if (ok) await delay(120);
        }
        if (ok && !(await run({ type: 'type', text }))) {
          ok = false;
          failDetail = failFromLast();
        }
      }
    } else if (step.kind === 'click') {
      if (
        !resolved ||
        !(await run({
          type: 'click',
          x: centerX(resolved.bounds),
          y: centerY(resolved.bounds),
          button: 'left'
        }))
      ) {
        ok = false;
        failDetail = failFromLast();
      }
    } else if (step.kind === 'key') {
      if (!(await run({ type: 'key', key: step.key?.trim() ?? 'Return' }))) {
        ok = false;
        failDetail = failFromLast();
      }
    } else if (step.kind === 'scroll') {
      if (resolved) {
        if (!(await run({ type: 'move', x: centerX(resolved.bounds), y: centerY(resolved.bounds) }))) {
          ok = false;
          failDetail = failFromLast();
        }
        if (ok) await delay(80);
      }
      const amount =
        typeof step.amount === 'number' ? clamp(Math.trunc(step.amount), -20, 20) : 1;
      if (ok && !(await run({ type: 'scroll', amount }))) {
        ok = false;
        failDetail = failFromLast();
      }
    } else if (step.kind === 'send') {
      if (resolved) {
        if (
          !(await run({
            type: 'click',
            x: centerX(resolved.bounds),
            y: centerY(resolved.bounds),
            button: 'left'
          }))
        ) {
          ok = false;
          failDetail = failFromLast();
        }
      } else if (!(await run({ type: 'key', key: 'Return' }))) {
        ok = false;
        failDetail = failFromLast();
      }
    } else if (step.kind === 'delete') {
      if (resolved) {
        if (
          !(await run({
            type: 'click',
            x: centerX(resolved.bounds),
            y: centerY(resolved.bounds),
            button: 'left'
          }))
        ) {
          ok = false;
          failDetail = failFromLast();
        }
      } else if (!(await run({ type: 'key', key: 'Delete' }))) {
        ok = false;
        failDetail = failFromLast();
      }
    } else {
      return {
        ok: false,
        verified: false,
        detail: `Unsupported action kind: ${String(step.kind)}.`,
        driver: driver.name
      };
    }

    this.context.invalidateObservation();

    if (!ok) {
      return {
        ok: false,
        verified: false,
        detail: truncate(failDetail, 240),
        driver: driver.name,
        target: resolved ?? undefined,
        source: resolved?.source
      };
    }

    const lastDetail = results[results.length - 1]?.detail ?? `${driver.name}: ${step.kind}`;
    let detail = lastDetail;
    if (resolved) {
      detail += ` on "${truncate(resolved.label, 80)}" (${roleLabel(resolved.role)}, ${sourceLabel(
        resolved.source
      )} · ${Math.round(resolved.confidence * 100)}% at ${resolved.bounds.x},${
        resolved.bounds.y
      } ${resolved.bounds.width}×${resolved.bounds.height})`;
    } else if (step.kind === 'send') {
      detail += ' (Return)';
    } else if (step.kind === 'delete') {
      detail += ' (Delete)';
    } else if (step.kind === 'key') {
      detail += ` (${step.key ?? 'Return'})`;
    }

    if (!verification) {
      return {
        ok: true,
        verified: true,
        detail: `${detail}.`,
        driver: driver.name,
        target: resolved ?? undefined,
        source: resolved?.source
      };
    }

    if (scratchVerify) {
      return {
        ok: true,
        verified: true,
        detail: `${detail}. Verification runs in the scratch field.`,
        driver: driver.name,
        target: resolved ?? undefined,
        source: resolved?.source
      };
    }

    const verificationResult = fixture
      ? { verified: true, summary: `${describeVerification(verification)} (fixture)` }
      : await this.verify(step, verification, resolved, beforeShot, beforeError);
    detail += `. ${verificationResult.verified ? 'Verified' : 'Not verified'}: ${
      verificationResult.summary
    }.`;

    return {
      ok: true,
      verified: verificationResult.verified,
      detail,
      driver: driver.name,
      target: resolved ?? undefined,
      source: resolved?.source
    };
  }

  private async verify(
    step: PlanStep,
    verification: VerificationSpec,
    resolved: ResolvedTarget | null,
    beforeShot: Screenshot | null,
    beforeError: string
  ): Promise<{ verified: boolean; summary: string }> {
    const timeoutMs = Math.min(5000, Math.max(200, verification.timeoutMs ?? 1500));
    const deadline = Date.now() + timeoutMs;

    if (verification.kind === 'changed') {
      if (beforeError) {
        return {
          verified: false,
          summary: `before screenshot failed (${truncate(beforeError, 100)})`
        };
      }
      if (!beforeShot) return { verified: false, summary: 'no before screenshot' };
      const display = screen.getPrimaryDisplay().bounds;
      const region = resolved ? expandRect(resolved.bounds, 96) : null;
      const threshold = region ? 0.012 : 0.004;
      let lastRatio = 0;
      let lastError = '';
      for (;;) {
        try {
          const after = await captureScreenshot();
          lastRatio = this.differenceInRegion(beforeShot, after, display, region);
          if (lastRatio >= threshold) {
            return {
              verified: true,
              summary: `screen changed (${(lastRatio * 100).toFixed(1)}%)`
            };
          }
        } catch (error) {
          lastError = errorMessage(error);
        }
        if (Date.now() >= deadline) break;
        await delay(220);
      }
      if (lastError) {
        return {
          verified: false,
          summary: `could not capture the after screenshot (${truncate(lastError, 100)})`
        };
      }
      return {
        verified: false,
        summary: `screen did not change enough (${(lastRatio * 100).toFixed(1)}%)`
      };
    }

    if (verification.kind === 'screenText') {
      const expectedRaw = verification.text ?? '';
      const expected = normalizeText(expectedRaw);
      if (!expected) return { verified: false, summary: 'no expected screen text was specified' };
      let lastNote = '';
      for (;;) {
        try {
          const shot = await captureScreenshot();
          const ocr = await ocrImage(shot.image);
          if (ocr.status === 'unavailable') {
            lastNote = ocr.notice ?? 'OCR unavailable';
          } else {
            const screenText = normalizeText(ocr.targets.map((target) => target.label).join(' '));
            if (screenText.includes(expected)) {
              return {
                verified: true,
                summary: `screen text "${truncate(expectedRaw, 48)}" appeared`
              };
            }
            lastNote = 'text not found on screen';
          }
        } catch (error) {
          lastNote = errorMessage(error);
        }
        if (Date.now() >= deadline) break;
        await delay(250);
      }
      return {
        verified: false,
        summary: `screen text "${truncate(expectedRaw, 48)}" did not appear${
          lastNote ? ` (${truncate(lastNote, 90)})` : ''
        }`
      };
    }

    if (verification.kind === 'targetText') {
      const expectedRaw = verification.text ?? '';
      const expected = normalizeText(expectedRaw);
      if (!expected) return { verified: false, summary: 'no expected target text was specified' };
      let target = resolved;
      if (verification.target) {
        const verifiedTarget = await this.resolveTarget(verification.target);
        if (verifiedTarget) target = verifiedTarget;
      }
      const display = screen.getPrimaryDisplay().bounds;
      let lastNote = '';
      for (;;) {
        try {
          const shot = await captureScreenshot();
          if (target) {
            const cropArea = expandRect(target.bounds, 16);
            const cropRect = imageRectFor(cropArea, display, shot.image.getSize());
            if (!cropRect) {
              lastNote = 'target is outside the captured display';
            } else {
              const ocr = await ocrCrop(shot.image, cropRect);
              if (ocr.status === 'unavailable') {
                lastNote = ocr.notice ?? 'OCR unavailable';
              } else {
                const text = normalizeText(ocr.targets.map((entry) => entry.label).join(' '));
                if (text.includes(expected)) {
                  return {
                    verified: true,
                    summary: `target text "${truncate(expectedRaw, 48)}" appeared`
                  };
                }
                lastNote = text ? `saw "${truncate(text, 48)}"` : 'no text read at the target';
              }
            }
          } else {
            const ocr = await ocrImage(shot.image);
            if (ocr.status === 'unavailable') {
              lastNote = ocr.notice ?? 'OCR unavailable';
            } else {
              const text = normalizeText(ocr.targets.map((entry) => entry.label).join(' '));
              if (text.includes(expected)) {
                return {
                  verified: true,
                  summary: `target text "${truncate(expectedRaw, 48)}" appeared`
                };
              }
              lastNote = `saw "${truncate(text, 48)}"`;
            }
          }
        } catch (error) {
          lastNote = errorMessage(error);
        }
        if (Date.now() >= deadline) break;
        await delay(240);
      }
      return {
        verified: false,
        summary: `target text "${truncate(expectedRaw, 48)}" did not appear${
          lastNote ? ` (${truncate(lastNote, 90)})` : ''
        }`
      };
    }

    if (verification.kind === 'windowTitle') {
      const expectedRaw = verification.text ?? '';
      const expected = normalizeText(expectedRaw);
      if (!expected) return { verified: false, summary: 'no expected window title was specified' };
      let lastTitle = '';
      for (;;) {
        const active = await getActiveWindow();
        lastTitle = active?.title ?? '';
        if (normalizeText(lastTitle).includes(expected)) {
          return {
            verified: true,
            summary: `active window title contains "${truncate(expectedRaw, 48)}"`
          };
        }
        if (Date.now() >= deadline) break;
        await delay(200);
      }
      return {
        verified: false,
        summary: `active window title did not contain "${truncate(expectedRaw, 48)}"${
          lastTitle ? ` (saw "${truncate(lastTitle, 60)}")` : ''
        }`
      };
    }

    return { verified: false, summary: 'unknown verification kind' };
  }

  private differenceInRegion(
    before: Screenshot,
    after: Screenshot,
    display: Rect,
    region: Rect | null
  ): number {
    if (!region) return imageDifference(before.image, after.image);
    const beforeRect = imageRectFor(region, display, before.image.getSize());
    const afterRect = imageRectFor(region, display, after.image.getSize());
    if (
      !beforeRect ||
      !afterRect ||
      beforeRect.width !== afterRect.width ||
      beforeRect.height !== afterRect.height
    ) {
      return imageDifference(before.image, after.image);
    }
    return imageDifference(before.image.crop(beforeRect), after.image.crop(afterRect));
  }
}
