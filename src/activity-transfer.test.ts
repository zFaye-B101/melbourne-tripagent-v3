import assert from 'node:assert/strict';
import test from 'node:test';
import { connectActivityAdjustment } from './activity-adjustment.ts';
import type { ActivityProvider, ActivityScope } from './activity-adjustment.ts';
import { createActivityConversation } from './activity-conversation.ts';
import { createOutboundConversation } from './conversation.ts';
import type { ItineraryConnection, RouteProvider } from './contracts.ts';
import {
  acmiActivityId, acmiVenueId, crossVenueActivityReplay, crossVenueVerifiedAt, crossVenueWalkingReplay,
  crossVenueWeekendSample, fedSquareId, stateLibraryId,
} from './fixtures/acmi-activities.ts';
import { frankstonReplay } from './fixtures/frankston.ts';
import { connectOutboundAdjustment } from './outbound-adjustment.ts';
import { createPlanRevisions } from './plan-revisions.ts';
import { createTripConversation } from './trip-conversation.ts';

const crossVenue: ActivityScope = { day: 2, part: 'afternoon', venue: 'other' };
const now = () => Date.parse(crossVenueVerifiedAt);

test('the ACMI replay verifies and saves both walking legs without moving other appointments', async () => {
  const original = crossVenueWeekendSample();
  const [first, second] = original.itinerary!;
  const [morning, lunch, gallery, rest] = second.items;
  const earlier = { ...morning, venueId: lunch.venueId };
  const retained: ItineraryConnection = { kind: 'same_venue', from: earlier, to: lunch, readyAt: earlier.endsAt, arriveBy: lunch.startsAt };
  original.itinerary = [first, { ...second, items: [earlier, lunch, gallery, rest], connections: [retained] }];
  const book = createPlanRevisions(original);
  const engine = connectActivityAdjustment(book, crossVenueActivityReplay(), now, crossVenueWalkingReplay());
  const outbound = createOutboundConversation(connectOutboundAdjustment(book, frankstonReplay()), { destinationNames: ['Frankston'] });
  const { handleUserText: say } = createTripConversation(outbound, createActivityConversation(engine), 'outbound', book.revision);

  assert.equal((await say('查九点的去程')).kind, 'lookup');
  const choices = await say('只换第二天下午的活动，找别的场馆，第一天和午餐不动');
  assert.match(choices.message, /13:47 到，距活动开始余 13 分钟/);
  assert.match(choices.message, /15:15 到，距下一站开始余 5 分钟/);
  assert.doesNotMatch(choices.message, /Passage|Plant Life/);

  const draft = await say('就用这条');
  assert.equal(draft.kind, 'preview');
  const proposal = draft.proposal;
  assert(proposal && 'listing' in proposal);
  assert.equal(proposal.after.activityId, acmiActivityId);
  assert.equal(proposal.after.venueId, acmiVenueId);
  assert.equal(proposal.fareChange.status, 'comparable');
  assert.equal(proposal.fareChange.deltaMinorUnits, -3500);
  assert.equal(proposal.listing.movement.kind, 'rerouted');
  const legs = proposal.listing.movement.connections;
  assert.deepEqual(legs.map(({ from, to }) => [from.venueId, to.venueId]), [[fedSquareId, acmiVenueId], [acmiVenueId, stateLibraryId]]);
  assert.deepEqual(legs.map((leg) => {
    assert.equal(leg.kind, 'route');
    const { evidence, route, totalMinutes } = leg.candidate;
    assert.equal(evidence.serviceDate, second.date);
    assert.equal(evidence.kind, 'walking_snapshot');
    assert.match(evidence.source, /OpenStreetMap contributors/);
    assert.deepEqual(route.modes, ['walk']);
    assert((route.geometry?.length ?? 0) > 2);
    return [route.distanceMeters, totalMinutes];
  }), [[136.7, 2], [1097.8, 15]]);

  assert.match((await say('这条路线怎么走？')).message, /这项替换仍在预览中/);
  assert.deepEqual(book.read(), original);
  assert.equal((await say('确认保存')).kind, 'saved');
  const saved = book.read();
  assert.equal(saved.revision, 2);
  assert.deepEqual(saved.outbound, original.outbound);
  assert.deepEqual(saved.itinerary![0], first);
  assert.deepEqual(saved.itinerary![1].items, [earlier, lunch, { ...proposal.after, startsAt: gallery.startsAt, endsAt: gallery.endsAt }, rest]);
  assert.deepEqual(saved.itinerary![1].connections, [retained, ...legs]);
});

for (const [missed, originId, arrival] of [
  ['inbound', fedSquareId, '2026-12-20T14:01:00+11:00'], ['onward', acmiVenueId, '2026-12-20T15:21:00+11:00'],
] as const) {
  test(`the cross-venue candidate is excluded when the ${missed} leg would arrive late`, async () => {
    const base = crossVenueWalkingReplay();
    const routes: RouteProvider = { async lookup(query) {
      const reply = await base.lookup(query);
      if (query.originId !== originId || reply.status !== 'available') return reply;
      return { ...reply, routes: reply.routes.map((route) => ({ ...route, arrival })) };
    } };
    const plan = crossVenueWeekendSample();
    const engine = connectActivityAdjustment(createPlanRevisions(plan), crossVenueActivityReplay(), now, routes);
    const { result } = await engine.agent.lookup(crossVenue);
    assert.equal(result.status, 'options');
    assert.deepEqual(result.options, []);
    assert.equal(result.rejected.find(({ id }) => id === acmiActivityId)?.reason, `${missed}_overruns`);
    assert.equal((await engine.agent.preview(plan.revision, crossVenue, acmiActivityId)).status, 'selection_unavailable');
    assert.deepEqual(engine.readPlan(), plan);
  });
}

