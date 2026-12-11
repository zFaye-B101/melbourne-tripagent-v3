import assert from 'node:assert/strict';
import test from 'node:test';
import { connectActivityAddition, previewAcmiDay } from './activity-addition.ts';
import { acmiCalendarUrl } from './activity-discovery.ts';
import type { DiscoverActivities } from './activity-discovery.ts';
import { browserCityRoutes } from './browser-session.ts';
import { openBrowserState, temporaryBrowserStorage } from './browser-state.ts';
import { AcmiCatalogue } from './cloud/acmi-catalogue.ts';
import { parseAcmiCalendar } from './cloud/acmi-source.ts';
import { createTripWorker } from './cloud/worker.ts';
import { mealWeekendSample } from './fixtures/fed-square-meals.ts';
import { createPlanRevisions } from './plan-revisions.ts';

const sampleDate = '2026-12-20';
const verifiedAt = '2026-12-11T05:43:12Z';
const weekend = { city: 'melbourne', trip: 'local_weekend', company: 'solo' } as const;

// Minimal representative markup from the public ACMI cards. Replacement records in tests are synthetic.
function exhibition({ title = 'Play On', slug = 'play-on', days = 'Mon 24 Aug 2026 – Sun 31 Jan 2027',
  end = '2027-01-31T10:00:00+11:00', free = true, status = '', online = false, category = 'Exhibition' } = {}) {
  const event = { '@type': 'ExhibitionEvent', name: title, url: `${acmiCalendarUrl}${slug}/`,
    startDate: '2026-08-24T10:00:00+10:00', endDate: end, isAccessibleForFree: free,
    eventAttendanceMode: `https://schema.org/${online ? 'Online' : 'Offline'}EventAttendanceMode`, location: { name: 'ACMI' },
    ...(status ? { eventStatus: `https://schema.org/${status}` } : {}),
  };
  return `<article class="event-card w-full"><a href="/whats-on/${slug}/"><div class="label event-type-label">${category}</div>
    <p class="text-sm mb-8">10am – 5pm</p><p class="heading heading--base--sm">${days}</p></a>
    <script type="application/ld+json">${JSON.stringify(event)}</script></article>`;
}

function page(...cards: string[]) {
  return `<main>${cards.join('')}</main><footer><p data-block-key="hpk0"><strong>Museum</strong><br>Open daily 10am – 5pm<br>Closed Christmas Day 25 Dec 2026</p></footer>`;
}

function catalogue(html = page(exhibition())) {
  let now = Date.parse(verifiedAt);
  let source = html;
  let hits = 0;
  const values = new Map<string, unknown>();
  const instance = new AcmiCatalogue({ storage: {
    async get<T>(key: string) { return values.get(key) as T | undefined; },
    async put<T>(key: string, value: T) { values.set(key, structuredClone(value)); },
  } }, {}, async (url) => {
    assert.equal(url, acmiCalendarUrl);
    hits++;
    return new Response(source);
  }, () => now);
  const worker = createTripWorker();
  const env = { ACTIVITY_CATALOGUE: { getByName: (name: string) => { assert.equal(name, 'acmi'); return instance; } } };
  const discover: DiscoverActivities = async (date) => (await worker.fetch(new Request(
    `https://tripagent.test/api/activity-discovery?${new URLSearchParams({ date })}`,
  ), env)).json();
  return { discover, now: () => now, hits: () => hits, worker, env, setSource(html: string) { source = html; },
    advance(instant: string) { now = Date.parse(instant); }, refresh: () => worker.scheduled({}, env) };
}

test('ACMI imports visitor-facing exhibit dates, known free admission, hours and closures', () => {
  const snapshot = parseAcmiCalendar(page(exhibition(), exhibition({ title: 'Making Memoir of a Snail', slug: 'making-memoir-of-a-snail',
    days: 'Thu 8 Aug 2024 – Thu 1 Jul 2027', category: 'Display' }),
  exhibition({ slug: 'priced', free: false }), exhibition({ slug: 'online', online: true }),
  exhibition({ slug: 'cancelled', status: 'EventCancelled' })), verifiedAt);
  assert.deepEqual(snapshot.closedDates, ['2026-12-25']);
  assert.deepEqual(snapshot.activities.map(({ id, runsThrough }) => [id, runsThrough]), [
    ['play-on', '2027-01-31'], ['making-memoir-of-a-snail', '2027-07-01'],
  ]);
  assert.equal(snapshot.activities[0].fare?.minorUnits, 0);
  assert.deepEqual([snapshot.activities[0].opensAtMinute, snapshot.activities[0].closesAtMinute], [600, 1020]);
});

