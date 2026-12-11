import type { ActivityProvider } from '../activity-adjustment.ts';
import type { RouteProvider } from '../contracts.ts';
import { createInitialPlanner } from '../initial-planner.ts';
import type { PlanningActivity, PlanningCatalogue } from '../initial-planner.ts';
import type { MealProvider } from '../meal-adjustment.ts';
import type { PlanningProfile } from '../plan-brief.ts';
import { createWalkingSnapshotProvider } from '../replay-provider.ts';
import { acmiExhibit, acmiVenueId, fedSquareId, stateLibraryId } from './acmi-activities.ts';
import { fedSquareMealReplay, riverlandId } from './fed-square-meals.ts';
import { ngvActivityReplay, ngvVenueId } from './ngv-activities.ts';
import walkCapture from './cbd-walk-2026-12-10.json' with { type: 'json' };

export const cbdCatalogueId = 'verified-melbourne-cbd-weekends-dec-2026';
export const stPaulsId = 'st-pauls-cathedral-public-pin';
export const cbdVerifiedAt = walkCapture.checkedAt;
const dates = new Set(walkCapture.serviceDates);
const timeZone = walkCapture.timeZone;

export const cbdProfile: PlanningProfile = {
  city: 'melbourne', timeZone, today: '2026-12-10', availableDates: walkCapture.serviceDates,
  origins: [
    { id: fedSquareId, label: '联邦广场集合点', aliases: ['联邦广场', 'Fed Square', 'Federation Square'] },
    { id: stPaulsId, label: '圣保罗座堂集合点', aliases: ['圣保罗座堂', '圣保罗大教堂', '圣保罗教堂', "St Paul's Cathedral"] },
  ],
};

const screen: PlanningActivity = {
  ...acmiExhibit, id: 'story-of-the-moving-image', title: 'The Story of the Moving Image', room: 'Gallery 1',
  runsFrom: '2026-12-12', runsThrough: '2026-12-20', verifiedAt: cbdVerifiedAt,
  sourceUrl: 'https://www.acmi.net.au/whats-on/story-of-the-moving-image-exhibition/',
  ticketNote: 'ACMI 免费常设展；这份回放仅为核实的周末排程', visitMinutes: 65, interests: ['screen'],
};
const books: PlanningActivity = {
  id: 'world-of-the-book-2026', title: 'World of the Book', venueName: 'State Library Victoria', venueId: stateLibraryId,
  day: '2026-12-20', opensAtMinute: 600, closesAtMinute: 1080, runsFrom: '2026-07-04', runsThrough: '2027-04-11',
  verifiedAt: cbdVerifiedAt, sourceUrl: 'https://www.slv.vic.gov.au/exhibitions/wotb-2026/',
  fare: { currency: 'AUD', minorUnits: 0, basis: 'one adult admission for this visit' }, ticketNote: '州立图书馆免费展览',
  entry: 'open', visitMinutes: 60, interests: ['books'],
};

export function cbdPlanningCatalogue(): PlanningCatalogue {
  const ngv = ngvActivityReplay();
  const restaurants = fedSquareMealReplay();
  return { id: cbdCatalogueId, async lookup(date, zone) {
    if (zone !== timeZone || !dates.has(date)) return { status: 'unverified' };
    const [gallery, menu] = await Promise.all([
      ngv.lookup({ date: '2026-12-20', timeZone, currentVenueId: ngvVenueId }),
      restaurants.lookup({ date: '2026-12-20', timeZone, currentVenueId: riverlandId }),
    ]);
    if (gallery.status !== 'available' || menu.status !== 'available') return { status: 'unverified' };
    const art = gallery.listings.filter(({ entry }) => entry === 'open').map((entry): PlanningActivity => ({
      ...entry, day: date, visitMinutes: 60, interests: ['art'],
    }));
    const activities: PlanningActivity[] = [
      ...art, { ...acmiExhibit, day: date, visitMinutes: 55, interests: ['screen', 'art'] }, { ...screen, day: date }, { ...books, day: date },
    ];
    // Both sampled weekends have the same regular lunch service and weekend surcharge. No holiday specials are used.
    const meals = menu.listings.filter(({ venueId }) => venueId === riverlandId).map((entry) => ({ ...entry, day: date }));
    return { status: 'available', activities, meals };
  } };
}

export function cbdPlanningRoutes(): RouteProvider {
  const replays = new Map(walkCapture.serviceDates.map((serviceDate) => [serviceDate, createWalkingSnapshotProvider({ ...walkCapture, serviceDate })]));
  return { lookup: (query) => replays.get(query.serviceDate)?.lookup(query) ?? Promise.resolve({ status: 'unavailable', reason: 'not_covered' }) };
}

export function cbdPlanningActivity(): ActivityProvider {
  const catalogue = cbdPlanningCatalogue();
  return { async lookup(query) {
    const result = await catalogue.lookup(query.date, query.timeZone);
    return result.status === 'available' ? { status: 'available', listings: result.activities } : result;
  } };
}

export function cbdPlanningMeals(): MealProvider {
  const catalogue = cbdPlanningCatalogue();
  return { async lookup(query) {
    const result = await catalogue.lookup(query.date, query.timeZone);
    return result.status === 'available' ? { status: 'available', listings: result.meals } : result;
  } };
}

export const cbdInitialPlanner = () => createInitialPlanner(cbdPlanningCatalogue(), cbdPlanningRoutes(), () => Date.parse(cbdVerifiedAt));
