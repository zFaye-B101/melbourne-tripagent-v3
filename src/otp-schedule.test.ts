import assert from 'node:assert/strict';
import test from 'node:test';
import type { RouteQuery, TripConstraints } from './contracts.ts';
import { createOutboundConversation } from './conversation.ts';
import { createOtpScheduleProvider } from './otp-schedule.ts';
import { createOutboundAdjustment, evaluateWindow } from './outbound-adjustment.ts';
import { transitLegText } from './transit-text.ts';

const date = '2026-12-19';
const timeZone = 'Australia/Melbourne';
const at = (clock: string) => `${date}T${clock}+11:00`;
const stops = { origin: { latitude: -37.8, longitude: 144.9 }, destination: { latitude: -38.1, longitude: 145.1 } };
const query: RouteQuery = { originId: 'origin', destinationId: 'destination', serviceDate: date, timeZone, readyAt: at('09:00:00'), allowedModes: ['train'] };
const { readyAt, ...scope } = query;
const limits: TripConstraints = { ...scope, maxOutboundMinutes: 90 };
const evidence = { timeZone, checkedAt: '2026-12-10T08:00:00Z', sourceUrl: 'https://opendata.transport.vic.gov.au/dataset/gtfs-schedule',
  serviceDates: { train: [date], tram: [date] } };

function provider(fetcher: typeof fetch) {
  return createOtpScheduleProvider({ endpoint: 'http://127.0.0.1:8081/otp/gtfs/v1', stops, coverage: evidence, fetcher });
}
const plan = (edges: unknown[] = [], error?: string) => ({ data: { planConnection: {
  edges, routingErrors: error ? [{ code: error }] : [],
} } });
const reply = (value: unknown) => Response.json(value);
const schedule = (departure: string, arrival: string) => {
  const times = { start: { scheduledTime: departure }, end: { scheduledTime: arrival } };
  return { ...times, duration: (Date.parse(arrival) - Date.parse(departure)) / 1000 };
};
const example = () => {
  const beginning = at('09:04:50');
  const end = at('10:30:01');
  return { node: {
    start: beginning, end, duration: (Date.parse(end) - Date.parse(beginning)) / 1000, legs: [
      { mode: 'WALK', from: { name: '集合点' }, to: { name: 'A 站' }, distance: 120, ...schedule(beginning, at('09:06:30')) },
      { mode: 'RAIL', from: { name: 'A 站' }, to: { name: 'B 站' }, distance: 49_100, ...schedule(at('09:08:00'), at('10:16:00')),
        route: { gtfsId: 'fixture:route-a', shortName: 'R1' }, trip: { gtfsId: 'fixture:trip-0908' } },
      { mode: 'WALK', from: { name: 'B 站' }, to: { name: '终点' }, distance: 980, ...schedule(at('10:16:00'), end) },
    ],
  } };
};

test('actual route shape retains access walks and exact times; 90 min + 1 s cannot pass a 90 min cap', async () => {
  const routes = provider(async (_url, request) => {
    const payload = JSON.parse(String(request?.body));
    assert.equal(payload.variables.dateTime.earliestDeparture, readyAt);
    assert.equal(payload.variables.modes.transitOnly, true);
    assert.deepEqual(payload.variables.modes.transit.transit, [{ mode: 'RAIL' }, { mode: 'SUBWAY' }]);
    return reply(plan([example()]));
  });
  const result = await evaluateWindow(limits, readyAt, routes);
  assert.equal(result.status, 'no_qualifying_route');
  assert.deepEqual(result.rejected[0]?.reasons, ['time_limit_exceeded']);
  const candidate = (await evaluateWindow({ ...limits, maxOutboundMinutes: 91 }, readyAt, routes)).candidates[0];
  assert.ok(candidate);
  assert.equal(candidate.totalMinutes * 60, 5401);
  assert.deepEqual(candidate.route.legs?.map((leg) => leg.mode), ['walk', 'train', 'walk']);
  assert.equal(candidate.route.legs?.[1]?.tripId, 'fixture:trip-0908');
  assert.match(transitLegText(candidate.route, timeZone), /火车 R1：A 站 09:08 → B 站 10:16（此段前等候 1 分 30 秒）/);
});

test('unsupported date or mode is distinct from searching a covered timetable with no connections', async () => {
  let requests = 0;
  const routes = provider(async () => { requests++; return reply(plan([], 'NO_TRANSIT_CONNECTION_IN_SEARCH_WINDOW')); });
  assert.deepEqual(await routes.lookup({ ...query, serviceDate: '2026-12-20', readyAt: '2026-12-20T09:00:00+11:00' }), {
    status: 'unavailable', reason: 'not_covered',
  });
  assert.deepEqual(await routes.lookup({ ...query, allowedModes: ['bus'] }), { status: 'unavailable', reason: 'not_covered' });
  assert.equal(requests, 0);
  assert.equal((await evaluateWindow(limits, readyAt, routes)).status, 'no_qualifying_route');
  assert.equal((await evaluateWindow({ ...limits, allowedModes: ['train', 'bus'] }, readyAt, routes)).unverifiedReason, 'not_covered');
  assert.equal(requests, 2);
});

test('a partially loaded graph can offer a covered train without claiming coverage for other modes', async () => {
  const routes = provider(async () => reply(plan([example()])));
  const result = await evaluateWindow({ ...limits, allowedModes: ['train', 'bus'], maxOutboundMinutes: 91 }, readyAt, routes);
  assert.equal(result.status, 'feasible');
  assert.equal(result.candidates[0]?.evidence.kind, 'schedule');
  assert.deepEqual(result.candidates[0]?.route.modes, ['walk', 'train']);
});

test('server failure or malformed transit legs are never reported as no service', async () => {
  const missing = example();
  delete (missing.node.legs[1] as { trip?: unknown }).trip;
  const routes = [
    provider(async () => new Response(null, { status: 503 })),
    provider(async () => reply({ errors: [{ message: 'Server error' }] })),
    provider(async () => reply(plan([missing]))),
  ];
  for (const source of routes) {
    const result = await evaluateWindow(limits, readyAt, source);
    assert.equal(result.status, 'unverified');
    assert.equal(result.unverifiedReason, 'provider_error');
  }
});

test('selecting a displayed train by boarding time does not match the time the access walk began', async () => {
  const routes = provider(async () => reply(plan([example()])));
  const constraints = { ...limits, maxOutboundMinutes: 91 };
  const outbound = (await evaluateWindow(constraints, readyAt, routes)).candidates[0];
  assert.ok(outbound);
  const engine = createOutboundAdjustment({ id: 'trial', revision: 1, constraints, outbound, retainedItems: [] }, routes);
  const conversation = createOutboundConversation(engine, { comparisonStarts: [readyAt] });
  const listed = await conversation.handleUserText('查一下上午九点出发');
  assert.match(listed.message, /09:08 上车/);
  const preview = await conversation.handleUserText('就选九点零八分上车那班');
  assert.equal(preview.kind, 'preview');
  assert.equal(preview.proposal?.after.route.legs?.[1]?.tripId, 'fixture:trip-0908');
  assert.equal(engine.readPlan().revision, 1);
});
