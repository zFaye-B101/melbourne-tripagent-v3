import type { RouteProvider, RouteQuery, RouteReply } from './contracts.ts';

type ReplayQuery = Omit<RouteQuery, 'allowedModes'>;
export type ReplayEntry = { query: ReplayQuery; reply: RouteReply };

function key(query: ReplayQuery): string {
  const { originId, destinationId, serviceDate, timeZone, readyAt } = query;
  return JSON.stringify([originId, destinationId, serviceDate, timeZone, Date.parse(readyAt)]);
}

/** A snapshot answers only the exact sampled queries. It never claims live coverage. */
export function createReplayProvider(entries: readonly ReplayEntry[]): RouteProvider {
  const snapshots = new Map<string, RouteReply>();
  for (const { query, reply } of entries) {
    const id = key(query);
    if (snapshots.has(id)) throw new Error('Duplicate replay query');
    snapshots.set(id, structuredClone(reply));
  }
  return {
    async lookup(query) {
      const reply = snapshots.get(key(query));
      return reply ? structuredClone(reply) : { status: 'unavailable', reason: 'not_covered' };
    },
  };
}

export type WalkingCapture = {
  serviceDate: string; timeZone: string; checkedAt: string; source: string; url: string; mapCorrectionUrl: string;
  legs: readonly { originId: string; destinationId: string; durationSeconds: number; distanceMeters: number;
    geometry: readonly (readonly number[])[]; checkedAt?: string }[];
};

/** Replay captured public walking paths with the requested itinerary departure, without a live call. */
export function createWalkingSnapshotProvider(capture: WalkingCapture): RouteProvider {
  const { serviceDate, timeZone, checkedAt, source, url, mapCorrectionUrl, legs } = capture;
  return { async lookup(query) {
    const matches = query.serviceDate === serviceDate && query.timeZone === timeZone
      ? legs.filter(({ originId, destinationId }) => originId === query.originId && destinationId === query.destinationId) : [];
    const leg = matches.length === 1 ? matches[0] : undefined;
    const departure = Date.parse(query.readyAt);
    if (!leg || !Number.isFinite(departure)) return { status: 'unavailable', reason: 'not_covered' };
    const minutes = Math.ceil(leg.durationSeconds / 60);
    return {
      status: 'available',
      evidence: { kind: 'walking_snapshot', serviceDate, checkedAt: leg.checkedAt ?? checkedAt, source, url, mapCorrectionUrl },
      routes: [{
        id: `osrm-foot:${leg.originId}:${leg.destinationId}`, modes: ['walk'], departure: query.readyAt,
        arrival: new Date(departure + minutes * 60_000).toISOString(),
        distanceMeters: leg.distanceMeters, geometry: leg.geometry.map(([longitude, latitude]) => [longitude, latitude] as const),
      }],
    };
  } };
}
