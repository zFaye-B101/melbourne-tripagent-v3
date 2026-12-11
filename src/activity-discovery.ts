import type { ActivityListing } from './activity-adjustment.ts';

export const acmiTimeZone = 'Australia/Melbourne';
export const acmiCalendarUrl = 'https://www.acmi.net.au/whats-on/';
export const activityVisitMinutes = 30;

type SourceStatus = { checkedAt: string; updateFailed: boolean };
export type DiscoveryResult = (SourceStatus & { status: 'available'; listings: ActivityListing[] })
  | (SourceStatus & { status: 'closed' })
  | { status: 'invalid_date' | 'past_date' | 'unavailable' };
export type DiscoverActivities = (date: string) => Promise<DiscoveryResult>;

export const fetchDiscoveredActivities: DiscoverActivities = async (date) => {
  try {
    const response = await fetch(`/api/activity-discovery?${new URLSearchParams({ date })}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) return await response.json();
  } catch { /* The catalogue may be temporarily unavailable. */ }
  return { status: 'unavailable' };
};
