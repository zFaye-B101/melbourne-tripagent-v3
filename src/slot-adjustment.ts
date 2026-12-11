import type { Fare, FareChange, ItineraryDay, ItineraryItem, RouteProvider, TripPlan } from './contracts.ts';
import { compareFares, verifiedFare } from './fares.ts';
import { itemMovement, movementKey } from './itinerary-connections.ts';
import type { ItemMovement, TransferIssue } from './itinerary-connections.ts';
import type { PlanRevisions } from './plan-revisions.ts';

export type SlotKind = 'activity' | 'meal';
export type DayPart = 'morning' | 'afternoon' | 'evening' | 'all';
export type SlotScope = { day: number; part: DayPart; itemId?: string; venue?: 'same' | 'other' };

export type SlotListing = {
  id: string; title: string; venueId: string; venueName: string;
  day: string; opensAtMinute: number; closesAtMinute: number;
  sourceUrl: string; verifiedAt: string; fare?: Fare;
};

export type ListingQuery = { date: string; currentVenueId: string; timeZone: string };
export type ListingProvider<L> = {
  lookup(input: ListingQuery): Promise<{ status: 'available'; listings: readonly L[] } | { status: 'unverified' }>;
};

export type SlotRejection = 'missing_fields' | 'stale_evidence' | 'wrong_date' | 'outside_open_hours'
  | 'requires_timed_entry' | 'not_free' | 'over_budget' | 'budget_unverified' | 'already_scheduled' | 'venue_filter' | TransferIssue;
export type SlotOption<L extends SlotListing> = L & { movement: ItemMovement };
type Target = { status: 'target'; date: string; item: ItineraryItem; previous?: ItineraryItem; next?: ItineraryItem };
export type SlotResult<L extends SlotListing> =
  | { status: 'choose_target'; date: string; items: ItineraryItem[] }
  | { status: 'no_target' | 'locked' | 'invalid_schedule' }
  | { status: 'unverified' | 'options'; target: Target; options: SlotOption<L>[]; rejected: { id: string; title: string; reason: SlotRejection }[] };

export type SlotProposal<L extends SlotListing> = {
  id: string; baseRevision: number; date: string; before: ItineraryItem; after: ItineraryItem;
  listing: SlotOption<L>; fareChange: FareChange;
};

type PreviewResult<L extends SlotListing> =
  | { status: 'proposed'; proposal: SlotProposal<L> }
  | { status: 'stale_revision' | 'superseded'; revision: number }
  | { status: 'selection_unavailable'; result: SlotResult<L> };

type ReviewResult<L extends SlotListing> =
  | { status: 'saved'; plan: TripPlan }
  | { status: 'stale_revision' | 'already_saved' | 'not_pending' | 'storage_error'; revision: number }
  | { status: 'recheck_required'; reason: 'source_unverified' | 'offer_changed'; result: SlotResult<L> };

type SlotPolicy<L extends SlotListing, S extends SlotScope> = {
  kind: SlotKind;
  currentListingId(item: ItineraryItem): string | undefined;
  matchesItem?(item: ItineraryItem, startMinute: number, scope: S): boolean;
  reject(listing: L, target: Target, scope: S): SlotRejection | null;
  describeOffer(listing: L): readonly unknown[];
  itemDetails(listing: L): Partial<Pick<ItineraryItem, 'activityId' | 'ticketNote' | 'meal'>>;
};

const MAX_AGE = 7 * 24 * 60 * 60 * 1000;

export function evidenceIsCurrent(observed: number, now: number) {
  return Number.isFinite(observed) && Number.isFinite(now) && observed <= now && now - observed <= MAX_AGE;
}

export function localTime(instant: string, timeZone: string): { date: string; minute: number } | null {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(instant) || !Number.isFinite(Date.parse(instant))) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(instant));
  const field = (type: string) => parts.find((part) => part.type === type)?.value;
  return { date: `${field('year')}-${field('month')}-${field('day')}`, minute: Number(field('hour')) * 60 + Number(field('minute')) };
}

export function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

export function sourceLink(value: string): boolean {
  try { return new URL(value).protocol === 'https:'; }
  catch { return false; }
}

