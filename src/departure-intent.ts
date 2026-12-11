import { hanNumber, readClocks, textNumber } from './clock-text.ts';

export type CandidateSelector = {
  index?: number;
  minute?: number;
  byDeparture?: boolean;
  position?: 'first' | 'last' | 'previous' | 'next';
  rank?: { by: 'readyAt' | 'departure' | 'arrival' | 'duration'; order: 'min' | 'max' };
};

export type DurationGoal = { kind: 'limit' | 'preference'; minutes: number };

type Intent =
  | { kind: 'lookup'; minutes: number[]; window: 'current' | 'alternatives' | 'earlier' | 'later'; anchor?: number; inclusive?: boolean; around?: boolean }
  | { kind: 'inspect'; selector: CandidateSelector }
  | { kind: 'pick'; selector: CandidateSelector; explicit: boolean }
  | { kind: 'change'; minute?: number }
  | { kind: 'time_only'; minutes: number[] }
  | { kind: 'clarify'; reason: 'unrecognized' | 'ambiguous_time' | 'ambiguous_duration' | 'outside_scope' };

export type DepartureIntent = Intent & { duration?: DurationGoal };

const ordinal = new RegExp(`(?:第\\s*([0-9]{1,3}|[${hanNumber}]{1,3})\\s*[个条项种班]|(?:方案|选项)\\s*([0-9]{1,3}|[${hanNumber}]{1,3}))`);
const cancelVerb = '(?:取消|放弃|撤掉|撤回|撤销)';
const cancelItem = '(?:(?:这(?:个|条|笔|份|次)|本次|当前|刚才的)?(?:修改|调整|改动|提案|预览)|它)';
const cancelCommand = new RegExp(`^(?:请|先|麻烦|帮我)?(?:${cancelVerb}${cancelItem}?|把${cancelItem}${cancelVerb}|不用改了)(?:吧|了)?$`);

export function normalizeUtterance(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim().replace(/[。.!]+$/, '').trim();
}

/** Only the application reads this from a live user message; intent providers never grant writes. */
export function reviewCommand(text: string): 'confirm' | 'cancel' | 'hold' | null {
  const command = text.replace(/\s/g, '');
  if (/^(?:我|请|那就)?(?:(?:确认|同意)保存(?:(?:这个|这份|该)方案)?|确认(?:这个|这份|本次)修改|保存(?:这个|这份|该)方案)$/.test(command)) return 'confirm';
  if (cancelCommand.test(command)) return 'cancel';
  if (/^(?:先|暂时)?(?:不保存|别保存|不要保存|不改|别改)(?:了|吧)?$/.test(command)) return 'hold';
  return null;
}

const durationPattern = new RegExp(
  `(?<![0-9${hanNumber}])(?<preference>最好|尽量|优先|大约|大概|约)?\\s*(?<limit>必须(?:在|控制在)?|最多|不(?:要)?超过|(?:别|不要)超过|控制在|至多|上限(?:为|是)?)?\\s*(?<minutes>[0-9]{1,3}|[${hanNumber}]{1,3})\\s*分钟\\s*(?<end>以内|之内|以下|内|左右|前后)?`,
  'g',
);

function readDurationGoal(text: string): { goal?: DurationGoal; scope: string; invalid?: boolean } {
  const ranges = [...text.matchAll(durationPattern)].filter(({ groups }) => groups?.preference || groups?.limit || groups?.end);
  if (!ranges.length) return { scope: text };
  if (ranges.length !== 1) return { scope: text, invalid: true };
  const match = ranges[0];
  const { preference, limit, minutes: token, end } = match.groups!;
  const inClause = text.slice(0, match.index).split(/[,，;；。]/).at(-1) ?? '';
  // This limit applies to total outbound time. Do not repurpose a stop's
  // duration, a leg's walking limit, or a minimum journey time.
  if (/(?:走路|步行|候车|等车|换乘|午餐|晚餐|展览|停留|至少|不低于)/.test(inClause)) return { scope: text, invalid: true };
  const minutes = textNumber(token);
  if (minutes === null || minutes < 1 || minutes > 360 ||
    (limit?.startsWith('必须') && (preference || /^(?:左右|前后)$/.test(end ?? '')))) return { scope: text, invalid: true };
  const goal: DurationGoal = { kind: preference || /^(?:左右|前后)$/.test(end ?? '') ? 'preference' : 'limit', minutes };
  return { goal, scope: text.slice(0, match.index) + text.slice(match.index + match[0].length) };
}

