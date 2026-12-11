import type { MealBudget } from './meal-adjustment.ts';

export type TripContext = {
  city: string;
  trip: 'local_weekend' | 'short_stay';
  company: 'solo' | 'with_guests' | 'unknown';
};

export type MealBudgetMemory = {
  id: string;
  profileId: string;
  scope: Partial<TripContext>;
  budget: MealBudget;
  recordedAt: string;
};

export type MealMemorySession = {
  profileId: string;
  revision?: number;
  enabled: boolean;
  context: TripContext;
  records: readonly MealBudgetMemory[];
};

type ResolvedBudget = { source: 'current'; budget: MealBudget | null }
  | { source: 'saved'; budget: MealBudget; memoryId: string }
  | { source: 'none'; reason: 'disabled' | 'not_applicable' | 'conflict' };

const DIMENSIONS = ['city', 'trip', 'company'] as const;

/** Resolve a setting for the current trip. The caller owns any memory write or deletion. */
export function resolveMealBudget(current: MealBudget | null | undefined, session?: MealMemorySession): ResolvedBudget {
  if (current !== undefined) return { source: 'current', budget: structuredClone(current) };
  if (!session?.enabled) return { source: 'none', reason: 'disabled' };
  // Keep only the newest value of each identical scope. Different scopes can still conflict.
  const newest = new Map<string, MealBudgetMemory>();
  for (const record of session.records) {
    const stamp = Date.parse(record.recordedAt);
    if (record.profileId !== session.profileId || !Number.isFinite(stamp) || record.budget.currency !== 'AUD'
      || !Number.isSafeInteger(record.budget.minorUnits) || record.budget.minorUnits < 0
      || DIMENSIONS.some((key) => record.scope[key] !== undefined && record.scope[key] !== session.context[key])) continue;
    const key = JSON.stringify(DIMENSIONS.map((key) => record.scope[key]));
    const prior = newest.get(key);
    if (!prior || Date.parse(prior.recordedAt) < stamp) newest.set(key, record);
  }
  const matches = [...newest.values()];
  if (!matches.length) return { source: 'none', reason: 'not_applicable' };
  const specificity = (record: MealBudgetMemory) => DIMENSIONS.filter((key) => record.scope[key] !== undefined).length;
  const max = Math.max(...matches.map(specificity));
  const top = matches.filter((record) => specificity(record) === max);
  if (new Set(top.map(({ budget }) => JSON.stringify([budget.currency, budget.minorUnits, budget.inclusive]))).size > 1) {
    return { source: 'none', reason: 'conflict' };
  }
  return { source: 'saved', budget: structuredClone(top[0].budget), memoryId: top[0].id };
}
