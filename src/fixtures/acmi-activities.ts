import type { ActivityListing, ActivityProvider } from '../activity-adjustment.ts';
import type { RouteProvider, TripPlan } from '../contracts.ts';
import { createWalkingSnapshotProvider } from '../replay-provider.ts';
import capture from './acmi-walk-2026-12-10.json' with { type: 'json' };
import { ngvActivityReplay, ngvVenueId, weekendSample } from './ngv-activities.ts';

export const acmiVenueId = 'acmi-fed-square-public-pin';
export const acmiActivityId = 'feng-mengbo-long-march-restart';
export const fedSquareId = 'fed-square-public-pin';
export const stateLibraryId = 'state-library-victoria-public-pin';
export const crossVenueVerifiedAt = capture.checkedAt;

export const acmiExhibit: Readonly<ActivityListing> = {
  id: acmiActivityId, title: 'Feng Mengbo: Long March Restart', venueId: acmiVenueId, venueName: 'ACMI, Fed Square',
  runsFrom: '2026-08-19', runsThrough: '2027-05-16', day: capture.serviceDate,
  opensAtMinute: 10 * 60, closesAtMinute: 17 * 60, verifiedAt: crossVenueVerifiedAt,
  sourceUrl: 'https://www.acmi.net.au/whats-on/feng-mengbo-long-march-restart/',
  fare: { minorUnits: 0, currency: 'AUD', basis: 'one adult admission for this visit' },
  ticketNote: 'ACMI 标注免费入场；10:00–17:00', entry: 'open',
};

/** This small catalogue covers the sampled venues and date only. */
export function crossVenueActivityReplay(): ActivityProvider {
  const ngv = ngvActivityReplay();
  return { async lookup(query) {
    if (query.currentVenueId !== ngvVenueId && query.currentVenueId !== acmiVenueId) return { status: 'unverified' };
    const listings = await ngv.lookup({ ...query, currentVenueId: ngvVenueId });
    return listings.status === 'available'
      ? { status: 'available', listings: [...listings.listings, structuredClone(acmiExhibit)] } : listings;
  } };
}

/** Apply the captured walking duration to the itinerary time, without calling a live service. */
export function crossVenueWalkingReplay(): RouteProvider {
  return createWalkingSnapshotProvider(capture);
}

/** A mapped footpath estimate between two public entrances can be planned on a future date. */
export function acmiEntranceWalk(): RouteProvider {
  const legs = capture.legs.filter(({ originId, destinationId }) => originId === fedSquareId && destinationId === acmiVenueId);
  return { lookup: (query) => createWalkingSnapshotProvider({ ...capture, legs, serviceDate: query.serviceDate }).lookup(query) };
}

export function crossVenueWeekendSample(): TripPlan {
  const original = weekendSample();
  return { ...original, id: 'cross-venue-weekend-sample', itinerary: original.itinerary?.map((day) => day.date !== capture.serviceDate
    ? day : { ...day, items: day.items.map((item) => item.id === 'lunch'
      ? { ...item, label: '午餐后在联邦广场集合（演示）', venueId: fedSquareId }
      : item.id === 'rest' ? { ...item, label: '州图书馆集合（演示）', venueId: stateLibraryId } : item) }) };
}
