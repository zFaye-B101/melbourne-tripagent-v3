import type { Candidate, Fare, Proposal, Route, TripPlan, WindowResult } from './contracts.ts';
import { outboundMinuteLimit, routeLocalDate } from './outbound-adjustment.ts';
import type { createOutboundAdjustment } from './outbound-adjustment.ts';
import { onServiceDate } from './clock-text.ts';
import { departureIntent, normalizeUtterance, reviewCommand } from './departure-intent.ts';
import type { CandidateSelector, DurationGoal } from './departure-intent.ts';
import { hintsAtOutbound, mentionsRelativeTime, mentionsSameVehicle, permitsPreview, readOutboundHint } from './outbound-model.ts';
import type { OutboundModel } from './outbound-model.ts';
import { transitClock, transitLegText, tripDurationText } from './transit-text.ts';
import { numberedMatches } from './visible-options.ts';

type Engine = ReturnType<typeof createOutboundAdjustment>;
type Lookup = Awaited<ReturnType<Engine['agent']['lookup']>>;
type Choice = { number: number; candidate: Candidate };
type Shown = { lookup: Lookup; choices: Choice[]; duration?: DurationGoal; explanation?: string; vehicle?: string; focused?: number };

export type DialogueReply = {
  kind: 'lookup' | 'choose' | 'preview' | 'saved' | 'cancelled' | 'clarify' | 'unsupported'
    | 'awaiting_confirmation' | 'no_proposal' | 'recheck_required' | 'busy';
  message: string;
  revision: number;
  windows?: WindowResult[];
  choices?: Choice[];
  proposal?: Proposal;
};

type DialogueOptions = {
  destinationNames?: readonly string[]; comparisonStarts?: readonly string[]; liveSchedule?: boolean; model?: OutboundModel;
};

const evidenceLabel = {
  schedule: '计划时刻', timetable_replay: '计划时刻回放', walking_snapshot: '步行路线回放', realtime: '实时', synthetic: '合成测试',
};

function clock(instant: string, plan: TripPlan): string {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: plan.constraints.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(instant));
}

function boardingTime(candidate: Candidate) {
  return candidate.route.legs?.find(({ mode }) => mode !== 'walk')?.departure ?? candidate.route.departure;
}

function vehicleJourney(candidate: Candidate): string | undefined {
  const transit = candidate.route.legs?.filter((leg) => leg.mode !== 'walk');
  if (!transit?.length || !transit.every((leg) => leg.tripId)) return undefined;
  return JSON.stringify([transit.map((leg) => [leg.tripId, leg.from, leg.to, leg.departure, leg.arrival]), candidate.route.arrival]);
}

function vehicleKey(route: Route): string | undefined {
  const rides = route.legs?.filter((leg) => leg.mode !== 'walk');
  return rides?.length && rides.every((leg) => leg.tripId) ? JSON.stringify(rides.map((leg) => leg.tripId)) : undefined;
}

const requestedLimit = (goal?: DurationGoal) => goal?.kind === 'limit' ? goal.minutes : undefined;

function fareText(fare: Fare, delta = false): string {
  const format = new Intl.NumberFormat('zh-CN', {
    style: 'currency', currency: fare.currency, currencyDisplay: 'code', signDisplay: delta ? 'exceptZero' : 'auto',
  });
  return format.format(fare.minorUnits / (10 ** (format.resolvedOptions().maximumFractionDigits ?? 2)));
}

