import { describe, expect, it } from 'vitest';
import { createInitialSession, sessionReducer } from '../../src/shared/stateMachine';
import { getScriptedPlan } from '../../src/shared/scriptedProvider';

describe('session state machine', () => {
  it('runs a non-approval plan through executing, verifying, and done', () => {
    let state = createInitialSession('read-only');
    state = sessionReducer(state, { type: 'START_LISTENING' });
    expect(state.status).toBe('listening');
    const plan = getScriptedPlan('show-me');
    state = sessionReducer(state, { type: 'PLAN_RECEIVED', plan });
    expect(state.status).toBe('executing');
    state = sessionReducer(state, { type: 'STEP_COMPLETE' });
    expect(state.status).toBe('verifying');
    state = sessionReducer(state, { type: 'VERIFY_COMPLETE' });
    expect(state.status).toBe('done');
  });

  it('moves from listening to planning', () => {
    let state = createInitialSession('drive');
    state = sessionReducer(state, { type: 'START_LISTENING' });
    state = sessionReducer(state, { type: 'START_PLANNING' });
    expect(state.status).toBe('planning');
    state = sessionReducer(state, { type: 'PLAN_RECEIVED', plan: getScriptedPlan('show-me') });
    expect(state.status).toBe('executing');
  });

  it('waits for approval in drive mode and continues after approve', () => {
    let state = createInitialSession('drive');
    state = sessionReducer(state, { type: 'START_LISTENING' });
    const plan = getScriptedPlan('approval');
    state = sessionReducer(state, { type: 'PLAN_RECEIVED', plan });
    expect(state.status).toBe('awaiting_approval');
    expect(state.approved).toBe(false);
    state = sessionReducer(state, { type: 'APPROVE' });
    expect(state.status).toBe('executing');
    expect(state.approved).toBe(true);
  });

  it('does not pause for approval in read-only mode', () => {
    let state = createInitialSession('read-only');
    state = sessionReducer(state, { type: 'START_LISTENING' });
    state = sessionReducer(state, { type: 'PLAN_RECEIVED', plan: getScriptedPlan('approval') });
    expect(state.status).toBe('executing');
  });

  it('denies approval without executing', () => {
    let state = createInitialSession('drive');
    state = sessionReducer(state, { type: 'START_LISTENING' });
    state = sessionReducer(state, { type: 'PLAN_RECEIVED', plan: getScriptedPlan('prompt-injection') });
    expect(state.status).toBe('awaiting_approval');
    state = sessionReducer(state, { type: 'DENY' });
    expect(state.status).toBe('stopped');
  });

  it('stops from executing and ignores stale step completions', () => {
    let state = createInitialSession('drive');
    state = sessionReducer(state, { type: 'START_LISTENING' });
    state = sessionReducer(state, { type: 'PLAN_RECEIVED', plan: getScriptedPlan('type-note') });
    state = sessionReducer(state, { type: 'STOP' });
    expect(state.status).toBe('stopped');
    expect(state.plan).toBeNull();
    state = sessionReducer(state, { type: 'STEP_COMPLETE' });
    expect(state.status).toBe('stopped');
  });

  it('does not change mode while executing', () => {
    let state = createInitialSession('read-only');
    state = sessionReducer(state, { type: 'START_LISTENING' });
    state = sessionReducer(state, { type: 'PLAN_RECEIVED', plan: getScriptedPlan('type-note') });
    state = sessionReducer(state, { type: 'SET_MODE', mode: 'drive' });
    expect(state.mode).toBe('read-only');
  });

  it('moves through replanning and stops cleanly from replanning', () => {
    let state = createInitialSession('drive');
    state = sessionReducer(state, { type: 'START_LISTENING' });
    state = sessionReducer(state, { type: 'PLAN_RECEIVED', plan: getScriptedPlan('show-me') });
    expect(state.status).toBe('executing');
    const revised = getScriptedPlan('approval');
    state = sessionReducer(state, { type: 'START_REPLAN' });
    expect(state.status).toBe('replanning');
    expect(state.error).toBeNull();
    state = sessionReducer(state, { type: 'REPLAN_RECEIVED', plan: revised });
    expect(state.status).toBe('awaiting_approval');
    expect(state.plan?.title).toBe(revised.title);
    expect(state.stepIndex).toBe(0);
    expect(state.approved).toBe(false);

    state = sessionReducer(state, { type: 'APPROVE' });
    expect(state.status).toBe('executing');
    state = sessionReducer(state, { type: 'START_REPLAN' });
    expect(state.status).toBe('replanning');
    state = sessionReducer(state, { type: 'STOP' });
    expect(state.status).toBe('stopped');
    expect(state.plan).toBeNull();
  });

  it('executes a replanned plan without approval in read-only mode', () => {
    let state = createInitialSession('read-only');
    state = sessionReducer(state, { type: 'START_LISTENING' });
    state = sessionReducer(state, { type: 'PLAN_RECEIVED', plan: getScriptedPlan('show-me') });
    state = sessionReducer(state, { type: 'START_REPLAN' });
    state = sessionReducer(state, { type: 'REPLAN_RECEIVED', plan: getScriptedPlan('approval') });
    expect(state.status).toBe('executing');
    expect(state.approved).toBe(false);
  });
});
