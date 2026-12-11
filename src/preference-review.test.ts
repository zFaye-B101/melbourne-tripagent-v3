import assert from 'node:assert/strict';
import test from 'node:test';
import { openPlannerSession } from './browser-session.ts';
import { openBrowserState, temporaryBrowserStorage } from './browser-state.ts';
import type { BrowserStorage } from './browser-state.ts';
import { burgerId, mealWeekendSample, pizzaId } from './fixtures/fed-square-meals.ts';
import type { TripContext } from './meal-preferences.ts';

class TestBrowserStorage implements BrowserStorage {
  private entries = new Map<string, string>();
  failKey?: 'memory' | 'trips';
  getItem(key: string) { return this.entries.get(key) ?? null; }
  setItem(key: string, value: string) {
    if (key.endsWith(`:${this.failKey}`)) throw new Error('Quota reached');
    this.entries.set(key, value);
  }
}

const solo: TripContext = { city: 'melbourne', trip: 'local_weekend', company: 'solo' };
const guests: TripContext = { ...solo, company: 'with_guests' };
const askToRemember = '以后独自周末出游，每份主菜最多 30 澳元';
const search = '只换第二天的午餐，ACMI 展览不动';

function startup(storage = new TestBrowserStorage(), context = solo) {
  const browser = openBrowserState(storage);
  const directory = browser.readTrips();
  const active = directory.trips.find(({ plan }) => plan.id === directory.activeId) ?? browser.newTrip(mealWeekendSample(), context);
  return { storage, browser, planner: openPlannerSession(browser, active), active };
}

async function finishPreference(planner: ReturnType<typeof openPlannerSession>, request = askToRemember) {
  assert.equal((await planner.handleUserText(request)).kind, 'memory_preview');
  assert.equal((await planner.handleUserText('确认保存记忆')).kind, 'memory_saved');
}

async function mealChoices(planner: ReturnType<typeof openPlannerSession>, request = search) {
  const reply = await planner.handleUserText(request);
  assert.equal(reply.kind, 'lookup');
  assert('choices' in reply && reply.choices);
  return reply.choices.map((choice) => {
    assert('listing' in choice);
    return choice.listing.id;
  });
}

test('B shows the budget and exact scope but a plain itinerary confirmation or reload does not write memory', async () => {
  const { planner, storage, browser } = startup();
  const preview = await planner.handleUserText(askToRemember);
  assert.equal(preview.kind, 'memory_preview');
  assert.match(preview.message, /墨尔本 · 周末出游 · 独自出游/);
  assert.match(preview.message, /30\.00/);
  assert.match(preview.message, /未写入/);
  assert.equal((await planner.handleUserText('确认保存')).kind, 'memory_clarify');
  assert.deepEqual(browser.memory.read().records, []);
  assert.equal(planner.readPlan().revision, 1);

  const reopened = startup(storage);
  assert.equal((await reopened.planner.handleUserText('确认保存记忆')).kind, 'memory_clarify');
  assert.deepEqual(reopened.browser.memory.read().records, []);
  await finishPreference(reopened.planner);
  const again = startup(storage);
  assert.match((await again.planner.handleUserText('查看记忆')).message, /30\.00/);
  assert.equal(again.browser.memory.read().records.length, 1);
  assert.equal(again.planner.readPlan().revision, 1);
});

test('a later answer supplies the missing preference scope while the amount stays in the draft', async () => {
  const { planner, browser } = startup();
  const request = await planner.handleUserText('以后每份主菜最多 30 澳元');
  assert.equal(request.kind, 'memory_clarify');
  assert.match(request.message, /已收到金额.*30\.00/);
  const draft = await planner.handleUserText('独自周末出游');
  assert.equal(draft.kind, 'memory_preview');
  assert.match(draft.message, /拟保存.*30\.00/);
  assert.deepEqual(browser.memory.read().records, []);
  assert.equal((await planner.handleUserText('取消记忆修改')).kind, 'memory_cancelled');
  assert.deepEqual(browser.memory.read().records, []);
});

test('confirmed records influence other applicable trips, not this-trip exceptions, guests, or another browser', async () => {
  const { planner, browser, storage } = startup();
  assert.deepEqual(await mealChoices(planner), [pizzaId, burgerId]);
  await finishPreference(planner);
  assert.equal((await planner.handleUserText('就用第二道')).kind, 'clarify');
  assert.deepEqual(await mealChoices(planner), [pizzaId]);
  assert.deepEqual(await mealChoices(planner, '这次每人最多 33 澳元'), [pizzaId, burgerId]);
  const next = browser.newTrip(mealWeekendSample(), solo);
  assert.equal(startup(storage).active.plan.id, next.plan.id);
  assert.deepEqual(await mealChoices(openPlannerSession(browser, next)), [pizzaId]);
  assert.deepEqual(await mealChoices(openPlannerSession(browser, browser.newTrip(mealWeekendSample(), guests))), [pizzaId, burgerId]);
  const visitor = startup();
  assert.notEqual(visitor.browser.profileId, browser.profileId);
  assert.deepEqual(await mealChoices(visitor.planner), [pizzaId, burgerId]);
  assert.equal(browser.memory.read().records[0].budget.minorUnits, 3000);
});

test('the same trip uses its updated companions after reload and guest storage is isolated', async () => {
  const { planner, browser, storage } = startup();
  await finishPreference(planner);
  assert.deepEqual(await mealChoices(planner), [pizzaId]);
  assert.deepEqual(await mealChoices(planner, '这次我带朋友一起去'), [pizzaId, burgerId]);
  const reopened = startup(storage);
  assert.equal(reopened.active.context.company, 'with_guests');
  assert.deepEqual(await mealChoices(reopened.planner), [pizzaId, burgerId]);
  const guest = openBrowserState(temporaryBrowserStorage());
  const guestTrip = guest.newTrip(mealWeekendSample(), solo);
  assert.deepEqual(guest.memory.read().records, []);
  assert.deepEqual(await mealChoices(openPlannerSession(guest, guestTrip)), [pizzaId, burgerId]);
  assert.equal(browser.memory.read().records.length, 1);
});

