import assert from 'node:assert/strict';
import test from 'node:test';
import { createActivityConversation } from './activity-conversation.ts';
import { connectActivityAdjustment } from './activity-adjustment.ts';
import type { ActivityListing, ActivityProvider, ActivityScope } from './activity-adjustment.ts';
import { createOutboundConversation } from './conversation.ts';
import { frankstonReplay, frankstonStarts } from './fixtures/frankston.ts';
import { ngvActivityReplay, ngvVerifiedAt, weekendSample } from './fixtures/ngv-activities.ts';
import { connectOutboundAdjustment } from './outbound-adjustment.ts';
import { createPlanRevisions } from './plan-revisions.ts';
import { createTripConversation } from './trip-conversation.ts';

const afternoon: ActivityScope = { day: 2, part: 'afternoon' };
const now = () => Date.parse(ngvVerifiedAt);

test('a same-venue activity replaces exactly one slot, comparing an equivalent adult fare', async () => {
  const original = weekendSample();
  const revisions = createPlanRevisions(original);
  const run = connectActivityAdjustment(revisions, ngvActivityReplay(), now);
  const lookup = await run.agent.lookup(afternoon);
  assert.equal(lookup.result.status, 'options');
  assert.deepEqual(lookup.result.options.map((item) => item.id), ['passage', 'plant-life']);
  assert.deepEqual(run.readPlan(), original);

  const draft = await run.agent.preview(lookup.revision, afternoon, 'passage');
  assert.equal(draft.status, 'proposed');
  assert.equal(draft.proposal.fareChange.status, 'comparable');
  assert.equal(draft.proposal.fareChange.deltaMinorUnits, -3500);
  assert.equal(draft.proposal.before.startsAt, draft.proposal.after.startsAt);
  assert.equal(draft.proposal.before.endsAt, draft.proposal.after.endsAt);
  assert.equal(draft.proposal.before.venueId, draft.proposal.after.venueId);
  assert.deepEqual(run.readPlan(), original);
  draft.proposal.after.label = 'Altered copy';

  const saved = await run.review.confirm(draft.proposal.id);
  assert.equal(saved.status, 'saved');
  assert.equal(saved.plan.revision, 2);
  assert.equal(saved.plan.itinerary?.[1].items.find((item) => item.id === 'gallery')?.activityId, 'passage');
  const expected = structuredClone(original);
  const item = expected.itinerary![1].items.find((entry) => entry.id === 'gallery')!;
  Object.assign(item, { activityId: 'passage', label: 'Passage: The Art of Atong Atem', fare: lookup.result.options[0].fare,
    ticketNote: lookup.result.options[0].ticketNote, sourceUrl: lookup.result.options[0].sourceUrl });
  assert.deepEqual(saved.plan, { ...expected, revision: 2 });
  assert.deepEqual(await run.review.confirm(draft.proposal.id), { status: 'already_saved', revision: 2 });
});

test('multiple afternoon slots are listed explicitly; selecting a locked item never queries or modifies it', async () => {
  const plan = weekendSample();
  const second = plan.itinerary![1];
  plan.itinerary = [plan.itinerary![0], { ...second, items: [...second.items, {
    id: 'extra', label: '已锁定的讲解', kind: 'activity', venueId: 'fed-square', startsAt: '2026-12-20T16:00:00+11:00',
    endsAt: '2026-12-20T16:30:00+11:00', locked: true,
  }] }];
  const engine = connectActivityAdjustment(createPlanRevisions(plan), { lookup: async () => { throw new Error('not used for locked slots'); } }, now);
  const multiple = await engine.agent.lookup(afternoon);
  assert.equal(multiple.result.status, 'choose_target');
  assert.deepEqual(multiple.result.items.map((item) => item.id), ['gallery', 'extra']);
  assert.equal((await engine.agent.lookup({ ...afternoon, itemId: 'extra' })).result.status, 'locked');
  assert.equal((await engine.agent.lookup({ day: 1, part: 'all' })).result.status, 'locked');
  assert.equal(engine.review.pending(), null);
  assert.deepEqual(engine.readPlan(), plan);
});

