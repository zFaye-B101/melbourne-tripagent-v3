import assert from 'node:assert/strict';
import test from 'node:test';
import { openPlannerSession } from './browser-session.ts';
import { openBrowserState, temporaryBrowserStorage } from './browser-state.ts';
import { createTripWorker } from './cloud/worker.ts';
import type { RouteProvider, RouteQuery } from './contracts.ts';
import { mealWeekendSample } from './fixtures/fed-square-meals.ts';
import type { OutboundModel } from './outbound-model.ts';
import { readOutboundHint } from './outbound-model.ts';

const sample = mealWeekendSample();
const scope = {
  originId: sample.constraints.originId, destinationId: sample.constraints.destinationId,
  serviceDate: sample.constraints.serviceDate, timeZone: sample.constraints.timeZone,
};
const query: RouteQuery = {
  ...scope, readyAt: '2026-12-19T09:00:00+11:00', allowedModes: ['walk', 'train', 'tram', 'bus'],
};
const contact = 'https://example.org/tripagent';
const routeEnv = { ROUTE_PROVIDER: 'transitous', TRANSITOUS_CONTACT: contact } as const;
const now = (utc: string) => `2026-12-18T${utc}:00Z`;
function leg(mode: string, from: string, to: string, start: string, end: string, routeShortName?: string, tripId?: string) {
  return { mode, from: { name: from }, to: { name: to }, startTime: now(start), endTime: now(end), routeShortName, tripId };
}
const publicOffer = { legs: [
  { ...leg('WALK', 'START', 'Flinders Street', '22:06', '22:07'), distance: 43 },
  leg('SUBWAY', 'Flinders Street', 'Frankston', '22:07', '23:12', 'Frankston', '20261219_train1'),
  leg('WALK', 'Frankston', 'Young Street', '23:12', '23:14'),
  leg('BUS', 'Young Street', 'Fernery Lane', '23:19', '23:21', '784', '20261219_bus2'),
  { ...leg('WALK', 'Fernery Lane', 'END', '23:21', '23:27'), distance: 412 },
] };
const post = (path: string, body: unknown) => new Request(`https://preview.example${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

test('the cloud adapter reads station times without inventing distances; a forbidden bus route cannot pass as a train route', async () => {
  const provider = createTripWorker(async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.transitous.org');
    assert.equal(url.searchParams.get('time'), '2026-12-18T22:00:00.000Z');
    assert.match(new Headers(init?.headers).get('user-agent') ?? '', /TripAgent.*example\.org/);
    return Response.json({ itineraries: [publicOffer] });
  });
  const route = await provider.fetch(post('/api/routes/query', query), routeEnv).then((r) => r.json());
  assert.equal(route.status, 'available');
  assert.equal(route.routes[0].distanceMeters, undefined);
  assert.equal(route.routes[0].legs[1].tripId, '20261219_train1');
  assert.deepEqual(route.routes[0].modes, ['walk', 'train', 'bus']);
  const violation = await provider.fetch(post('/api/routes/query', { ...query, allowedModes: ['train'] }), routeEnv).then((r) => r.json());
  assert.deepEqual(violation, { status: 'unavailable', reason: 'provider_error' });

  const empty = createTripWorker(async () => Response.json({ itineraries: [] }));
  const insufficient = await empty.fetch(post('/api/routes/query', query), routeEnv).then((r) => r.json());
  assert.deepEqual(insufficient, { status: 'unavailable', reason: 'not_covered' });
});

test('an unpublished configuration stays in replay, and an invalid or exhausted model cannot manufacture actions', async () => {
  const worker = createTripWorker();
  const disabled = await worker.fetch(new Request('https://preview.example/api/routing'), {}).then((r) => r.json());
  assert.deepEqual(disabled, { mode: 'replay', intentMode: 'rules' });
  assert.equal((await worker.fetch(post('/api/intent/outbound', { text: '确认保存' }), {
    INTENT_MODE: 'workers-ai', AI: { run: async () => { throw new Error('not reached'); } },
  })).status, 400);
  for (const run of [
    async () => { throw new Error('free quota used up'); },
    async () => ({ response: JSON.stringify({ action: 'save', offsetMinutes: 10, sameVehicle: false }) }),
  ]) {
    const response = await worker.fetch(post('/api/intent/outbound', { text: '只查去程，提前一个小时' }), {
      INTENT_MODE: 'workers-ai', AI: { run },
    });
    assert.deepEqual(await response.json(), { hint: null });
  }
});

test('from cloud hint through candidate selection and saved revision, sending text alone does not change any itinerary item', async () => {
  let modelCalls = 0;
  let routeCalls = 0;
  const worker = createTripWorker(async (input) => {
    assert.equal(new URL(String(input)).searchParams.get('time'), '2026-12-18T22:00:00.000Z');
    routeCalls++;
    return Response.json({ itineraries: [publicOffer] });
  });
  const phrase = '先查一下去程提前90分钟行不行，别改行程';
  const env = {
    ...routeEnv, INTENT_MODE: 'workers-ai' as const,
    AI: { async run(id: string, request: Record<string, unknown>) {
      assert.match(id, /^@cf\/google\/gemma-4/);
      const messages = request.messages as { role: string; content: string }[];
      assert.equal(messages[1]?.content, phrase.normalize('NFKC'));
      modelCalls++;
      return { choices: [{ message: { content: JSON.stringify({ action: 'lookup', offsetMinutes: -90, sameVehicle: false }) } }] };
    } },
  };
  const provider: RouteProvider = { async lookup(q) {
    return worker.fetch(post('/api/routes/query', q), env).then((response) => response.json());
  } };
  const model: OutboundModel = async (text) => readOutboundHint((await worker.fetch(post('/api/intent/outbound', { text }), env)
    .then((response) => response.json())).hint);
  const browser = openBrowserState(temporaryBrowserStorage());
  const saved = browser.newTrip({ ...sample, constraints: { ...sample.constraints, allowedModes: query.allowedModes } }, {
    city: 'melbourne', company: 'solo', trip: 'local_weekend',
  });
  const session = openPlannerSession(browser, saved, provider, model);
  const read = await session.handleUserText(phrase);
  assert.equal(read.kind, 'lookup');
  assert.match(read.message, /提前|早 90 分钟/);
  assert.match(read.message, /火车 Frankston/);
  assert.match(read.message, /公交 784/);
  assert.equal(session.readPlan().revision, saved.plan.revision);
  assert.equal((await session.handleUserText('确认保存')).kind, 'no_proposal');
  const draft = await session.handleUserText('就用第一条');
  assert.equal(draft.kind, 'preview');
  assert.equal(session.readPlan().revision, saved.plan.revision);
  const updated = await session.handleUserText('确认保存');
  assert.equal(updated.kind, 'saved');
  assert.equal(session.readPlan().revision, saved.plan.revision + 1);
  assert.deepEqual(session.readPlan().itinerary, saved.plan.itinerary);
  assert.equal(modelCalls, 1);
  assert.equal(routeCalls, 3);
});
