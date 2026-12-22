import type { SessionEvent, SessionMode, SessionState } from './types';

export function createInitialSession(mode: SessionMode = 'read-only'): SessionState {
  return {
    status: 'idle',
    mode,
    plan: null,
    stepIndex: 0,
    approved: false,
    error: null
  };
}

export function planNeedsApproval(plan: SessionState['plan']): boolean {
  return Boolean(plan?.steps.some((step) => step.requiresApproval));
}

export function sessionReducer(state: SessionState, event: SessionEvent): SessionState {
  switch (event.type) {
    case 'SET_MODE': {
      if (['executing', 'awaiting_approval', 'verifying'].includes(state.status)) return state;
      return { ...state, mode: event.mode };
    }
    case 'START_LISTENING': {
      if (!['idle', 'done', 'stopped', 'error'].includes(state.status)) return state;
      return {
        ...state,
        status: 'listening',
        plan: null,
        stepIndex: 0,
        approved: false,
        error: null
      };
    }
    case 'PLAN_RECEIVED': {
      if (!['listening', 'planning'].includes(state.status)) return state;
      return {
        ...state,
        status: planNeedsApproval(event.plan) ? 'awaiting_approval' : 'executing',
        plan: event.plan,
        stepIndex: 0,
        approved: false,
        error: null
      };
    }
    case 'APPROVE': {
      if (state.status !== 'awaiting_approval') return state;
      return { ...state, status: 'executing', approved: true };
    }
    case 'DENY': {
      if (state.status !== 'awaiting_approval') return state;
      return { ...state, status: 'stopped', approved: false };
    }
    case 'STEP_COMPLETE': {
      if (state.status !== 'executing' || !state.plan) return state;
      const nextIndex = state.stepIndex + 1;
      if (nextIndex >= state.plan.steps.length) {
        return { ...state, status: 'verifying' };
      }
      return { ...state, stepIndex: nextIndex };
    }
    case 'VERIFY_COMPLETE': {
      if (state.status !== 'verifying') return state;
      return { ...state, status: 'done' };
    }
    case 'STOP': {
      return { ...state, status: 'stopped', plan: null, approved: false };
    }
    case 'RESET': {
      return createInitialSession(state.mode);
    }
    case 'ERROR': {
      return { ...state, status: 'error', error: event.message };
    }
    default: {
      return state;
    }
  }
}

export function isBusy(status: SessionState['status']): boolean {
  return ['listening', 'planning', 'awaiting_approval', 'executing', 'verifying'].includes(status);
}
