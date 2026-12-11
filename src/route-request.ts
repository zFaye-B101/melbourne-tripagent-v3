import type { RouteQuery, TravelMode } from './contracts.ts';
import type { OtpScheduleCoverage } from './otp-schedule.ts';
import { routeInstant, routeLocalDate } from './outbound-adjustment.ts';

export const melbourneZone = 'Australia/Melbourne';
export const transitModes = ['train', 'tram', 'bus'] as const;
const modes = new Set<TravelMode>(['walk', ...transitModes]);
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const idPattern = /^[a-z\d-]{1,80}$/;

export function readRouteQuery(value: unknown): RouteQuery | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { originId, destinationId, serviceDate, timeZone, readyAt, allowedModes } = value as Partial<RouteQuery>;
  if (typeof originId !== 'string' || !idPattern.test(originId) ||
    typeof destinationId !== 'string' || !idPattern.test(destinationId) ||
    typeof serviceDate !== 'string' || !dayPattern.test(serviceDate) || timeZone !== melbourneZone ||
    typeof readyAt !== 'string' || !Array.isArray(allowedModes) || !allowedModes.length ||
    allowedModes.length > modes.size || !allowedModes.every((mode) => modes.has(mode))) return null;
  const ready = routeInstant(readyAt);
  if (!Number.isFinite(ready) || routeLocalDate(ready, timeZone) !== serviceDate) return null;
  return { originId, destinationId, serviceDate, timeZone, readyAt, allowedModes: [...new Set(allowedModes)] };
}

export function readScheduleCoverage(raw: unknown): OtpScheduleCoverage {
  const value = raw as Partial<OtpScheduleCoverage> | null;
  if (value?.timeZone !== melbourneZone || typeof value.checkedAt !== 'string' || !Number.isFinite(Date.parse(value.checkedAt)) ||
    typeof value.sourceUrl !== 'string' || new URL(value.sourceUrl).protocol !== 'https:' ||
    !value.serviceDates || !transitModes.some((mode) => !!value.serviceDates?.[mode]?.length) ||
    Object.values(value.serviceDates).some((dates) => !Array.isArray(dates) ||
    dates.some((date) => typeof date !== 'string' || !dayPattern.test(date)))) {
    throw new TypeError('Invalid GTFS coverage manifest');
  }
  return value as OtpScheduleCoverage;
}
