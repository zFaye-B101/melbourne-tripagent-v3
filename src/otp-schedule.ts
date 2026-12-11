import type { Evidence, Route, RouteLeg, RouteProvider, RouteQuery, RouteReply, TravelMode } from './contracts.ts';
import { routeInstant, routeLocalDate } from './outbound-adjustment.ts';

type TransitMode = Exclude<TravelMode, 'walk'>;
type Coordinates = { latitude: number; longitude: number };
type Value = Record<string, unknown>;

export type OtpScheduleCoverage = {
  timeZone: string;
  checkedAt: string;
  sourceUrl: string;
  serviceDates: Partial<Record<TransitMode, readonly string[]>>;
};

const modes = { train: ['RAIL', 'SUBWAY'], tram: ['TRAM'], bus: ['BUS'] } as const;
const query = `query($origin:PlanLabeledLocationInput!,$destination:PlanLabeledLocationInput!,
  $dateTime:PlanDateTimeInput,$modes:PlanModesInput,$preferences:PlanPreferencesInput) {
  planConnection(origin:$origin,destination:$destination,dateTime:$dateTime,modes:$modes,preferences:$preferences,first:3) {
    routingErrors { code } edges { node { start end duration legs {
      mode distance duration start { scheduledTime } end { scheduledTime } from { name } to { name }
      route { gtfsId shortName longName } trip { gtfsId } legGeometry { points }
    } } }
  }
}`;

function object(value: unknown): Value | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Value : undefined;
}

function text(value: unknown) { return typeof value === 'string' && value.trim() ? value : undefined; }
function nonnegative(value: unknown) { return typeof value === 'number' && Number.isFinite(value) && value >= 0; }
const unavailable = (reason: 'not_covered' | 'provider_error'): RouteReply => ({ status: 'unavailable', reason });

function readLeg(value: unknown): RouteLeg | undefined {
  const leg = object(value);
  const apiMode = text(leg?.mode);
  const mode = apiMode === 'WALK' ? 'walk' : apiMode === 'RAIL' || apiMode === 'SUBWAY' ? 'train' : apiMode === 'TRAM' ? 'tram' : apiMode === 'BUS' ? 'bus' : undefined;
  const from = text(object(leg?.from)?.name);
  const to = text(object(leg?.to)?.name);
  const departure = text(object(leg?.start)?.scheduledTime);
  const arrival = text(object(leg?.end)?.scheduledTime);
  if (!mode || !from || !to || !departure || !arrival || !nonnegative(leg?.distance) || !nonnegative(leg?.duration)) return undefined;
  const duration = (routeInstant(arrival) - routeInstant(departure)) / 1000;
  if (!Number.isFinite(duration) || duration < 0 || duration !== leg!.duration) return undefined;
  const route = object(leg?.route);
  const routeId = text(route?.gtfsId);
  const tripId = text(object(leg?.trip)?.gtfsId);
  if (mode !== 'walk' && (!routeId || !tripId)) return undefined;
  return { mode, from, to, departure, arrival, distanceMeters: leg!.distance as number,
    routeId, routeName: text(route?.shortName) ?? text(route?.longName), tripId, encodedGeometry: text(object(leg?.legGeometry)?.points) };
}

function readRoute(value: unknown, earliest: number): Route | undefined {
  const node = object(object(value)?.node);
  const departure = text(node?.start);
  const arrival = text(node?.end);
  const duration = node?.duration;
  if (!departure || !arrival || !nonnegative(duration) || !Array.isArray(node?.legs) || !node.legs.length) return undefined;
  const start = routeInstant(departure);
  const end = routeInstant(arrival);
  if (!Number.isFinite(start) || start < earliest || !(end > start) || (end - start) / 1000 !== duration) return undefined;
  const legs: RouteLeg[] = [];
  let previous = start;
  for (const value of node.legs) {
    const leg = readLeg(value);
    if (!leg) return undefined;
    const departs = routeInstant(leg.departure);
    if (departs < previous || (!legs.length && departs !== start)) return undefined;
    legs.push(leg);
    previous = routeInstant(leg.arrival);
  }
  if (previous !== end || !legs.some(({ mode }) => mode !== 'walk')) return undefined;
  const pathKey = legs.map(({ mode, tripId, from, to, departure, arrival }) => [mode, tripId, from, to, departure, arrival]);
  return {
    id: `otp:${JSON.stringify(pathKey)}`, departure, arrival, legs,
    modes: [...new Set(legs.map(({ mode }) => mode))], distanceMeters: legs.reduce((sum, leg) => sum + (leg.distanceMeters ?? 0), 0),
  };
}