test('candidate filtering separates unavailable dates, hours, price and unresolved travel', async () => {
  const baseline = await ngvActivityReplay().lookup({ date: '2026-12-20', currentVenueId: 'ngv-australia-fed-square-entrance', timeZone: 'Australia/Melbourne' });
  assert.equal(baseline.status, 'available');
  const valid = baseline.listings[0];
  const paid = { ...valid.fare!, minorUnits: 1000 };
  const options: ActivityListing[] = [
    valid,
    { ...valid, id: 'unpriced', title: 'Unpriced', fare: undefined },
    { ...valid, id: 'stale', title: 'Stale', verifiedAt: new Date(now() - 7 * 86_400_000 - 1).toISOString() },
    { ...valid, id: 'not-running', title: 'Not running', runsThrough: '2026-12-19' },
    { ...valid, id: 'after-hours', title: 'Closes too early', closesAtMinute: 14 * 60 + 30 },
    { ...valid, id: 'other-venue', title: 'Other venue', venueId: 'different-address' },
    { ...valid, id: 'timed', title: 'Unverified entry time', entry: 'timed', timedEntry: [] },
    { ...valid, id: 'paid', title: 'Paid', fare: paid },
    { ...valid, id: 'at-threshold', title: 'Exactly seven days', verifiedAt: new Date(now() - 7 * 86_400_000).toISOString() },
  ];
  const provider: ActivityProvider = { lookup: async () => ({ status: 'available', listings: options }) };
  const run = connectActivityAdjustment(createPlanRevisions(weekendSample()), provider, now);
  const lookup = await run.agent.lookup({ ...afternoon, freeOnly: true });
  assert.equal(lookup.result.status, 'options');
  assert.deepEqual(lookup.result.options.map((o) => o.id), ['passage', 'at-threshold']);
  assert.deepEqual(lookup.result.rejected.map((o) => o.reason), [
    'missing_fields', 'stale_evidence', 'wrong_date', 'outside_open_hours', 'connection_unverified', 'requires_timed_entry', 'not_free',
  ]);
  assert.equal((await run.agent.preview(1, afternoon, 'other-venue')).status, 'selection_unavailable');
  assert.equal(run.readPlan().revision, 1);
});

test('a changed price invalidates the activity preview before saving', async () => {
  let changed = false;
  const base = ngvActivityReplay();
  const provider: ActivityProvider = { async lookup(query) {
    const result = await base.lookup(query);
    return changed && result.status === 'available' ? { ...result, listings: result.listings.map((entry) => entry.id === 'passage'
      ? { ...entry, ticketNote: 'Revised fixture', fare: { ...entry.fare!, minorUnits: 500 } } : entry) } : result;
  } };
  const original = weekendSample();
  const run = connectActivityAdjustment(createPlanRevisions(original), provider, now);
  const proposed = await run.agent.preview(1, afternoon, 'passage');
  assert.equal(proposed.status, 'proposed');
  changed = true;
  const answer = await run.review.confirm(proposed.proposal.id);
  assert.equal(answer.status, 'recheck_required');
  assert.equal(answer.reason, 'offer_changed');
  assert.equal(run.review.pending(), null);
  assert.deepEqual(run.readPlan(), original);
});

test('outbound and activity use the same revision and at most one active proposal', async () => {
  const book = createPlanRevisions(weekendSample());
  const outbound = connectOutboundAdjustment(book, frankstonReplay());
  const activity = connectActivityAdjustment(book, ngvActivityReplay(), now);
  const earlier = await outbound.agent.preview({ baseRevision: 1, readyAt: frankstonStarts.morning, routeId: 'f-0907' });
  assert.equal(earlier.status, 'proposed');
  const later = await activity.agent.preview(1, afternoon, 'plant-life');
  assert.equal(later.status, 'proposed');
  assert.equal(outbound.review.pending(), null);
  assert.equal((await outbound.review.confirm(earlier.proposal.id)).status, 'not_pending');
  assert.equal((await activity.review.confirm(later.proposal.id)).status, 'saved');
  assert.equal(outbound.readPlan().revision, 2);
  assert.equal((await outbound.agent.preview({ baseRevision: 1, readyAt: frankstonStarts.morning, routeId: 'f-0907' })).status, 'stale_revision');
  assert.equal(outbound.readPlan().outbound.readyAt, frankstonStarts.original);
});

