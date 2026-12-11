import assert from 'node:assert/strict';
import test from 'node:test';
import { openPlannerSession } from './browser-session.ts';
import { openBrowserState, temporaryBrowserStorage } from './browser-state.ts';
import type { RouteProvider, TripPlan } from './contracts.ts';
import { cbdInitialPlanner, cbdPlanningCatalogue, cbdPlanningRoutes, cbdProfile, cbdVerifiedAt, stPaulsId } from './fixtures/cbd-planning.ts';
import { mealWeekendSample, riverlandId } from './fixtures/fed-square-meals.ts';
import { createInitialConversation } from './initial-conversation.ts';
import { createInitialPlanner } from './initial-planner.ts';
import type { PlanningActivity, PlanningCatalogue } from './initial-planner.ts';
import type { MenuItem } from './meal-adjustment.ts';
import type { PlanBrief } from './plan-brief.ts';
import { createPreferenceReview } from './preference-review.ts';

const solo = { city: 'melbourne', trip: 'local_weekend', company: 'solo' } as const;

function pilot(build = cbdInitialPlanner()) {
  const storage = temporaryBrowserStorage();
  const browser = openBrowserState(storage);
  const original = browser.newTrip(mealWeekendSample(), solo);
  const talk = createInitialConversation(cbdProfile, build, browser.newTrip, browser.memory.read);
  return { storage, browser, original, say: talk.handleUserText };
}

function assertChained(plan: TripPlan) {
  assert(plan.itinerary);
  const allActivities = [];
  for (const [i, day] of plan.itinerary.entries()) {
    const departure = i > 0 ? day.departure : plan.outbound;
    assert(departure && day.connections);
    assert.equal(departure.evidence.serviceDate, day.date);
    assert(Date.parse(departure.route.arrival) <= Date.parse(day.items[0].startsAt));
    assert.equal(day.connections.length, day.items.length - 1);
    for (const [index, leg] of day.connections.entries()) {
      const from = day.items[index];
      const to = day.items[index + 1];
      assert.equal(leg.from.venueId, from.venueId);
      assert.equal(leg.to.venueId, to.venueId);
      if (leg.kind === 'route') {
        assert.equal(leg.candidate.evidence.serviceDate, day.date);
        assert(leg.candidate.totalMinutes <= (plan.constraints.maxConnectionMinutes ?? Infinity));
        assert(Date.parse(leg.candidate.route.departure) >= Date.parse(from.endsAt));
        assert(Date.parse(leg.candidate.route.arrival) <= Date.parse(to.startsAt));
      }
    }
    assert(day.items.every((item) => item.sourceUrl && item.fare));
    allActivities.push(...day.items.flatMap(({ activityId }) => activityId ? [activityId] : []));
  }
  assert.equal(new Set(allActivities).size, allActivities.length);
}

