import type { MealMemorySession } from '../meal-preferences.ts';

/** Fictional history for measuring whether the same meal search needs one fewer user instruction. */
export function fictionMealMemory(): MealMemorySession {
  const profileId = 'fictional-melbourne-student';
  const context = { city: 'melbourne', trip: 'local_weekend', company: 'solo' } as const;
  return { profileId, enabled: true, context, records: [{
    id: 'fictitious-solo-weekend-meal-cap', profileId, scope: context,
    budget: { currency: 'AUD', minorUnits: 3000, inclusive: true }, recordedAt: '2026-11-28T01:00:00Z',
  }] };
}
