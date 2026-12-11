import { activityVisitMinutes, acmiTimeZone, fetchDiscoveredActivities } from './activity-discovery.ts';
import type { DiscoverActivities } from './activity-discovery.ts';
import type { ActivityListing } from './activity-adjustment.ts';
import { onServiceDate } from './clock-text.ts';
import type { ItineraryConnection, ItineraryDay, ItineraryItem, RouteProvider, TripConstraints, TripPlan } from './contracts.ts';
import { acmiEntranceWalk, fedSquareId } from './fixtures/acmi-activities.ts';
import { connectLeg, connectionKey } from './itinerary-connections.ts';
import { evaluateWindow } from './outbound-adjustment.ts';
import type { PlanRevisions } from './plan-revisions.ts';
import { listingEvidenceIssue, localTime } from './slot-adjustment.ts';

type Placement = {
  date: string; item: ItineraryItem; listing: ActivityListing; previous: ItineraryItem; next?: ItineraryItem;
  replacedConnection?: ItineraryConnection; connections: ItineraryConnection[];
};
export type ActivityAdditionProposal = Placement & { id: string };
type RejectedPlacement = { status: 'date_outside_trip' | 'invalid_day' | 'already_added' | 'source_unavailable'
  | 'activity_unavailable' | 'connections_unverified' | 'no_slot' };
type Evaluation = { status: 'ready'; placement: Placement } | RejectedPlacement;

const feature = 'activity_addition';
const visitMs = activityVisitMinutes * 60_000;
const roundStart = (time: number) => Math.ceil(time / 300_000) * 300_000;
const iso = (time: number) => new Date(time).toISOString();

async function publishedListing(discover: DiscoverActivities, date: string, id: string, now: () => number) {
  const result = await discover(date);
  if (result.status === 'unavailable') return { status: 'source_unavailable' } as const;
  const listing = result.status === 'available' ? result.listings.find((item) => item.id === id) : undefined;
  const observed = now();
  if (!listing || listing.entry !== 'open' || date < listing.runsFrom || date > listing.runsThrough
    || listingEvidenceIssue(listing, date, observed)) return { status: 'activity_unavailable' } as const;
  return { status: 'available' as const, listing, observed };
}

function itineraryActivity(listing: ActivityListing, date: string, start: number, end: number): ItineraryItem {
  return {
    id: `${date}-discovered-${listing.id}`, kind: 'activity', activityId: listing.id,
    label: listing.title, venueId: listing.venueId, fare: listing.fare, ticketNote: listing.ticketNote, sourceUrl: listing.sourceUrl,
    startsAt: iso(start), endsAt: iso(end),
  };
}

export async function previewAcmiDay(date: string, activityId: string, discover: DiscoverActivities = fetchDiscoveredActivities,
  routes: RouteProvider = acmiEntranceWalk(), now: () => number = Date.now): Promise<RejectedPlacement | { status: 'ready'; plan: TripPlan }> {
  const selection = await publishedListing(discover, date, activityId, now);
  if (selection.status !== 'available') return selection;
  const { listing, observed } = selection;
  const opens = Date.parse(onServiceDate(date, acmiTimeZone, listing.opensAtMinute) ?? '');
  const closes = Date.parse(onServiceDate(date, acmiTimeZone, listing.closesAtMinute) ?? '');
  if (!Number.isFinite(opens) || !Number.isFinite(closes)) return { status: 'activity_unavailable' };
  const readyAt = Math.max(opens, roundStart(observed));
  if (readyAt + visitMs > closes) return { status: 'no_slot' };
  const constraints: TripConstraints = {
    originId: fedSquareId, destinationId: listing.venueId, serviceDate: date, timeZone: acmiTimeZone, allowedModes: ['walk'],
  };
  const latestArrival = iso(closes - visitMs);
  const checked = await evaluateWindow({ ...constraints, arriveBy: { time: latestArrival, protects: listing.id } }, iso(readyAt), routes);
  const outbound = checked.candidates[0];
  if (!outbound) return { status: checked.status === 'unverified' ? 'connections_unverified' : 'no_slot' };
  const starts = roundStart(Date.parse(outbound.route.arrival));
  if (starts + visitMs > closes) return { status: 'no_slot' };
  const item = itineraryActivity(listing, date, starts, starts + visitMs);
  return { status: 'ready', plan: {
    id: 'acmi-visit', revision: 1, outbound,
    constraints: { ...constraints, arriveBy: { time: item.startsAt, protects: item.id } },
    itinerary: [{ date, endsBy: iso(closes), items: [item] }], retainedItems: [{ id: item.id, label: item.label, startsAt: item.startsAt }],
  } };
}

function chronologicalItems(day: ItineraryDay, zone: string) {
  const items = [...day.items].sort((left, right) => Date.parse(left.startsAt) - Date.parse(right.startsAt));
  if (!items.length || new Set(items.map(({ id }) => id)).size !== items.length) return null;
  if (items.some((item, index) => !item.id || !item.venueId || localTime(item.startsAt, zone)?.date !== day.date
    || localTime(item.endsAt, zone)?.date !== day.date || Date.parse(item.endsAt) <= Date.parse(item.startsAt)
    || (index > 0 && Date.parse(items[index - 1].endsAt) > Date.parse(item.startsAt)))) return null;
  if (day.endsBy && (localTime(day.endsBy, zone)?.date !== day.date || Date.parse(day.endsBy) < Date.parse(items.at(-1)!.endsAt))) return null;
  return items;
}

