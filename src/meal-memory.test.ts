import assert from 'node:assert/strict';
import test from 'node:test';
import { burgerId, fedSquareMealReplay, mealVerifiedAt, mealWalkingReplay, mealWeekendSample, pizzaId } from './fixtures/fed-square-meals.ts';
import { fictionMealMemory } from './fixtures/meal-memory.ts';
import { connectMealAdjustment } from './meal-adjustment.ts';
import { createMealConversation } from './meal-conversation.ts';
import type { MealMemorySession } from './meal-preferences.ts';
import { createPlanRevisions } from './plan-revisions.ts';

const search = '只换第二天的午餐，换一家';
function session(id: string, memory?: MealMemorySession) {
  const revisions = createPlanRevisions({ ...mealWeekendSample(), id });
  const handler = createMealConversation(connectMealAdjustment(revisions, fedSquareMealReplay(), () => Date.parse(mealVerifiedAt), mealWalkingReplay()), memory);
  return handler.handleUserText;
}

test('a matching saved budget changes the search without another user instruction; an exception does not change the next session', async () => {
  const memory = fictionMealMemory();
  const before = structuredClone(memory);
  const without = await session('control')(search);
  assert.deepEqual(without.choices?.map(({ listing }) => listing.id), [pizzaId, burgerId]);
  const say = session('solo-weekend', memory);
  const matched = await say(search);
  assert.deepEqual(matched.choices?.map(({ listing }) => listing.id), [pizzaId]);
  assert.match(matched.message, /适用于这趟的历史偏好.*30\.00/);

  const exception = await say('这次每人不超过 33 澳元');
  assert.deepEqual(exception.choices?.map(({ listing }) => listing.id), [pizzaId, burgerId]);
  assert.match(exception.message, /本次条件.*33\.00/);
  const uncapped = await say('这次不限预算');
  assert.match(uncapped.message, /本次不限制主菜预算/);
  assert.deepEqual(uncapped.choices?.map(({ listing }) => listing.id), [pizzaId, burgerId]);
  assert.deepEqual(memory, before);

  const next = await session('another-trip', memory)(search);
  assert.deepEqual(next.choices?.map(({ listing }) => listing.id), [pizzaId]);
});

test('unknown context, guests, a short stay, another profile, or disabled memory do not get the solo weekend cap', async () => {
  const saved = fictionMealMemory();
  const contexts: MealMemorySession[] = [
    { ...saved, context: { ...saved.context, company: 'unknown' } },
    { ...saved, context: { ...saved.context, company: 'with_guests' } },
    { ...saved, context: { ...saved.context, trip: 'short_stay' } },
    { ...saved, profileId: 'different-visitor' },
    { ...saved, enabled: false },
    { ...saved, records: [] },
  ];
  for (const [i, memory] of contexts.entries()) {
    const res = await session(`different-context-${i}`, memory)(search);
    assert.deepEqual(res.choices?.map(({ listing }) => listing.id), [pizzaId, burgerId]);
    assert.doesNotMatch(res.message, /历史偏好/);
  }
});

test('explicit long-term wording does not become a one-trip override while the persistence behavior is undecided', async () => {
  const memory = fictionMealMemory();
  const before = structuredClone(memory);
  const say = session('uncommitted-preference', memory);
  await say(search);
  const request = await say('我以后独自出游时主菜预算都设成 33 澳元');
  assert.equal(request.kind, 'clarify');
  assert.match(request.message, /未来出行/);
  assert.deepEqual(memory, before);
  const repeated = await say(search);
  assert.deepEqual(repeated.choices?.map(({ listing }) => listing.id), [pizzaId]);
});

test('explicitly changing companions mid-conversation removes an inapplicable default without altering the profile', async () => {
  const memory = fictionMealMemory();
  const say = session('changing-context', memory);
  assert.deepEqual((await say(search)).choices?.map(({ listing }) => listing.id), [pizzaId]);
  const guests = await say('这次我带朋友一起去');
  assert.equal(guests.kind, 'lookup');
  assert.deepEqual(guests.choices?.map(({ listing }) => listing.id), [pizzaId, burgerId]);
  assert.doesNotMatch(guests.message, /历史偏好/);
  assert.equal(memory.context.company, 'solo');
});
