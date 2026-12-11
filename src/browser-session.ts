import { connectActivityAdjustment } from './activity-adjustment.ts';
import { connectActivityAddition } from './activity-addition.ts';
import { fetchDiscoveredActivities } from './activity-discovery.ts';
import { createActivityConversation } from './activity-conversation.ts';
import type { SavedTrip, openBrowserState } from './browser-state.ts';
import type { RouteProvider } from './contracts.ts';
import { createOutboundConversation } from './conversation.ts';
import { crossVenueActivityReplay } from './fixtures/acmi-activities.ts';
import { cbdCatalogueId, cbdPlanningActivity, cbdPlanningMeals, cbdPlanningRoutes, cbdVerifiedAt } from './fixtures/cbd-planning.ts';
import { fedSquareMealReplay, mealVerifiedAt, mealWalkingReplay } from './fixtures/fed-square-meals.ts';
import { frankstonReplay, frankstonStarts } from './fixtures/frankston.ts';
import { connectMealAdjustment } from './meal-adjustment.ts';
import { createMealConversation } from './meal-conversation.ts';
import { routePlaceNames } from './melbourne-places.ts';
import { connectOutboundAdjustment } from './outbound-adjustment.ts';
import type { OutboundModel } from './outbound-model.ts';
import { createPlanRevisions } from './plan-revisions.ts';
import { createPreferenceConversation } from './preference-conversation.ts';
import { createPreferenceReview } from './preference-review.ts';
import { createTripConversation } from './trip-conversation.ts';

/** Use a verified walking path when available and allowed, or ask OTP for eligible public transport. */
export function browserCityRoutes(schedule?: RouteProvider): RouteProvider {
  const walking = cbdPlanningRoutes();
  if (!schedule) return walking;
  return { async lookup(query) {
    if (query.allowedModes.includes('walk')) {
      const route = await walking.lookup(query);
      if (route.status === 'available') return route;
    }
    return query.allowedModes.some((mode) => mode !== 'walk') ? schedule.lookup(query) : { status: 'unavailable', reason: 'not_covered' };
  } };
}

export function openPlannerSession(browser: ReturnType<typeof openBrowserState>, saved: SavedTrip, schedule?: RouteProvider, model?: OutboundModel) {
  const plan = createPlanRevisions(saved.plan, browser.writePlan);
  const memory = createPreferenceReview(browser.memory);
  const preferences = createPreferenceConversation(memory, plan.revision, saved.context.city);
  const city = saved.plan.catalogueId === cbdCatalogueId;
  const cityRoutes = city ? browserCityRoutes(schedule) : undefined;
  const now = () => Date.parse(city ? cbdVerifiedAt : mealVerifiedAt);
  const firstRoute = saved.plan.outbound.route;
  const savedSchedule = ['schedule', 'realtime'].includes(saved.plan.outbound.evidence.kind);
  const liveRoutes = schedule ?? (savedSchedule ? { lookup: async () => ({ status: 'unavailable', reason: 'not_covered' } as const) } : undefined);
  const outboundRoutes = firstRoute.modes.some((mode) => mode !== 'walk') && liveRoutes
    ? liveRoutes : cityRoutes ?? liveRoutes ?? frankstonReplay();
  const destination = routePlaceNames(saved.plan.constraints.destinationId);
  const outbound = createOutboundConversation(connectOutboundAdjustment(plan, outboundRoutes), {
    destinationNames: [...destination, ...(city && saved.plan.itinerary?.[0]?.items[0]?.label ? [saved.plan.itinerary[0].items[0].label] : [])],
    comparisonStarts: city ? [saved.plan.outbound.readyAt] : Object.values(frankstonStarts),
    liveSchedule: !!schedule,
    model,
  });
  const activity = createActivityConversation(connectActivityAdjustment(plan, city ? cbdPlanningActivity() : crossVenueActivityReplay(), now, cityRoutes));
  const meal = createMealConversation(connectMealAdjustment(plan, city ? cbdPlanningMeals() : fedSquareMealReplay(), now, cityRoutes ?? mealWalkingReplay()), () => {
    try { return { ...memory.read(), context: saved.context }; } catch { return undefined; }
  }, (context) => browser.updateContext(saved.plan.id, context), saved.plan.mealBudget);
  const conversation = createTripConversation(outbound, activity, 'meal', plan.revision, meal, preferences);
  return { ...conversation, readPlan: plan.read, discardItineraryPreview: plan.discardPreview,
    activityAddition: connectActivityAddition(plan, fetchDiscoveredActivities, cityRoutes ?? browserCityRoutes(schedule)) };
}
