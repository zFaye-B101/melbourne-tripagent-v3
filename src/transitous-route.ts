import type { Evidence, Route, RouteLeg, RouteProvider, RouteQuery, RouteReply, TravelMode } from './contracts.ts';
import { routeInstant, routeLocalDate } from './outbound-adjustment.ts';
import { melbourneZone, transitModes } from './route-request.ts';

const planUrl = 'https://api.transitous.org/api/v6/plan';
export const transitousAttribution = 'https://transitous.org/sources/';
type Transit = Exclude<TravelMode, 'walk'>;
type Coordinates = { latitude: number; longitude: number };
type JsonObject = Record<string, unknown>;
const motisModes: Record<Transit, string[]> = {
  train: ['SUBWAY', 'SUBURBAN'],
  tram: ['TRAM'],
  bus: ['BUS'],
};
const modeOf = new Map<string, TravelMode>([['WALK', 'walk'], ['RAIL', 'train'], ...transitModes.flatMap((mode) =>
  motisModes[mode].map<[string, TravelMode]>((value) => [value, mode]))]);

const error = { status: 'unavailable', reason: 'provider_error' } as const;
const notCovered = { status: 'unavailable', reason: 'not_covered' } as const;
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;

function parseLeg(value: unknown, allowed: readonly TravelMode[]): { leg: RouteLeg; realtime: boolean } | undefined {
  const segment = object(value);
  if (!segment) return;
  const mode = modeOf.get(String(segment.mode));
  if (!mode || (mode !== 'walk' && !allowed.includes(mode))) return;
  const departure = text(segment.startTime), arrival = text(segment.endTime);
  const from = text(object(segment.from)?.name), to = text(object(segment.to)?.name);
  if (!departure || !arrival || !from || !to) return;
  if (!(routeInstant(arrival) >= routeInstant(departure))) return;
  const distance = typeof segment.distance === 'number' && Number.isFinite(segment.distance) && segment.distance >= 0
    ? segment.distance : undefined;
  return {
    leg: {
      mode, from, to, departure, arrival, distanceMeters: distance,
      routeId: text(segment.routeId), routeName: text(segment.routeShortName) ?? text(segment.routeLongName),
      tripId: text(segment.tripId), encodedGeometry: text(object(segment.legGeometry)?.points),
    },
    realtime: segment.realTime === true,
  };
}

function parseItinerary(value: unknown, query: RouteQuery): { route: Route; realtime: boolean } | undefined {
  const raw = object(value)?.legs;
  if (!Array.isArray(raw) || !raw.length) return;
  const legs: RouteLeg[] = [];
  let realtime = false;
  let previous = routeInstant(query.readyAt);
  for (const part of raw) {
    const segment = parseLeg(part, query.allowedModes);
    if (!segment || routeInstant(segment.leg.departure) < previous) return;
    legs.push(segment.leg);
    previous = routeInstant(segment.leg.arrival);
    realtime ||= segment.realtime;
  }
  if (!legs.some((leg) => leg.mode !== 'walk')) return;
  const departure = legs[0].departure, arrival = legs[legs.length - 1].arrival;
  if (!(routeInstant(arrival) > routeInstant(departure))) return;
  const id = `transitous:${JSON.stringify(legs.map((leg) => [
    leg.mode, leg.tripId, leg.routeName, leg.from, leg.to, leg.departure, leg.arrival,
  ]))}`;
  return { realtime, route: {
    id, departure, arrival, legs, modes: [...new Set(legs.map((leg) => leg.mode))],
    distanceMeters: legs.every((leg) => leg.distanceMeters !== undefined) ? legs.reduce((sum, leg) => sum + (leg.distanceMeters ?? 0), 0) : undefined,
  } };
}

export function createTransitousProvider({
  stops, contact, fetcher = fetch, now = () => new Date(), timeoutMs = 12_000,
}: {
  stops: Readonly<Record<string, Coordinates>>; contact: string; fetcher?: typeof fetch; now?: () => Date; timeoutMs?: number;
}): RouteProvider {
  const client = `Melbourne-TripAgent/0.3 (+${contact})`;
  const position = ({ latitude, longitude }: Coordinates) => `${latitude},${longitude}`;
  return { async lookup(query): Promise<RouteReply> {
    const origin = Object.hasOwn(stops, query.originId) ? stops[query.originId] : undefined;
    const destination = Object.hasOwn(stops, query.destinationId) ? stops[query.destinationId] : undefined;
    const requested = transitModes.filter((mode) => query.allowedModes.includes(mode));
    const ready = routeInstant(query.readyAt);
    if (!origin || !destination || !requested.length || query.timeZone !== melbourneZone || !Number.isFinite(ready) ||
      routeLocalDate(ready, melbourneZone) !== query.serviceDate) return notCovered;
    const url = new URL(planUrl);
    url.search = new URLSearchParams({
      fromPlace: position(origin), toPlace: position(destination), time: new Date(ready).toISOString(),
      timetableView: 'false', maxPostTransitTime: '1800',
      ...(requested.length < transitModes.length ? { transitModes: requested.flatMap((mode) => motisModes[mode]).join(',') } : {}),
    }).toString();
    try {
      const response = await fetcher(url, { headers: { 'User-Agent': client, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) return error;
      const itineraries = object(await response.json())?.itineraries;
      if (!Array.isArray(itineraries)) return error;
      // MOTIS's empty list alone doesn't establish that this date's service is covered.
      if (!itineraries.length) return notCovered;
      const routes = new Map<string, { route: Route; realtime: boolean }>();
      for (const value of itineraries) {
        const candidate = parseItinerary(value, query);
        if (candidate) routes.set(candidate.route.id, candidate);
      }
      if (!routes.size) return error;
      const results = [...routes.values()];
      const evidence: Evidence = {
        kind: results.some((candidate) => candidate.realtime) ? 'realtime' : 'schedule',
        source: 'Transitous · Transport Victoria 时刻表 / © OpenStreetMap contributors',
        url: transitousAttribution, serviceDate: query.serviceDate, checkedAt: now().toISOString(),
      };
      return { status: 'available', evidence, routes: results.map((entry) => entry.route) };
    } catch { return error; }
  } };
}