function resolveTarget<L extends SlotListing, S extends SlotScope>(plan: TripPlan, scope: S, policy: SlotPolicy<L, S>): Target | Exclude<SlotResult<L>, { target: Target }> {
  const day = Number.isSafeInteger(scope.day) && scope.day > 0 ? plan.itinerary?.[scope.day - 1] : undefined;
  if (!day) return { status: 'no_target' };
  const zone = plan.constraints.timeZone;
  const items = [...day.items].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  if (new Set(items.map((item) => item.id)).size !== items.length || plan.itinerary?.filter((entry) => entry.date === day.date).length !== 1
    || items.some((item, index) => !item.id || !item.venueId || localTime(item.startsAt, zone)?.date !== day.date
      || localTime(item.endsAt, zone)?.date !== day.date || Date.parse(item.endsAt) <= Date.parse(item.startsAt)
      || (index > 0 && Date.parse(items[index - 1].endsAt) > Date.parse(item.startsAt)))) return { status: 'invalid_schedule' };

  const matching = items.filter((item) => {
    if (item.kind !== policy.kind || (scope.itemId && item.id !== scope.itemId)) return false;
    const minute = localTime(item.startsAt, zone)!.minute;
    const part = minute < 12 * 60 ? 'morning' : minute < 18 * 60 ? 'afternoon' : 'evening';
    return (scope.part === 'all' || scope.part === part) && (policy.matchesItem?.(item, minute, scope) ?? true);
  });
  if (!matching.length) return { status: 'no_target' };
  if (matching.length > 1) return { status: 'choose_target', date: day.date, items: matching };
  const item = matching[0];
  const index = items.indexOf(item);
  return item.locked ? { status: 'locked' } : { status: 'target', date: day.date, item, previous: items[index - 1], next: items[index + 1] };
}

export function listingEvidenceIssue(listing: SlotListing, date: string, now: number): SlotRejection | null {
  const observed = Date.parse(listing.verifiedAt);
  if (!listing.id?.trim() || !listing.title?.trim() || !listing.venueId?.trim() || !listing.venueName?.trim()
    || !sourceLink(listing.sourceUrl) || !verifiedFare(listing.fare) || !Number.isFinite(observed) || !validDate(listing.day)
    || !Number.isInteger(listing.opensAtMinute) || !Number.isInteger(listing.closesAtMinute)
    || listing.opensAtMinute < 0 || listing.closesAtMinute > 1440 || listing.opensAtMinute >= listing.closesAtMinute) return 'missing_fields';
  if (!evidenceIsCurrent(observed, now)) return 'stale_evidence';
  if (date !== listing.day) return 'wrong_date';
  return null;
}

function rejectListing<L extends SlotListing, S extends SlotScope>(listing: L, target: Target, plan: TripPlan, scope: S, now: number, policy: SlotPolicy<L, S>): SlotRejection | null {
  const { date, item } = target;
  const zone = plan.constraints.timeZone;
  const evidence = listingEvidenceIssue(listing, date, now);
  if (evidence) return evidence;
  if (listing.id === policy.currentListingId(item)) return 'already_scheduled';
  if (scope.venue && (listing.venueId === item.venueId) !== (scope.venue === 'same')) return 'venue_filter';
  const start = localTime(item.startsAt, zone);
  const end = localTime(item.endsAt, zone);
  if (!start || !end || start.minute < listing.opensAtMinute || end.minute > listing.closesAtMinute) return 'outside_open_hours';
  return policy.reject(listing, target, scope);
}

function reviseDay<L extends SlotListing>(day: ItineraryDay, { before, after, listing }: SlotProposal<L>): ItineraryDay {
  const id = before.id;
  const items = day.items.map((item) => item.id === id ? after : item);
  const movement = listing.movement;
  if (movement.kind === 'rerouted') return { ...day, items, connections: [
    ...(day.connections ?? []).filter((link) => link.from.id !== id && link.to.id !== id), ...movement.connections,
  ] };
  if (!day.connections) return { ...day, items };
  return { ...day, items, connections: day.connections.map((link) => ({
    ...link, from: link.from.id === id ? { ...link.from, label: after.label } : link.from,
    to: link.to.id === id ? { ...link.to, label: after.label } : link.to,
  })) };
}

