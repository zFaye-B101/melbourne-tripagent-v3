import type { DiscoveryResult } from '../activity-discovery.ts';
import { acmiTimeZone } from '../activity-discovery.ts';
import { routeLocalDate } from '../outbound-adjustment.ts';
import { evidenceIsCurrent, listingEvidenceIssue, validDate } from '../slot-adjustment.ts';
import type { AcmiSnapshot } from './acmi-source.ts';
import { fetchAcmiCalendar } from './acmi-source.ts';

export type CatalogueStorage = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
};

type SavedCatalogue = { snapshot?: AcmiSnapshot; lastAttempt: number; updateFailed: boolean };
const catalogueKey = 'acmi-catalogue';
const retryDelayMs = 60 * 60 * 1000;

/** One SQLite-backed Durable Object shares the public catalogue across Worker locations. */
export class AcmiCatalogue {
  private readonly storage: CatalogueStorage;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private pendingRefresh?: Promise<boolean>;

  constructor(state: { storage: CatalogueStorage }, _env: unknown, fetcher: typeof fetch = fetch, now: () => number = Date.now) {
    this.storage = state.storage;
    this.fetcher = fetcher;
    this.now = now;
  }

  private refresh(scheduled: boolean) {
    this.pendingRefresh ??= this.update(scheduled).finally(() => { this.pendingRefresh = undefined; });
    return this.pendingRefresh;
  }

  private async update(scheduled: boolean) {
    const saved = await this.storage.get<SavedCatalogue>(catalogueKey);
    const lastAttempt = this.now();
    if (!scheduled && saved && lastAttempt - saved.lastAttempt < retryDelayMs) return !saved.updateFailed;
    let snapshot;
    try { snapshot = await fetchAcmiCalendar(this.fetcher, this.now); }
    catch {
      await this.storage.put<SavedCatalogue>(catalogueKey, { snapshot: saved?.snapshot, lastAttempt, updateFailed: true });
      return false;
    }
    await this.storage.put<SavedCatalogue>(catalogueKey, { snapshot, lastAttempt, updateFailed: false });
    return true;
  }

  private async query(date: string): Promise<DiscoveryResult> {
    if (!validDate(date)) return { status: 'invalid_date' };
    if (date < routeLocalDate(this.now(), acmiTimeZone)) return { status: 'past_date' };
    let saved = await this.storage.get<SavedCatalogue>(catalogueKey);
    if (!saved?.snapshot || !evidenceIsCurrent(Date.parse(saved.snapshot.checkedAt), this.now())) {
      await this.refresh(false);
      saved = await this.storage.get<SavedCatalogue>(catalogueKey);
    }
    if (!saved?.snapshot || !evidenceIsCurrent(Date.parse(saved.snapshot.checkedAt), this.now())) return { status: 'unavailable' };
    const { checkedAt, closedDates, activities } = saved.snapshot;
    if (closedDates.includes(date)) return { status: 'closed', checkedAt, updateFailed: saved.updateFailed };
    const listings = activities.filter(({ runsFrom, runsThrough }) => date >= runsFrom && date <= runsThrough)
      .map((activity) => ({ ...activity, day: date, verifiedAt: checkedAt }))
      .filter((listing) => !listingEvidenceIssue(listing, date, this.now()));
    return { status: 'available', listings, checkedAt, updateFailed: saved.updateFailed };
  }

  async fetch(request: Request) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/refresh') {
      return new Response(null, { status: await this.refresh(true) ? 204 : 502 });
    }
    if (request.method !== 'GET' || url.pathname !== '/query') return new Response(null, { status: 404 });
    const result = await this.query(url.searchParams.get('date') ?? '');
    return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
  }
}
