import assert from 'node:assert/strict';
import test from 'node:test';
import type { Evidence, Fare, Route, RouteProvider, TripPlan } from './contracts.ts';
import { frankstonPlan, frankstonReplay, frankstonStarts } from './fixtures/frankston.ts';
import { createOutboundAdjustment } from './outbound-adjustment.ts';
import { createReplayProvider } from './replay-provider.ts';

const frankstonMorning = { baseRevision: 1, readyAt: frankstonStarts.morning, routeId: 'f-0907' };

test('scheduled replay compares from ready time, rejects earlier departures, and does not write', async () => {
  const original = frankstonPlan();
  const run = createOutboundAdjustment(original, frankstonReplay());
  const { windows } = await run.agent.lookup(Object.values(frankstonStarts));
  assert.deepEqual(windows.map((w) => w.candidates.map((c) => c.totalMinutes)), [[89], [88], [89]]);
  assert.equal(windows[0].rejected[0].reasons[0], 'departs_before_ready');
  const late = windows[1].rejected[0];
  assert.equal(late.totalMinutes, 99);
  assert.ok(late.reasons.includes('time_limit_exceeded'));
  assert.equal(windows[0].candidates[0].evidence.kind, 'timetable_replay');
  assert.equal(run.review.pending(), null);
  assert.deepEqual(run.readPlan(), original);
});

test('simulated interruption, preview and explicit confirmation preserve the rest of the trip', async () => {
  const original = frankstonPlan();
  const run = createOutboundAdjustment(original, frankstonReplay({ interruptOriginal: true }));
  const { windows } = await run.agent.lookup(Object.values(frankstonStarts));
  assert.deepEqual(windows.map((w) => w.status), ['feasible', 'no_qualifying_route', 'feasible']);
  assert.equal(windows[1].rejected[0].interruption?.kind, 'simulated');
  assert.equal(windows[1].evidence?.kind, 'timetable_replay');

  const draft = await run.agent.preview(frankstonMorning);
  assert.equal(draft.status, 'proposed');
  assert.deepEqual(run.readPlan(), original);
  assert.equal(draft.proposal.before.readyAt, frankstonStarts.original);
  assert.equal(draft.proposal.after.readyAt, frankstonStarts.morning);
  assert.equal(draft.proposal.fareChange.status, 'unknown');
  assert.deepEqual(draft.proposal.retainedItems, original.retainedItems);
  // Editing a value returned to the client must not change what gets saved.
  draft.proposal.after.route.arrival = frankstonStarts.morning;

  const saved = await run.review.confirm(draft.proposal.id);
  assert.equal(saved.status, 'saved');
  assert.equal(saved.plan.revision, 2);
  assert.equal(saved.plan.outbound.route.arrival, '2026-12-19T10:29:00+11:00');
  assert.deepEqual(saved.plan.constraints, original.constraints);
  assert.deepEqual(saved.plan.retainedItems, original.retainedItems);
  assert.deepEqual(await run.review.confirm(draft.proposal.id), { status: 'already_saved', revision: 2 });
  assert.equal((await run.agent.preview(frankstonMorning)).status, 'stale_revision');
  assert.equal(run.readPlan().revision, 2);
});

test('cancel and confirming without a current proposal never write', async () => {
  const original = frankstonPlan();
  const run = createOutboundAdjustment(original, frankstonReplay());
  assert.equal((await run.review.confirm('invented-id')).status, 'not_pending');
  const draft = await run.agent.preview(frankstonMorning);
  assert.equal(draft.status, 'proposed');
  assert.equal(run.review.cancel(draft.proposal.id), true);
  assert.equal((await run.review.confirm(draft.proposal.id)).status, 'not_pending');
  assert.deepEqual(run.readPlan(), original);
});

test('changing the selected offer makes the older preview unavailable', async () => {
  const run = createOutboundAdjustment(frankstonPlan(), frankstonReplay());
  const first = await run.agent.preview(frankstonMorning);
  const second = await run.agent.preview({ baseRevision: 1, readyAt: frankstonStarts.noon, routeId: 'f-1204' });
  assert.equal(first.status, 'proposed');
  assert.equal(second.status, 'proposed');
  assert.equal((await run.review.confirm(first.proposal.id)).status, 'not_pending');
  assert.equal(run.readPlan().revision, 1);
  assert.equal((await run.review.confirm(second.proposal.id)).status, 'saved');
  assert.equal(run.readPlan().outbound.readyAt, frankstonStarts.noon);
});

