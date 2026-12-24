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
  TargetState,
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
import { MAX_RESOLUTION_RETRIES } from '../shared/controlLoop';
import type { WindowFocusTarget } from '../shared/windowing';
import { checkTargetState } from '../shared/targetState';
import type { ComputerDriver } from './driver/types';
import { imageDifference } from './desktop';
import type { CaptureAccess, SnapshotFrame } from './liveCapture';
import { ocrCrop, ocrImage } from './ocr';
import { getPlatformActiveWindow } from './platform';
import {
  resolveTargetDetailed,
  resolveTargetWithVision,
  type TargetResolutionContext,
  type TargetResolutionReport,
  type VisionGrounder
} from './resolver';

export interface ActionContext {
  getDriver(): Promise<ComputerDriver>;
  observe(options?: {
    profile?: 'full' | 'fast';
    targetHint?: SemanticTarget | null;
  }): Promise<DesktopObservation>;
  invalidateObservation(): void;
  focusScratch(): Promise<void>;
  focusWindow(target: WindowFocusTarget): Promise<{ ok: boolean; detail: string }>;
  focusLastExternalWindow(): Promise<{ ok: boolean; detail: string }>;
  scratchTarget(): ResolvedTarget;
  capture(): CaptureAccess;
  vision?: VisionGrounder;
  log?(
    level: 'debug' | 'info' | 'warn' | 'error',
    category: string,
    message: string,
    data?: string
  ): void;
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
    confidence: 1,
    enabled: true
  };
}

function needsScratchVerification(step: PlanStep): boolean {
  return step.kind === 'type' && isScratchTarget(step.target);
}

function isLumenApp(app: string | undefined): boolean {
  return normalizeText(app ?? '') === 'lumen';
}

function focusRequestFromSemantic(
  target: SemanticTarget | undefined,
  requireWindowIdentity = false
): WindowFocusTarget | null {
  if (!target || isScratchTarget(target)) return null;
  if (isLumenApp(target.app)) return null;
  const title = target.window || (target.role === 'window' ? target.label : undefined);
  if (!target.app && !title) return null;
  if (requireWindowIdentity && !target.app && !title) return null;
  return {
    app: target.app,
    window: title ?? target.window,
    title: target.role === 'window' ? target.label : undefined
  };
}

function focusRequestFromResolved(target: ResolvedTarget): WindowFocusTarget | null {
  if (isLumenApp(target.app)) return null;
  if (!target.app && !target.window && !target.pid) return null;
  return {
    app: target.app,
    window: target.window,
    pid: target.pid ?? null,
    bounds: target.bounds
  };
}

function sameFocusScope(a: WindowFocusTarget, b: WindowFocusTarget): boolean {
  const aApp = normalizeText(a.app ?? '');
  const bApp = normalizeText(b.app ?? '');
  if (aApp && bApp && aApp !== bApp) return false;
  const aWin = normalizeText(a.window ?? a.title ?? '');
  const bWin = normalizeText(b.window ?? b.title ?? '');
  if (aWin && bWin && aWin !== bWin && !aWin.includes(bWin) && !bWin.includes(aWin)) {
    return false;
  }
  if (typeof a.pid === 'number' && typeof b.pid === 'number' && a.pid !== b.pid) return false;
  return Boolean(
    aApp ||
      bApp ||
      aWin ||
      bWin ||
      typeof a.pid === 'number' ||
      typeof b.pid === 'number'
  );
}

function targetlessNeedsPreviousWindow(step: PlanStep): boolean {
  if (step.target) return false;
  if (step.kind === 'key') {
    const key = (step.key ?? '').toLowerCase();
    if (/alt\s*\+\s*tab/.test(key)) return false;
  }
  return step.kind === 'type' || step.kind === 'key' || step.kind === 'scroll' || step.kind === 'send' || step.kind === 'delete';
}

export class ActionExecutor {
  private cancelRequested = false;

  constructor(private readonly context: ActionContext) {}

  cancelCurrent(): void {
    this.cancelRequested = true;
  }

