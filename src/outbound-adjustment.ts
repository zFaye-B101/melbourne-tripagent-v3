import type {
  Candidate, Outbound, Proposal, Rejection, RouteProvider,
  RouteReply, Selection, TripConstraints, TripPlan, WindowResult,
} from './contracts.ts';
import { compareFares, verifiedFare } from './fares.ts';
import { createPlanRevisions } from './plan-revisions.ts';
import type { PlanRevisions } from './plan-revisions.ts';

const MINUTE_MS = 60_000;

export function routeInstant(value: string): number {
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match) return NaN;
  const day = Date.parse(`${match[1]}T00:00:00Z`);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === match[1]
    ? Date.parse(value)
    : NaN;
}

export function routeLocalDate(time: number, zone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(time);
  const field = (key: string) => parts.find((part) => part.type === key)?.value;
  return `${field('year')}-${field('month')}-${field('day')}`;
}

export function routeOfferKey({ route, evidence }: Candidate): string {
  const fare = verifiedFare(route.fare);
  return JSON.stringify([
    route.id, routeInstant(route.departure), routeInstant(route.arrival), [...new Set(route.modes)].sort(), route.distanceMeters, route.geometry, route.legs,
    fare?.minorUnits, fare?.currency, fare?.basis, evidence.kind, evidence.source, evidence.url, evidence.mapCorrectionUrl,
  ]);
}

function validatePlan(plan: TripPlan) {
  const { constraints } = plan;
  const initialStart = routeInstant(plan.outbound.readyAt);
  if (!plan.id || !Number.isSafeInteger(plan.revision) || plan.revision < 0
    || !constraints.originId || !constraints.destinationId || constraints.allowedModes.length === 0
    || [constraints.maxOutboundMinutes, constraints.preferredOutboundMinutes].some((minutes) =>
      minutes !== undefined && (!Number.isSafeInteger(minutes) || minutes < 1))
    || !Number.isFinite(initialStart) || routeLocalDate(initialStart, constraints.timeZone) !== constraints.serviceDate
    || (constraints.arriveBy && !Number.isFinite(routeInstant(constraints.arriveBy.time)))) {
    throw new TypeError('Invalid saved trip or outbound constraints');
  }
}

export function outboundMinuteLimit(constraints: TripConstraints, requestedLimit?: number): number | undefined {
  const requested = requestedLimit !== undefined && Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? requestedLimit : Infinity;
  const limit = Math.min(constraints.maxOutboundMinutes ?? Infinity, requested);
  return Number.isFinite(limit) ? limit : undefined;
}

function outboundConstraints(plan: TripPlan, requestedLimit?: number): TripConstraints {
  const { constraints } = plan;
  const first = plan.itinerary?.find((day) => day.date === constraints.serviceDate)?.items[0];
  const mustReachFirst = first?.venueId === constraints.destinationId && Number.isFinite(routeInstant(first.startsAt));
  const arriveBy = mustReachFirst && (!constraints.arriveBy || routeInstant(first.startsAt) < routeInstant(constraints.arriveBy.time))
    ? { time: first.startsAt, protects: first.id } : constraints.arriveBy;
  return { ...constraints, arriveBy, maxOutboundMinutes: outboundMinuteLimit(constraints, requestedLimit) };
}

export async function evaluateWindow(constraints: TripConstraints, readyAt: string, provider: RouteProvider): Promise<WindowResult> {
  const start = routeInstant(readyAt);
  if (!Number.isFinite(start) || routeLocalDate(start, constraints.timeZone) !== constraints.serviceDate) {
    return { readyAt, status: 'invalid_time', candidates: [], rejected: [] };
  }

  let reply: RouteReply;
  try {
    reply = await provider.lookup({
      originId: constraints.originId, destinationId: constraints.destinationId,
      serviceDate: constraints.serviceDate, timeZone: constraints.timeZone,
      allowedModes: [...constraints.allowedModes], readyAt,
    });
  } catch {
    reply = { status: 'unavailable', reason: 'provider_error' };
  }
  if (reply.status === 'unavailable') {
    return { readyAt, status: 'unverified', unverifiedReason: reply.reason, candidates: [], rejected: [] };
  }
  const { evidence } = reply;
  if (evidence.serviceDate !== constraints.serviceDate || !evidence.source.trim()
    || !Number.isFinite(Date.parse(evidence.checkedAt))) {
    return { readyAt, status: 'unverified', unverifiedReason: 'incomplete_data', candidates: [], rejected: [] };
  }

  const candidates: Candidate[] = [];
  const rejected: WindowResult['rejected'] = [];
  const routeCounts = new Map<string, number>();
  for (const route of reply.routes) routeCounts.set(route.id, (routeCounts.get(route.id) ?? 0) + 1);
  let incomplete = false;
  for (const route of reply.routes) {
    const departure = routeInstant(route.departure);
    const arrival = routeInstant(route.arrival);
    if (!route.id || routeCounts.get(route.id) !== 1 || !Number.isFinite(departure) || !Number.isFinite(arrival)
      || arrival <= departure || route.modes.length === 0) {
      incomplete = true;
      rejected.push({ routeId: route.id, reasons: ['invalid_route_data'] });
      continue;
    }

    const waitMinutes = (departure - start) / MINUTE_MS;
    const totalMinutes = (arrival - start) / MINUTE_MS;
    const reasons: Rejection[] = [];
    if (departure < start) reasons.push('departs_before_ready');
    if (constraints.maxOutboundMinutes !== undefined && totalMinutes > constraints.maxOutboundMinutes) reasons.push('time_limit_exceeded');
    if (constraints.arriveBy && arrival > routeInstant(constraints.arriveBy.time)) reasons.push('arrival_deadline_missed');
    const transit = route.modes.some((mode) => mode !== 'walk');
    if (route.modes.some((mode) => !constraints.allowedModes.includes(mode) && !(mode === 'walk' && transit))) reasons.push('mode_not_allowed');
    if (route.interruption) reasons.push('route_interrupted');

    if (reasons.length) {
      rejected.push({ routeId: route.id, reasons, totalMinutes, interruption: route.interruption });
    } else {
      candidates.push({ route, evidence, readyAt, waitMinutes, totalMinutes });
    }
  }
  candidates.sort((a, b) => a.totalMinutes - b.totalMinutes || a.waitMinutes - b.waitMinutes || a.route.id.localeCompare(b.route.id));
  const status = candidates.length ? 'feasible' : incomplete ? 'unverified' : 'no_qualifying_route';
  return { readyAt, status, ...(incomplete ? { unverifiedReason: 'incomplete_data' as const } : {}), evidence, candidates, rejected };
}

