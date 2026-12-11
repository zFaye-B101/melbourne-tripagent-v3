import { hanNumber, readClocks, textNumber } from './clock-text.ts';
import type { TravelMode } from './contracts.ts';
import { normalizeUtterance } from './departure-intent.ts';
import type { MealBudget } from './meal-adjustment.ts';
import { groupTotal, parseMealBudget } from './meal-budget-text.ts';
import { resolveMealBudget } from './meal-preferences.ts';
import type { MealMemorySession, TripContext } from './meal-preferences.ts';
import { validDate } from './slot-adjustment.ts';

export type PlanInterest = 'art' | 'books' | 'screen';
export type PlanningOrigin = { id: string; label: string; aliases: readonly string[] };
export type PlanningProfile = { city: string; timeZone: string; origins: readonly PlanningOrigin[]; availableDates: readonly string[]; today: string };
export type BriefDraft = {
  date?: string;
  days?: number;
  origin?: PlanningOrigin;
  companion?: { kind: TripContext['company']; label: string };
  trip?: TripContext['trip'];
  startMinute?: number;
  endMinute?: number;
  modes?: TravelMode[];
  maxLegMinutes?: number;
  pace?: 'balanced' | 'relaxed';
  interests?: PlanInterest[];
  freeActivitiesOnly?: boolean;
  mealBudget?: MealBudget | null;
};

export type PlanBrief = {
  dates: readonly string[];
  origin: PlanningOrigin;
  timeZone: string;
  context: TripContext;
  companionLabel: string;
  startMinute: number;
  endMinute: number;
  allowedModes: readonly TravelMode[];
  maxLegMinutes: number;
  pace: 'balanced' | 'relaxed';
  interests: readonly PlanInterest[];
  freeActivitiesOnly?: boolean;
  mealBudget?: MealBudget | null;
};

const DAY_MS = 86_400_000;
const daysPattern = new RegExp(`(?<![第0-9${hanNumber}])([1-9]|[${hanNumber}]{1,3})\\s*天`, 'g');
const defaultModes: TravelMode[] = ['walk', 'train', 'tram', 'bus'];
const interestWords: readonly [PlanInterest, RegExp][] = [
  ['art', /艺术|画廊|画展|美术/], ['books', /书籍|书展|图书|读书|文学/], ['screen', /电影|影视|游戏|影像/],
];
const modeWords: readonly [TravelMode, RegExp][] = [
  ['walk', /步行|走路/], ['train', /火车/], ['tram', /电车|有轨电车/], ['bus', /公交|巴士/],
];
const pad = (n: number) => String(n).padStart(2, '0');

export function localClockText(minute: number): string { return `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`; }

export function datesFrom(start: string, count: number): string[] {
  const first = Date.parse(`${start}T00:00:00Z`);
  return Array.from({ length: count }, (_, index) => new Date(first + index * DAY_MS).toISOString().slice(0, 10));
}