  private async delayUnlessCancelled(ms: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, ms);
    while (Date.now() < deadline) {
      if (this.cancelRequested) return false;
      await delay(Math.min(50, Math.max(1, deadline - Date.now())));
    }
    return !this.cancelRequested;
  }

  private resolutionContext(observation: DesktopObservation): TargetResolutionContext {
    return {
      activeWindow: observation.activeWindow,
      display: screen.getPrimaryDisplay().bounds,
      vision: this.context.vision
    };
  }

  async resolveTargetReport(
    target: SemanticTarget | undefined,
    driver?: ComputerDriver
  ): Promise<TargetResolutionReport> {
    if (!target) {
      return {
        target: null,
        candidates: [],
        confidence: 0,
        ambiguous: false,
        reason: 'No semantic target was provided.'
      };
    }
    if (isScratchTarget(target)) {
      const scratch = this.context.scratchTarget();
      return {
        target: scratch,
        candidates: [scratch],
        confidence: 1,
        ambiguous: false,
        reason: 'Matched Lumen scratch field.'
      };
    }
    const effectiveDriver = driver ?? (await this.context.getDriver());
    if (effectiveDriver.name === 'fixture') {
      const fixture = fixtureTarget(target);
      return {
        target: fixture,
        candidates: [fixture],
        confidence: 1,
        ambiguous: false,
        reason: 'Matched fixture target.'
      };
    }

    const cached = await this.context.observe({ profile: 'fast', targetHint: target });
    const firstContext = this.resolutionContext(cached);
    const first = resolveTargetDetailed(target, cached.targets, firstContext);
    if (first.target) return first;
    if (this.context.vision) {
      const withVision = await resolveTargetWithVision(target, cached.targets, firstContext);
      if (withVision.target) return withVision;
    }

    for (let attempt = 0; attempt < MAX_RESOLUTION_RETRIES; attempt += 1) {
      this.context.invalidateObservation();
      const waitMs = attempt === 0 ? 120 : 260;
      if (!(await this.delayUnlessCancelled(waitMs))) break;
      const fresh = await this.context.observe({ profile: 'fast', targetHint: target });
      const freshContext = this.resolutionContext(fresh);
      const freshReport = resolveTargetDetailed(target, fresh.targets, freshContext);
      if (freshReport.target) return freshReport;
      if (this.context.vision) {
        const withVision = await resolveTargetWithVision(target, fresh.targets, freshContext);
        if (withVision.target) return withVision;
      }
    }
    return {
      target: null,
      candidates: [],
      confidence: 0,
      ambiguous: false,
      reason: `Could not resolve ${describeTarget(target)} via accessibility or OCR.`
    };
  }

  async resolveTarget(
    target: SemanticTarget | undefined,
    driver?: ComputerDriver
  ): Promise<ResolvedTarget | null> {
    return (await this.resolveTargetReport(target, driver)).target;
  }

  private async waitForEnabled(
    target: SemanticTarget,
    resolved: ResolvedTarget,
    timeoutMs: number
  ): Promise<ResolvedTarget> {
    if (resolved.enabled !== false) return resolved;
    const deadline = Date.now() + timeoutMs;
    let current = resolved;
    while (Date.now() < deadline) {
      if (!(await this.delayUnlessCancelled(80))) return current;
      this.context.invalidateObservation();
      const observation = await this.context.observe({ profile: 'fast', targetHint: target });
      const report = resolveTargetDetailed(
        target,
        observation.targets,
        this.resolutionContext(observation)
      );
      if (report.target) {
        current = report.target;
        if (current.enabled !== false) return current;
      }
    }
    return current;
  }

  async execute(step: PlanStep): Promise<ActionResult> {
    this.cancelRequested = false;
    const driver = await this.context.getDriver();
    const fixture = driver.name === 'fixture';

    if (step.kind === 'wait') {
      const ms =
        typeof step.amount === 'number' && step.amount > 0
          ? Math.min(20, Math.round(step.amount)) * 1000
          : 800;
      if (!(await this.delayUnlessCancelled(ms))) {
        return {
          ok: false,
          verified: false,
          detail: 'Cancelled by user.',
          driver: driver.name
        };
      }
      return {
        ok: true,
        verified: true,
        detail: `Waited ${ms >= 1000 ? `${ms / 1000}s` : `${ms}ms`}.`,
        driver: driver.name
      };
    }

    if (step.kind === 'highlight') {
      const report = await this.resolveTargetReport(step.target, driver);
      const target = report.target;
      return {
        ok: true,
        verified: true,
        detail: target
          ? `Resolved "${truncate(target.label, 80)}" (${roleLabel(target.role)}, ${sourceLabel(target.source)}).`
          : 'No target resolved for the highlight.',
        driver: driver.name,
        target: target ?? undefined,
        source: target?.source,
        confidence: report.confidence,
        alternatives: report.ambiguous
          ? report.candidates.slice(1).map((candidate) => truncate(candidate.label, 60))
          : undefined
      };
    }

    if (step.kind === 'focus') {
      if (!step.target) {
        return {
          ok: false,
          verified: false,
          detail: 'Focus needs a window or app target.',
          driver: driver.name
        };
      }
      const request = focusRequestFromSemantic(step.target, true);
      if (!request) {
        if (isLumenApp(step.target.app)) {
          return {
            ok: true,
            verified: true,
            detail: `Lumen itself is already in front (${describeTarget(step.target)}).`,
            driver: driver.name
          };
        }
        return {
          ok: false,
          verified: false,
          detail: `Focus needs a window or app name for ${describeTarget(step.target)}.`,
          driver: driver.name
        };
      }
      const focusFinishedAt = Date.now();
      const focusResult = fixture
        ? { ok: true, detail: 'fixture window focus' }
        : await this.context.focusWindow(request);
      if (!focusResult.ok) {
        return {
          ok: false,
          verified: false,
          detail: focusResult.detail,
          driver: driver.name
        };
      }
      const focusDetail = `Focused ${describeTarget(step.target)} (${focusResult.detail}).`;
      if (!step.verification) {
        return { ok: true, verified: true, detail: focusDetail, driver: driver.name };
      }
      const focusVerification = fixture
        ? { verified: true, summary: `${describeVerification(step.verification)} (fixture)` }
        : step.verification.kind === 'changed'
          ? { verified: true, summary: 'window focus confirmed' }
          : await this.verify(step, step.verification, null, null, '', focusFinishedAt);
      return {
        ok: true,
        verified: focusVerification.verified,
        detail: `${focusDetail} ${focusVerification.verified ? 'Verified' : 'Not verified'}: ${
          focusVerification.summary
        }.`,
        driver: driver.name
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

    let focusNote = '';
    let focusAttempted = false;
    let preFocusSucceeded = false;
    let preFocusRequest: WindowFocusTarget | null = null;
    if (!fixture) {
      if (step.target && !isScratchTarget(step.target)) {
        const preFocus = focusRequestFromSemantic(step.target);
        if (preFocus) {
          const result = await this.context.focusWindow(preFocus);
          if (result.ok) {
            focusAttempted = true;
            preFocusSucceeded = true;
            preFocusRequest = preFocus;
            if (result.detail !== 'already focused') {
              await this.delayUnlessCancelled(60);
              this.context.invalidateObservation();
            }
          } else {
            focusNote = result.detail;
            this.context.log?.(
              'warn',
              'action',
              `Could not focus the window for "${step.label}": ${result.detail}`
            );
          }
        }
      } else if (!step.target && targetlessNeedsPreviousWindow(step)) {
        const result = await this.context.focusLastExternalWindow();
        if (result.ok) {
          focusAttempted = true;
          if (result.detail !== 'already focused') {
            await this.delayUnlessCancelled(50);
            this.context.invalidateObservation();
          }
        }
      }
    }

    let resolved: ResolvedTarget | null = null;
    let resolution: TargetResolutionReport | null = null;
    if (step.target) {
      resolution = await this.resolveTargetReport(step.target, driver);
      resolved = resolution.target;
      if (!resolved) {
        const failureDetail = `${resolution.reason}${
          focusNote ? ` Window focus note: ${focusNote}` : ''
        }`;
        this.context.log?.('warn', 'action', `Resolution failed for "${step.label}": ${failureDetail}`);
        return {
          ok: false,
          verified: false,
          detail: failureDetail,
          driver: driver.name,
          confidence: resolution.confidence,
          alternatives: resolution.ambiguous
            ? resolution.candidates.slice(1).map((candidate) => truncate(candidate.label, 60))
            : undefined
        };
      }
      this.context.log?.(
        'debug',
        'action',
        `Resolved "${truncate(resolved.label, 80)}" for "${step.label}" (${resolved.source}, ${Math.round(
          (resolution.confidence ?? 0) * 100
        )}% at ${resolved.bounds.x},${resolved.bounds.y})`
      );
      if (!fixture && !isScratchTarget(step.target)) {
        const resolvedFocus = focusRequestFromResolved(resolved);
        const alreadyInScope = Boolean(
          preFocusSucceeded && preFocusRequest && resolvedFocus && sameFocusScope(preFocusRequest, resolvedFocus)
        );
        if (resolvedFocus && !alreadyInScope) {
          const result = await this.context.focusWindow(resolvedFocus);
          if (result.ok) {
            if (result.detail !== 'already focused') {
              focusAttempted = true;
              await this.delayUnlessCancelled(60);
              this.context.invalidateObservation();
              const refreshed = await this.context.observe({
                profile: 'fast',
                targetHint: step.target
              });
              const refreshedReport = resolveTargetDetailed(
                step.target,
                refreshed.targets,
                this.resolutionContext(refreshed)
              );
              if (refreshedReport.target) {
                resolved = refreshedReport.target;
                resolution = refreshedReport;
              }
            } else if (!focusAttempted) {
              focusAttempted = true;
            }
          } else if (!focusNote) {
            focusNote = result.detail;
            this.context.log?.(
              'warn',
              'action',
              `Could not focus the resolved window for "${step.label}": ${result.detail}`
            );
          }
        } else if (alreadyInScope) {
          focusAttempted = true;
        }
      }
      if (!fixture && resolved.enabled === false && !isScratchTarget(step.target)) {
        const enabled = await this.waitForEnabled(step.target, resolved, 350);
        if (enabled.enabled === false) {
          return {
            ok: false,
            verified: false,
            detail: `Target "${truncate(resolved.label, 80)}" is disabled.`,
            driver: driver.name,
            target: resolved,
            source: resolved.source,
            confidence: resolution.confidence,
            alternatives: resolution.ambiguous
              ? resolution.candidates.slice(1).map((candidate) => truncate(candidate.label, 60))
              : undefined
          };
        }
        resolved = enabled;
      }
    }
    const alternatives =
      resolution?.ambiguous && resolution.candidates.length > 1
        ? resolution.candidates
            .slice(1)
            .map((candidate) => truncate(candidate.label, 60))
            .filter((label) => label !== truncate(resolved?.label ?? '', 60))
        : undefined;
    const confidence = resolution?.confidence;

    const scratchType = step.kind === 'type' && isScratchTarget(step.target);
    const verification = step.verification;
    const scratchVerify = needsScratchVerification(step);

    let beforeShot: SnapshotFrame | null = null;
    let beforeError = '';
    if (verification?.kind === 'changed' && !fixture) {
      try {
        // Wait for a frame captured right before the action so a stale frame
        // cannot make an unrelated screen update look like the action's effect.
        beforeShot = await this.context.capture().snapshotAfter(Date.now() - 400, 500);
      } catch (error) {
        beforeError = errorMessage(error);
      }
    }

    const results: DriverResult[] = [];
    const run = async (action: DriverAction): Promise<boolean> => {
      if (this.cancelRequested) return false;
      const result = await driver.run(action);
      results.push(result);
      return result.ok && !this.cancelRequested;
    };
    const failFromLast = (): string => results[results.length - 1]?.detail ?? 'Driver action failed.';

    let ok = true;
    let failDetail = '';

    if (step.kind === 'type') {
      const text = step.text ?? '';
      if (scratchType) {
        await this.context.focusScratch();
        if (!(await this.delayUnlessCancelled(50))) {
          ok = false;
          failDetail = 'Cancelled by user.';
        }
        if (ok && !(await run({ type: 'type', text, focusScratch: true }))) {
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
          if (ok && !(await this.delayUnlessCancelled(50))) {
            ok = false;
            failDetail = 'Cancelled by user.';
          }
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
        if (ok && !(await this.delayUnlessCancelled(80))) {
          ok = false;
          failDetail = 'Cancelled by user.';
        }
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

    const actionFinishedAt = Date.now();
    this.context.invalidateObservation();

    if (!ok) {
      return {
        ok: false,
        verified: false,
        detail: this.cancelRequested
          ? 'Cancelled by user.'
          : truncate(`${focusNote ? `Focus: ${focusNote}. ` : ''}${failDetail}`, 240),
        driver: driver.name,
        target: resolved ?? undefined,
        source: resolved?.source,
        confidence,
        alternatives
      };
    }

    const lastDetail = results[results.length - 1]?.detail ?? `${driver.name}: ${step.kind}`;
    let detail = lastDetail;
    if (focusNote) detail = `Focus note: ${focusNote}. ${detail}`;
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
        source: resolved?.source,
        confidence,
        alternatives
      };
    }

    if (scratchVerify) {
      return {
        ok: true,
        verified: true,
        detail: `${detail}. Verification runs in the scratch field.`,
        driver: driver.name,
        target: resolved ?? undefined,
        source: resolved?.source,
        confidence,
        alternatives
      };
    }

    const verificationResult = fixture
      ? { verified: true, summary: `${describeVerification(verification)} (fixture)` }
      : await this.verify(
          step,
          verification,
          resolved,
          beforeShot,
          beforeError,
          actionFinishedAt
        );
    detail += `. ${verificationResult.verified ? 'Verified' : 'Not verified'}: ${
      verificationResult.summary
    }.`;
    this.context.log?.(
      verificationResult.verified ? 'info' : 'warn',
      'action',
      `Verification ${verificationResult.verified ? 'passed' : 'failed'} for "${
        step.label
      }": ${verificationResult.summary}`
    );

    return {
      ok: true,
      verified: verificationResult.verified,
      detail,
      driver: driver.name,
      target: resolved ?? undefined,
      source: resolved?.source,
      confidence,
      alternatives
    };
  }

  private async verify(
    step: PlanStep,
    verification: VerificationSpec,
    resolved: ResolvedTarget | null,
    beforeShot: SnapshotFrame | null,
    beforeError: string,
    actionFinishedAt: number
  ): Promise<{ verified: boolean; summary: string }> {
    const captureStateForVerify = this.context.capture().state();
    const slowWaylandFrames =
      captureStateForVerify.platform === 'wayland' &&
      captureStateForVerify.backend === 'display-media';
    const minimumVerifyTimeout = slowWaylandFrames ? 1600 : 900;
    const timeoutMs = Math.min(
      3000,
      Math.max(300, verification.timeoutMs ?? 1000, minimumVerifyTimeout)
    );
    const deadline = Date.now() + timeoutMs;
    let lastFrameSince = actionFinishedAt;
    const captureAfterAction = async (): Promise<SnapshotFrame> => {
      const remaining = Math.max(80, deadline - Date.now());
      const shot = await this.context
        .capture()
        .snapshotAfter(lastFrameSince, Math.min(500, remaining));
      if (shot.timestamp > lastFrameSince) lastFrameSince = shot.timestamp;
      return shot;
    };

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
      const threshold = region ? 0.005 : 0.002;
      let lastRatio = 0;
      let lastError = '';
      for (;;) {
        if (this.cancelRequested) return { verified: false, summary: 'cancelled' };
        try {
          const after = await captureAfterAction();
          lastError = '';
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
        if (!(await this.delayUnlessCancelled(80))) {
          return { verified: false, summary: 'cancelled' };
        }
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
      if (!expectedRaw.trim()) {
        return { verified: false, summary: 'no expected screen text was specified' };
      }
      const expected = normalizeForVerify(expectedRaw);
      let lastNote = '';
      for (;;) {
        if (this.cancelRequested) return { verified: false, summary: 'cancelled' };
        try {
          const shot = await captureAfterAction();
          const ocr = await ocrImage(shot.image);
          if (ocr.status === 'unavailable') {
            lastNote = ocr.notice ?? 'OCR unavailable';
          } else {
            const screenText = normalizeForVerify(ocr.targets.map((target) => target.label).join(' '));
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
        if (!(await this.delayUnlessCancelled(150))) {
          return { verified: false, summary: 'cancelled' };
        }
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
      if (!expectedRaw.trim()) {
        return { verified: false, summary: 'no expected target text was specified' };
      }
      const expected = normalizeForVerify(expectedRaw);
      let target = resolved;
      if (verification.target) {
        const verifiedTarget = await this.resolveTarget(verification.target);
        if (verifiedTarget) target = verifiedTarget;
      }
      const display = screen.getPrimaryDisplay().bounds;
      let lastNote = '';
      for (;;) {
        if (this.cancelRequested) return { verified: false, summary: 'cancelled' };
        try {
          const shot = await captureAfterAction();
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
                const text = normalizeForVerify(ocr.targets.map((entry) => entry.label).join(' '));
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
              const text = normalizeForVerify(ocr.targets.map((entry) => entry.label).join(' '));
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
        if (!(await this.delayUnlessCancelled(150))) {
          return { verified: false, summary: 'cancelled' };
        }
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
      if (!expectedRaw.trim()) {
        return { verified: false, summary: 'no expected window title was specified' };
      }
      const expected = normalizeForVerify(expectedRaw);
      let lastTitle = '';
      for (;;) {
        if (this.cancelRequested) return { verified: false, summary: 'cancelled' };
        const active = await getPlatformActiveWindow();
        lastTitle = active?.title ?? '';
        if (normalizeForVerify(lastTitle).includes(expected)) {
          return {
            verified: true,
            summary: `active window title contains "${truncate(expectedRaw, 48)}"`
          };
        }
        if (Date.now() >= deadline) break;
        if (!(await this.delayUnlessCancelled(100))) {
          return { verified: false, summary: 'cancelled' };
        }
      }
      return {
        verified: false,
        summary: `active window title did not contain "${truncate(expectedRaw, 48)}"${
          lastTitle ? ` (saw "${truncate(lastTitle, 60)}")` : ''
        }`
      };
    }

    if (verification.kind === 'targetState') {
      const desired = verification.state ?? 'present';
      const targetSpec = verification.target ?? step.target;
      if (!targetSpec) {
        return { verified: false, summary: 'no target specified for targetState' };
      }
      let lastNote = '';
      for (;;) {
        if (this.cancelRequested) return { verified: false, summary: 'cancelled' };
        try {
          const observation = await this.context.observe({
            profile: 'fast',
            targetHint: targetSpec
          });
          const report = resolveTargetDetailed(
            targetSpec,
            observation.targets,
            this.resolutionContext(observation)
          );
          const stateResult = checkTargetState(desired, report.target);
          if (stateResult.ok) {
            return { verified: true, summary: stateResult.summary };
          }
          lastNote = stateResult.summary;
        } catch (error) {
          lastNote = errorMessage(error);
        }
        if (Date.now() >= deadline) break;
        if (!(await this.delayUnlessCancelled(120))) {
          return { verified: false, summary: 'cancelled' };
        }
      }
      return {
        verified: false,
        summary: `target state "${desired}" was not observed${
          lastNote ? ` (${truncate(lastNote, 90)})` : ''
        }`
      };
    }

    return { verified: false, summary: 'unknown verification kind' };
  }

  private differenceInRegion(
    before: SnapshotFrame,
    after: SnapshotFrame,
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

function normalizeForVerify(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