test('concurrent confirmations of the same preview write exactly one revision', async () => {
  const run = createOutboundAdjustment(frankstonPlan(), frankstonReplay());
  const draft = await run.agent.preview(frankstonMorning);
  assert.equal(draft.status, 'proposed');
  const results = await Promise.all([run.review.confirm(draft.proposal.id), run.review.confirm(draft.proposal.id)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['already_saved', 'saved']);
  assert.equal(run.readPlan().revision, 2);
});

test('an older slow lookup cannot replace the preview for a more recent selection', async () => {
  const source = frankstonReplay();
  const slow = Promise.withResolvers<void>();
  const run = createOutboundAdjustment(frankstonPlan(), { async lookup(q) {
    if (q.readyAt === frankstonStarts.morning) await slow.promise;
    return source.lookup(q);
  } });
  const older = run.agent.preview(frankstonMorning);
  const newer = await run.agent.preview({ baseRevision: 1, readyAt: frankstonStarts.noon, routeId: 'f-1204' });
  assert.equal(newer.status, 'proposed');
  slow.resolve();
  assert.equal((await older).status, 'superseded');
  assert.equal(run.review.pending()?.id, newer.proposal.id);
  assert.equal(run.readPlan().revision, 1);
});

// Independent synthetic data for exercising the same API with different parameters.
// It is never imported by the replay demo or used to make travel recommendations.
const date = '2027-07-14';
const at = (time: string) => `${date}T${time}:00+10:00`;
const newScope = {
  originId: 'synthetic-north-interchange', destinationId: 'synthetic-lake-boardwalk',
  timeZone: 'Australia/Melbourne', serviceDate: date,
};
const syntheticEvidence: Evidence = { kind: 'synthetic', source: '独立合成验收数据', serviceDate: date, checkedAt: '2026-12-10' };
const fare = (minorUnits: number, basis = 'one adult, outbound only'): Fare => ({ currency: 'AUD', minorUnits, basis });
const nextRoute: Route = {
  id: 'bus-at-limit', departure: at('07:58'), arrival: at('08:35'), modes: ['bus', 'walk'], fare: fare(450),
};

function differentPlan(): TripPlan {
  return {
    id: 'synthetic-holdout', revision: 7,
    constraints: { ...newScope, allowedModes: ['bus', 'walk'], maxOutboundMinutes: 55, arriveBy: { time: at('08:40'), protects: 'booked-entry' } },
    outbound: {
      readyAt: at('07:50'), evidence: syntheticEvidence,
      route: { id: 'saved-bus', departure: at('08:00'), arrival: at('08:39'), modes: ['bus', 'walk'], fare: fare(300) },
    },
    retainedItems: [{ id: 'booked-entry', label: '已预约场次（合成）', startsAt: at('08:45') }],
  };
}

function differentReplay(candidate: Route = nextRoute) {
  return createReplayProvider([
    {
      query: { ...newScope, readyAt: at('07:40') },
      reply: { status: 'available', evidence: syntheticEvidence, routes: [
        candidate,
        { ...nextRoute, id: 'bus-one-minute-over', arrival: at('08:36') },
        { ...nextRoute, id: 'not-a-bus', modes: ['train', 'walk'] },
      ] },
    },
    {
      query: { ...newScope, readyAt: at('08:00') },
      reply: { status: 'available', evidence: syntheticEvidence, routes: [
        { ...nextRoute, id: 'bus-misses-entry', departure: at('08:05'), arrival: at('08:44') },
      ] },
    },
  ]);
}

const newSelection = { baseRevision: 7, readyAt: at('07:40'), routeId: nextRoute.id };

test('a different destination, date, mode and deadline work without changing the engine', async () => {
  const original = differentPlan();
  const run = createOutboundAdjustment(original, differentReplay());
  // 07:40 in Melbourne is the previous UTC day. The route query uses the service day.
  const { windows } = await run.agent.lookup(['2027-07-13T21:40:00Z', at('08:00'), at('09:00')]);
  assert.deepEqual(windows.map((w) => w.status), ['feasible', 'no_qualifying_route', 'unverified']);
  assert.deepEqual(windows[0].candidates.map((c) => [c.route.id, c.totalMinutes]), [['bus-at-limit', 55]]);
  assert.deepEqual(windows[0].rejected.map((r) => [r.routeId, r.reasons]), [
    ['bus-one-minute-over', ['time_limit_exceeded']], ['not-a-bus', ['mode_not_allowed']],
  ]);
  assert.deepEqual(windows[1].rejected[0].reasons, ['arrival_deadline_missed']);
  assert.equal(windows[2].unverifiedReason, 'not_covered');
  const rejected = await run.agent.preview({ baseRevision: 7, readyAt: at('08:00'), routeId: 'bus-misses-entry' });
  assert.equal(rejected.status, 'selection_unavailable');
  assert.equal(run.review.pending(), null);

  const draft = await run.agent.preview(newSelection);
  assert.equal(draft.status, 'proposed');
  assert.deepEqual(draft.proposal.fareChange, { status: 'comparable', before: fare(300), after: fare(450), deltaMinorUnits: 150 });
  assert.deepEqual(run.readPlan(), original);
  const confirmed = await run.review.confirm(draft.proposal.id);
  assert.equal(confirmed.status, 'saved');
  assert.deepEqual(confirmed.plan.constraints, original.constraints);
  assert.deepEqual(confirmed.plan.retainedItems, original.retainedItems);
  assert.equal(confirmed.plan.revision, 8);
});

test('a revised fare before confirmation requires a new preview and confirmation', async () => {
  const initial = differentPlan();
  let source = differentReplay();
  const run = createOutboundAdjustment(initial, { lookup: (q) => source.lookup(q) });
  const draft = await run.agent.preview(newSelection);
  assert.equal(draft.status, 'proposed');
  source = differentReplay({ ...nextRoute, fare: fare(490, 'one adult, includes entry') });
  const result = await run.review.confirm(draft.proposal.id);
  assert.equal(result.status, 'recheck_required');
  assert.equal(result.reason, 'offer_changed');
  assert.deepEqual(run.readPlan(), initial);
  assert.equal(run.review.pending(), null);

  const updated = await run.agent.preview(newSelection);
  assert.equal(updated.status, 'proposed');
  assert.equal(updated.proposal.fareChange.status, 'different_basis');
  assert.equal((await run.review.confirm(updated.proposal.id)).status, 'saved');
});

test('provider failure during confirmation is not a no-route claim and keeps the plan', async () => {
  const initial = differentPlan();
  const source = differentReplay();
  let available = true;
  const provider: RouteProvider = { async lookup(q) {
    if (!available) throw new Error('test provider unavailable');
    return source.lookup(q);
  } };
  const run = createOutboundAdjustment(initial, provider);
  const draft = await run.agent.preview(newSelection);
  assert.equal(draft.status, 'proposed');
  available = false;
  const failed = await run.review.confirm(draft.proposal.id);
  assert.equal(failed.status, 'recheck_required');
  assert.equal(failed.reason, 'source_unverified');
  assert.equal(failed.result.unverifiedReason, 'provider_error');
  assert.deepEqual(run.readPlan(), initial);
  available = true;
  assert.equal((await run.review.confirm(draft.proposal.id)).status, 'saved');
});

test('incomplete evidence and invalid local service dates do not produce candidates', async () => {
  let calls = 0;
  const run = createOutboundAdjustment(differentPlan(), { async lookup() {
    calls++;
    return { status: 'available', evidence: { ...syntheticEvidence, serviceDate: '2027-07-15' }, routes: [nextRoute] };
  } });
  const { windows } = await run.agent.lookup(['2027-07-14T21:40:00Z', `${date}T07:40`, at('07:40')]);
  assert.equal(calls, 1);
  assert.deepEqual(windows.map((w) => w.status), ['invalid_time', 'invalid_time', 'unverified']);
  assert.equal(windows[2].unverifiedReason, 'incomplete_data');
  assert.ok(windows.every((w) => w.candidates.length === 0));
  assert.equal(run.readPlan().revision, 7);
});

test('a corrupt route is reported as unverified instead of a false no-route result', async () => {
  const run = createOutboundAdjustment(differentPlan(), { async lookup() {
    return { status: 'available', evidence: syntheticEvidence, routes: [{ ...nextRoute, arrival: at('07:35') }] };
  } });
  const { windows: [result] } = await run.agent.lookup([at('07:40')]);
  assert.equal(result.status, 'unverified');
  assert.deepEqual(result.rejected[0].reasons, ['invalid_route_data']);
});