test('one conversation can switch from outbound to one afternoon activity, inspect, preview and save', async () => {
  const book = createPlanRevisions(weekendSample());
  const outbound = createOutboundConversation(connectOutboundAdjustment(book, frankstonReplay()), {
    destinationNames: ['Frankston'], comparisonStarts: Object.values(frankstonStarts),
  });
  const activity = createActivityConversation(connectActivityAdjustment(book, ngvActivityReplay(), now));
  const { handleUserText: say } = createTripConversation(outbound, activity, 'outbound', book.revision);
  assert.equal((await say('查九点的去程')).kind, 'lookup');
  assert.equal((await say('就用这个')).kind, 'preview');
  const options = await say('第一天和午餐别动，只换第二天下午的一项活动');
  assert.equal(options.kind, 'lookup');
  assert.match(options.message, /2026-12-20/);
  assert.match(options.message, /Passage/);
  assert.equal((await say('确认保存')).kind, 'no_proposal');
  const detail = await say('看看第2项的票价');
  assert.equal(detail.kind, 'lookup');
  assert.match(detail.message, /Plant Life/);
  assert.doesNotMatch(detail.message, /1\. Passage/);
  const draft = await say('就用这一条');
  assert.equal(draft.kind, 'preview');
  assert.match(draft.message, /Margaret Preston → Plant Life/);
  assert.match(draft.message, /35\.00/);
  assert.equal(book.read().revision, 1);
  assert.equal((await say('可以')).kind, 'awaiting_confirmation');
  assert.equal((await say('确认保存')).kind, 'saved');
  assert.deepEqual(book.read().outbound, weekendSample().outbound);
  assert.equal(book.read().itinerary?.[1].items.find((item) => item.id === 'gallery')?.activityId, 'plant-life');
});

test('the same activity action works on another day, venue and slot, preserving the other day', async () => {
  const plan = weekendSample();
  const day2 = structuredClone(plan.itinerary![1]);
  const date = '2026-12-19';
  plan.itinerary = [{ date, items: [{
    id: 'museum', kind: 'activity', label: 'Original synthetic activity', venueId: 'synthetic-museum',
    startsAt: `${date}T10:15:00+11:00`, endsAt: `${date}T11:05:00+11:00`,
  }] }, day2];
  const provider: ActivityProvider = { async lookup(query) {
    assert.equal(query.date, date);
    assert.equal(query.currentVenueId, 'synthetic-museum');
    return { status: 'available', listings: [{
      id: 'paper-exhibition', title: 'Paper Exhibition (synthetic)', venueId: 'synthetic-museum', venueName: 'Synthetic Museum',
      runsFrom: date, runsThrough: date, day: date, opensAtMinute: 10 * 60, closesAtMinute: 12 * 60,
      sourceUrl: 'https://example.com/synthetic-fixture', verifiedAt: ngvVerifiedAt, fare: { minorUnits: 0, currency: 'AUD', basis: 'adult' },
      ticketNote: 'Synthetic free entry', entry: 'open',
    }] };
  } };
  const engine = connectActivityAdjustment(createPlanRevisions(plan), provider, now);
  const { handleUserText: say } = createActivityConversation(engine);
  assert.equal((await say('只换第一天上午的活动')).kind, 'lookup');
  assert.equal((await say('就选这个')).kind, 'preview');
  assert.equal((await say('确认保存')).kind, 'saved');
  assert.equal(engine.readPlan().itinerary?.[0].items[0].activityId, 'paper-exhibition');
  assert.deepEqual(engine.readPlan().itinerary?.[1], day2);
});
