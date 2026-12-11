import type { RouteProvider } from './contracts.ts';
import type { PlanRevisions } from './plan-revisions.ts';
import { connectSlotAdjustment, validDate } from './slot-adjustment.ts';
import type { ListingProvider, SlotListing, SlotOption, SlotProposal, SlotResult, SlotScope } from './slot-adjustment.ts';

export type { DayPart } from './slot-adjustment.ts';

export type ActivityScope = SlotScope & { freeOnly?: boolean };
export type ActivityListing = SlotListing & {
  room?: string;
  runsFrom: string;
  runsThrough: string;
  ticketNote: string;
  entry: 'open' | 'timed';
  timedEntry?: readonly string[];
};
export type ActivityProvider = ListingProvider<ActivityListing>;
export type ActivityOption = SlotOption<ActivityListing>;
export type ActivityResult = SlotResult<ActivityListing>;
export type ActivityProposal = SlotProposal<ActivityListing>;

export function connectActivityAdjustment(revisions: PlanRevisions, provider: ActivityProvider, now: () => number = Date.now, routes?: RouteProvider) {
  return connectSlotAdjustment<ActivityListing, ActivityScope>(revisions, provider, {
    kind: 'activity',
    currentListingId: (item) => item.activityId,
    reject(listing, { date, item }, scope) {
      if (!listing.ticketNote?.trim() || (listing.entry !== 'open' && listing.entry !== 'timed')
        || !validDate(listing.runsFrom) || !validDate(listing.runsThrough) || listing.runsFrom > listing.runsThrough) return 'missing_fields';
      if (date < listing.runsFrom || date > listing.runsThrough) return 'wrong_date';
      if (scope.freeOnly && listing.fare!.minorUnits > 0) return 'not_free';
      if (listing.entry === 'timed' && !listing.timedEntry?.some((time) => Date.parse(time) === Date.parse(item.startsAt))) return 'requires_timed_entry';
      return null;
    },
    describeOffer: (listing) => [listing.room, listing.runsFrom, listing.runsThrough, listing.ticketNote, listing.entry],
    itemDetails: (listing) => ({ activityId: listing.id, ticketNote: listing.ticketNote }),
  }, now, routes);
}