type PreviewResult =
  | { status: 'proposed'; proposal: Proposal }
  | { status: 'stale_revision' | 'superseded'; revision: number }
  | { status: 'selection_unavailable'; result: WindowResult };

type ConfirmationResult =
  | { status: 'saved'; plan: TripPlan }
  | { status: 'already_saved' | 'not_pending' | 'stale_revision' | 'storage_error'; revision: number }
  | { status: 'recheck_required'; reason: 'source_unverified' | 'offer_changed'; result: WindowResult };

/** In-memory pilot. The agent gets only `agent`; the application owns `review`. */
export function createOutboundAdjustment(initial: TripPlan, provider: RouteProvider) {
  return connectOutboundAdjustment(createPlanRevisions(initial), provider);
}

export function connectOutboundAdjustment(revisions: PlanRevisions, provider: RouteProvider) {
  validatePlan(revisions.read());
  let preview: { proposal: Proposal; requestedLimit?: number } | null = null;

  return {
    readPlan: revisions.read,
    agent: {
      async lookup(readyTimes: readonly string[], requestedLimit?: number) {
        const snapshot = revisions.read();
        const constraints = outboundConstraints(snapshot, requestedLimit);
        const windows: WindowResult[] = [];
        for (const readyAt of new Set(readyTimes)) windows.push(await evaluateWindow(constraints, readyAt, provider));
        return structuredClone({ revision: snapshot.revision, windows });
      },
      async preview(choice: Selection, requestedLimit?: number): Promise<PreviewResult> {
        const { baseRevision, readyAt, routeId } = choice;
        const ticket = revisions.begin(baseRevision);
        if (!ticket) return { status: 'stale_revision', revision: revisions.revision() };
        const saved = revisions.read();
        const result = await evaluateWindow(outboundConstraints(saved, requestedLimit), readyAt, provider);
        const status = revisions.selectionStatus(ticket);
        if (status !== 'current') return { status, revision: revisions.revision() };
        const candidate = result.candidates.find((option) => option.route.id === routeId);
        if (!candidate) return { status: 'selection_unavailable', result: structuredClone(result) };
        const ref = revisions.stage('outbound', ticket);
        const proposal: Proposal = structuredClone({
          id: ref.id, baseRevision,
          before: saved.outbound, after: candidate, retainedItems: saved.retainedItems,
          fareChange: compareFares(saved.outbound.route.fare, candidate.route.fare),
        });
        preview = { proposal, requestedLimit };
        return { status: 'proposed', proposal: structuredClone(proposal) };
      },
    },
    review: {
      pending: () => preview && revisions.status('outbound', preview.proposal.id).status === 'pending' ? structuredClone(preview.proposal) : null,
      cancel(id: string): boolean {
        return revisions.cancel('outbound', id);
      },
      async confirm(id: string): Promise<ConfirmationResult> {
        const status = revisions.status('outbound', id);
        if (status.status !== 'pending') return status;
        if (!preview || preview.proposal.id !== id) return { status: 'not_pending', revision: revisions.revision() };
        const { proposal, requestedLimit } = preview;
        const result = await evaluateWindow(outboundConstraints(revisions.read(), requestedLimit), proposal.after.readyAt, provider);
        // Recheck after I/O: a concurrent confirm, cancel, or new preview may have won.
        const stillCurrent = revisions.status('outbound', id);
        if (stillCurrent.status !== 'pending') return stillCurrent;
        if (result.status === 'unverified') return { status: 'recheck_required', reason: 'source_unverified', result: structuredClone(result) };
        const offer = result.candidates.find((option) => option.route.id === proposal.after.route.id);
        if (!offer || routeOfferKey(proposal.after) !== routeOfferKey(offer)) {
          revisions.cancel('outbound', id);
          return { status: 'recheck_required', reason: 'offer_changed', result: structuredClone(result) };
        }

        const outbound: Outbound = structuredClone({ readyAt: offer.readyAt, route: offer.route, evidence: offer.evidence });
        return revisions.commit('outbound', id, (saved) => ({ ...saved, outbound }));
      },
    },
  };
}
