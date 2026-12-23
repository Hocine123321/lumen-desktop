import { requiresApproval } from './policy';
import type { Plan, SessionEvent, SessionMode, SessionState } from './types';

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

export function planNeedsApproval(plan: Plan | null): boolean {
  return Boolean(plan?.steps.some((step) => requiresApproval(step)));
}

export function sessionReducer(state: SessionState, event: SessionEvent): SessionState {
  switch (event.type) {
    case 'SET_MODE': {
      if (['executing', 'replanning', 'awaiting_approval', 'verifying'].includes(state.status)) {
        return state;
      }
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
    case 'START_PLANNING': {
      if (state.status !== 'listening') return state;
      return { ...state, status: 'planning' };
    }
    case 'START_REPLAN': {
      if (!['executing', 'verifying'].includes(state.status)) return state;
      return { ...state, status: 'replanning', approved: false, error: null };
    }
    case 'REPLAN_RECEIVED': {
      if (state.status !== 'replanning') return state;
      const needsApproval = state.mode === 'drive' && planNeedsApproval(event.plan);
      return {
        ...state,
        status: needsApproval ? 'awaiting_approval' : 'executing',
        plan: event.plan,
        stepIndex: 0,
        approved: false,
        error: null
      };
    }
    case 'PLAN_RECEIVED': {
      if (!['listening', 'planning'].includes(state.status)) return state;
      const needsApproval = state.mode === 'drive' && planNeedsApproval(event.plan);
      return {
        ...state,
        status: needsApproval ? 'awaiting_approval' : 'executing',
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
  return ['listening', 'planning', 'replanning', 'awaiting_approval', 'executing', 'verifying'].includes(
    status
  );
}