function decode(body: unknown, requested: RouteQuery, evidence: Evidence, coversAllModes: boolean): RouteReply {
  const json = object(body);
  if (!json || (json.errors !== undefined && (!Array.isArray(json.errors) || json.errors.length))) return unavailable('provider_error');
  const plan = object(object(json.data)?.planConnection);
  if (!plan || !Array.isArray(plan.routingErrors)) return unavailable('provider_error');
  const errors = plan.routingErrors.map((entry) => text(object(entry)?.code));
  if (errors.includes('OUTSIDE_SERVICE_PERIOD') || errors.includes('OUTSIDE_BOUNDS')) return unavailable('not_covered');
  if (errors.some((code) => code !== 'NO_TRANSIT_CONNECTION_IN_SEARCH_WINDOW' && code !== 'NO_TRANSIT_CONNECTION')) return unavailable('provider_error');
  if (errors.length) return coversAllModes ? { status: 'available', evidence, routes: [] } : unavailable('not_covered');
  if (!Array.isArray(plan.edges)) return unavailable('provider_error');
  const earliest = routeInstant(requested.readyAt);
  const candidates = plan.edges.map((edge) => readRoute(edge, earliest));
  if (candidates.some((route) => !route)) return unavailable('provider_error');
  const distinct = new Map(candidates.map((route) => [route!.id, route!]));
  if ([...distinct.values()].some((route) => route.modes.some((mode) => mode !== 'walk' && !requested.allowedModes.includes(mode)))) {
    return unavailable('provider_error');
  }
  return distinct.size || coversAllModes ? { status: 'available', evidence, routes: [...distinct.values()] } : unavailable('not_covered');
}

export function createOtpScheduleProvider(config: {
  endpoint: string; stops: Readonly<Record<string, Coordinates>>; coverage: OtpScheduleCoverage;
  fetcher?: typeof fetch; timeoutMs?: number; walkMetersPerSecond?: number; transferSlackSeconds?: number;
}): RouteProvider {
  const { endpoint, stops, coverage, fetcher = fetch, timeoutMs = 15_000, walkMetersPerSecond = 1.2, transferSlackSeconds = 120 } = config;
  const stopMap = new Map(Object.entries(stops));
  return { async lookup(requested) {
    const { originId, destinationId, timeZone, serviceDate, readyAt, allowedModes } = requested;
    const origin = stopMap.get(originId), destination = stopMap.get(destinationId);
    const instant = routeInstant(readyAt);
    if (!origin || !destination || originId === destinationId || !Number.isFinite(instant) || timeZone !== coverage.timeZone
      || routeLocalDate(instant, timeZone) !== serviceDate) return unavailable('not_covered');
    const requestedTransit = allowedModes.filter((mode): mode is TransitMode => mode !== 'walk');
    const covered = [...new Set(requestedTransit.filter((mode) => coverage.serviceDates[mode]?.includes(serviceDate)))];
    if (!covered.length) return unavailable('not_covered');
    const evidence: Evidence = { kind: 'schedule', source: 'Transport Victoria GTFS 时刻表 · OpenTripPlanner',
      checkedAt: coverage.checkedAt, serviceDate, url: coverage.sourceUrl };
    try {
      const response = await fetcher(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({ query, variables: {
          origin: { location: { coordinate: origin } }, destination: { location: { coordinate: destination } },
          dateTime: { earliestDeparture: readyAt },
          modes: { transitOnly: true, transit: { transit: covered.flatMap((mode) => modes[mode].map((value) => ({ mode: value }))) } },
          preferences: { street: { walk: { speed: walkMetersPerSecond } }, transit: { transfer: { slack: `PT${transferSlackSeconds}S` } } },
        } }),
      });
      if (!response.ok) return unavailable('provider_error');
      return decode(await response.json(), requested, evidence, new Set(requestedTransit).size === covered.length);
    } catch { return unavailable('provider_error'); }
  } };
}
