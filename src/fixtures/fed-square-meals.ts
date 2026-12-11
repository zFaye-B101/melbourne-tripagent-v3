import type { TripPlan } from '../contracts.ts';
import { dineInFare, mealDetails } from '../meal-adjustment.ts';
import type { MealProvider, MenuItem } from '../meal-adjustment.ts';
import { createWalkingSnapshotProvider } from '../replay-provider.ts';
import { acmiExhibit, acmiVenueId, crossVenueWeekendSample, fedSquareId } from './acmi-activities.ts';
import capture from './riverland-walk-2026-12-10.json' with { type: 'json' };

export const mealVerifiedAt = capture.checkedAt;
export const riverlandId = 'riverland-bar-public-pin';
const transportId = 'transport-public-bar-fed-square';
export const pizzaId = 'riverland-margherita';
export const burgerId = 'riverland-cheeseburger';
const day = capture.serviceDate;
const at = (time: string) => `${day}T${time}:00+11:00`;

// This replay covers lunch hours only. These bounds are not a claim about full kitchen opening hours.
const original: MenuItem = {
  id: 'transport-sunday-roast', title: 'Transport Public Bar · 周日烤西冷', venueId: transportId,
  venueName: 'Transport Public Bar', restaurantAddress: 'Ground Level, Transport Hotel, Federation Square, Melbourne',
  dish: '周日烤西冷（Roast Sirloin）', day, verifiedAt: mealVerifiedAt, opensAtMinute: 12 * 60, closesAtMinute: 15 * 60,
  sourceUrl: 'https://www.transporthotel.com.au/events/sunday-roast',
  hoursUrl: 'https://www.transporthotel.com.au/venues/public-bar', termsUrl: 'https://assets.transporthotel.com.au/TRANSPORT-PUBLIC-MENU.pdf',
  currency: 'AUD', menuMinorUnits: 3200, surchargeBps: 0, note: '官网标注周日单份价格，售完为止；未查当天余量或订位，饮料、加点和支付手续费另计',
};

const riverlandMenu = 'https://riverlandbar.com.au/wp-content/uploads/2026/12/RSF-FoodBev-Menu-444x235mm-3.pdf';
const riverland = {
  venueId: riverlandId, venueName: 'Riverland Bar', restaurantAddress: 'Vaults 1–9 Federation Wharf, Melbourne',
  day, verifiedAt: mealVerifiedAt, opensAtMinute: 12 * 60, closesAtMinute: 15 * 60,
  sourceUrl: riverlandMenu, hoursUrl: 'https://riverlandbar.com.au/eat-drink/', termsUrl: riverlandMenu,
  currency: 'AUD', surchargeBps: 1000,
  note: '正餐菜单；周一至周五的午餐特价不适用于周日。未查实时供应或订位，饮料、加点和支付手续费另计',
};
const listings: MenuItem[] = [
  original,
  { ...riverland, id: pizzaId, title: 'Riverland Bar · 玛格丽塔披萨', dish: '玛格丽塔披萨（Margherita）', menuMinorUnits: 2600 },
  { ...riverland, id: burgerId, title: 'Riverland Bar · 芝士汉堡', dish: '芝士汉堡（Cheeseburger）', menuMinorUnits: 2900 },
];

export function fedSquareMealReplay(): MealProvider {
  return { async lookup(query) {
    return query.date === day && query.timeZone === capture.timeZone && [transportId, riverlandId].includes(query.currentVenueId)
      ? { status: 'available', listings: structuredClone(listings) } : { status: 'unverified' };
  } };
}

export function mealWalkingReplay() { return createWalkingSnapshotProvider(capture); }

export function mealWeekendSample(): TripPlan {
  const plan = crossVenueWeekendSample();
  return { ...plan, id: 'fed-square-meal-sample', itinerary: plan.itinerary?.map((entry) => entry.date !== day ? entry : {
    ...entry, items: entry.items.map((item) => {
      if (item.id === 'morning') return { ...item, label: '联邦广场集合（演示）', venueId: fedSquareId, startsAt: at('12:25'), endsAt: at('12:50') };
      if (item.id === 'lunch') return { ...item, locked: false, label: original.title, venueId: original.venueId,
        mealPeriod: 'lunch', meal: mealDetails(original), fare: dineInFare(original), sourceUrl: original.sourceUrl };
      if (item.id === 'gallery') return { ...item, locked: true, label: acmiExhibit.title, venueId: acmiVenueId,
        activityId: acmiExhibit.id, fare: acmiExhibit.fare, sourceUrl: acmiExhibit.sourceUrl, ticketNote: acmiExhibit.ticketNote };
      return item;
    }),
  }) };
}
