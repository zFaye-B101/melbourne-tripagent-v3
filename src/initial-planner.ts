import type { ActivityListing } from './activity-adjustment.ts';
import { onServiceDate } from './clock-text.ts';
import type { Candidate, Fare, ItineraryConnection, ItineraryDay, ItineraryItem, RouteProvider, TripConstraints, TripPlan } from './contracts.ts';
import { dineInFare, mealDetails } from './meal-adjustment.ts';
import type { MenuItem } from './meal-adjustment.ts';
import { evaluateWindow, routeOfferKey } from './outbound-adjustment.ts';
import type { PlanBrief, PlanInterest } from './plan-brief.ts';
import { listingEvidenceIssue, localTime, sourceLink, validDate } from './slot-adjustment.ts';
import type { SlotListing } from './slot-adjustment.ts';

export type PlanningActivity = ActivityListing & { visitMinutes: number; interests: readonly PlanInterest[] };
export type PlanningCatalogue = {
  id: string;
  lookup(date: string, zone: string): Promise<{ status: 'unverified' } | {
    status: 'available'; activities: readonly PlanningActivity[]; meals: readonly MenuItem[];
  }>;
};

type BlockReason = 'invalid_brief' | 'unverified_catalogue' | 'no_verified_activities' | 'no_verified_meal' | 'catalogue_too_large'
  | 'unverified_connections' | 'no_fit' | 'repeat_conflict';
export type InitialPlanResult = { status: 'ready'; plan: TripPlan } | { status: 'blocked'; reason: BlockReason; date?: string };
export type InitialPlanBuilder = (brief: PlanBrief) => Promise<InitialPlanResult>;

type MealOffer = MenuItem & { fare: Fare };
type Offer = { activity: PlanningActivity; meal?: never } | { activity?: never; meal: MealOffer };
type DayOption = {
  day: ItineraryDay & { departure: Candidate };
  activities: readonly string[]; mealId: string; venues: readonly string[];
  matched: number; travelMinutes: number; idleMinutes: number;
};

function uniqueById<T extends { id: string }>(values: readonly T[]): T[] {
  const counts = new Map<string, number>();
  for (const entry of values) counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
  return values.filter((entry) => counts.get(entry.id) === 1);
}

function verifiedActivity(offer: PlanningActivity, date: string, now: number) {
  return !listingEvidenceIssue(offer, date, now) && offer.entry === 'open' && Boolean(offer.ticketNote?.trim())
    && validDate(offer.runsFrom) && validDate(offer.runsThrough) && offer.runsFrom <= date && offer.runsThrough >= date
    && Number.isInteger(offer.visitMinutes) && offer.visitMinutes >= 15 && offer.visitMinutes <= 180;
}

function pricedMeal(offer: MenuItem, brief: PlanBrief, date: string, now: number): MealOffer | undefined {
  const fare = dineInFare(offer);
  if (!fare || listingEvidenceIssue({ ...offer, fare }, date, now) || !offer.dish?.trim() || !offer.restaurantAddress?.trim()
    || !offer.note?.trim() || !sourceLink(offer.hoursUrl) || !sourceLink(offer.termsUrl)) return undefined;
  const cap = brief.mealBudget;
  if (cap && (cap.currency !== fare.currency || fare.minorUnits > cap.minorUnits || !cap.inclusive && fare.minorUnits === cap.minorUnits)) return undefined;
  return { ...offer, fare };
}

const itemRef = ({ id, venueId, label }: ItineraryItem) => ({ id, venueId, label });