function outsideScope(text: string, currentDestinationNames: readonly string[]): boolean {
  if (/\d{4}[-/]\d{1,2}|\d{1,2}月\d{1,2}[日号]|明天|后天|下(?:个)?(?:周|礼拜|星期)|改天|换(?:一)?天|(?:换|修改|调整)(?:一下)?日期/.test(text)) return true;
  if (/换个(?:地|景点|目的地)|改去|换去|另一个(?:景点|目的地|出发地)|(?:换|重选|调整|修改|改)(?:一下|一个|个|成|到)?\s*(?:目的地|地点|景点|起点|出发地|午餐|晚餐|餐厅|酒店|活动|票|预约|参观|导览|班次日期)|(?:午餐|晚餐|起点|目的地|日期|预约|参观|导览)(?:也|再|都)?(?:换|改|挪)|返程|回程|必须.{0,16}前到|最晚.{0,16}到|(?:[点时](?:半|\d{1,2}分)?|:\d{2})\s*(?:之前|以前|前)(?:得|要|能不能|能|可|必须)?(?:到|赶到)/.test(text)) return true;
  if (/超过.{0,9}(?:分钟|小时)|最多.{0,9}(?:分钟|小时)|超时也|放宽|缩短.{0,6}用时|(?:修改|调整|增加|减少|改)(?:一下)?预算|预算(?:改为|改成|上限改|降到|提高)|(?:换成|改坐|坐|搭|只用|不坐|不要坐)\s*(?:公交|巴士|火车|电车|地铁|高铁)|开车|打车|骑车/.test(text)) return true;
  const knownPlaces = currentDestinationNames.map((name) => normalizeUtterance(name).toLowerCase()).filter(Boolean);
  for (const match of text.matchAll(/(?:到|去|往)\s*([^,，、;；。?]{2,40}?)\s*的(?:去程|路线|交通|班次|车程)/g)) {
    const place = match[1].trim().toLowerCase();
    if (readClocks(place).bare) continue;
    if (!/^(?:原目的地|原地点|当前目的地|那边|那里|这儿|这里|目的地)$/.test(place) && !knownPlaces.includes(place)) return true;
  }
  // Do not silently fulfil only the first half of an unrelated compound request.
  if (/(?:顺便|另外|同时|再帮我|并且|然后)(?!\s*(?:保留|保持|其他不动|看看|查|保存|确认保存))|(?:预订(?!的|过|好的)|订票|买票|订酒店|下单)/.test(text)) return true;
  const retained = text.split(/[,，;；。]+/).filter((clause) => /^(?:请)?保留\s*\S/.test(clause.trim()));
  return retained.some((clause) => {
    const item = clause.trim().replace(/^(?:请)?保留\s*/, '').toLowerCase();
    return !/^(?:原|现有|当前|目的地|地点|其他|其余|午餐|晚餐|活动|预约|第一天|第二天|已确认|安排)/.test(item)
      && !knownPlaces.some((name) => item.includes(name));
  });
}

