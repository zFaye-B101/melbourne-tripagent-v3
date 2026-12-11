export type TravelMode = 'walk' | 'train' | 'tram' | 'bus';

export type Evidence = {
  kind: 'schedule' | 'timetable_replay' | 'walking_snapshot' | 'realtime' | 'synthetic';
  source: string;
  serviceDate: string;
  checkedAt: string;
  url?: string;
  mapCorrectionUrl?: string;
};

export type Fare = { minorUnits: number; currency: string; basis: string };
export type MealBudget = { currency: string; minorUnits: number; inclusive: boolean };

export type MealPeriod = 'breakfast' | 'lunch' | 'dinner';

export type MealDetails = {
  listingId: string;
  dish: string;
  restaurantName: string;
  address: string;
  menuMinorUnits: number;
  surchargeBps: number;
  serviceDate: string;
  verifiedAt: string;
  hoursUrl: string;
  termsUrl: string;
  note: string;
};

export type ItineraryItem = {
  id: string;
  kind: 'activity' | 'meal' | 'other';
  label: string;
  startsAt: string;
  endsAt: string;
  venueId: string;
  locked?: boolean;
  activityId?: string;
  mealPeriod?: MealPeriod;
  meal?: MealDetails;
  fare?: Fare;
  ticketNote?: string;
  sourceUrl?: string;
};

export type ItineraryDay = {
  date: string; items: readonly ItineraryItem[]; endsBy?: string;
  departure?: Candidate; connections?: readonly ItineraryConnection[];
};

export type RouteLeg = {
  mode: TravelMode;
  from: string;
  to: string;
  departure: string;
  arrival: string;
  distanceMeters?: number;
  routeId?: string;
  routeName?: string;
  tripId?: string;
  encodedGeometry?: string;
};

export type Route = {
  id: string;
  departure: string;
  arrival: string;
  modes: readonly TravelMode[];
  distanceMeters?: number;
  geometry?: readonly (readonly [longitude: number, latitude: number])[];
  legs?: readonly RouteLeg[];
  fare?: Fare;
  interruption?: { kind: 'simulated' | 'reported'; reason: string; source: string };
};

export type TripConstraints = {
  originId: string;
  destinationId: string;
  serviceDate: string;
  timeZone: string;
  allowedModes: readonly TravelMode[];
  maxOutboundMinutes?: number;
  preferredOutboundMinutes?: number;
  maxConnectionMinutes?: number;
  arriveBy?: { time: string; protects: string };
};

export type Outbound = { readyAt: string; route: Route; evidence: Evidence };

export type TripPlan = {
  catalogueId?: string;
  mealBudget?: MealBudget | null;
  id: string;
  revision: number;
  constraints: TripConstraints;
  outbound: Outbound;
  retainedItems: readonly { id: string; label: string; startsAt?: string }[];
  itinerary?: readonly ItineraryDay[];
};

export type RouteQuery = Pick<TripConstraints, 'originId' | 'destinationId' | 'serviceDate' | 'timeZone' | 'allowedModes'> & {
  readyAt: string;
};

export type RouteReply =
  | { status: 'available'; evidence: Evidence; routes: readonly Route[] }
  | { status: 'unavailable'; reason: 'not_covered' | 'provider_error' };

export interface RouteProvider {
  lookup(query: RouteQuery): Promise<RouteReply>;
}

export type Candidate = Outbound & { waitMinutes: number; totalMinutes: number };

type ConnectionEndpoint = Pick<ItineraryItem, 'id' | 'venueId' | 'label'>;
type ConnectionWindow = {
  from: ConnectionEndpoint;
  to: ConnectionEndpoint;
  readyAt: string;
  arriveBy: string;
};

export type ItineraryConnection = ConnectionWindow & (
  { kind: 'same_venue' } | { kind: 'route'; candidate: Candidate }
);

export type Rejection =
  | 'departs_before_ready'
  | 'time_limit_exceeded'
  | 'arrival_deadline_missed'
  | 'mode_not_allowed'
  | 'route_interrupted'
  | 'invalid_route_data';

export type WindowResult = {
  readyAt: string;
  status: 'feasible' | 'no_qualifying_route' | 'unverified' | 'invalid_time';
  unverifiedReason?: 'not_covered' | 'provider_error' | 'incomplete_data';
  evidence?: Evidence;
  candidates: Candidate[];
  rejected: { routeId: string; reasons: Rejection[]; totalMinutes?: number; interruption?: Route['interruption'] }[];
};

export type Selection = { baseRevision: number; readyAt: string; routeId: string };

export type FareChange =
  | { status: 'comparable'; before: Fare; after: Fare; deltaMinorUnits: number }
  | { status: 'unknown' | 'different_basis'; before: Fare | null; after: Fare | null };

export type Proposal = {
  id: string;
  baseRevision: number;
  before: Outbound;
  after: Candidate;
  retainedItems: TripPlan['retainedItems'];
  fareChange: FareChange;
};