test('a scheduled refresh publishes new source records beyond the demo dates and removes disappeared ones', async () => {
  const app = catalogue();
  await app.refresh();
  const initial = await app.discover('2027-01-02');
  assert.equal(initial.status, 'available');
  assert.deepEqual(initial.listings.map(({ id }) => id), ['play-on']);
  assert.equal((await app.discover('2026-12-25')).status, 'closed');
  assert.equal((await app.discover('2026-12-10')).status, 'past_date');

  app.advance('2026-12-12T16:00:00Z');
  app.setSource(page(exhibition({ title: 'New display (test)', slug: 'new-display', days: '2 Jan – 16 Jan 2027' })));
  await app.refresh();
  const updated = await app.discover('2027-01-02');
  assert.equal(updated.status, 'available');
  assert.equal(updated.checkedAt, '2026-12-12T16:00:00.000Z');
  assert.deepEqual(updated.listings.map(({ id }) => id), ['new-display']);
  const beforeNew = await app.discover(sampleDate);
  assert.equal(beforeNew.status, 'available');
  assert.deepEqual(beforeNew.listings, []);
  assert.equal(app.hits(), 2);
});

test('cold queries coalesce and a failed refresh leaves only the last still-current evidence visible', async () => {
  const app = catalogue();
  const [a, b] = await Promise.all([app.discover(sampleDate), app.discover('2027-01-02')]);
  assert.equal(a.status, 'available');
  assert.equal(b.status, 'available');
  assert.equal(app.hits(), 1);
  app.advance('2026-12-12T16:00:00Z');
  app.setSource('<html>Unavailable</html>');
  await assert.rejects(app.refresh(), /refresh failed/);
  const cached = await app.discover(sampleDate);
  assert.equal(cached.status, 'available');
  assert.equal(cached.updateFailed, true);
  assert.equal(cached.checkedAt, new Date(verifiedAt).toISOString());
  app.advance('2026-12-19T05:43:13Z');
  assert.equal((await app.discover(sampleDate)).status, 'unavailable');
  const hits = app.hits();
  assert.equal((await app.discover(sampleDate)).status, 'unavailable');
  assert.equal(app.hits(), hits);
  const forced = await app.worker.fetch(new Request('https://tripagent.test/api/activity-discovery', { method: 'POST' }), app.env);
  assert.equal(forced.status, 405);
});

test('a discovered exhibition can be previewed, saved once and undone in the real sample itinerary', async () => {
  const app = catalogue();
  const storage = temporaryBrowserStorage();
  const browser = openBrowserState(storage);
  const saved = browser.newTrip(mealWeekendSample(), weekend);
  const revisions = createPlanRevisions(saved.plan, browser.writePlan);
  const addition = connectActivityAddition(revisions, app.discover, browserCityRoutes(), app.now);
  const preview = await addition.preview(sampleDate, 'play-on');
  assert.equal(preview.status, 'proposed');
  assert.deepEqual(revisions.read(), saved.plan);
  assert.equal(preview.proposal.item.startsAt, '2026-12-20T05:00:00.000Z');
  assert.equal(preview.proposal.item.endsAt, '2026-12-20T05:30:00.000Z');
  const [first, again] = await Promise.all([addition.confirm(preview.proposal.id), addition.confirm(preview.proposal.id)]);
  assert.deepEqual([first.status, again.status].sort(), ['already_saved', 'saved']);
  const plan = revisions.read();
  assert.equal(plan.revision, 2);
  assert.deepEqual(plan.itinerary?.[0], saved.plan.itinerary?.[0]);
  assert.deepEqual(plan.itinerary?.[1].items.slice(0, -1), saved.plan.itinerary?.[1].items);
  assert.equal(plan.itinerary?.[1].items.at(-1)?.activityId, 'play-on');
  assert.equal((await addition.preview(sampleDate, 'play-on')).status, 'already_added');
  const reopened = openBrowserState(storage);
  const undone = reopened.undoLastChange(saved.plan.id, plan.revision);
  assert.equal(undone.status, 'restored');
  assert.deepEqual(undone.trip.plan, { ...saved.plan, revision: 3 });
});

test('“ready” previews cannot save after a refresh withdraws the selected exhibit', async () => {
  const app = catalogue();
  const revisions = createPlanRevisions(mealWeekendSample());
  const add = connectActivityAddition(revisions, app.discover, browserCityRoutes(), app.now);
  const draft = await add.preview(sampleDate, 'play-on');
  assert.equal(draft.status, 'proposed');
  app.advance('2026-12-12T16:00:00Z');
  app.setSource(page(exhibition({ slug: 'other-display' })));
  await app.refresh();
  assert.equal((await add.confirm(draft.proposal.id)).status, 'offer_changed');
  assert.equal(revisions.revision(), 1);
});

test('a date outside the sample can produce a new confirmed-day proposal with the mapped ACMI walk', async () => {
  const app = catalogue();
  const january = '2027-01-02';
  const draft = await previewAcmiDay(january, 'play-on', app.discover, undefined, app.now);
  assert.equal(draft.status, 'ready');
  assert.equal(draft.plan.itinerary?.[0].date, january);
  assert.equal(draft.plan.itinerary?.[0].items[0].activityId, 'play-on');
  assert.equal(draft.plan.itinerary?.[0].items[0].startsAt, new Date(`${january}T10:05:00+11:00`).toISOString());
  assert.equal(draft.plan.outbound.evidence.kind, 'walking_snapshot');
  assert.equal(draft.plan.outbound.evidence.serviceDate, january);
});