test('changing, pausing and deleting a preference have distinct effects', async () => {
  const { planner, browser, storage } = startup();
  await finishPreference(planner);
  await planner.handleUserText('查看记忆');
  const edit = await planner.handleUserText('修改第1条记忆，每份主菜最多 36 澳元');
  assert.equal(edit.kind, 'memory_preview');
  assert.match(edit.message, /原来.*30\.00/);
  assert.match(edit.message, /拟保存.*36\.00/);
  assert.equal(browser.memory.read().records[0].budget.minorUnits, 3000);
  await planner.handleUserText('确认保存记忆');
  assert.equal(browser.memory.read().records.length, 1);
  assert.equal(browser.memory.read().records[0].budget.minorUnits, 3600);

  await planner.handleUserText('关闭长期记忆');
  assert.equal(startup(storage).browser.memory.read().enabled, false);
  assert.equal((await planner.handleUserText(askToRemember)).kind, 'memory_clarify');
  assert.equal(browser.memory.read().records.length, 1);
  await planner.handleUserText('查看记忆');
  const deletion = await planner.handleUserText('删除第1条记忆');
  assert.equal(deletion.kind, 'memory_preview');
  assert.equal((await planner.handleUserText('确认保存记忆')).kind, 'memory_clarify');
  assert.equal(browser.memory.read().records.length, 1);
  assert.equal((await planner.handleUserText('确认删除记忆')).kind, 'memory_saved');
  await planner.handleUserText('开启长期记忆');
  assert.deepEqual(browser.memory.read().records, []);
  assert.deepEqual(await mealChoices(startup(storage).planner), [pizzaId, burgerId]);
});

test('a memory preview displayed in another tab becomes stale after a newer confirmation', async () => {
  const { planner, storage, browser } = startup();
  const other = startup(storage);
  assert.equal((await planner.handleUserText(askToRemember)).kind, 'memory_preview');
  await finishPreference(other.planner, '以后独自周末出游，每份主菜最多 35 澳元');
  const old = await planner.handleUserText('确认保存记忆');
  assert.equal(old.kind, 'memory_clarify');
  assert.match(old.message, /已经变化/);
  assert.equal(browser.memory.read().records[0].budget.minorUnits, 3500);
});

test('a browser storage failure preserves both the saved memory and the preview to retry', async () => {
  const { planner, storage, browser } = startup();
  await planner.handleUserText(askToRemember);
  storage.failKey = 'memory';
  const notSaved = await planner.handleUserText('确认保存记忆');
  assert.equal(notSaved.kind, 'memory_unavailable');
  assert.match(notSaved.message, /未保存/);
  assert.deepEqual(browser.memory.read().records, []);
  storage.failKey = undefined;
  assert.equal((await planner.handleUserText('确认保存记忆')).kind, 'memory_saved');
  assert.equal(browser.memory.read().records.length, 1);
});

test('a confirmed meal change can be undone after reload while memory and other trips stay independent', async () => {
  const { planner, browser, storage, active } = startup();
  assert.deepEqual(browser.undoLastChange(active.plan.id, 1), { status: 'nothing_to_undo' });
  await finishPreference(planner);
  assert.deepEqual(await mealChoices(planner), [pizzaId]);
  assert.equal((await planner.handleUserText('就用这道')).kind, 'preview');
  storage.failKey = 'trips';
  assert.equal((await planner.handleUserText('确认保存')).kind, 'recheck_required');
  assert.equal(planner.readPlan().revision, 1);
  assert.equal(browser.readTrips().trips[0].plan.revision, 1);
  storage.failKey = undefined;
  assert.equal((await planner.handleUserText('确认保存')).kind, 'saved');
  const restored = startup(storage);
  assert.equal(restored.active.plan.id, active.plan.id);
  assert.equal(restored.planner.readPlan().revision, 2);
  assert.equal(restored.planner.readPlan().itinerary?.[1].items.find(({ kind }) => kind === 'meal')?.meal?.listingId, pizzaId);

  await finishPreference(restored.planner, '以后独自周末出游，每份主菜最多 35 澳元');
  const preferences = restored.browser.memory.read();
  const otherTrip = browser.newTrip(mealWeekendSample(), guests);
  assert.deepEqual(restored.browser.undoLastChange(active.plan.id, 1), { status: 'stale_revision' });

  storage.failKey = 'trips';
  assert.deepEqual(restored.browser.undoLastChange(active.plan.id, 2), { status: 'storage_error' });
  assert.deepEqual(restored.browser.readTrips().trips.find(({ plan }) => plan.id === active.plan.id), restored.active);
  storage.failKey = undefined;

  const undo = restored.browser.undoLastChange(active.plan.id, 2);
  assert.equal(undo.status, 'restored');
  assert.deepEqual(undo.trip.plan, { ...active.plan, revision: 3 });
  const reopened = openBrowserState(storage);
  const directory = reopened.readTrips();
  assert.deepEqual(directory.trips.find(({ plan }) => plan.id === active.plan.id), undo.trip);
  assert.deepEqual(directory.trips.find(({ plan }) => plan.id === otherTrip.plan.id), otherTrip);
  assert.deepEqual(reopened.memory.read(), preferences);
  assert.deepEqual(reopened.undoLastChange(active.plan.id, 3), { status: 'nothing_to_undo' });
});
