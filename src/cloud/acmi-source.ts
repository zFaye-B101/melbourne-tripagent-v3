import type { ActivityListing } from '../activity-adjustment.ts';
import { acmiCalendarUrl, acmiTimeZone } from '../activity-discovery.ts';
import { acmiVenueId } from '../fixtures/acmi-activities.ts';
import { routeLocalDate } from '../outbound-adjustment.ts';
import { validDate } from '../slot-adjustment.ts';

export type AcmiSnapshot = {
  checkedAt: string;
  closedDates: string[];
  activities: Omit<ActivityListing, 'day' | 'verifiedAt'>[];
};

const cardPattern = /<article\b[^>]*\bclass=["'][^"']*\bevent-card\b[^"']*["'][^>]*>([\s\S]*?)<\/article>/gi;
const structuredEvent = /<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i;
const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

function visibleText(html: string) {
  return html.replace(/<[^>]*>/g, '').replace(/&(?:nbsp|#160);/gi, ' ')
    .replace(/&(?:ndash|#8211);/gi, '–').replace(/&(?:mdash|#8212);/gi, '—').replace(/\s+/g, ' ').trim();
}

function clock(text: string) {
  const parts = /^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)$/i.exec(text.trim());
  if (!parts) return null;
  const hours = Number(parts[1]);
  const minutes = Number(parts[2] ?? 0);
  if (hours < 1 || hours > 12 || minutes >= 60) return null;
  return (hours % 12 + (parts[3].toLowerCase() === 'pm' ? 12 : 0)) * 60 + minutes;
}

function hours(text: string): [number, number] | null {
  const parts = text.split(/\s*[–—-]\s*/);
  if (parts.length !== 2) return null;
  const opens = clock(parts[0]);
  const closes = clock(parts[1]);
  return opens !== null && closes !== null && opens < closes ? [opens, closes] : null;
}

function calendarDate(text: string, fallbackYear?: number) {
  const parts = /^(?:[A-Za-z]{3}\s+)?(\d{1,2})\s+([A-Za-z]+)(?:\s+(\d{4}))?$/.exec(text);
  if (!parts) return null;
  const month = months.indexOf(parts[2].slice(0, 3).toLowerCase()) + 1;
  const year = parts[3] ?? fallbackYear;
  const value = `${year}-${String(month).padStart(2, '0')}-${parts[1].padStart(2, '0')}`;
  return validDate(value) ? value : null;
}

function eventDate(value: unknown) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? routeLocalDate(time, acmiTimeZone) : null;
}

function exhibitionDates(text: string, event: { startDate?: unknown; endDate?: unknown }) {
  const structuredStart = eventDate(event.startDate);
  const structuredEnd = eventDate(event.endDate);
  if (text === 'Ongoing') return structuredStart && structuredEnd ? [structuredStart, structuredEnd] : null;
  const parts = text.split(/\s+[–—-]\s+/);
  if (parts.length !== 2) return null;
  // The date range shown to visitors takes precedence over older structured metadata.
  const end = calendarDate(parts[1], structuredEnd ? Number(structuredEnd.slice(0, 4)) : undefined);
  if (!end) return null;
  const year = Number(end.slice(0, 4));
  let start = calendarDate(parts[0], year);
  if (start && start > end && !/\d{4}$/.test(parts[0])) start = calendarDate(parts[0], year - 1);
  return start && start <= end ? [start, end] : null;
}

function museumHours(html: string) {
  const paragraph = /<p\b[^>]*>\s*<strong>\s*Museum\s*<\/strong>([\s\S]*?)<\/p>/i.exec(html)?.[1];
  const [daily, ...exceptions] = (paragraph ?? '').split(/<br\b[^>]*>/i).map(visibleText).filter(Boolean);
  const dailyHours = daily?.startsWith('Open daily ') ? hours(daily.slice('Open daily '.length)) : null;
  if (!dailyHours) throw new Error('ACMI museum hours could not be verified');
  const closedDates: string[] = [];
  for (const line of exceptions) {
    const match = /^Closed\b.*?\b(\d{1,2}\s+[A-Za-z]+\s+\d{4})$/i.exec(line);
    const date = match ? calendarDate(match[1]) : null;
    if (!date) throw new Error('ACMI museum hours include an unrecognized exception');
    closedDates.push(date);
  }
  return { dailyHours, closedDates };
}

function readExhibition(card: string, dailyHours: readonly [number, number]): AcmiSnapshot['activities'][number] | null {
  const category = /class=["'][^"']*\bevent-type-label\b[^"']*["'][^>]*>([^<]*)</i.exec(card)?.[1]?.trim();
  if (category !== 'Exhibition' && category !== 'Display') return null;
  const raw = structuredEvent.exec(card)?.[1];
  if (!raw) return null;
  let event;
  try { event = JSON.parse(raw); } catch { return null; }
  if (event?.isAccessibleForFree !== true || event.eventAttendanceMode !== 'https://schema.org/OfflineEventAttendanceMode'
    || event.location?.name !== 'ACMI' || (event.eventStatus && event.eventStatus !== 'https://schema.org/EventScheduled')
    || typeof event.name !== 'string' || !event.name.trim() || typeof event.url !== 'string') return null;
  const source = URL.parse(event.url);
  const id = source?.pathname.match(/^\/whats-on\/([a-z0-9-]+)\/?$/)?.[1];
  if (!source || source.origin !== new URL(acmiCalendarUrl).origin || source.username || source.password || !id) return null;
  const [timeText, dateText] = [...card.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map(([, text]) => visibleText(text));
  const open = hours(timeText ?? '');
  const range = exhibitionDates(dateText ?? '', event);
  if (!open || !range) return null;
  const opensAtMinute = Math.max(open[0], dailyHours[0]);
  const closesAtMinute = Math.min(open[1], dailyHours[1]);
  if (opensAtMinute >= closesAtMinute) return null;
  return {
    id, title: event.name.trim(), venueId: acmiVenueId, venueName: 'ACMI, Fed Square',
    sourceUrl: new URL(`${id}/`, acmiCalendarUrl).href, runsFrom: range[0], runsThrough: range[1], opensAtMinute, closesAtMinute,
    fare: { minorUnits: 0, currency: 'AUD', basis: 'one adult admission for this visit' },
    entry: 'open', ticketNote: 'ACMI 官网标注免费。入场说明请查看活动页。',
  };
}

export function parseAcmiCalendar(html: string, checkedAt: string): AcmiSnapshot {
  const { dailyHours, closedDates } = museumHours(html);
  const activities: AcmiSnapshot['activities'] = [];
  for (const [, card] of html.matchAll(cardPattern)) {
    const entry = readExhibition(card, dailyHours);
    if (entry && !activities.some(({ id }) => id === entry.id)) activities.push(entry);
  }
  if (!activities.length) throw new Error('ACMI returned no verifiable exhibition records');
  return { checkedAt, closedDates, activities };
}

export async function fetchAcmiCalendar(fetcher: typeof fetch, now: () => number) {
  const response = await fetcher(acmiCalendarUrl, {
    headers: { Accept: 'text/html' }, signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`ACMI calendar returned ${response.status}`);
  const html = await response.text();
  return parseAcmiCalendar(html, new Date(now()).toISOString());
}
