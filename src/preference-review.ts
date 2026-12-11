import type { MealBudget } from './meal-adjustment.ts';
import type { MealBudgetMemory, TripContext } from './meal-preferences.ts';

export type MemoryScope = Pick<TripContext, 'city' | 'trip'> & { company: 'solo' | 'with_guests' };
export type MemoryState = { profileId: string; revision: number; enabled: boolean; records: MealBudgetMemory[] };
export const emptyMemory = (profileId: string): MemoryState => ({ profileId, revision: 0, enabled: true, records: [] });

type WriteResult = 'saved' | 'changed' | 'storage_error';
export interface MemoryStore {
  read(): MemoryState;
  write(expectedRevision: number, next: MemoryState): WriteResult;
}

export function validBudget(value: unknown): value is MealBudget {
  if (!value || typeof value !== 'object') return false;
  const budget = value as MealBudget;
  return budget.currency === 'AUD' && Number.isSafeInteger(budget.minorUnits) && budget.minorUnits >= 0
    && typeof budget.inclusive === 'boolean';
}

export function validMemoryScope(value: unknown): value is MemoryScope {
  if (!value || typeof value !== 'object') return false;
  const scope = value as MemoryScope;
  return typeof scope.city === 'string' && /^[a-z][a-z-]{1,39}$/.test(scope.city)
    && (scope.trip === 'local_weekend' || scope.trip === 'short_stay') && (scope.company === 'solo' || scope.company === 'with_guests');
}

type ProposedBudget = Pick<MealBudgetMemory, 'scope' | 'budget'>;
export type MemoryProposal = { id: string; baseRevision: number }
  & ({ action: 'save_budget'; before?: MealBudgetMemory; after: ProposedBudget }
    | { action: 'delete_budget'; before: MealBudgetMemory });
type StageResult = { status: 'preview'; proposal: MemoryProposal }
  | { status: 'disabled' | 'invalid' | 'no_change' | 'changed' | 'storage_error' };
type DecisionResult = { status: 'saved' } | { status: 'not_pending' | 'changed' | 'storage_error' };

function sameScope(left: Partial<TripContext>, right: MemoryScope) {
  return left.city === right.city && left.trip === right.trip && left.company === right.company;
}

export function createPreferenceReview(store: MemoryStore, makeId: () => string = () => crypto.randomUUID(), now: () => string = () => new Date().toISOString()) {
  let awaiting: { profileId: string; proposal: MemoryProposal } | null = null;

  function read() { return structuredClone(store.read()); }

  function write(revision: number, next: MemoryState): DecisionResult {
    const status = store.write(revision, { ...next, revision: revision + 1 });
    return { status };
  }

  return {
    read,
    pending: () => awaiting ? structuredClone(awaiting.proposal) : null,
    discard: () => { awaiting = null; },
    stageBudget(scope: MemoryScope, budget: MealBudget, expectedRevision?: number): StageResult {
      awaiting = null;
      if (!validMemoryScope(scope) || !validBudget(budget)) return { status: 'invalid' };
      try {
        const state = read();
        if (!state.enabled) return { status: 'disabled' };
        if (expectedRevision !== undefined && expectedRevision !== state.revision) return { status: 'changed' };
        const before = state.records.find((entry) => sameScope(entry.scope, scope));
        if (before?.budget.minorUnits === budget.minorUnits && before.budget.inclusive === budget.inclusive) return { status: 'no_change' };
        const proposal: MemoryProposal = { id: makeId(), baseRevision: state.revision, action: 'save_budget', before,
          after: { scope: structuredClone(scope), budget: structuredClone(budget) } };
        awaiting = { profileId: state.profileId, proposal };
        return { status: 'preview', proposal: structuredClone(proposal) };
      } catch { return { status: 'storage_error' }; }
    },
    stageDelete(recordId: string, expectedRevision: number): StageResult {
      awaiting = null;
      try {
        const state = read();
        if (state.revision !== expectedRevision) return { status: 'changed' };
        const before = state.records.find(({ id }) => id === recordId);
        if (!before) return { status: 'changed' };
        const proposal: MemoryProposal = { id: makeId(), baseRevision: state.revision, action: 'delete_budget', before };
        awaiting = { profileId: state.profileId, proposal };
        return { status: 'preview', proposal: structuredClone(proposal) };
      } catch { return { status: 'storage_error' }; }
    },
    setEnabled(enabled: boolean): DecisionResult {
      awaiting = null;
      try {
        const state = read();
        return state.enabled === enabled ? { status: 'saved' } : write(state.revision, { ...state, enabled });
      } catch { return { status: 'storage_error' }; }
    },
    confirm(id: string): DecisionResult {
      if (!awaiting || awaiting.proposal.id !== id) return { status: 'not_pending' };
      const { profileId, proposal } = awaiting;
      try {
        const state = read();
        if (state.profileId !== profileId || state.revision !== proposal.baseRevision) {
          awaiting = null;
          return { status: 'changed' };
        }
        if (proposal.action === 'save_budget' && !state.enabled) {
          awaiting = null;
          return { status: 'changed' };
        }
        const records = state.records.filter((entry) => entry.id !== proposal.before?.id);
        if (proposal.action === 'save_budget') records.push({
          ...proposal.after, profileId, id: proposal.before?.id ?? proposal.id, recordedAt: now(),
        });
        const result = write(state.revision, { ...state, records });
        if (result.status !== 'storage_error') awaiting = null;
        return result;
      } catch { return { status: 'storage_error' }; }
    },
  };
}