test('a fresh request keeps entered details, confirms exact conditions, and only saves a new trip after a separate confirmation', async () => {
  let searches = 0;
  const run = cbdInitialPlanner();
  const { say, storage, browser, original } = pilot(async (request) => { searches += 1; return run(request); });
  const prompt = await say('周末玩两天，带长辈');
  assert.equal(prompt.kind, 'need_details');
  assert.match(prompt.message, /2 天、与长辈同行/);
  assert.match(prompt.message, /从哪一天开始/);
  const day = await say('12 月 19 日');
  assert.match(day.message, /2026-12-19/);
  assert.doesNotMatch(day.message, /从哪一天开始/);
  const card = await say('联邦广场，每段不超过 15 分钟，每人一份主菜最多 30 澳元');
  assert.equal(card.kind, 'brief_preview');
  assert.match(card.message, /2026-12-19、2026-12-20/);
  assert.match(card.message, /本次要求.*30\.00/);
  assert.equal((await say('确认保存新行程')).kind, 'brief_preview');
  assert.equal(searches, 0);
  const generated = await say('确认生成行程');
  assert.equal(generated.kind, 'initial_preview');
  assert.match(generated.message, /第 2 天 · 2026-12-20/);
  assert.match(generated.message, /28\.60/);
  assert.doesNotMatch(generated.message, /芝士汉堡/);
  assert.equal(browser.readTrips().trips.length, 1);
  assert.equal(browser.readTrips().activeId, original.plan.id);

  const saved = await say('确认保存新行程');
  assert.equal(saved.kind, 'initial_saved');
  assert(saved.saved);
  assertChained(saved.saved.plan);
  assert.equal(saved.saved.plan.mealBudget?.minorUnits, 3000);
  assert.equal(saved.saved.context.company, 'with_guests');
  const reopened = openBrowserState(storage).readTrips();
  assert.equal(reopened.activeId, saved.saved.plan.id);
  assert.equal(reopened.trips.length, 2);
  assert.equal(searches, 2);

  const session = openPlannerSession(browser, saved.saved);
  const mealLookup = await session.handleUserText('只换第二天的午餐');
  assert.match(mealLookup.message, /已确认的行程条件：.*30\.00/);
  assert.match(mealLookup.message, /附加费后超出预算/);
  assert.match((await session.handleUserText('这次每人最多 33 澳元')).message, /芝士汉堡/);
  assert.equal((await session.handleUserText('就用这道')).kind, 'preview');
  assert.equal((await session.handleUserText('确认保存')).kind, 'saved');
  const adjusted = session.readPlan();
  assert.deepEqual(adjusted.itinerary?.[0], saved.saved.plan.itinerary?.[0]);
  assert.equal(adjusted.mealBudget?.minorUnits, 3000);
  assert(adjusted.retainedItems.some(({ label }) => label.includes('芝士汉堡')));
});

test('another covered weekend, origin, and departure time get a different verified plan', async () => {
  const { say } = pilot();
  const card = await say('12月12日玩一天，从圣保罗大教堂出发，11点出发，节奏轻松，只看免费展览');
  assert.equal(card.kind, 'brief_preview');
  assert.match(card.message, /圣保罗座堂集合点/);
  assert.match(card.message, /本次输入.*11:00 后出发/);
  assert.match(card.message, /每天一项活动和一顿午餐/);
  const proposal = await say('确认生成行程');
  assert.equal(proposal.kind, 'initial_preview');
  assert.match(proposal.message, /圣保罗座堂集合点 → 首站：11:00/);
  assert.doesNotMatch(proposal.message, /第 2 天/);
  const result = await say('确认保存新行程');
  assert(result.saved);
  assert.equal(result.saved.plan.constraints.originId, stPaulsId);
  assert.equal(result.saved.plan.itinerary?.[0].items.length, 2);
  assertChained(result.saved.plan);
});

test('flexible ordering avoids a long wait before lunch without forcing morning visits on a late start', async () => {
  const origin = cbdProfile.origins[0];
  const base = cbdPlanningRoutes();
  const routes: RouteProvider = { async lookup(query) {
    const result = await base.lookup(query);
    if (query.originId !== origin.id || result.status !== 'available') return result;
    const minutes = query.destinationId === riverlandId ? 1 : 12;
    const arrival = new Date(Date.parse(query.readyAt) + minutes * 60_000).toISOString();
    return { ...result, evidence: { ...result.evidence, kind: 'synthetic', source: 'Synthetic first-leg durations' },
      routes: result.routes.map((route) => ({ ...route, arrival })) };
  } };
  const makePlan = createInitialPlanner(cbdPlanningCatalogue(), routes, () => Date.parse(cbdVerifiedAt));
  const brief: PlanBrief = {
    dates: ['2026-12-19'], origin, timeZone: cbdProfile.timeZone, context: solo, companionLabel: '独自出游',
    startMinute: 600, endMinute: 1020, allowedModes: ['walk'], maxLegMinutes: 15, pace: 'relaxed', interests: ['screen'],
  };
  const morning = await makePlan(brief);
  assert.equal(morning.status, 'ready');
  assert.equal(morning.plan.itinerary?.[0].items[0].kind, 'activity');
  assertChained(morning.plan);
  const afternoon = await makePlan({ ...brief, startMinute: 735 });
  assert.equal(afternoon.status, 'ready');
  assert.equal(afternoon.plan.itinerary?.[0].items[0].kind, 'meal');
  assertChained(afternoon.plan);
});