export function connectSlotAdjustment<L extends SlotListing, S extends SlotScope>(
  revisions: PlanRevisions, provider: ListingProvider<L>, policy: SlotPolicy<L, S>, now: () => number, routes?: RouteProvider,
) {
  let staged: { proposal: SlotProposal<L>; scope: S } | null = null;
  const feature = policy.kind;

  async function evaluate(plan: TripPlan, scope: S, listingId?: string): Promise<SlotResult<L>> {
    const target = resolveTarget(plan, scope, policy);
    if (target.status !== 'target') return target;
    let reply: Awaited<ReturnType<ListingProvider<L>['lookup']>>;
    try { reply = await provider.lookup({ date: target.date, currentVenueId: target.item.venueId, timeZone: plan.constraints.timeZone }); }
    catch { reply = { status: 'unverified' }; }
    if (reply.status === 'unverified') return { status: 'unverified', target, options: [], rejected: [] };
    const options: SlotOption<L>[] = [];
    const rejected: { id: string; title: string; reason: SlotRejection }[] = [];
    const observed = now();
    const counts = new Map<string, number>();
    for (const entry of reply.listings) counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
    for (const entry of reply.listings) {
      if (listingId !== undefined && entry.id !== listingId) continue;
      const reason = counts.get(entry.id) === 1 ? rejectListing(entry, target, plan, scope, observed, policy) : 'missing_fields';
      if (reason) { rejected.push({ id: entry.id, title: entry.title, reason }); continue; }
      const travel = await itemMovement({
        original: target.item, replacement: { venueId: entry.venueId, label: entry.title },
        previous: target.previous, next: target.next, date: target.date,
      }, plan.constraints, routes);
      if ('reason' in travel) rejected.push({ id: entry.id, title: entry.title, reason: travel.reason });
      else options.push({ ...entry, movement: travel.movement });
    }
    return structuredClone({ status: 'options', target, options, rejected });
  }

  function offerKey(listing: SlotOption<L>): string {
    const fare = listing.fare!;
    return JSON.stringify([
      listing.id, listing.title, listing.venueId, listing.venueName, listing.sourceUrl, listing.day,
      listing.opensAtMinute, listing.closesAtMinute, fare.minorUnits, fare.currency, fare.basis,
      policy.describeOffer(listing), movementKey(listing.movement),
    ]);
  }

  return {
    readPlan: revisions.read,
    agent: {
      async lookup(scope: S) {
        const plan = revisions.read();
        return { revision: plan.revision, result: await evaluate(plan, scope) };
      },
      async preview(baseRevision: number, scope: S, listingId: string): Promise<PreviewResult<L>> {
        const ticket = revisions.begin(baseRevision);
        if (!ticket) return { status: 'stale_revision', revision: revisions.revision() };
        const selectedScope = structuredClone(scope);
        const result = await evaluate(revisions.read(), selectedScope, listingId);
        const status = revisions.selectionStatus(ticket);
        if (status !== 'current') return { status, revision: revisions.revision() };
        const listing = result.status === 'options' ? result.options[0] : undefined;
        if (result.status !== 'options' || !listing) return { status: 'selection_unavailable', result };
        const ref = revisions.stage(feature, ticket);
        const before = result.target.item;
        const after = {
          ...before, ...policy.itemDetails(listing), label: listing.title, venueId: listing.venueId,
          fare: listing.fare, sourceUrl: listing.sourceUrl,
        };
        const proposal = structuredClone({ id: ref.id, baseRevision, date: result.target.date, before, after, listing,
          fareChange: compareFares(before.fare, after.fare) });
        staged = { proposal, scope: { ...selectedScope, itemId: before.id } };
        return { status: 'proposed', proposal: structuredClone(proposal) };
      },
    },
    review: {
      pending: () => staged && revisions.status(feature, staged.proposal.id).status === 'pending' ? structuredClone(staged.proposal) : null,
      cancel: (id: string) => revisions.cancel(feature, id),
      async confirm(id: string): Promise<ReviewResult<L>> {
        const status = revisions.status(feature, id);
        if (status.status !== 'pending') return status;
        if (!staged || staged.proposal.id !== id) return { status: 'not_pending', revision: revisions.revision() };
        const { proposal, scope } = staged;
        const result = await evaluate(revisions.read(), scope, proposal.listing.id);
        const current = revisions.status(feature, id);
        if (current.status !== 'pending') return current;
        if (result.status === 'unverified' || (result.status === 'options' && result.rejected.some(({ reason }) => (
          reason === 'inbound_unverified' || reason === 'onward_unverified' || reason === 'connection_unverified')))) {
          return { status: 'recheck_required', reason: 'source_unverified', result };
        }
        const latest = result.status === 'options' ? result.options[0] : undefined;
        if (!latest || offerKey(latest) !== offerKey(proposal.listing)) {
          revisions.cancel(feature, id);
          return { status: 'recheck_required', reason: 'offer_changed', result };
        }
        return revisions.commit(feature, id, (saved) => ({
          ...saved, itinerary: saved.itinerary?.map((day) => day.date === proposal.date ? reviseDay(day, proposal) : day),
          retainedItems: saved.retainedItems.map((item) => item.id === proposal.before.id && item.label === proposal.before.label
            ? { ...item, label: proposal.after.label } : item),
        }));
      },
    },
  };
}

export type SlotAdjustment<L extends SlotListing, S extends SlotScope> = ReturnType<typeof connectSlotAdjustment<L, S>>;
