const digits: Readonly<Record<string, number>> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

export const hanNumber = '零〇一二两三四五六七八九十';
const numberToken = `(?:[0-9]{1,3}|[${hanNumber}]{1,3})`;
const clockPattern = new RegExp(
  `(?<![0-9${hanNumber}早晚快慢多少再差])(?:(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上)\\s*)?(${numberToken})\\s*(?::\\s*([0-9]{1,2})(?![0-9])|[点时](?:\\s*(半|整|${numberToken}\\s*刻|${numberToken})(?:\\s*分(?:钟)?)?)?)`,
  'g',
);

export function textNumber(token: string): number | null {
  if (/^\d+$/.test(token)) return Number(token);
  if (Object.hasOwn(digits, token)) return digits[token];
  if (/^[零〇][一二两三四五六七八九]$/.test(token)) return digits[token[1]];
  const tens = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(token);
  return tens ? (tens[1] ? digits[tens[1]] : 1) * 10 + (tens[2] ? digits[tens[2]] : 0) : null;
}

type ClockBound = { direction: 'earlier' | 'later'; inclusive: boolean };

export function readClocks(text: string): {
  minutes: number[]; uncertain: boolean; approximate: boolean; bare: boolean; bound?: ClockBound; arrivalDeadline: boolean;
} {
  const matches = [...text.matchAll(clockPattern)];
  const minutes: number[] = [];
  let uncertain = false;
  let approximate = false;
  let bound: ClockBound | undefined;
  let arrivalDeadline = false;
  let previousEnd: number | undefined;
  for (const match of matches) {
    const [raw, period, hourText, colonMinutes, spokenMinutes] = match;
    const index = match.index;
    const after = text.slice(index + raw.length);
    const before = text.slice(0, index);
    arrivalDeadline ||= /^\s*(?:之前|以前|前)\s*(?:要|能不能|得|能|可|必须)?(?:赶)?到/.test(after);
    if (matches.length === 1) {
      const operator = /(不早于|不晚于|早于|晚于)\s*$/.exec(before)?.[1];
      if (operator) bound = { direction: operator === '不早于' || operator === '晚于' ? 'later' : 'earlier', inclusive: operator.startsWith('不') };
      else if (/^\s*(?:之前|以前|前)/.test(after) || /比\s*$/.test(before) && /^\s*早/.test(after)) bound = { direction: 'earlier', inclusive: false };
      else if (/^\s*(?:之后|以后|后)/.test(after) || /比\s*$/.test(before) && /^\s*晚/.test(after)) bound = { direction: 'later', inclusive: false };
    }
    if (/^\s*(?:左右|前后)/.test(after) || /(?:大约|大概|约)\s*(?:在)?\s*$/.test(before)) {
      approximate = true;
      uncertain = true;
    }
    if (/^\s*(?:多(?!少)|差)/.test(after) || /差\s*$/.test(before)
      || (previousEnd !== undefined && /^\s*(?:到|至|[-—–~～])\s*$/.test(text.slice(previousEnd, index)))) {
      uncertain = true;
    }
    previousEnd = index + raw.length;

    let hour = textNumber(hourText);
    const quarter = spokenMinutes?.endsWith('刻') ? textNumber(spokenMinutes.slice(0, -1).trim()) : undefined;
    const minute = spokenMinutes === '半' ? 30 : spokenMinutes === '整' ? 0
      : quarter === undefined ? textNumber(colonMinutes ?? spokenMinutes ?? '0')
        : quarter !== null && quarter >= 1 && quarter <= 3 ? quarter * 15 : null;
    if (hour === null || minute === null || hour > 23 || minute > 59
      || (/^(?:凌晨|早上|早晨|上午)$/.test(period ?? '') && hour > 12)
      || (period === '晚上' && hour === 12)) {
      uncertain = true;
      continue;
    }
    if ((/^(?:下午|傍晚|晚上)$/.test(period ?? '') || (period === '中午' && hour < 10)) && hour < 12) hour += 12;
    if (period === '凌晨' && hour === 12) hour = 0;
    minutes.push(hour * 60 + minute);
  }
  const bare = matches.length > 0 && /^(?:(?:那就|那|就)\s*)?(?:(?:出发|出门)\s*)?(?:吧|呢|就行)?[?]?$/.test(text.replace(clockPattern, '').trim());
  return { minutes: [...new Set(minutes)], uncertain, approximate: approximate && matches.length === 1 && minutes.length === 1, bare, bound, arrivalDeadline };
}

function localWallTime(instant: number, formatter: Intl.DateTimeFormat): string {
  const parts = formatter.formatToParts(instant);
  const field = (key: string) => parts.find((part) => part.type === key)?.value;
  return `${field('year')}-${field('month')}-${field('day')}T${field('hour')}:${field('minute')}:00`;
}

/** Convert a chosen wall clock on the saved trip date; never guess across a DST gap/fold. */
export function onServiceDate(date: string, timeZone: string, minutes: number): string | null {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const two = (n: number) => String(n).padStart(2, '0');
  const target = `${date}T${two(Math.floor(minutes / 60))}:${two(minutes % 60)}:00`;
  const nominal = Date.parse(`${target}Z`);
  if (!Number.isFinite(nominal)) return null;
  const instants = new Set<number>();
  for (const offset of [-86_400_000, 0, 86_400_000]) {
    const sample = nominal + offset;
    const zoneOffset = Date.parse(`${localWallTime(sample, formatter)}Z`) - sample;
    const candidate = nominal - zoneOffset;
    if (localWallTime(candidate, formatter) === target) instants.add(candidate);
  }
  const first = [...instants][0];
  return instants.size === 1 && first !== undefined ? new Date(first).toISOString() : null;
}
