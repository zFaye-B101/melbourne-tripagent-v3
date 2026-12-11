import type { Route, TravelMode } from './contracts.ts';

const labels: Record<TravelMode, string> = { walk: '步行', train: '火车', tram: '电车', bus: '公交' };
const place = (name: string) => name === 'Origin' || name === 'START' ? '起点' : name === 'Destination' || name === 'END' ? '目的地' : name;

export function tripDurationText(minutes: number): string {
  const seconds = Math.round(minutes * 60);
  const whole = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${whole ? `${whole} 分 ` : ''}${rest} 秒` : `${whole} 分钟`;
}

export function transitClock(iso: string, timeZone: string) {
  const time = new Date(iso);
  return new Intl.DateTimeFormat('zh-CN', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    ...(time.getUTCSeconds() ? { second: '2-digit' } : {}),
  }).format(time);
}

export function transitLegText(route: Route, timeZone: string): string {
  if (!route.legs?.some(({ mode }) => mode !== 'walk')) return '';
  return route.legs.map((leg, index) => {
    const previous = route.legs?.[index - 1];
    const wait = previous ? (Date.parse(leg.departure) - Date.parse(previous.arrival)) / 60_000 : 0;
    const line = `${labels[leg.mode]}${leg.routeName ? ` ${leg.routeName}` : ''}`;
    return `   ${line}：${place(leg.from)} ${transitClock(leg.departure, timeZone)} → ${place(leg.to)} ${transitClock(leg.arrival, timeZone)}${wait > 0 ? `（此段前等候 ${tripDurationText(wait)}）` : ''}`;
  }).join('\n');
}