export function candidateSelector(text: string, minute?: number): CandidateSelector {
  const indexed = ordinal.exec(text);
  const selector: CandidateSelector = {};
  if (indexed) selector.index = textNumber(indexed[1] ?? indexed[2]) ?? 0;
  if (/最后(?:一)?[个条项种班]/.test(text)) selector.position = 'last';
  else if (/最前(?:一)?[个条项种班]|排在最前/.test(text)) selector.position = 'first';
  else if (/后(?:一)?[个条项种班]|下(?:一)?[个条项种班]/.test(text)) selector.position = 'next';
  else if (/前(?:一)?[个条项种班]|上(?:一)?[个条项种班]/.test(text)) selector.position = 'previous';
  if (/用时最短|花时间最少|最省时间|最快(?!到)|最短/.test(text)) selector.rank = { by: 'duration', order: 'min' };
  else if (/(?:最早|更早|较早|最快)(?:到|抵达)|到得(?:最早|更早|较早|早)/.test(text)) selector.rank = { by: 'arrival', order: 'min' };
  else if (/(?:最晚|更晚|较晚)(?:到|抵达)|到得(?:最晚|更晚|较晚|晚)/.test(text)) selector.rank = { by: 'arrival', order: 'max' };
  else if (/(?:最早|更早|较早)(?:上车|发车)|(?:上车|发车)(?:时间)?(?:最早|更早|较早)/.test(text)) selector.rank = { by: 'departure', order: 'min' };
  else if (/(?:最晚|更晚|较晚)(?:上车|发车)|(?:上车|发车)(?:时间)?(?:最晚|更晚|较晚)/.test(text)) selector.rank = { by: 'departure', order: 'max' };
  else if (/更早|最早|较早|早一点的|早(?:的|那)[个条项班]/.test(text)) selector.rank = { by: 'readyAt', order: 'min' };
  else if (/更晚|最晚|较晚|晚一点的|晚(?:的|那)[个条项班]/.test(text)) selector.rank = { by: 'readyAt', order: 'max' };
  if (minute !== undefined) {
    selector.minute = minute;
    selector.byDeparture = /这班|那班|发车|上车/.test(text) && !/准备出发/.test(text);
  }
  return selector;
}

export function departureIntent(text: string, currentDestinationNames: readonly string[], allowNearby = false): DepartureIntent {
  const duration = readDurationGoal(text);
  if (duration.invalid) return { kind: 'clarify', reason: 'ambiguous_duration' };
  return { ...readIntent(duration.scope, currentDestinationNames, allowNearby, duration.goal), duration: duration.goal };
}

