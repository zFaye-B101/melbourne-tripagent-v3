import type { Evidence, Route, TripPlan } from '../contracts.ts';
import { createReplayProvider } from '../replay-provider.ts';

const serviceDate = '2026-12-19';
const timeZone = 'Australia/Melbourne';
const at = (time: string) => `${serviceDate}T${time}:00+11:00`;
const scope = { originId: 'flinders-street-station', destinationId: 'frankston-waterfront-reserve', serviceDate, timeZone };
const evidence: Evidence = {
  kind: 'timetable_replay', source: 'Transport Victoria Journey Planner',
  serviceDate, checkedAt: '2026-12-09', url: 'https://transport.vic.gov.au/journey',
};

export const frankstonStarts = { morning: at('09:00'), original: at('10:30'), noon: at('12:00') };

function route(id: string, depart: string, arrive: string): Route {
  return { id, departure: at(depart), arrival: at(arrive), modes: ['train', 'walk'] };
}

const original = route('f-1034', '10:34', '11:58');

export function frankstonPlan(): TripPlan {
  return {
    id: 'replay-frankston', revision: 1,
    constraints: {
      ...scope, allowedModes: ['train', 'walk'], maxOutboundMinutes: 90,
      arriveBy: { time: at('13:50'), protects: 'lunch' },
    },
    outbound: { readyAt: frankstonStarts.original, route: structuredClone(original), evidence: structuredClone(evidence) },
    retainedItems: [
      { id: 'lunch', label: '午餐（演示安排）', startsAt: at('14:00') },
      { id: 'next-day', label: '第二天已确认安排（演示）', startsAt: '2026-12-20T10:00:00+11:00' },
    ],
  };
}

export function frankstonReplay({ interruptOriginal = false } = {}) {
  const originalOffer: Route = interruptOriginal ? {
    ...original, interruption: {
      kind: 'simulated', reason: '让原班次不可用以测试重新规划', source: 'TripAgent 演练事件',
    },
  } : original;
  return createReplayProvider([
    {
      query: { ...scope, readyAt: frankstonStarts.morning },
      reply: { status: 'available', evidence, routes: [route('f-0847', '08:47', '10:09'), route('f-0907', '09:07', '10:29')] },
    },
    {
      query: { ...scope, readyAt: frankstonStarts.original },
      reply: { status: 'available', evidence, routes: [originalOffer, route('f-1044', '10:44', '12:09')] },
    },
    {
      query: { ...scope, readyAt: frankstonStarts.noon },
      reply: { status: 'available', evidence, routes: [route('f-1204', '12:04', '13:29')] },
    },
  ]);
}
