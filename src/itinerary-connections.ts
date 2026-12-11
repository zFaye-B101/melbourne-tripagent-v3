import type { ItineraryConnection, ItineraryItem, RouteProvider, TripConstraints } from './contracts.ts';
import { evaluateWindow, routeOfferKey } from './outbound-adjustment.ts';

export type ItemMovement = { kind: 'unchanged' }
  | { kind: 'rerouted'; connections: readonly [ItineraryConnection, ItineraryConnection] };

export type TransferIssue = 'connection_unverified' | 'missing_connection_anchor'
  | 'inbound_unverified' | 'onward_unverified' | 'inbound_overruns' | 'onward_overruns';

type LegResult = { status: 'verified'; connection: ItineraryConnection } | { status: 'unverified' | 'overruns' };

export async function connectLeg(
  fromItem: ItineraryItem, toItem: ItineraryItem, date: string, constraints: TripConstraints, provider: RouteProvider,
): Promise<LegResult> {
  const from = { id: fromItem.id, venueId: fromItem.venueId, label: fromItem.label };
  const to = { id: toItem.id, venueId: toItem.venueId, label: toItem.label };
  const readyAt = fromItem.endsAt;
  const arriveBy = toItem.startsAt;
  const window = { from, to, readyAt, arriveBy };
  if (from.venueId === to.venueId) return { status: 'verified', connection: { ...window, kind: 'same_venue' } };
  const available = Math.floor((Date.parse(arriveBy) - Date.parse(readyAt)) / 60_000);
  if (!Number.isFinite(available) || available <= 0) return { status: 'overruns' };

  const check = await evaluateWindow({
    ...constraints, serviceDate: date, originId: from.venueId, destinationId: to.venueId,
    maxOutboundMinutes: Math.min(available, constraints.maxConnectionMinutes ?? available), arriveBy: { time: arriveBy, protects: to.id },
  }, readyAt, provider);
  if (check.status === 'unverified' || check.status === 'invalid_time') return { status: 'unverified' };
  const candidate = check.candidates[0];
  if (!candidate) return { status: 'overruns' };
  return { status: 'verified', connection: { ...window, kind: 'route', candidate } };
}

export async function itemMovement(input: {
  original: ItineraryItem; replacement: Pick<ItineraryItem, 'venueId' | 'label'>;
  previous?: ItineraryItem; next?: ItineraryItem; date: string;
}, constraints: TripConstraints, provider?: RouteProvider): Promise<{ movement: ItemMovement } | { reason: TransferIssue }> {
  const { original, replacement, previous, next, date } = input;
  if (original.venueId === replacement.venueId) return { movement: { kind: 'unchanged' } };
  if (!provider) return { reason: 'connection_unverified' };
  if (!previous || !next) return { reason: 'missing_connection_anchor' };

  const revised = { ...original, ...replacement };
  const [inbound, onward] = await Promise.all([
    connectLeg(previous, revised, date, constraints, provider),
    connectLeg(revised, next, date, constraints, provider),
  ]);
  if (inbound.status !== 'verified') return { reason: inbound.status === 'unverified' ? 'inbound_unverified' : 'inbound_overruns' };
  if (onward.status !== 'verified') return { reason: onward.status === 'unverified' ? 'onward_unverified' : 'onward_overruns' };
  return { movement: { kind: 'rerouted', connections: [inbound.connection, onward.connection] } };
}

export function movementKey(movement: ItemMovement) {
  if (movement.kind === 'unchanged') return 'unchanged';
  return JSON.stringify(movement.connections.map(connectionKey));
}

export function connectionKey(link: ItineraryConnection) {
  return [
    link.from.id, link.from.venueId, link.to.id, link.to.venueId, link.readyAt, link.arriveBy,
    link.kind === 'route' ? routeOfferKey(link.candidate) : link.kind,
  ];
}