function previewText(proposal: Proposal, plan: TripPlan, duration?: DurationGoal): string {
  const { before, after, retainedItems, fareChange } = proposal;
  const fare = fareChange.status === 'comparable'
    ? `去程费用 ${fareText(fareChange.before)} → ${fareText(fareChange.after)}（差额 ${fareText({ ...fareChange.after, minorUnits: fareChange.deltaMinorUnits }, true)}）。`
    : fareChange.status === 'different_basis' ? '前后费用条件不同，暂不比较差额。' : '去程费用待核实。';
  const zone = plan.constraints.timeZone;
  const summary = `从 ${clock(before.readyAt, plan)} 出发（预计 ${transitClock(before.route.arrival, zone)} 到）改为 ${clock(after.readyAt, plan)}（预计 ${transitClock(after.route.arrival, zone)} 到，含等车 ${tripDurationText(after.totalMinutes)}）。`;
  const retained = retainedItems.length ? `保留：${retainedItems.map((item) => item.label).join('、')}。` : '保留原目的地和其他安排。';
  const detail = transitLegText(after.route, zone);
  const goal = duration?.kind === 'limit' ? `本次上限 ${outboundMinuteLimit(plan.constraints, duration.minutes)} 分钟。` : '';
  return `${summary}${goal}${retained}${fare}${detail ? `\n${detail}` : ''}\n依据：${evidenceLabel[after.evidence.kind]} · ${after.evidence.source}。\n还没保存。要采用这个修改，请说「确认保存」；也可以说「取消修改」。`;
}

function listText(lookup: Lookup, choices: Choice[], plan: TripPlan, destination: string, duration?: DurationGoal): string {
  const shownJourneys = new Map<string, number>();
  const preference = duration?.kind === 'preference' ? duration.minutes : duration ? undefined : plan.constraints.preferredOutboundMinutes;
  const cap = outboundMinuteLimit(plan.constraints, requestedLimit(duration));
  const rows = lookup.windows.map((window) => {
    const time = clock(window.readyAt, plan);
    const pending = choices.filter((choice) => choice.candidate.readyAt === window.readyAt);
    if (pending.length) return pending.map(({ number, candidate }) => {
      const zone = plan.constraints.timeZone;
      const boarding = transitClock(boardingTime(candidate), zone);
      const boardingLabel = candidate.route.modes.some((mode) => mode !== 'walk') ? '上车' : '启程';
      const journey = vehicleJourney(candidate);
      const seen = journey ? shownJourneys.get(journey) : undefined;
      if (journey && seen === undefined) shownJourneys.set(journey, number);
      const detail = seen === undefined ? transitLegText(candidate.route, zone)
        : `   与方案 ${seen} 乘同一班车，预计到达时间相同。`;
      const goal = preference === undefined ? '' : candidate.totalMinutes <= preference
        ? '；符合用时偏好' : `；比用时偏好多 ${tripDurationText(candidate.totalMinutes - preference)}`;
      return `${number}. ${time} 准备出发，${boarding} ${boardingLabel}，预计 ${transitClock(candidate.route.arrival, zone)} 到，含等待 ${tripDurationText(candidate.totalMinutes)}${goal}（${evidenceLabel[candidate.evidence.kind]} · ${candidate.evidence.source}）${detail ? `\n${detail}` : ''}`;
    }).join('\n');
    if (window.status === 'unverified') {
      if (window.unverifiedReason === 'not_covered') return `${time}：该日期、地点或交通方式没有可用的路线数据，班次待核实。`;
      if (window.unverifiedReason === 'provider_error') return `${time}：路线服务暂时无法查询，班次待核实。`;
      return `${time}：数据待核实，暂不能判断能否按要求到达。`;
    }
    if (window.status === 'invalid_time') return `${time}：时刻不适用于当前行程。`;
    const reasons = new Set(window.rejected.flatMap((offer) => offer.reasons));
    const explanation = [
      reasons.has('route_interrupted') && (window.rejected.some((offer) => offer.interruption?.kind === 'simulated') ? '原班次受模拟中断影响' : '有班次中断'),
      reasons.has('time_limit_exceeded') && `有方案超过 ${cap} 分钟`,
      reasons.has('arrival_deadline_missed') && '会错过原安排要求的到达时间',
      reasons.has('departs_before_ready') && '有班次已在准备出发前开走',
      reasons.has('mode_not_allowed') && '交通方式不符合当前条件',
    ].filter(Boolean).join('；');
    return `${time}：已查候选中没有合格方案${explanation ? `（${explanation}）` : ''}。`;
  });
  const conditions = [cap !== undefined ? `用时上限 ${cap} 分钟` : '', preference !== undefined ? `优先 ${preference} 分钟内` : '']
    .filter(Boolean).join('；');
  return `去 ${destination}｜${plan.constraints.serviceDate}（行程当地时间）${conditions ? `\n${conditions}，含候车和接驳。` : ''}\n${rows.join('\n')}\n原行程未修改。`;
}

