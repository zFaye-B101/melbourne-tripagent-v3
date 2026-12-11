import type { TripPlan } from './contracts.ts';
import type { TripContext } from './meal-preferences.ts';
import type { PlanWriter } from './plan-revisions.ts';
import { emptyMemory, validBudget, validMemoryScope } from './preference-review.ts';
import type { MemoryState, MemoryStore } from './preference-review.ts';

export type BrowserStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };
export type SavedTrip = { plan: TripPlan; context: TripContext };
type TripDirectory = { profileId: string; activeId: string | null; trips: SavedTrip[] };

const prefix = 'tripagent:v3:v1';
const profileKey = `${prefix}:browser-profile`;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(id);

export function temporaryBrowserStorage(): BrowserStorage {
  const records = new Map<string, string>();
  return { getItem: (key) => records.get(key) ?? null, setItem: (key, value) => { records.set(key, value); } };
}

function checkedMemory(value: MemoryState, profileId: string) {
  return value?.profileId === profileId && Number.isSafeInteger(value.revision) && value.revision >= 0
    && typeof value.enabled === 'boolean' && Array.isArray(value.records)
    && value.records.every((item) => item?.profileId === profileId && validId(item.id) && validBudget(item.budget)
      && validMemoryScope(item.scope) && Number.isFinite(Date.parse(item.recordedAt)))
    && new Set(value.records.map((item) => item.id)).size === value.records.length;
}

function checkedDirectory(value: TripDirectory, profileId: string) {
  return value?.profileId === profileId && Array.isArray(value.trips) && value.trips.every((item) => {
    const plan = item?.plan;
    const context = item?.context;
    if (!plan || !context || !validId(plan.id) || !Number.isSafeInteger(plan.revision) || plan.revision < 0
      || !plan.outbound?.route || !plan.constraints || !plan.constraints.allowedModes?.length) return false;
    return (context.company === 'unknown' || validMemoryScope(context)) && typeof context.city === 'string'
      && (context.trip === 'local_weekend' || context.trip === 'short_stay');
  }) && new Set(value.trips.map((item) => item.plan.id)).size === value.trips.length
    && (value.activeId === null || value.trips.some(({ plan }) => plan.id === value.activeId));
}

export function openBrowserState(storage: BrowserStorage, makeId: () => string = () => crypto.randomUUID()) {
  const existing = storage.getItem(profileKey);
  const profileId = existing ?? makeId();
  if (!validId(profileId)) throw new Error('Browser profile cannot be read');
  if (!existing) storage.setItem(profileKey, profileId);
  const memoryKey = `${prefix}:${profileId}:memory`;
  const tripsKey = `${prefix}:${profileId}:trips`;

  function load<T>(key: string, initial: T, valid: (value: T, owner: string) => boolean): T {
    const serialized = storage.getItem(key);
    if (serialized === null) return initial;
    const value: T = JSON.parse(serialized);
    if (!valid(value, profileId)) throw new Error('Saved browser data cannot be read');
    return value;
  }

  const memory: MemoryStore = {
    read: () => load(memoryKey, emptyMemory(profileId), checkedMemory),
    write(expectedRevision, next) {
      try {
        if (storage.getItem(profileKey) !== profileId || memory.read().revision !== expectedRevision) return 'changed';
        if (!checkedMemory(next, profileId) || next.revision !== expectedRevision + 1) return 'storage_error';
        storage.setItem(memoryKey, JSON.stringify(next));
        return 'saved';
      } catch { return 'storage_error'; }
    },
  };
  const readTrips = () => load<TripDirectory>(tripsKey, { profileId, activeId: null, trips: [] }, checkedDirectory);
  function saveTrips(directory: TripDirectory) {
    if (storage.getItem(profileKey) !== profileId || !checkedDirectory(directory, profileId)) throw new Error('Trip state changed');
    storage.setItem(tripsKey, JSON.stringify(directory));
  }
  const writePlan: PlanWriter = (revision, next) => {
    try {
      const directory = readTrips();
      const saved = directory.trips.find(({ plan }) => plan.id === next.id);
      if (!saved || saved.plan.revision !== revision) return 'stale_revision';
      if (next.revision !== revision + 1) return 'storage_error';
      saveTrips({ ...directory, trips: directory.trips.map((trip) => trip.plan.id === next.id ? { ...trip, plan: next } : trip) });
      return 'saved';
    } catch { return 'storage_error'; }
  };

  return {
    profileId, memory, readTrips, writePlan,
    newTrip(seed: TripPlan, context: TripContext): SavedTrip {
      const directory = readTrips();
      const plan = { ...structuredClone(seed), id: makeId() };
      const entry = { plan, context: { ...context } };
      saveTrips({ ...directory, activeId: plan.id, trips: [...directory.trips, entry] });
      return entry;
    },
    selectTrip(id: string): SavedTrip | null {
      const directory = readTrips();
      const selected = directory.trips.find(({ plan }) => plan.id === id);
      if (!selected) return null;
      saveTrips({ ...directory, activeId: id });
      return selected;
    },
    updateContext(id: string, context: TripContext): boolean {
      try {
        const directory = readTrips();
        if (!directory.trips.some(({ plan }) => plan.id === id)) return false;
        saveTrips({ ...directory, trips: directory.trips.map((trip) => trip.plan.id === id ? { ...trip, context } : trip) });
        return true;
      } catch { return false; }
    },
  };
}
