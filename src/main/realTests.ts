import type {
  ActionResult,
  DesktopObservation,
  DiagnosticLevel,
  Plan,
  PlanStep,
  RealTestId,
  RealTestPlannerSelection,
  RealTestResult,
  ResolvedTarget,
  Rect
} from '../shared/types';
import { describeAction, truncate } from '../shared/targets';
import {
  failedRealTest,
  isRealTestId,
  passedRealTest,
  skippedRealTest,
  realTestTitle,
  validateRealTestPlan
} from '../shared/realTests';

export interface DialogHandle {
  ok: boolean;
  detail: string;
  tool?: string;
  waitClosed(timeoutMs: number): Promise<boolean>;
  close(): Promise<void>;
}

export interface RealTestContext {
  log(level: DiagnosticLevel, category: string, message: string, data?: string): void;
  ensureCapture(): Promise<void>;
  observe(): Promise<DesktopObservation>;
  plan(
    planner: RealTestPlannerSelection,
    prompt: string,
    observation: DesktopObservation
  ): Promise<Plan>;
  executeStep(step: PlanStep): Promise<ActionResult>;
  driverName(): Promise<'xdotool' | 'ydotool' | 'fixture'>;
  showView(view: 'session' | 'tests'): Promise<void>;
  focusApp(): Promise<void>;
  prepareTestsPage(): Promise<void>;
  clearScratch(): Promise<void>;
  readScratch(): Promise<string>;
  readClickTarget(accurate?: boolean): Promise<{ count: number; bounds: Rect | null }>;
  setSyntheticTargets(targets: ResolvedTarget[]): void;
  launchDialog(title: string, marker: string): Promise<DialogHandle>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

class RealTestFailure extends Error {
  constructor(
    message: string,
    readonly outcome: 'failed' | 'skipped' = 'failed'
  ) {
    super(message);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const TOKEN_WORDS = [
  'maple',
  'river',
  'cobalt',
  'amber',
  'harbor',
  'quartz',
  'meadow',
  'signal',
  'ember',
  'willow',
  'north',
  'cedar'
];

export function realTestToken(prefix = 'lumen test', random: () => number = Math.random): string {
  const wordIndex = Math.floor(random() * TOKEN_WORDS.length) % TOKEN_WORDS.length;
  const number = Math.floor(random() * 9000) + 1000;
  return `${prefix} ${TOKEN_WORDS[wordIndex]} ${number}`;
}

export function realTestPlannerPrompt(): string {
  return [
    'Show me where to click on this screen.',
    'Return a short plan with one highlight step pointing at a visible control.',
    'Do not click, type, focus, send, or delete anything; this plan is not executed.'
  ].join(' ');
}

export function realTestScratchPrompt(token: string): string {
  return [
    `Type this exact text into the Lumen scratch field: "${token}"`,
    'Return a plan with one type step whose target is the Lumen scratch field:',
    '{"role":"textField","label":"Scratch field","app":"Lumen"}',
    'You may include a focus step on Lumen or a wait step. Do not click other controls, press keys, scroll, send, or delete.'
  ].join(' ');
}

export function realTestClickPrompt(): string {
  return [
    'Click the large "Click target" button on the Lumen Tests & logs page.',
    'Return a plan with one click step whose target is that button:',
    '{"role":"button","label":"Click target","app":"Lumen","window":"Lumen","exact":true}',
    'Do not include focus, key, send, delete, or scroll steps.'
  ].join(' ');
}

export function realTestExternalPrompt(title: string): string {
  return [
    `A temporary dialog window titled "${title}" is open with an OK button.`,
    'Click its OK button so the dialog closes.',
    'Return a plan with one click step targeting the OK button in that window.',
    'Do not include focus, key, send, delete, or scroll steps.'
  ].join(' ');
}

function observationSummary(observation: DesktopObservation): string {
  const active = observation.activeWindow
    ? `${observation.activeWindow.title} (${observation.activeWindow.app})`
    : 'no active window';
  const accessibility = observation.targets.filter(
    (target) => target.source === 'accessibility'
  ).length;
  const ocr = observation.targets.length - accessibility;
  return `Observed ${truncate(active, 80)}: ${accessibility} accessibility + ${ocr} OCR targets.`;
}

async function requireRealDriver(ctx: RealTestContext): Promise<string> {
  const driver = await ctx.driverName();
  if (driver === 'fixture') {
    throw new RealTestFailure(
      'This test needs a real input driver (xdotool or ydotool); the fixture driver cannot act on the desktop.',
      'skipped'
    );
  }
  return driver;
}

async function planForTest(
  testId: RealTestId,
  prompt: string,
  planner: RealTestPlannerSelection,
  ctx: RealTestContext,
  details: string[]
): Promise<Plan> {
  ctx.log('info', 'real-test', `Observing the desktop for "${realTestTitle(testId)}"…`);
  const observeStarted = ctx.now();
  const observation = await ctx.observe();
  const observeMs = Math.max(0, ctx.now() - observeStarted);
  const summary = observationSummary(observation);
  details.push(`${summary} (${observeMs} ms)`);
  ctx.log('debug', 'real-test', `${summary} in ${observeMs} ms`);
  if (observation.notice) {
    ctx.log('warn', 'real-test', `Observation note: ${observation.notice}`);
    details.push(`Observation note: ${truncate(observation.notice, 160)}`);
  }
  ctx.log('info', 'real-test', `Asking the live planner (${planner.provider}) for a plan…`);
  const planStarted = ctx.now();
  const plan = await ctx.plan(planner, prompt, observation);
  const planMs = Math.max(0, ctx.now() - planStarted);
  details.push(
    `Planner replied in ${planMs} ms: ${plan.title} (${plan.steps.length} step${
      plan.steps.length === 1 ? '' : 's'
    })`
  );
  ctx.log(
    'info',
    'real-test',
    `Planner replied in ${planMs} ms with ${plan.steps.length} step${
      plan.steps.length === 1 ? '' : 's'
    }: ${plan.title}`
  );
  for (const step of plan.steps) {
    details.push(`Planned: ${describeAction(step)}`);
  }
  const validation = validateRealTestPlan(testId, plan);
  if (!validation.ok) {
    throw new RealTestFailure(validation.error ?? 'The plan did not pass the safety check.');
  }
  return plan;
}

async function executePlanSteps(
  plan: Plan,
  ctx: RealTestContext,
  details: string[]
): Promise<void> {
  for (let index = 0; index < plan.steps.length; index += 1) {
    const step = plan.steps[index];
    ctx.log(
      'info',
      'real-test',
      `Executing step ${index + 1}/${plan.steps.length}: ${describeAction(step)}`
    );
    await ctx.sleep(150);
    const stepStarted = ctx.now();
    const result = await ctx.executeStep(step);
    const stepMs = Math.max(0, ctx.now() - stepStarted);
    const outcome = result.ok
      ? result.verified
        ? 'verified'
        : 'executed (unverified)'
      : 'failed';
    const line = `${describeAction(step)} → ${outcome} in ${stepMs} ms: ${truncate(
      result.detail,
      200
    )}`;
    details.push(line);
    ctx.log(result.ok ? (result.verified ? 'info' : 'warn') : 'error', 'real-test', line);
    if (!result.ok) {
      throw new RealTestFailure(`Step failed: ${describeAction(step)} — ${result.detail}`);
    }
  }
}

function finishResult(
  testId: RealTestId,
  status: 'passed' | 'failed' | 'skipped',
  message: string,
  durationMs: number,
  details: string[],
  ctx: RealTestContext
): RealTestResult {
  const result =
    status === 'passed'
      ? passedRealTest(testId, message, durationMs, details)
      : status === 'skipped'
        ? { ...skippedRealTest(testId, message, details), durationMs }
        : failedRealTest(testId, message, durationMs, details);
  ctx.log(
    status === 'failed' ? 'error' : status === 'skipped' ? 'warn' : 'info',
    'real-test',
    `Real-world test ${status}: ${realTestTitle(testId)} — ${message}`,
    `durationMs=${durationMs}`
  );
  return result;
}

/**
 * Runs one real-world test end to end against a live AI planner and the real
 * desktop. Every dependency is injected so validation and the runner can be
 * unit-tested without Electron or network access.
 */
export async function runRealTest(
  testId: RealTestId,
  planner: RealTestPlannerSelection,
  ctx: RealTestContext
): Promise<RealTestResult> {
  const started = ctx.now();
  const details: string[] = [];
  ctx.log(
    'info',
    'real-test',
    `Starting real-world test: ${realTestTitle(testId)}`,
    `planner=${planner.provider}${planner.profileId ? `:${planner.profileId}` : ''}`
  );
  try {
    if (!isRealTestId(testId)) {
      throw new RealTestFailure(`Unknown real-world test: ${String(testId)}`);
    }
    if (planner.provider === 'scripted') {
      throw new RealTestFailure(
        'Real-world tests need a live AI planner (Gemini, OpenCode, or custom). Scripted mode is not accepted.'
      );
    }
    if (planner.provider === 'custom' && !planner.profileId?.trim()) {
      throw new RealTestFailure('Select a custom provider profile for this test.');
    }
    await ctx.ensureCapture();

    if (testId === 'planner') {
      const plan = await planForTest(
        testId,
        realTestPlannerPrompt(),
        planner,
        ctx,
        details
      );
      const durationMs = Math.max(0, ctx.now() - started);
      return finishResult(
        testId,
        'passed',
        `Live AI returned a valid plan with ${plan.steps.length} step${
          plan.steps.length === 1 ? '' : 's'
        }. Nothing was executed.`,
        durationMs,
        details,
        ctx
      );
    }

    const driver = await requireRealDriver(ctx);
    details.push(`Driver: ${driver}`);

    if (testId === 'scratch') {
      const token = realTestToken('lumen test');
      details.push(`Text to type: "${token}"`);
      await ctx.showView('session');
      await ctx.sleep(150);
      await ctx.clearScratch();
      const plan = await planForTest(
        testId,
        realTestScratchPrompt(token),
        planner,
        ctx,
        details
      );
      await ctx.showView('session');
      await ctx.focusApp();
      await ctx.sleep(150);
      await executePlanSteps(plan, ctx, details);
      const deadline = ctx.now() + 4000;
      let value = '';
      for (;;) {
        value = await ctx.readScratch();
        if (value.includes(token)) break;
        if (ctx.now() >= deadline) break;
        await ctx.sleep(150);
      }
      if (!value.includes(token)) {
        throw new RealTestFailure(
          `The scratch field did not contain "${token}" (saw "${
            truncate(value, 80) || 'empty'
          }").`
        );
      }
      details.push('Scratch field contains the typed text.');
      const durationMs = Math.max(0, ctx.now() - started);
      return finishResult(
        testId,
        'passed',
        `The real AI typed "${token}" into the scratch field and the field was verified.`,
        durationMs,
        details,
        ctx
      );
    }

    if (testId === 'click-target') {
      await ctx.showView('tests');
      await ctx.sleep(100);
      await ctx.prepareTestsPage();
      const before = await ctx.readClickTarget();
      if (!before.bounds) {
        throw new RealTestFailure(
          'The Click target button is not visible on the Tests & logs page.'
        );
      }
      const synthetic = (bounds: Rect): ResolvedTarget[] => [
        {
          role: 'button',
          rawRole: 'button',
          label: 'Click target',
          app: 'Lumen',
          window: 'Lumen',
          bounds,
          source: 'accessibility',
          confidence: 1,
          enabled: true
        }
      ];
      ctx.setSyntheticTargets(synthetic(before.bounds));
      details.push(`Click count before: ${before.count}`);
      const plan = await planForTest(
        testId,
        realTestClickPrompt(),
        planner,
        ctx,
        details
      );
      // The observation may briefly hide Lumen on X11; bring the Tests page
      // back to the front and refresh the button bounds before clicking.
      await ctx.prepareTestsPage();
      await ctx.sleep(120);
      const ready = await ctx.readClickTarget(true);
      if (!ready.bounds) {
        throw new RealTestFailure('The Click target button disappeared before the click.');
      }
      ctx.setSyntheticTargets(synthetic(ready.bounds));
      await executePlanSteps(plan, ctx, details);
      const deadline = ctx.now() + 3000;
      let after = await ctx.readClickTarget();
      while (after.count === before.count && ctx.now() < deadline) {
        await ctx.sleep(150);
        after = await ctx.readClickTarget();
      }
      const delta = after.count - before.count;
      if (delta !== 1) {
        throw new RealTestFailure(
          `Expected the click count to increase by one, but it changed by ${delta} (${before.count} → ${after.count}).`
        );
      }
      details.push(`Click count after: ${after.count}`);
      const durationMs = Math.max(0, ctx.now() - started);
      return finishResult(
        testId,
        'passed',
        'The real AI clicked the Click target button with the real mouse driver (count +1).',
        durationMs,
        details,
        ctx
      );
    }

    // external-window
    const title = 'Lumen test dialog';
    const marker = realTestToken('Lumen real-world test');
    const dialog = await ctx.launchDialog(title, marker);
    if (!dialog.ok) {
      const durationMs = Math.max(0, ctx.now() - started);
      return finishResult(
        testId,
        'skipped',
        dialog.detail || 'No GUI dialog toolkit is available.',
        durationMs,
        details,
        ctx
      );
    }
    try {
      details.push(`Dialog helper: ${dialog.tool ?? 'unknown'}`);
      await ctx.sleep(600);
      const plan = await planForTest(
        testId,
        realTestExternalPrompt(title),
        planner,
        ctx,
        details
      );
      await executePlanSteps(plan, ctx, details);
      const closed = await dialog.waitClosed(8000);
      if (!closed) {
        throw new RealTestFailure(`The "${title}" window did not close after the click.`);
      }
      details.push('The temporary dialog closed.');
      const durationMs = Math.max(0, ctx.now() - started);
      return finishResult(
        testId,
        'passed',
        'The real AI clicked OK in the temporary window with the real mouse driver.',
        durationMs,
        details,
        ctx
      );
    } finally {
      await dialog.close();
    }
  } catch (error) {
    const failure =
      error instanceof RealTestFailure
        ? error
        : new RealTestFailure(errorMessage(error));
    const durationMs = Math.max(0, ctx.now() - started);
    const status = failure.outcome;
    if (status === 'failed') ctx.log('error', 'real-test', failure.message);
    return finishResult(testId, status, failure.message, durationMs, details, ctx);
  } finally {
    ctx.setSyntheticTargets([]);
    await ctx.showView('tests').catch(() => undefined);
  }
}