function matchingChoices(shown: Shown, selector: CandidateSelector, time?: string): Choice[] {
  const filtered = shown.choices.filter(({ candidate }) => (
    time === undefined || Math.floor(Date.parse(selector.byDeparture ? boardingTime(candidate) : candidate.readyAt) / 60_000) === Math.floor(Date.parse(time) / 60_000)
  ));
  let matching = numberedMatches(filtered, selector, shown.focused, !selector.rank && time === undefined);
  const rank = selector.rank;
  if (rank && matching.length > 1) {
    const value = ({ candidate }: Choice) => rank.by === 'duration' ? candidate.totalMinutes
      : Date.parse(rank.by === 'readyAt' ? candidate.readyAt : rank.by === 'departure' ? boardingTime(candidate) : candidate.route.arrival);
    const scores = matching.map(value);
    const edge = rank.order === 'min' ? Math.min(...scores) : Math.max(...scores);
    matching = matching.filter((choice) => value(choice) === edge);
  }
  return matching;
}

/** One app-owned conversation. A second input cannot queue a confirmation ahead of a displayed preview. */
export function createOutboundConversation(engine: Engine, options: DialogueOptions = {}) {
  const names = [...(options.destinationNames ?? [])];
  const suggested = [...(options.comparisonStarts ?? [])];
  const destination = names[0] ?? engine.readPlan().constraints.destinationId;
  let displayed: Proposal | null = null;
  let last: Shown | null = null;
  let awaiting: { action: 'choose' | 'inspect' | 'change_time'; duration?: DurationGoal } | null = null;
  let busy = false;

  const reply = (kind: DialogueReply['kind'], message: string, extra: Pick<DialogueReply, 'choices' | 'windows' | 'proposal'> = {}): DialogueReply => (
    structuredClone({ kind, message, revision: engine.readPlan().revision, ...extra })
  );
  const dropPreview = () => {
    if (displayed) engine.review.cancel(displayed.id);
    displayed = null;
  };
  const validTripTime = (minute: number, plan: TripPlan) => onServiceDate(plan.constraints.serviceDate, plan.constraints.timeZone, minute);
  const unclearTime = () => reply('clarify', '请给出行程当地的具体时刻，例如「上午 9 点」或「14:30」。');

  async function query(times: readonly string[], duration?: DurationGoal, explanation?: string, vehicle?: string) {
    last = null;
    const lookup = await engine.agent.lookup(times, requestedLimit(duration));
    if (lookup.revision !== engine.readPlan().revision) return null;
    if (vehicle) lookup.windows = lookup.windows.map((window) => {
      if (window.status !== 'feasible') return window;
      const candidates = window.candidates.filter((candidate) => vehicleKey(candidate.route) === vehicle);
      return { ...window, candidates, status: candidates.length ? 'feasible' : 'no_qualifying_route' };
    });
    const compare = options.liveSchedule && lookup.windows.length > 1;
    const choices = lookup.windows.flatMap((window) => compare ? window.candidates.slice(0, 1) : window.candidates)
      .map((candidate, index) => ({ number: index + 1, candidate }));
    last = { lookup, choices, duration, explanation, vehicle };
    return last;
  }

  function showLatest(kind: 'choose' | 'lookup', explanation = ''): DialogueReply {
    const plan = engine.readPlan();
    return last ? reply(kind, `${explanation}${last.explanation ?? ''}${listText(last.lookup, last.choices, plan, destination, last.duration)}`, {
      windows: last.lookup.windows, choices: last.choices,
    }) : reply('clarify', '请先查一个出发时段，再从可行方案里选择。');
  }

  async function useCandidate(action: 'inspect' | 'pick', selector: CandidateSelector, requestedDuration?: DurationGoal): Promise<DialogueReply> {
    dropPreview();
    const plan = engine.readPlan();
    const duration = requestedDuration ?? awaiting?.duration ?? last?.duration;
    const { index, minute, byDeparture, position, rank } = selector;
    const chosenTime = minute === undefined ? undefined : validTripTime(minute, plan);
    if (chosenTime === null) return unclearTime();
    if ((action === 'pick' || rank) && chosenTime !== undefined && index === undefined && !byDeparture && !position
      && !last?.lookup.windows.some((window) => Date.parse(window.readyAt) === Date.parse(chosenTime))) {
      if (!(await query([chosenTime], duration, last?.explanation, last?.vehicle))) return reply('clarify', '行程刚有更新，请重新查一下。');
    }
    const shown = last;
    if (!shown || !shown.choices.length) {
      awaiting = null;
      return shown ? showLatest('lookup') : reply('clarify', '请先查出发时段，再从可行方案里查看或选择。');
    }
    const requestedWindow = chosenTime === undefined || byDeparture || index !== undefined || position ? undefined
      : shown.lookup.windows.find((window) => Date.parse(window.readyAt) === Date.parse(chosenTime));
    if (requestedWindow && !requestedWindow.candidates.length) {
      last = { ...shown, lookup: { revision: shown.lookup.revision, windows: [requestedWindow] }, choices: [] };
      awaiting = null;
      return showLatest('lookup');
    }
    const matched = matchingChoices(shown, selector, chosenTime);
    if (matched.length !== 1) {
      awaiting = { action: action === 'inspect' ? 'inspect' : 'choose', duration };
      shown.focused = undefined;
      const actionLabel = action === 'inspect' ? '查看' : '选用';
      return showLatest('choose', matched.length ? `你想${actionLabel}第几个方案？\n` : `没有匹配这个说法的候选，请用列表编号${actionLabel}。\n`);
    }
    const option = matched[0];
    const { candidate } = option;
    awaiting = null;
    if (action === 'inspect') {
      const cap = outboundMinuteLimit(plan.constraints, requestedLimit(duration));
      if (cap !== undefined && candidate.totalMinutes > cap) {
        return reply('lookup', `方案 ${option.number} 需 ${tripDurationText(candidate.totalMinutes)}，超过 ${cap} 分钟的上限。原行程未修改。`);
      }
      const windows = shown.lookup.windows.filter((window) => window.readyAt === candidate.readyAt)
        .map((window) => ({ ...window, candidates: [candidate] }));
      shown.focused = option.number;
      return reply('lookup', listText({ revision: shown.lookup.revision, windows }, [option], plan, destination, duration), { windows, choices: [option] });
    }
    const draft = await engine.agent.preview({ baseRevision: shown.lookup.revision, readyAt: candidate.readyAt, routeId: candidate.route.id }, requestedLimit(duration));
    if (draft.status !== 'proposed') {
      last = null;
      const detail = draft.status === 'selection_unavailable' && draft.result.status !== 'feasible'
        ? `\n${listText({ revision: shown.lookup.revision, windows: [draft.result] }, [], plan, destination, duration)}` : '';
      return reply('recheck_required', `这个候选已不能按当前条件预览，原行程没改。请重新查一下。${detail}`, {
        windows: draft.status === 'selection_unavailable' ? [draft.result] : undefined,
      });
    }
    const response = reply('preview', previewText(draft.proposal, plan, duration), { proposal: draft.proposal });
    shown.focused = option.number;
    displayed = draft.proposal;
    return response;
  }

  async function fromModel(text: string, plan: TripPlan, duration?: DurationGoal): Promise<DialogueReply> {
    dropPreview();
    last = null;
    awaiting = null;
    const hinted = readOutboundHint(await options.model?.(text).catch(() => null));
    if (!hinted || hinted.action === 'clarify' || hinted.offsetMinutes === null) return unclearTime();
    const ready = Date.parse(plan.outbound.readyAt) + hinted.offsetMinutes * 60_000;
    if (routeLocalDate(ready, plan.constraints.timeZone) !== plan.constraints.serviceDate) {
      return reply('clarify', '按这个时间调整会跨到另一天。请给当前行程日期内的时间。');
    }
    const same = hinted.sameVehicle || mentionsSameVehicle(text);
    const vehicle = same ? vehicleKey(plan.outbound.route) : undefined;
    if (same && !vehicle) return reply('clarify', '原去程没有可核对的车次。请先查并选定原班次，或说明可以查其他班次。');
    const time = new Date(ready).toISOString();
    const suggested = clock(time, plan);
    const description = hinted.offsetMinutes === 0 ? '用原出发时刻'
      : `比原出发时刻${hinted.offsetMinutes > 0 ? '晚' : '早'} ${Math.abs(hinted.offsetMinutes)} 分钟`;
    if (!await query([time], duration, `按${description}（${suggested}）查询${vehicle ? '，只比较原班次' : ''}。\n`, vehicle)) {
      return reply('clarify', '行程刚有更新，请重新查一下。');
    }
    if (hinted.action !== 'preview_change' || !permitsPreview(text)) return showLatest('lookup');
    const [hour, minute] = suggested.split(':').map(Number);
    return useCandidate('pick', { minute: hour * 60 + minute }, duration);
  }

  async function turn(raw: string): Promise<DialogueReply> {
    const text = normalizeUtterance(raw);
    const plan = engine.readPlan();
    if (last && last.lookup.revision !== plan.revision) last = null;
    if (displayed && (displayed.baseRevision !== plan.revision || engine.review.pending()?.id !== displayed.id)) displayed = null;

    const command = reviewCommand(text);
    if (command === 'confirm') {
      if (!displayed) return reply('no_proposal', '当前没有可确认的预览。请先选一个方案查看修改内容。');
      const result = await engine.review.confirm(displayed.id);
      if (result.status === 'saved') {
        displayed = null;
        last = null;
        awaiting = null;
        return reply('saved', `已保存：${clock(result.plan.outbound.readyAt, result.plan)} 准备出发，预计 ${transitClock(result.plan.outbound.route.arrival, plan.constraints.timeZone)} 到。其他安排照旧。`);
      }
      if (result.status === 'storage_error') return reply('recheck_required', '浏览器未能保存行程。预览仍在，可以重试确认。');
      if (result.status === 'recheck_required') {
        if (result.reason === 'source_unverified') return reply('recheck_required', '暂时无法复核这个方案，未保存。预览仍在，等数据恢复后可以重新确认。', { windows: [result.result] });
        displayed = null;
        last = null;
        return reply('recheck_required', '班次、费用或依据有变化，未保存。请重新查并核对新提案。', { windows: [result.result] });
      }
      displayed = null;
      return reply('no_proposal', '原预览已经失效，请重新选一个方案。');
    }
    if (command === 'cancel') {
      const hadPreview = displayed !== null;
      dropPreview();
      awaiting = null;
      return hadPreview ? reply('cancelled', '已取消修改，已保存行程保持原样。')
        : reply('no_proposal', '现在没有待取消的预览。已保存行程保持原样。');
    }
    if (command === 'hold') return reply('awaiting_confirmation', '保持原行程，暂不保存改动。');

    const intent = departureIntent(text, names, options.liveSchedule);
    const relative = mentionsRelativeTime(text);
    const same = mentionsSameVehicle(text);
    const unresolved = intent.kind === 'clarify' && intent.reason === 'unrecognized' && /出发|出门|启程|去程|班次|班车/.test(text);
    const needsModel = (intent.kind === 'lookup' && !intent.minutes.length && intent.anchor === undefined ||
      intent.kind === 'change' && intent.minute === undefined ||
      intent.kind === 'clarify' && intent.reason === 'unrecognized') && (relative || same || unresolved);
    if (needsModel && options.model) return fromModel(text, plan, intent.duration);
    if (needsModel && (relative || same)) {
      dropPreview();
      last = null;
      awaiting = null;
      return unclearTime();
    }
    if (intent.kind === 'clarify') {
      if (intent.reason === 'outside_scope') {
        dropPreview();
        last = null;
        awaiting = null;
        return reply('unsupported', '这版只核对或调整当前日期、原起终点的去程时段，其他安排和已确认条件仍保留。请只指定想查或修改的出发时间。');
      }
      if (intent.reason === 'ambiguous_time') {
        dropPreview();
        last = null;
        return unclearTime();
      }
      if (intent.reason === 'ambiguous_duration') {
        dropPreview();
        last = null;
        return reply('clarify', '请给一个去程总用时条件，例如「最好 90 分钟内」或「必须 90 分钟内」，包含候车和步行。');
      }
      return displayed
        ? reply('awaiting_confirmation', `${clock(displayed.after.readyAt, plan)} 出发的修改仍是预览。要采用请说「确认保存」，也可以取消。`)
        : reply('clarify', '你想查一个出发时间，还是选择已查到的方案来调整行程？');
    }
    if (intent.kind === 'inspect') return useCandidate('inspect', intent.selector, intent.duration);
    if (intent.kind === 'pick') return useCandidate(awaiting?.action === 'inspect' && !intent.explicit ? 'inspect' : 'pick', intent.selector, intent.duration);
    if (intent.kind === 'change') {
      dropPreview();
      if (intent.minute === undefined) {
        awaiting = { action: 'change_time', duration: intent.duration ?? last?.duration };
        return reply('clarify', '想改到哪个出发时间？原计划会保留，直到你预览并确认。');
      }
      return useCandidate('pick', { minute: intent.minute }, intent.duration);
    }
    if (intent.kind === 'time_only' && awaiting) {
      return intent.minutes.length === 1 ? useCandidate(awaiting.action === 'inspect' ? 'inspect' : 'pick', { minute: intent.minutes[0] }, intent.duration) : unclearTime();
    }

    dropPreview();
    awaiting = null;
    let ready: (string | null)[] = intent.minutes.map((minute) => validTripTime(minute, plan));
    let explanation: string | undefined;
    if (intent.kind === 'lookup' && intent.around) {
      const center = ready[0];
      const minute = intent.minutes[0];
      if (!center) return unclearTime();
      ready = [minute - 5, minute, minute + 5].filter((value) => value >= 0 && value < 1440).map((value) => validTripTime(value, plan));
      explanation = `按 ${clock(center, plan)} 左右，比较前后 5 分钟的准备时间。\n`;
    }
    if (!ready.length && intent.kind === 'lookup' && intent.window !== 'current') {
      const anchor = intent.anchor === undefined ? plan.outbound.readyAt : validTripTime(intent.anchor, plan);
      if (anchor === null) return unclearTime();
      const baseline = Date.parse(anchor);
      const alternatives = options.liveSchedule ? [-30, -15, 0, 15, 30].map((offset) => baseline + offset * 60_000)
        .filter((instant) => routeLocalDate(instant, plan.constraints.timeZone) === plan.constraints.serviceDate)
        .map((instant) => new Date(instant).toISOString()) : suggested;
      ready = alternatives.filter((time) => {
        const instant = Date.parse(time);
        if (!Number.isFinite(instant)) return false;
        if (instant === baseline) return intent.inclusive === true;
        return intent.window === 'earlier' ? instant < baseline : intent.window === 'later' ? instant > baseline : true;
      }).sort((a, b) => Date.parse(a) - Date.parse(b));
      if (!ready.length) {
        last = null;
        return reply('clarify', '还没有可比较的具体时段。你想查几点？');
      }
    }
    if (!ready.length) ready = [plan.outbound.readyAt];
    if (ready.some((time) => time === null)) {
      last = null;
      return unclearTime();
    }
    const vehicle = same ? vehicleKey(plan.outbound.route) : undefined;
    if (same && !vehicle) {
      last = null;
      return reply('clarify', '原去程没有可核对的车次。请先查并选定原班次，或说明可以查其他班次。');
    }
    if (!(await query(ready.filter((time): time is string => time !== null), intent.duration, explanation, vehicle))) {
      return reply('clarify', '行程刚有更新，请重新查一下。');
    }
    return showLatest('lookup');
  }

  return {
    discardPreview: dropPreview,
    async handleUserText(text: string): Promise<DialogueReply> {
      if (busy) return reply('busy', '上一条还在处理。请看完结果后再继续。');
      busy = true;
      try { return await turn(text); }
      finally { busy = false; }
    },
  };
}