async function findPlacement(plan: TripPlan, day: ItineraryDay, listing: ActivityListing, routes: RouteProvider, now: number): Promise<Evaluation> {
  const zone = plan.constraints.timeZone;
  const items = chronologicalItems(day, zone);
  if (!items) return { status: 'invalid_day' };
  if (items.some((item) => item.activityId === listing.id || item.sourceUrl === listing.sourceUrl)) return { status: 'already_added' };

  const opens = Date.parse(onServiceDate(day.date, zone, listing.opensAtMinute) ?? '');
  const closes = Date.parse(onServiceDate(day.date, zone, listing.closesAtMinute) ?? '');
  if (!Number.isFinite(opens) || !Number.isFinite(closes)) return { status: 'activity_unavailable' };
  const dayEnd = day.endsBy ? Date.parse(day.endsBy) : closes;
  let unverified = false;
  // Insert only after a saved item, so the original first stop and its outbound route stay paired.
  for (const [index, previous] of items.entries()) {
    const next = items[index + 1];
    const endBy = Math.min(closes, dayEnd, next ? Date.parse(next.startsAt) : closes);
    const readyAt = Math.max(Date.parse(previous.endsAt), roundStart(now));
    if (roundStart(Math.max(opens, readyAt)) + visitMs > endBy) continue;

    const provisional = itineraryActivity(listing, day.date, endBy - visitMs, endBy);
    const incoming = await connectLeg({ ...previous, endsAt: iso(readyAt) }, provisional, day.date, plan.constraints, routes);
    if (incoming.status !== 'verified') {
      unverified ||= incoming.status === 'unverified';
      continue;
    }
    const arrival = incoming.connection.kind === 'route' ? Date.parse(incoming.connection.candidate.route.arrival) : readyAt;
    const starts = roundStart(Math.max(opens, arrival));
    if (starts + visitMs > endBy) continue;
    const item = { ...provisional, startsAt: iso(starts), endsAt: iso(starts + visitMs) };
    const connections = [{ ...incoming.connection, arriveBy: item.startsAt }];
    if (next) {
      const onward = await connectLeg(item, next, day.date, plan.constraints, routes);
      if (onward.status !== 'verified') {
        unverified ||= onward.status === 'unverified';
        continue;
      }
      connections.push(onward.connection);
    }
    const replacedConnection = day.connections?.find(({ from, to }) => from.id === previous.id && to.id === next?.id);
    return { status: 'ready', placement: { date: day.date, item, listing, previous, next, replacedConnection, connections } };
  }
  return { status: unverified ? 'connections_unverified' : 'no_slot' };
}

function offerKey({ item, listing, connections }: Placement) {
  const { verifiedAt: _verifiedAt, ...offer } = listing;
  return JSON.stringify([item, offer, connections.map(connectionKey)]);
}

export function connectActivityAddition(revisions: PlanRevisions, discover: DiscoverActivities, routes: RouteProvider, now: () => number = Date.now) {
  let staged: ActivityAdditionProposal | null = null;

  async function evaluate(plan: TripPlan, date: string, listingId: string): Promise<Evaluation> {
    const days = plan.itinerary?.filter((day) => day.date === date) ?? [];
    if (!days.length) return { status: 'date_outside_trip' };
    if (days.length !== 1 || plan.constraints.timeZone !== acmiTimeZone) return { status: 'invalid_day' };
    const selection = await publishedListing(discover, date, listingId, now);
    if (selection.status !== 'available') return selection;
    return findPlacement(plan, days[0], selection.listing, routes, selection.observed);
  }

  return {
    async preview(date: string, listingId: string): Promise<RejectedPlacement | { status: 'stale_revision' | 'superseded' }
      | { status: 'proposed'; proposal: ActivityAdditionProposal }> {
      const plan = revisions.read();
      const ticket = revisions.begin(plan.revision);
      if (!ticket) return { status: 'stale_revision' };
      const result = await evaluate(plan, date, listingId);
      const status = revisions.selectionStatus(ticket);
      if (status !== 'current') return { status };
      if (result.status !== 'ready') return result;
      const ref = revisions.stage(feature, ticket);
      staged = structuredClone({ ...result.placement, id: ref.id });
      return { status: 'proposed', proposal: structuredClone(staged) };
    },
    cancel: (id: string) => revisions.cancel(feature, id),
    async confirm(id: string) {
      const status = revisions.status(feature, id);
      if (status.status !== 'pending') return status;
      if (!staged || staged.id !== id) return { status: 'not_pending' as const };
      const proposal = staged;
      const check = await evaluate(revisions.read(), proposal.date, proposal.listing.id);
      const current = revisions.status(feature, id);
      if (current.status !== 'pending') return current;
      if (check.status === 'source_unavailable' || check.status === 'connections_unverified') return { status: 'temporarily_unverified' as const };
      if (check.status !== 'ready' || offerKey(check.placement) !== offerKey(proposal)) {
        revisions.cancel(feature, id);
        return { status: 'offer_changed' as const };
      }
      const { date, item, previous, next, connections } = check.placement;
      return revisions.commit(feature, id, (saved) => ({
        ...saved, itinerary: saved.itinerary?.map((day) => day.date !== date ? day : {
          ...day,
          items: [...day.items, item].sort((left, right) => Date.parse(left.startsAt) - Date.parse(right.startsAt)),
          connections: [
            ...(day.connections ?? []).filter(({ from, to }) => from.id !== previous.id || to.id !== next?.id), ...connections,
          ],
        }),
        retainedItems: [...saved.retainedItems, { id: item.id, label: item.label, startsAt: item.startsAt }],
      }));
    },
  };
}
