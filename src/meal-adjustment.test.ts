import assert from 'node:assert/strict';
import test from 'node:test';
import { connectActivityAdjustment } from './activity-adjustment.ts';
import { createActivityConversation } from './activity-conversation.ts';
import { createOutboundConversation } from './conversation.ts';
import { crossVenueActivityReplay } from './fixtures/acmi-activities.ts';
import { burgerId, fedSquareMealReplay, mealVerifiedAt, mealWalkingReplay, mealWeekendSample, pizzaId, riverlandId } from './fixtures/fed-square-meals.ts';
import { frankstonReplay } from './fixtures/frankston.ts';
import { connectMealAdjustment } from './meal-adjustment.ts';
import type { MealProvider, MealScope, MenuItem } from './meal-adjustment.ts';
import { createMealConversation } from './meal-conversation.ts';
import { connectOutboundAdjustment } from './outbound-adjustment.ts';
import { createPlanRevisions } from './plan-revisions.ts';
import { createTripConversation } from './trip-conversation.ts';

const clock = () => Date.parse(mealVerifiedAt);
const lunch: MealScope = { day: 2, part: 'all', period: 'lunch' };
const upTo30 = { currency: 'AUD', minorUnits: 3000, inclusive: true } as const;

function combinedSession() {
  const plan = mealWeekendSample();
  const book = createPlanRevisions(plan);
  const meal = createMealConversation(connectMealAdjustment(book, fedSquareMealReplay(), clock, mealWalkingReplay()));
  const activity = createActivityConversation(connectActivityAdjustment(book, crossVenueActivityReplay(), clock));
  const outbound = createOutboundConversation(connectOutboundAdjustment(book, frankstonReplay()), { destinationNames: ['Frankston'] });
  const { handleUserText: say } = createTripConversation(outbound, activity, 'outbound', book.revision, meal);
  return { plan, book, say };
}

test('a lunch replacement retains the budget across clarification and saves only the chosen meal and its two walks', async () => {
  const { plan, book, say } = combinedSession();
  assert.equal((await say('帮我换午饭，换一家，最多 30 澳元')).kind, 'clarify');
  const found = await say('第二天，ACMI 的展览不动');
  assert.equal(found.kind, 'lookup');
  assert.match(found.message, /28\.60/);
  assert.match(found.message, /10% 附加费/);
  assert.match(found.message, /菜?单：https:\/\/riverlandbar\.com\.au/);
  assert.match(found.message, /12:53 到/);
  assert.match(found.message, /13:49 到/);
  assert.doesNotMatch(found.message, /芝士汉堡/);
  assert.equal((await say('确认保存')).kind, 'no_proposal');

  const preview = await say('换成玛格丽塔披萨');
  assert.equal(preview.kind, 'preview');
  assert.match(preview.message, /32\.00 → AUD\s+28\.60/);
  assert.match(preview.message, /-AUD\s+3\.40/);
  assert.match((await say('这道菜的价格是多少？')).message, /这项替换仍在预览中/);
  assert.deepEqual(book.read(), plan);
  assert.equal((await say('确认保存')).kind, 'saved');
  const saved = book.read();
  const [dayOne, original] = plan.itinerary!;
  const dayTwo = saved.itinerary![1];
  assert.equal(saved.revision, 2);
  assert.deepEqual(saved.itinerary![0], dayOne);
  assert.deepEqual(saved.outbound, plan.outbound);
  assert.deepEqual(dayTwo.items.filter((x) => x.kind !== 'meal'), original.items.filter((x) => x.kind !== 'meal'));
  const before = original.items.find((x) => x.kind === 'meal')!;
  const meal = dayTwo.items.find((x) => x.kind === 'meal')!;
  assert.deepEqual([meal.id, meal.startsAt, meal.endsAt], [before.id, before.startsAt, before.endsAt]);
  assert.equal(meal.venueId, riverlandId);
  assert.equal(meal.meal?.listingId, pizzaId);
  assert.equal(meal.fare?.minorUnits, 2860);
  assert.equal(dayTwo.connections?.length, 2);
  assert.deepEqual(dayTwo.connections?.map((link) => {
    assert.equal(link.kind, 'route');
    assert.equal(link.candidate.evidence.kind, 'walking_snapshot');
    assert((link.candidate.route.geometry?.length ?? 0) > 2);
    return [link.candidate.route.distanceMeters, link.candidate.totalMinutes];
  }), [[154.4, 3], [244.2, 4]]);
});