async function fitDay(brief: PlanBrief, date: string, catalogue: PlanningCatalogue, routes: RouteProvider, now: number): Promise<DayOption[] | BlockReason> {
  let evidence: Awaited<ReturnType<PlanningCatalogue['lookup']>>;
  try { evidence = await catalogue.lookup(date, brief.timeZone); }
  catch { return 'unverified_catalogue'; }
  if (evidence.status === 'unverified') return 'unverified_catalogue';
  const activities = uniqueById(evidence.activities).filter((offer) => verifiedActivity(offer, date, now)
    && (!brief.freeActivitiesOnly || offer.fare?.minorUnits === 0));
  const meals = uniqueById(evidence.meals).map((offer) => pricedMeal(offer, brief, date, now)).filter((offer): offer is MealOffer => Boolean(offer));
  if (activities.length < (brief.pace === 'relaxed' ? 1 : 2)) return 'no_verified_activities';
  if (!meals.length) return 'no_verified_meal';
  if (activities.length > 10 || meals.length > 6) return 'catalogue_too_large';

  const startAt = onServiceDate(date, brief.timeZone, brief.startMinute);
  const endsBy = onServiceDate(date, brief.timeZone, brief.endMinute);
  if (!startAt || !endsBy) return 'invalid_brief';
  const routeCache = new Map<string, Candidate | null>();
  let unknownConnections = false;

  async function route(from: string, destinationId: string, readyAt: string): Promise<Candidate | null> {
    const key = JSON.stringify([from, destinationId, readyAt]);
    if (routeCache.has(key)) return routeCache.get(key) ?? null;
    const checked = await evaluateWindow({
      originId: from, destinationId, serviceDate: date, timeZone: brief.timeZone, allowedModes: brief.allowedModes,
      maxOutboundMinutes: brief.maxLegMinutes, arriveBy: { time: endsBy!, protects: 'day-end' },
    }, readyAt, routes);
    if (checked.status === 'unverified') unknownConnections = true;
    const best = checked.candidates[0] ?? null;
    routeCache.set(key, best);
    return best;
  }

  async function fitOrder(order: readonly Offer[]): Promise<DayOption | null> {
    const items: ItineraryItem[] = [];
    const connections: ItineraryConnection[] = [];
    let departure: Candidate | undefined;
    let matched = 0;
    let travelMinutes = 0;
    let idleMinutes = 0;
    let hadLunch = false;

    for (const [index, offer] of order.entries()) {
      const listing: SlotListing = offer.meal ?? offer.activity;
      const previous = items.at(-1);
      const from = previous?.venueId ?? brief.origin.id;
      const readyAt = previous?.endsAt ?? startAt!;
      // The first leg must have a measured path from the confirmed meeting point.
      if (!previous && from === listing.venueId) return null;
      const move = from === listing.venueId ? null : await route(from, listing.venueId, readyAt);
      if (from !== listing.venueId && !move) return null;
      if (!previous) departure = move ?? undefined;
      if (move) travelMinutes += move.totalMinutes;
      const arrival = move?.route.arrival ?? readyAt;
      const localArrival = localTime(arrival, brief.timeZone);
      if (localArrival?.date !== date) return null;

      const activity = offer.activity;
      const buffer = brief.pace === 'relaxed' ? 15 : 10;
      const arrivalInstant = Date.parse(arrival);
      const arrivalMinute = localArrival.minute + (arrivalInstant % 60_000 ? 1 : 0);
      const earliest = Math.max(listing.opensAtMinute, arrivalMinute + buffer,
        offer.meal ? 12 * 60 : hadLunch ? 13 * 60 + 15 : 0);
      const start = Math.ceil(earliest / 5) * 5;
      const end = start + (activity?.visitMinutes ?? 45);
      const deadline = Math.min(listing.closesAtMinute, brief.endMinute, offer.meal ? 14 * 60 + 45 : hadLunch ? 24 * 60 : 12 * 60 + 40);
      if (end > deadline) return null;
      const startsAt = onServiceDate(date, brief.timeZone, start);
      const endsAt = onServiceDate(date, brief.timeZone, end);
      if (!startsAt || !endsAt || Date.parse(startsAt) < arrivalInstant || Date.parse(endsAt) <= Date.parse(startsAt)) return null;
      idleMinutes += Math.max(0, (Date.parse(startsAt) - arrivalInstant) / 60_000 - buffer);
      const item: ItineraryItem = {
        id: `${date}-slot-${index + 1}`, kind: offer.meal ? 'meal' : 'activity', label: listing.title, venueId: listing.venueId,
        startsAt, endsAt, fare: listing.fare, sourceUrl: listing.sourceUrl,
        ...(activity ? { activityId: activity.id, ticketNote: activity.ticketNote } : { mealPeriod: 'lunch' as const, meal: mealDetails(offer.meal!) }),
      };
      if (activity?.interests.some((interest) => brief.interests.includes(interest))) matched += 1;
      if (previous) {
        const window = { from: itemRef(previous), to: itemRef(item), readyAt, arriveBy: startsAt };
        connections.push(move ? { ...window, kind: 'route', candidate: move } : { ...window, kind: 'same_venue' });
      }
      if (offer.meal) hadLunch = true;
      items.push(item);
    }
    if (!departure) return null;
    return {
      day: { date, items, endsBy: endsBy!, departure, connections },
      activities: order.flatMap(({ activity }) => activity ? [activity.id] : []),
      mealId: order.find(({ meal }) => meal)?.meal?.id ?? '',
      venues: items.filter(({ kind }) => kind === 'activity').map(({ venueId }) => venueId), matched, travelMinutes, idleMinutes,
    };
  }

  const options: DayOption[] = [];
  for (const meal of meals) for (const first of activities) {
    if (brief.pace === 'relaxed') {
      const before = await fitOrder([{ activity: first }, { meal }]);
      const after = await fitOrder([{ meal }, { activity: first }]);
      if (before) options.push(before);
      if (after) options.push(after);
    } else {
      for (const second of activities) {
        if (first.id === second.id) continue;
        const combined = await fitOrder([{ activity: first }, { meal }, { activity: second }]);
        if (combined) options.push(combined);
      }
    }
  }
  return options.length ? options : unknownConnections ? 'unverified_connections' : 'no_fit';
}

