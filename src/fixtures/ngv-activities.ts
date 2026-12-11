import type { ActivityListing, ActivityProvider } from '../activity-adjustment.ts';
import type { Fare, TripPlan } from '../contracts.ts';
import { frankstonPlan } from './frankston.ts';

// Official NGV listing snapshots retrieved 10 Dec 2026. No live seat availability was queried.
export const ngvVerifiedAt = '2026-12-10T06:33:41Z';
const day = '2026-12-20';
const at = (time: string) => `${day}T${time}:00+11:00`;
export const ngvVenueId = 'ngv-australia-fed-square-entrance';
const price = (minorUnits: number): Fare => ({ minorUnits, currency: 'AUD', basis: 'one adult admission for this visit' });
const common = {
  venueId: ngvVenueId, venueName: 'The Ian Potter Centre: NGV Australia, Fed Square', day, verifiedAt: ngvVerifiedAt,
  opensAtMinute: 10 * 60, closesAtMinute: 17 * 60,
};
const original: ActivityListing = {
  ...common, id: 'margaret-preston', title: 'Margaret Preston', room: 'Level 3',
  runsFrom: '2026-09-04', runsThrough: '2027-01-31', sourceUrl: 'https://www.ngv.vic.gov.au/exhibition/margaret-preston/',
  fare: price(3500), ticketNote: '普通成人分时票参考价；场次、余票未核实，演示未购票', entry: 'timed',
};
const verifiedOptions: ActivityListing[] = [
  {
    ...common, id: 'passage', title: 'Passage: The Art of Atong Atem', room: 'Level 3',
    runsFrom: '2026-10-30', runsThrough: '2027-06-14', sourceUrl: 'https://www.ngv.vic.gov.au/exhibition/passage-the-art-of-atong-atem/',
    fare: price(0), ticketNote: '展方标注免费入场', entry: 'open',
  },
  {
    ...common, id: 'plant-life', title: 'Plant Life: The Nature of Design', room: 'Ground Level, NGV Design Studio',
    runsFrom: '2026-08-28', runsThrough: '2027-02-07', sourceUrl: 'https://www.ngv.vic.gov.au/exhibition/plant-life/',
    fare: price(0), ticketNote: '展方标注免费入场；换楼层时需留馆内步行时间', entry: 'open',
  },
  original,
];

export function ngvActivityReplay(): ActivityProvider {
  return { async lookup(query) {
    return query.date === day && query.currentVenueId === ngvVenueId && query.timeZone === 'Australia/Melbourne'
      ? { status: 'available', listings: structuredClone(verifiedOptions) } : { status: 'unverified' };
  } };
}

export function weekendSample(): TripPlan {
  const itinerary: TripPlan['itinerary'] = [
    { date: '2026-12-19', items: [
      { id: 'waterfront', kind: 'activity', label: 'Frankston 海滨（演示安排）', venueId: 'frankston-waterfront-reserve',
        startsAt: '2026-12-19T12:00:00+11:00', endsAt: '2026-12-19T14:00:00+11:00', locked: true },
    ] },
    { date: day, items: [
      { id: 'morning', kind: 'activity', label: '市区上午安排（演示）', venueId: 'demo-morning', startsAt: at('10:30'), endsAt: at('11:45'), locked: true },
      { id: 'lunch', kind: 'meal', label: '联邦广场附近午餐（演示）', venueId: 'demo-lunch', startsAt: at('13:00'), endsAt: at('13:45'), locked: true },
      { id: 'gallery', kind: 'activity', label: original.title, venueId: ngvVenueId, startsAt: at('14:00'), endsAt: at('15:00'),
        activityId: original.id, fare: original.fare, sourceUrl: original.sourceUrl, ticketNote: original.ticketNote },
      { id: 'rest', kind: 'other', label: '联邦广场休息（演示）', venueId: 'demo-rest', startsAt: at('15:20'), endsAt: at('15:45'), locked: true },
    ] },
  ];
  return { ...frankstonPlan(), id: 'weekend-sample', itinerary };
}