test('date, kitchen window, freshness and mandatory surcharge all constrain meal eligibility', async () => {
  const plan = mealWeekendSample();
  const old = plan.itinerary![1].items.find((item) => item.kind === 'meal')!;
  const real = await fedSquareMealReplay().lookup({ date: '2026-12-20', timeZone: plan.constraints.timeZone, currentVenueId: old.venueId });
  assert.equal(real.status, 'available');
  const pizza = real.listings.find(({ id }) => id === pizzaId)!;
  const cases: MenuItem[] = [
    ...real.listings,
    { ...pizza, id: 'missing-fees', surchargeBps: undefined },
    { ...pizza, id: 'weekday-offer', day: '2026-12-18' },
    { ...pizza, id: 'expired-menu', verifiedAt: new Date(clock() - 7 * 86_400_000 - 1).toISOString() },
    { ...pizza, id: 'kitchen-closed', closesAtMinute: 13 * 60 + 15 },
  ];
  const engine = connectMealAdjustment(createPlanRevisions(plan), { lookup: async () => ({ status: 'available', listings: cases }) }, clock, mealWalkingReplay());
  const check = await engine.agent.lookup({ ...lunch, budget: upTo30 });
  assert.equal(check.result.status, 'options');
  assert.deepEqual(check.result.options.map(({ id }) => id), [pizzaId]);
  assert.deepEqual(check.result.rejected.map(({ id, reason }) => [id, reason]), [
    ['transport-sunday-roast', 'already_scheduled'], [burgerId, 'over_budget'], ['missing-fees', 'missing_fields'],
    ['weekday-offer', 'wrong_date'], ['expired-menu', 'stale_evidence'], ['kitchen-closed', 'outside_open_hours'],
  ]);
  const exact = await engine.agent.lookup({ ...lunch, budget: { ...upTo30, minorUnits: 2860, inclusive: false } });
  assert.equal(exact.result.status, 'options');
  assert.deepEqual(exact.result.options, []);
});

test('a price change during confirmation does not commit the older dish quote or lose the budget cap', async () => {
  const plan = mealWeekendSample();
  const base = fedSquareMealReplay();
  let priceChanged = false;
  const provider: MealProvider = { async lookup(query) {
    const reply = await base.lookup(query);
    return reply.status === 'available' && priceChanged ? { ...reply, listings: reply.listings.map((item) => item.id === pizzaId
      ? { ...item, menuMinorUnits: 2900 } : item) } : reply;
  } };
  const engine = connectMealAdjustment(createPlanRevisions(plan), provider, clock, mealWalkingReplay());
  const draft = await engine.agent.preview(plan.revision, { ...lunch, budget: upTo30 }, pizzaId);
  assert.equal(draft.status, 'proposed');
  priceChanged = true;
  const result = await engine.review.confirm(draft.proposal.id);
  assert.equal(result.status, 'recheck_required');
  assert.equal(result.reason, 'offer_changed');
  assert.equal(result.result.status, 'options');
  assert.deepEqual(result.result.rejected.map(({ reason }) => reason), ['over_budget']);
  assert.equal(engine.review.pending(), null);
  assert.deepEqual(engine.readPlan(), plan);
});

test('a later dish swap at the same restaurant keeps the saved walks', async () => {
  const plan = mealWeekendSample();
  const book = createPlanRevisions(plan);
  const engine = connectMealAdjustment(book, fedSquareMealReplay(), clock, mealWalkingReplay());
  const first = await engine.agent.preview(1, lunch, pizzaId);
  assert.equal(first.status, 'proposed');
  const earlier = await engine.review.confirm(first.proposal.id);
  assert.equal(earlier.status, 'saved');
  const second = await engine.agent.preview(2, { ...lunch, venue: 'same' }, burgerId);
  assert.equal(second.status, 'proposed');
  assert.equal(second.proposal.listing.movement.kind, 'unchanged');
  const next = await engine.review.confirm(second.proposal.id);
  assert.equal(next.status, 'saved');
  const old = earlier.plan.itinerary![1].connections!;
  const links = next.plan.itinerary![1].connections!;
  assert.deepEqual(links.map((link) => 'candidate' in link ? link.candidate : null), old.map((link) => 'candidate' in link ? link.candidate : null));
  assert(links[0].to.label.includes('芝士汉堡') && links[1].from.label.includes('芝士汉堡'));
});

test('switching to outbound from a meal preview cancels the meal confirmation context', async () => {
  const { plan, book, say } = combinedSession();
  assert.equal((await say('把第二天的午餐换一家，一份主菜不超过 30 澳元')).kind, 'lookup');
  assert.equal((await say('就用这道')).kind, 'preview');
  assert.equal((await say('查九点的去程')).kind, 'lookup');
  assert.equal((await say('确认保存')).kind, 'no_proposal');
  assert.deepEqual(book.read(), plan);
});