test('unsupported dates or transport modes report the missing coverage rather than inventing an itinerary', async () => {
  const { say, browser } = pilot();
  assert.equal((await say('12月26日玩一天，联邦广场出发')).kind, 'brief_preview');
  const unknown = await say('确认生成行程');
  assert.equal(unknown.kind, 'planning_blocked');
  assert.match(unknown.message, /没有可用快照/);
  const tramCard = await say('改成 12月19日，只坐电车，每段步行不超过 15 分钟');
  assert.equal(tramCard.kind, 'brief_preview');
  assert.match(tramCard.message, /交通方式：电车；/);
  const unavailable = await say('确认生成行程');
  assert.equal(unavailable.kind, 'planning_blocked');
  assert.match(unavailable.message, /这些时间和交通约束/);
  assert.equal(browser.readTrips().trips.length, 1);
  const broadened = await say('步行也行');
  assert.equal(broadened.kind, 'brief_preview');
  assert.match(broadened.message, /交通方式：电车、步行/);
  assert.equal((await say('确认生成行程')).kind, 'initial_preview');
});

test('a harder condition survives unrelated follow-ups until the user resolves it', async () => {
  const { say } = pilot();
  assert.equal((await say('周末玩两天，带长辈，少走路')).kind, 'need_details');
  const still = await say('12月19日，从联邦广场出发');
  assert.equal(still.kind, 'need_details');
  assert.match(still.message, /每段交通最多多少分钟/);
  assert.equal((await say('确认生成行程')).kind, 'need_details');
  assert.equal((await say('每段不超过 15 分钟')).kind, 'brief_preview');

  const limited = await say('但必须去 Frankston');
  assert.equal(limited.kind, 'need_details');
  assert.equal((await say('想看看艺术展')).kind, 'need_details');
  assert.equal((await say('先按可核实的范围继续')).kind, 'brief_preview');
});

test('mealtime preference from matching history is disclosed and never silently changed after the brief is shown', async () => {
  const { say, browser } = pilot();
  const preferences = createPreferenceReview(browser.memory);
  const initial = preferences.stageBudget(solo, { currency: 'AUD', minorUnits: 3000, inclusive: true });
  assert.equal(initial.status, 'preview');
  assert.equal(preferences.confirm(initial.proposal.id).status, 'saved');

  const card = await say('本地周末独自出游，12月12日玩一天，联邦广场出发');
  assert.equal(card.kind, 'brief_preview');
  assert.match(card.message, /适用的历史偏好.*30\.00/);
  const edit = preferences.stageBudget(solo, { currency: 'AUD', minorUnits: 3400, inclusive: true });
  assert.equal(edit.status, 'preview');
  preferences.confirm(edit.proposal.id);
  const refresh = await say('确认生成行程');
  assert.equal(refresh.kind, 'brief_preview');
  assert.match(refresh.message, /适用的历史偏好.*34\.00/);
  assert.equal((await say('确认生成行程')).kind, 'initial_preview');
  assert.equal(browser.readTrips().trips.length, 1);
});

