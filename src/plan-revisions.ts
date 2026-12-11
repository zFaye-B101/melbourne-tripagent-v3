import type { TripPlan } from './contracts.ts';

type Feature = 'outbound' | 'activity' | 'activity_addition' | 'meal';
type SelectionTicket = { baseRevision: number; token: number };
type ProposalRef = { id: string; baseRevision: number; feature: Feature };
type RejectedReview = {
  status: 'already_saved' | 'not_pending' | 'stale_revision' | 'storage_error'; revision: number;
};
export type PlanWriter = (expectedRevision: number, next: TripPlan) => 'saved' | 'stale_revision' | 'storage_error';

/** One saved itinerary and one active preview across its capabilities. */
export function createPlanRevisions(initial: TripPlan, persist?: PlanWriter) {
  let current = structuredClone(initial);
  let pending: ProposalRef | null = null;
  let nextId = 1;
  let latestSelection = 0;
  const applied = new Map<string, { revision: number; feature: Feature }>();

  function selectionStatus(ticket: SelectionTicket): 'current' | 'stale_revision' | 'superseded' {
    if (ticket.baseRevision !== current.revision) return 'stale_revision';
    return ticket.token === latestSelection ? 'current' : 'superseded';
  }

  function status(feature: Feature, id: string): { status: 'pending' } | RejectedReview {
    if (pending?.id === id && pending.feature === feature) {
      return pending.baseRevision === current.revision ? { status: 'pending' } : { status: 'stale_revision', revision: current.revision };
    }
    const commit = applied.get(id);
    return commit?.feature === feature ? { status: 'already_saved', revision: commit.revision }
      : { status: 'not_pending', revision: current.revision };
  }

  return {
    read: () => structuredClone(current),
    revision: () => current.revision,
    begin(baseRevision: number): SelectionTicket | null {
      return baseRevision === current.revision ? { baseRevision, token: ++latestSelection } : null;
    },
    selectionStatus,
    stage(feature: Feature, ticket: SelectionTicket): ProposalRef {
      if (selectionStatus(ticket) !== 'current') throw new Error('Cannot stage a superseded selection');
      pending = { id: `${current.id}:${nextId++}`, baseRevision: ticket.baseRevision, feature };
      return { ...pending };
    },
    status,
    discardPreview() {
      pending = null;
      latestSelection++;
    },
    cancel(feature: Feature, id: string): boolean {
      if (pending?.id !== id || pending.feature !== feature) return false;
      pending = null;
      return true;
    },
    commit(feature: Feature, id: string, apply: (plan: TripPlan) => TripPlan): { status: 'saved'; plan: TripPlan } | RejectedReview {
      const review = status(feature, id);
      if (review.status !== 'pending') return review;
      const appliedPlan = apply(structuredClone(current));
      const next = { ...structuredClone(appliedPlan), id: current.id, revision: current.revision + 1 };
      let writeStatus: ReturnType<PlanWriter>;
      try { writeStatus = persist?.(current.revision, structuredClone(next)) ?? 'saved'; }
      catch { writeStatus = 'storage_error'; }
      if (writeStatus !== 'saved') {
        if (writeStatus === 'stale_revision') pending = null;
        return { status: writeStatus, revision: current.revision };
      }
      current = next;
      applied.set(id, { revision: current.revision, feature });
      pending = null;
      return { status: 'saved', plan: structuredClone(current) };
    },
  };
}

export type PlanRevisions = ReturnType<typeof createPlanRevisions>;