test('a missing onward route is unknown rather than a valid transfer or a known late one', async () => {
  const base = crossVenueWalkingReplay();
  const routes: RouteProvider = { lookup: (query) => query.destinationId === stateLibraryId
    ? Promise.resolve({ status: 'unavailable', reason: 'not_covered' }) : base.lookup(query) };
  const engine = connectActivityAdjustment(createPlanRevisions(crossVenueWeekendSample()), crossVenueActivityReplay(), now, routes);
  const { result } = await engine.agent.lookup(crossVenue);
  assert.equal(result.status, 'options');
  assert.deepEqual(result.options, []);
  assert.equal(result.rejected.find(({ id }) => id === acmiActivityId)?.reason, 'onward_unverified');
});

test('confirmation requires a new preview if a displayed route changes, even when the revised route fits', async () => {
  let changed = false;
  const base = crossVenueWalkingReplay();
  const routes: RouteProvider = { async lookup(query) {
    const reply = await base.lookup(query);
    return changed && query.destinationId === stateLibraryId && reply.status === 'available'
      ? { ...reply, routes: reply.routes.map((route) => ({ ...route, arrival: '2026-12-20T15:16:00+11:00' })) } : reply;
  } };
  const plan = crossVenueWeekendSample();
  const engine = connectActivityAdjustment(createPlanRevisions(plan), crossVenueActivityReplay(), now, routes);
  const draft = await engine.agent.preview(plan.revision, crossVenue, acmiActivityId);
  assert.equal(draft.status, 'proposed');
  changed = true;
  const confirmation = await engine.review.confirm(draft.proposal.id);
  assert.equal(confirmation.status, 'recheck_required');
  assert.equal(confirmation.reason, 'offer_changed');
  assert.equal(engine.review.pending(), null);
  assert.deepEqual(engine.readPlan(), plan);
  const revised = await engine.agent.preview(plan.revision, crossVenue, acmiActivityId);
  assert.equal(revised.status, 'proposed');
  assert.equal((await engine.review.confirm(revised.proposal.id)).status, 'saved');
});

test('an unseen day and venues use the same checks, including transit waiting time', async () => {
  const plan = crossVenueWeekendSample();
  plan.constraints = { ...plan.constraints, allowedModes: ['walk', 'bus'] };
  const day = '2026-12-19';
  const at = (clock: string) => `${day}T${clock}:00+11:00`;
  plan.itinerary = [{ date: day, items: [
    { id: 'start', venueId: 'synthetic-origin', label: 'Start', kind: 'other', startsAt: at('10:00'), endsAt: at('10:45'), locked: true },
    { id: 'edit', venueId: 'synthetic-old', label: 'Original exhibition', kind: 'activity', startsAt: at('11:00'), endsAt: at('12:00') },
    { id: 'next', venueId: 'synthetic-new', label: 'Next meeting', kind: 'other', startsAt: at('12:20'), endsAt: at('12:40'), locked: true },
  ] }];
  const scope: ActivityScope = { day: 1, part: 'morning', venue: 'other' };
  const provider: ActivityProvider = { async lookup(query) {
    assert.equal(query.date, day);
    assert.equal(query.currentVenueId, 'synthetic-old');
    return { status: 'available', listings: [{
      id: 'other-exhibit', title: 'Synthetic exhibition', venueName: 'New venue', venueId: 'synthetic-new', day,
      runsFrom: day, runsThrough: day, opensAtMinute: 10 * 60, closesAtMinute: 17 * 60,
      sourceUrl: 'https://example.com/synthetic-fixture', verifiedAt: crossVenueVerifiedAt, entry: 'open',
      fare: { minorUnits: 0, currency: 'AUD', basis: 'adult' }, ticketNote: 'Synthetic fixture',
    }] };
  } };
  let lateBus = false;
  const routes: RouteProvider = { async lookup(query) {
    assert.equal(query.originId, 'synthetic-origin');
    assert.equal(query.destinationId, 'synthetic-new');
    assert.equal(query.serviceDate, day);
    assert.equal(query.readyAt, at('10:45'));
    assert(query.allowedModes.includes('bus'));
    return { status: 'available', evidence: { kind: 'synthetic', source: 'Synthetic bus timetable', serviceDate: day, checkedAt: crossVenueVerifiedAt },
      routes: [{ id: 'bus-on-arbitrary-service-date', modes: ['bus'], departure: at(lateBus ? '10:58' : '10:53'), arrival: at(lateBus ? '11:02' : '10:57') }] };
  } };
  const engine = connectActivityAdjustment(createPlanRevisions(plan), provider, now, routes);
  const { result } = await engine.agent.lookup(scope);
  assert.equal(result.status, 'options');
  assert.equal(result.options.length, 1);
  const { movement } = result.options[0];
  assert.equal(movement.kind, 'rerouted');
  const [first, second] = movement.connections;
  assert.equal(first.kind, 'route');
  assert.equal(first.candidate.waitMinutes, 8);
  assert.equal(first.candidate.totalMinutes, 12);
  assert.equal(second.kind, 'same_venue');

  lateBus = true;
  const late = await engine.agent.lookup(scope);
  assert.equal(late.result.status, 'options');
  assert.deepEqual(late.result.options, []);
  assert.equal(late.result.rejected[0].reason, 'inbound_overruns');
});