function calendarDates(text: string, today: string): string[] {
  const year = Number(today.slice(0, 4));
  const dates: string[] = [];
  for (const match of text.matchAll(/(?<!\d)(\d{4})\s*[-/]\s*(\d{1,2})\s*[-/]\s*(\d{1,2})(?!\d)|(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*(?:日|号)?/g)) {
    const explicitYear = match[1] ?? match[4];
    const day = `${explicitYear ?? year}-${pad(Number(match[2] ?? match[5]))}-${pad(Number(match[3] ?? match[6]))}`;
    dates.push(!explicitYear && validDate(day) && day < today ? `${year + 1}${day.slice(4)}` : day);
  }
  return [...new Set(dates)];
}

export function isNewTripRequest(raw: string): boolean {
  const text = normalizeUtterance(raw);
  return !/只换|保留|记忆|长期|以后/.test(text)
    && /新建(?:一趟)?(?:行程|旅行)|从需求生成行程|(?:帮|给)我(?:规划|安排).{0,18}(?:游|玩|行程)|(?:周末|周六|周日).{0,12}(?:玩|逛|游).{0,4}[一二两三123]天/.test(text);
}

export type BriefIssue = { field: keyof BriefDraft | 'scope'; message: string };

export function parseBriefTurn(raw: string, profile: PlanningProfile): { patch: Partial<BriefDraft>; issues: BriefIssue[]; addModes: boolean } {
  const text = normalizeUtterance(raw);
  const patch: Partial<BriefDraft> = {};
  const issues: BriefIssue[] = [];
  const need = (field: BriefIssue['field'], message: string) => issues.push({ field, message });
  const dates = calendarDates(text, profile.today);
  const days = [...new Set([...text.matchAll(daysPattern)].map((match) => textNumber(match[1]) ?? 0))];
  if (dates.some((date) => !validDate(date) || date < profile.today)) need('date', '请给一个有效的出游日期，例如 2026-12-19。');
  else if (dates.length === 1) patch.date = dates[0];
  else if (dates.length === 2 && /到|至|~|–|—/.test(text) && dates[1] >= dates[0]) {
    const count = (Date.parse(dates[1]) - Date.parse(dates[0])) / DAY_MS + 1;
    if (count <= 2) { patch.date = dates[0]; patch.days = count; }
    else need('date', '这版先生成连续 1–2 天的行程，请缩短日期范围。');
  } else if (dates.length > 1) need('date', '请选一个开始日期，或给出连续两天的日期范围。');
  if (days.length > 1 || days.some((count) => count < 1 || count > 2) || patch.days !== undefined && days.length && patch.days !== days[0]) {
    need('days', '请明确要玩 1 天还是连续 2 天。');
  } else if (days.length === 1) patch.days = days[0];

  const origins = profile.origins.filter((origin) => [origin.label, ...origin.aliases].some((name) => text.toLowerCase().includes(name.toLowerCase())));
  const namingDestination = /想去|前往|要去|想参观/.test(text) && !/出发|起点|集合/.test(text);
  if (origins.length === 1 && !namingDestination) patch.origin = origins[0];
  else if (origins.length > 1) need('origin', '这份行程每天从哪个起点出发？请选一个。');
  else if (/从.{1,22}(?:出发|集合)|起点(?:是|在|改成|[:：])/.test(text)) need('origin', `这个起点还没有可核实的路线。目前可选：${profile.origins.map(({ label }) => label).join('、')}。`);

  const companions = /长辈|爸妈|父母|老人/.test(text) ? '与长辈同行' : /朋友|同行人|家人|同学/.test(text) ? '有同行人' : undefined;
  const alone = /独自|一个人|只有我|我自己/.test(text);
  if (companions && alone) need('companion', '请确认这趟是独自出行，还是有同行人。');
  else if (companions) patch.companion = { kind: 'with_guests', label: companions };
  else if (alone) patch.companion = { kind: 'solo', label: '独自出游' };
  if (/留学生|本地周末|我住墨尔本/.test(text)) patch.trip = 'local_weekend';
  else if (/短住|来墨尔本玩|来访|游客/.test(text)) patch.trip = 'short_stay';

  const transport = text.split(/[,，。；;]/).map((clause) => clause.split(/每(?:一)?段|单程|单段|每次/)[0]).join('；');
  const modeChoice = modeWords.filter(([, pattern]) => pattern.test(transport)).map(([mode]) => mode);
  const addModes = /也行|也可以/.test(transport) && !/只|仅|改用/.test(transport);
  if (/步行和公共交通|步行(?:和|加|或)公交电车火车|交通不限/.test(transport)) patch.modes = [...defaultModes];
  else if (/公共交通/.test(transport)) patch.modes = /仅|只/.test(transport) && !/步行|走路/.test(transport) ? ['train', 'tram', 'bus'] : [...defaultModes];
  else if (modeChoice.length && /只|仅|改用|也行|也可以|都行|都可以|步行出发|坐(?:火车|电车|公交|巴士)/.test(transport)) patch.modes = modeChoice;
  if (/不(?:想|要|能|考虑)?(?:坐|搭)(?:公交|火车|电车)|不开车|不走路/.test(text)) {
    if (!/不开车/.test(text)) need('modes', '请明确允许的交通方式，例如「仅步行」或「步行和公共交通都可以」。');
  }
  if (/自驾|打车|开车|骑行/.test(text) && !/不开车|不自驾|不打车|不骑行/.test(text)) need('modes', '当前方案支持步行和公共交通，请选择其中一种。');
  if (/Frankston|弗兰克斯顿|出城|近郊|海滨|海边/i.test(text)) need('scope', '这个入口先规划墨尔本 CBD。近郊和 Frankston 仍可在现有去程体验中查看。');

  for (const clause of text.split(/[,，。；;]/)) {
    const timing = /结束|收工|出发|集合|开始|开玩/.test(clause);
    const clocks = readClocks(clause);
    if (timing && (clocks.uncertain || clocks.minutes.length > 1)) { need(/结束|收工/.test(clause) ? 'endMinute' : 'startMinute', '请给一个具体的出发或结束时间。'); continue; }
    if (timing && clocks.minutes.length === 1) {
      if (/结束|收工/.test(clause)) patch.endMinute = clocks.minutes[0];
      else patch.startMinute = clocks.minutes[0];
    }
  }
  const limit = /(?:每(?:一)?段|单程|单段|每次)(?:的)?(?:步行|交通|出行|路线|路上)?\s*(?:最多|不超过|不高于|控制在)?\s*(\d{1,3})\s*分钟/.exec(text);
  if (limit) {
    if (Number(limit[1]) === 0 || Number(limit[1]) > 180) need('maxLegMinutes', '请把单段用时上限设为 1–180 分钟。');
    else patch.maxLegMinutes = Number(limit[1]);
  } else if (/少走路|不要走太多|不想走太多|不想太累/.test(text)) {
    need('maxLegMinutes', '你希望每段交通最多多少分钟？例如「每段不超过 15 分钟」。');
  }
  if (/节奏轻松|轻松点|少排|少安排|一天一项/.test(text)) patch.pace = 'relaxed';
  else if (/恢复常规|常规节奏|多安排|一天两项/.test(text)) patch.pace = 'balanced';
  const interests = interestWords.filter(([, pattern]) => pattern.test(text)).map(([interest]) => interest);
  if (interests.length) patch.interests = interests;
  if (/不限门票|付费也可以/.test(text)) patch.freeActivitiesOnly = false;
  else if (/免费(?:展览|展|活动)|(?:只看|只选)免费/.test(text)) patch.freeActivitiesOnly = true;
  if (/行程总预算|整趟预算|旅行总价|总共|住宿预算|必须去|只去|轮椅|无障碍/.test(text)) {
    need('scope', '这些条件还不能自动核实。如要先按已核实的条件规划市区行程，请说「先按可核实的范围继续」。');
  }
  if (/主菜|午餐.{0,4}预算|每人|人均|不限预算/.test(text)) {
    const cap = parseMealBudget(text);
    if (groupTotal.test(text) || cap.mentioned && cap.needsAmount) need('mealBudget', '请按一人一份主菜说明上限，例如「每人一份主菜最多 30 澳元」。');
    else if (cap.budget !== undefined) patch.mealBudget = cap.budget;
  }
  return { patch, issues, addModes };
}

export function resolvePlanBrief(draft: BriefDraft, profile: PlanningProfile, memory?: Omit<MealMemorySession, 'context'>) {
  if (!draft.date || !draft.days || !draft.origin) return null;
  const context: TripContext = { city: profile.city, trip: draft.trip ?? 'short_stay', company: draft.companion?.kind ?? 'unknown' };
  const budget = resolveMealBudget(draft.mealBudget, memory ? { ...memory, context } : undefined);
  const brief: PlanBrief = {
    dates: datesFrom(draft.date, draft.days), origin: draft.origin, timeZone: profile.timeZone, context,
    companionLabel: draft.companion?.label ?? '同行人未指定',
    startMinute: draft.startMinute ?? 10 * 60, endMinute: draft.endMinute ?? 17 * 60, allowedModes: draft.modes ?? defaultModes,
    maxLegMinutes: draft.maxLegMinutes ?? 90, pace: draft.pace ?? 'balanced', interests: draft.interests ?? [],
    freeActivitiesOnly: draft.freeActivitiesOnly, mealBudget: budget.source === 'none' ? undefined : budget.budget,
  };
  return { brief, budget };
}