test('an offer change between preview and save requires a fresh confirmation', async () => {
  const base = cbdPlanningCatalogue();
  let changed = false;
  const source: PlanningCatalogue = { ...base, async lookup(date, zone) {
    const result = await base.lookup(date, zone);
    return result.status === 'available' && changed ? { ...result,
      meals: result.meals.map((entry) => ({ ...entry, menuMinorUnits: (entry.menuMinorUnits ?? 0) + 300 })),
    } : result;
  } };
  const { say, browser } = pilot(createInitialPlanner(source, cbdPlanningRoutes(), () => Date.parse(cbdVerifiedAt)));
  await say('12月19日玩一天，从联邦广场出发');
  assert.equal((await say('确认生成行程')).kind, 'initial_preview');
  changed = true;
  const revised = await say('确认保存新行程');
  assert.equal(revised.kind, 'initial_preview');
  assert.match(revised.message, /资料变化，尚未保存/);
  assert.equal(browser.readTrips().trips.length, 1);
  assert.equal((await say('确认保存新行程')).kind, 'initial_saved');
});

test('a different provider, dates and tram constraints can use a non-greedy combination across days', async () => {
  const dates = ['2027-02-20', '2027-02-21'];
  const checkedAt = '2027-02-18T01:00:00Z';
  const events = (date: string, names: string[]): PlanningActivity[] => names.map((name) => ({
    id: name, title: name, venueId: name, venueName: name, day: date, runsFrom: dates[0], runsThrough: dates[1],
    opensAtMinute: 600, closesAtMinute: 960, verifiedAt: checkedAt, entry: 'open',
    sourceUrl: 'https://example.org/synthetic-exhibit', ticketNote: 'Synthetic exhibit',
    fare: { currency: 'AUD', minorUnits: 0, basis: 'adult visit' }, visitMinutes: 60, interests: [],
  }));
  const lunch = (date: string): MenuItem => ({
    id: 'lunch-t', title: 'Synthetic lunch', venueId: 'dining-t', venueName: 'Dining T', dish: 'Synthetic plate', restaurantAddress: 'Other address',
    day: date, opensAtMinute: 690, closesAtMinute: 870, sourceUrl: 'https://example.org/synthetic-menu', verifiedAt: checkedAt,
    hoursUrl: 'https://example.org/synthetic-hours', termsUrl: 'https://example.org/synthetic-terms',
    note: 'Synthetic cuisine', menuMinorUnits: 1500, surchargeBps: 0, currency: 'AUD',
  });
  const source: PlanningCatalogue = { id: 'synthetic-only', lookup: async (date) => dates.includes(date)
    ? { status: 'available', activities: events(date, date === dates[0] ? ['A', 'B', 'C'] : ['A', 'D']), meals: [lunch(date)] }
    : { status: 'unverified' } };
  const routes: RouteProvider = { async lookup(query) {
    assert.deepEqual(query.allowedModes, ['tram']);
    assert(dates.includes(query.serviceDate));
    const arrive = (min: number) => new Date(Date.parse(query.readyAt) + min * 60_000).toISOString();
    return { status: 'available', evidence: { kind: 'synthetic', source: 'Synthetic tram data', serviceDate: query.serviceDate, checkedAt },
      routes: [{ id: `${query.originId}-${query.destinationId}`, modes: ['tram'], departure: arrive(2), arrival: arrive(7) }] };
  } };
  const brief: PlanBrief = {
    context: solo, companionLabel: 'Solo', dates, origin: { id: 'different-park', label: 'Different Park', aliases: [] }, timeZone: 'Australia/Melbourne',
    allowedModes: ['tram'], maxLegMinutes: 8, startMinute: 630, endMinute: 970, pace: 'balanced', interests: [],
  };
  const plan = await createInitialPlanner(source, routes, () => Date.parse(checkedAt))(brief);
  assert.equal(plan.status, 'ready');
  assert.deepEqual(plan.plan.itinerary?.map((day) => {
    assert(day.connections);
    assert(day.connections.every((link) => link.kind === 'route' && link.candidate.waitMinutes === 2));
    return day.items.filter(({ kind }) => kind === 'activity').map(({ activityId }) => activityId).sort();
  }), [['B', 'C'], ['A', 'D']]);
  assertChained(plan.plan);
});
