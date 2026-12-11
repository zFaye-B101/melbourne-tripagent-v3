import assert from 'node:assert/strict';
import test from 'node:test';
import { openPlannerSession } from './browser-session.ts';
import { openBrowserState, temporaryBrowserStorage } from './browser-state.ts';
import type { Evidence, Route, RouteProvider, RouteQuery, RouteReply, TripPlan } from './contracts.ts';

const serviceDate = '2026-12-20';
const timeZone = 'Australia/Melbourne';
const at = (time: string) => `${serviceDate}T${time}+11:00`;
const evidence: Evidence = { kind: 'schedule', source: 'Timetable test double', serviceDate, checkedAt: '2026-12-10T08:00:00Z' };
const stop = { id: 'existing-visit', label: '已预约的参观', startsAt: at('08:30:00'), venueId: 'test-gallery' };
const journey: Route = {
  id: 'timetable-trip', modes: ['walk', 'tram'], departure: at('07:40:30'), arrival: at('08:15:18'),
  legs: [
    { mode: 'walk', from: 'Meeting point', to: 'First stop', departure: at('07:40:30'), arrival: at('07:42:00'), distanceMeters: 105 },
    { mode: 'tram', from: 'First stop', to: 'Second stop', departure: at('07:42:00'), arrival: at('08:10:00'),
      distanceMeters: 8000, tripId: 'test:one-ride', routeId: 'test:T1', routeName: 'T1' },
    { mode: 'walk', from: 'Second stop', to: 'Gallery', departure: at('08:10:00'), arrival: at('08:15:18'), distanceMeters: 300 },
  ],
};

function browserSession(firstStopStarts = stop.startsAt) {
  const plan: TripPlan = {
    id: 'live-outbound-case', revision: 3,
    constraints: { originId: 'test-meeting', destinationId: stop.venueId, serviceDate, timeZone, allowedModes: ['tram', 'walk'] },
    outbound: { readyAt: at('07:40:00'), route: journey, evidence },
    retainedItems: [stop],
    itinerary: [{ date: serviceDate, items: [{ ...stop, startsAt: firstStopStarts, endsAt: at('09:30:00'), kind: 'activity', locked: true }] }],
  };
  const recorded: RouteQuery[] = [];
  let unavailable: Extract<RouteReply, { status: 'unavailable' }>['reason'] | undefined;
  const source: RouteProvider = { async lookup(query) {
    recorded.push(query);
    return unavailable ? { status: 'unavailable', reason: unavailable } : {
      status: 'available', evidence, routes: Date.parse(query.readyAt) <= Date.parse(journey.departure) ? [journey] : [],
    };
  } };
  const storage = temporaryBrowserStorage();
  const browser = openBrowserState(storage);
  const saved = browser.newTrip(plan, { city: 'melbourne', trip: 'local_weekend', company: 'solo' });
  const session = openPlannerSession(browser, saved, source);
  return {
    browser, storage, saved, session, say: session.handleUserText, recorded,
    setUnavailable: (reason?: typeof unavailable) => { unavailable = reason; },
  };
}

test('rough departure and preferred duration compare the same vehicle without writing; a hard cap excludes the borderline option', async () => {
  const { say, browser, saved, recorded } = browserSession();
  const soft = await say('保留原目的地，七点半左右出发，最好四十五分钟内');
  assert.equal(soft.kind, 'lookup');
  assert.match(soft.message, /比用时偏好多 18 秒/);
  assert.match(soft.message, /乘同一班车，预计到达时间相同/);
  assert.deepEqual(recorded.map(({ readyAt }) => Date.parse(readyAt)), ['07:25:00', '07:30:00', '07:35:00'].map((time) => Date.parse(at(time))));
  assert(recorded.every(({ serviceDate: day, destinationId }) => day === serviceDate && destinationId === stop.venueId));
  assert.deepEqual(browser.readTrips().trips[0], saved);
  assert.equal((await say('确认保存')).kind, 'no_proposal');

  const hard = await say('去程对比7:30和7:35，必须45分钟内');
  assert.equal(hard.kind, 'lookup');
  assert.match(hard.message, /用时上限 45 分钟/);
  assert('windows' in hard);
  assert.equal(hard.windows?.[0]?.status, 'no_qualifying_route');
  assert.equal(hard.choices?.length, 1);
  assert.deepEqual(browser.readTrips().trips[0], saved);
});

test('the cap survives a request for a missing time, and an outage during confirmation cannot save the draft', async () => {
  const { say, browser, saved, storage, setUnavailable } = browserSession();
  assert.equal((await say('我想改到七点半左右出发，最多45分钟')).kind, 'clarify');
  const tooLong = await say('七点半');
  assert.equal(tooLong.kind, 'lookup');
  assert('windows' in tooLong);
  assert.equal(tooLong.windows?.[0]?.status, 'no_qualifying_route');
  const proposed = await say('改到07:35，其他安排照旧');
  assert.equal(proposed.kind, 'preview');
  assert.match(proposed.message, /本次上限 45 分钟/);
  assert.match(proposed.message, /已预约的参观/);
  assert.deepEqual(browser.readTrips().trips[0], saved);
  setUnavailable('provider_error');
  assert.match((await say('确认保存')).message, /预览仍在/);
  assert.deepEqual(browser.readTrips().trips[0], saved);
  setUnavailable();
  assert.equal((await say('确认保存')).kind, 'saved');
  const restored = openBrowserState(storage).readTrips().trips[0].plan;
  assert.equal(restored.revision, saved.plan.revision + 1);
  assert.equal(Date.parse(restored.outbound.readyAt), Date.parse(at('07:35:00')));
  assert.deepEqual(restored.itinerary, saved.plan.itinerary);
  assert.deepEqual(restored.constraints, saved.plan.constraints);
});

test('a route that misses the existing first stop is rejected; missing timetable coverage is reported separately', async () => {
  const { say, browser, saved, setUnavailable } = browserSession(at('08:12:00'));
  const late = await say('先查7:35出发的去程');
  assert('windows' in late);
  assert.equal(late.windows?.[0]?.status, 'no_qualifying_route');
  assert.match(late.message, /错过原安排/);
  setUnavailable('not_covered');
  const unknown = await say('先查7:38出发的去程');
  assert.match(unknown.message, /没有可用的路线数据，班次待核实/);
  assert.doesNotMatch(unknown.message, /已查候选中没有合格方案/);
  assert.equal((await say('确认保存')).kind, 'no_proposal');
  assert.deepEqual(browser.readTrips().trips[0], saved);
});
