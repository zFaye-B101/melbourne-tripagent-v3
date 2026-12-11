import type { Fare, MealBudget, MealDetails, MealPeriod, RouteProvider } from './contracts.ts';
import type { PlanRevisions } from './plan-revisions.ts';
import { connectSlotAdjustment, sourceLink } from './slot-adjustment.ts';
import type { ListingProvider, SlotListing, SlotScope } from './slot-adjustment.ts';

export type { MealBudget } from './contracts.ts';
export type MealScope = SlotScope & { period?: MealPeriod; budget?: MealBudget | null };

export type MenuItem = Omit<SlotListing, 'fare'> & {
  dish: string;
  restaurantAddress: string;
  currency: string;
  menuMinorUnits?: number;
  surchargeBps?: number;
  hoursUrl: string;
  termsUrl: string;
  note: string;
};
export type MealListing = MenuItem & SlotListing;
export type MealProvider = ListingProvider<MenuItem>;

export function dineInFare(menu: Pick<MenuItem, 'currency' | 'menuMinorUnits' | 'surchargeBps'>): Fare | undefined {
  const { currency, menuMinorUnits: base, surchargeBps: surcharge } = menu;
  if (base === undefined || surcharge === undefined || !Number.isSafeInteger(base) || base <= 0
    || !Number.isInteger(surcharge) || surcharge < 0 || surcharge > 10_000 || !/^[A-Z]{3}$/.test(currency)) return undefined;
  const scaled = base * (10_000 + surcharge);
  if (!Number.isSafeInteger(scaled)) return undefined;
  return { currency, minorUnits: Math.round(scaled / 10_000), basis: '每人堂食一份主菜，含已公布的当日附加费；饮料、加点和支付手续费另计' };
}

export function mealDetails(item: MenuItem): MealDetails {
  return {
    listingId: item.id, dish: item.dish, restaurantName: item.venueName, address: item.restaurantAddress,
    menuMinorUnits: item.menuMinorUnits!, surchargeBps: item.surchargeBps!, serviceDate: item.day,
    verifiedAt: item.verifiedAt, hoursUrl: item.hoursUrl, termsUrl: item.termsUrl, note: item.note,
  };
}

export function connectMealAdjustment(revisions: PlanRevisions, provider: MealProvider, now: () => number = Date.now, routes?: RouteProvider) {
  const priced: ListingProvider<MealListing> = { async lookup(input) {
    const reply = await provider.lookup(input);
    return reply.status === 'available' ? { status: 'available', listings: reply.listings.map((item) => ({ ...item, fare: dineInFare(item) })) } : reply;
  } };
  return connectSlotAdjustment<MealListing, MealScope>(revisions, priced, {
    kind: 'meal',
    currentListingId: (item) => item.meal?.listingId,
    matchesItem(item, minute, { period }) {
      const scheduled = item.mealPeriod ?? (minute < 11 * 60 ? 'breakfast' : minute < 16 * 60 ? 'lunch' : 'dinner');
      return !period || period === scheduled;
    },
    reject(listing, _target, { budget }) {
      if (!listing.dish?.trim() || !listing.restaurantAddress?.trim() || !listing.note?.trim()
        || !sourceLink(listing.hoursUrl) || !sourceLink(listing.termsUrl)) return 'missing_fields';
      if (!budget) return null;
      const fare = listing.fare!;
      if (!Number.isSafeInteger(budget.minorUnits) || budget.minorUnits < 0 || fare.currency !== budget.currency) return 'budget_unverified';
      return fare.minorUnits > budget.minorUnits || (!budget.inclusive && fare.minorUnits === budget.minorUnits) ? 'over_budget' : null;
    },
    describeOffer: (listing) => [listing.dish, listing.restaurantAddress, listing.menuMinorUnits,
      listing.surchargeBps, listing.hoursUrl, listing.termsUrl, listing.note],
    itemDetails: (listing) => ({ meal: mealDetails(listing) }),
  }, now, routes);
}