function readIntent(text: string, currentDestinationNames: readonly string[], allowNearby: boolean, duration?: DurationGoal): Intent {
  if (outsideScope(text, currentDestinationNames)) return { kind: 'clarify', reason: 'outside_scope' };
  const clocks = readClocks(text);
  if (clocks.arrivalDeadline) return { kind: 'clarify', reason: 'outside_scope' };
  const { minutes } = clocks;
  const lookupOnly = /只(?:是)?(?:查|看|问)|先(?:查|看)|先不改|别改|不要改|不修改|不改(?:行程|计划)/.test(text);
  const selector = candidateSelector(text, minutes[0]);
  const asksRanking = selector.rank !== undefined && /哪(?:一?[个条班项]|个方案|个候选|个时段)/.test(text);
  const reading = lookupOnly || asksRanking || /查|看看|看下|看一下|看一眼|比较|对比|比一下|是否可行|能不能去|可不可以去|可行吗|能去吗|行不行|(?:能|可以|赶得)赶?上|来得及|有没有|可不可以|还可以|还能|几点(?:到|上车|发车|走)|什么时候(?:出发|上车|到)|(?:需要|要花|要走)?多久|用时多少|怎么样|多少钱|费用多少/.test(text);
  const earlier = /早于|更早|稍早|较早|早(?:一些|些|点|一点)|比.{0,14}早|(?:点|时|:\d{2})(?:之前|以前|前)\s*(?:出发|出门|走)/.test(text);
  const later = /晚于|更晚|稍晚|较晚|晚(?:一些|些|点|一点)|比.{0,14}晚|(?:点|时|:\d{2})(?:之后|以后|后)\s*(?:出发|出门|走)/.test(text);
  const alternative = /(?:其[他它]|别的|不同|几个|多几个|两个|再看|还有).{0,6}(?:时段|时间|选择|方案|出发)|换个时(?:间|段)/.test(text);
  const window = clocks.bound?.direction ?? (earlier ? 'earlier' : later ? 'later' : alternative ? 'alternatives' : 'current');
  const explicitAnchor = /早于|晚于|比.{0,14}(?:早|晚)|(?:点|时|:\d{2})(?:之前|以后|以前|之后|前|后)\s*(?:出发|出门|走)/.test(text);
  const anchor = (clocks.bound || (earlier || later) && explicitAnchor) && minutes.length === 1 ? minutes[0] : undefined;
  const refers = /这(?:个|条|班|项)(?:方案)?|那(?:个|条|班|项)(?:方案)?|候选(?:里|中)|这些(?:方案|候选|班次)/.test(text);
  const pointsAtChoice = selector.index !== undefined || selector.position !== undefined || refers || asksRanking;
  const picks = /(?<!候)选(?!项|择哪|哪个|什么)|就(?:要|用|定)|我要(?:第|这|那)|用(?:第|这|那)|按(?:第|这|那)|拿(?:第|这|那)|就[这那](?:个|条|班)/.test(text);
  const changes = /(?:改|调|挪|拨|换|移)(?:到|成|为|一下|下)|(?:调整|改|换)(?:出发|出门)?时(?:间|段)|提前到|推迟到|改(?:个|一下|下)?(?:时|出发)|定在|换个时(?:间|段)/.test(text)
    && !/修改(?:了|吗|是什么)|怎么改|改了什么/.test(text);
  const conditionalChange = /(?:如果|要是|假如|若).{0,70}(?<!不)(?:来得及|赶得上|能赶上|可行|能到|能去).{0,12}(?:就|那就|那么)\s*(?:帮我|请)?\s*(?:把\s*(?:出发(?:时间|时刻)?|去程|行程)?)?\s*(?:改|调|换|挪|定)/.test(text);
  if (clocks.uncertain) {
    if (allowNearby && clocks.approximate && !clocks.bound && !picks &&
      (lookupOnly || !changes && (reading || /出发|出门/.test(text)))) return { kind: 'lookup', minutes, window: 'current', around: true };
    if ((changes || conditionalChange) && !lookupOnly) return { kind: 'change' };
    return { kind: 'clarify', reason: 'ambiguous_time' };
  }
  if (reading && (!conditionalChange || lookupOnly)) {
    if (pointsAtChoice && minutes.length <= 1 && anchor === undefined) return { kind: 'inspect', selector };
    return { kind: 'lookup', minutes: anchor === undefined ? minutes : [], window, anchor, inclusive: clocks.bound?.inclusive };
  }
  if (/(?:不要|先别|别|不想|不用|不)(?:选择|选|用|改|换)/.test(text)) return { kind: 'clarify', reason: 'unrecognized' };
  if (changes || conditionalChange) {
    if (minutes.length > 1) return { kind: 'clarify', reason: 'ambiguous_time' };
    return { kind: 'change', minute: minutes[0] };
  }
  if (picks || selector.index !== undefined || selector.position) {
    if (minutes.length > 1) return { kind: 'clarify', reason: 'ambiguous_time' };
    return { kind: 'pick', selector, explicit: picks };
  }
  if (clocks.bare) return { kind: 'time_only', minutes };
  if (duration && (minutes.length === 0 || /出发|出门/.test(text))) return { kind: 'lookup', minutes, window, anchor, inclusive: clocks.bound?.inclusive };
  if (alternative || earlier || later || clocks.bound) return { kind: 'lookup', minutes: anchor === undefined ? minutes : [], window, anchor, inclusive: clocks.bound?.inclusive };
  return { kind: 'clarify', reason: 'unrecognized' };
}