function pickTrip(days: readonly DayOption[][]): DayOption[] | null {
  let best: { options: DayOption[]; cost: readonly number[] } | undefined;
  function choose(index: number, selected: DayOption[], used: ReadonlySet<string>) {
    if (index === days.length) {
      const venues = selected.flatMap((day) => day.venues);
      const meals = selected.map((day) => day.mealId);
      const cost = [
        -selected.reduce((sum, day) => sum + day.matched, 0),
        venues.length - new Set(venues).size,
        meals.length - new Set(meals).size,
        // Keep the usual arrival buffer. Avoid saving a few minutes on travel
        // if that would create a much longer wait for the next stop to open.
        selected.reduce((sum, day) => sum + day.travelMinutes + day.idleMinutes, 0),
        selected.reduce((sum, day) => sum + day.travelMinutes, 0),
      ];
      if (!best || cost.some((value, i) => value < best!.cost[i] && cost.slice(0, i).every((entry, j) => entry === best!.cost[j]))) {
        best = { options: [...selected], cost };
      }
      return;
    }
    for (const option of days[index]) {
      if (option.activities.some((id) => used.has(id))) continue;
      choose(index + 1, [...selected, option], new Set([...used, ...option.activities]));
    }
  }
  choose(0, [], new Set());
  return best?.options ?? null;
}

export function createInitialPlanner(catalogue: PlanningCatalogue, routes: RouteProvider, now: () => number): InitialPlanBuilder {
  return async (brief) => {
    const validMinute = (value: number) => Number.isInteger(value) && value >= 0 && value < 1440;
    if (brief.dates.length < 1 || brief.dates.length > 2 || new Set(brief.dates).size !== brief.dates.length
      || !brief.dates.every(validDate) || !validMinute(brief.startMinute) || !validMinute(brief.endMinute)
      || brief.startMinute >= brief.endMinute || !brief.origin.id || !brief.allowedModes.length
      || !Number.isInteger(brief.maxLegMinutes) || brief.maxLegMinutes < 1) return { status: 'blocked', reason: 'invalid_brief' };
    const possible: DayOption[][] = [];
    const observed = now();
    for (const date of brief.dates) {
      const options = await fitDay(brief, date, catalogue, routes, observed);
      if (typeof options === 'string') return { status: 'blocked', reason: options, date };
      possible.push(options);
    }
    const selected = pickTrip(possible);
    if (!selected) return { status: 'blocked', reason: 'repeat_conflict' };
    const first = selected[0].day;
    const firstItem = first.items[0];
    const constraints: TripConstraints = {
      originId: brief.origin.id, destinationId: firstItem.venueId, serviceDate: first.date, timeZone: brief.timeZone,
      allowedModes: brief.allowedModes, maxOutboundMinutes: brief.maxLegMinutes, maxConnectionMinutes: brief.maxLegMinutes,
      arriveBy: { protects: firstItem.id, time: firstItem.startsAt },
    };
    const plan: TripPlan = {
      id: 'generated-city-trip', catalogueId: catalogue.id, revision: 1, constraints, outbound: first.departure, mealBudget: brief.mealBudget,
      itinerary: selected.map(({ day }, index) => index === 0 ? { ...day, departure: undefined } : day),
      retainedItems: selected.flatMap(({ day }) => day.items.map(({ id, label, startsAt }) => ({ id, label, startsAt }))),
    };
    return { status: 'ready', plan };
  };
}

/** Compare the offer the user actually saw, so refreshed source timestamps alone don't invalidate a preview. */
export function initialOfferKey(plan: TripPlan): string {
  const firstDeparture = (plan.outbound as Candidate);
  return JSON.stringify([routeOfferKey(firstDeparture), plan.itinerary?.map(({ date, endsBy, items, departure, connections }) => [
    date, endsBy, departure ? routeOfferKey(departure) : null,
    items.map((item) => [item.activityId, item.meal?.listingId, item.label, item.venueId, item.startsAt, item.endsAt,
      item.fare, item.sourceUrl, item.ticketNote, item.meal?.menuMinorUnits, item.meal?.surchargeBps, item.meal?.termsUrl]),
    connections?.map((link) => link.kind === 'route' ? routeOfferKey(link.candidate) : link.kind),
  ])]);
}
