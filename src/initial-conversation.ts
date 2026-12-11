import type { Candidate, ItineraryItem, TravelMode, TripPlan } from './contracts.ts';
import { normalizeUtterance } from './departure-intent.ts';
import { initialOfferKey } from './initial-planner.ts';
import type { InitialPlanBuilder, InitialPlanResult } from './initial-planner.ts';
import type { MealMemorySession, TripContext } from './meal-preferences.ts';
import { localClockText, parseBriefTurn, resolvePlanBrief } from './plan-brief.ts';
import type { BriefDraft, BriefIssue, PlanningProfile } from './plan-brief.ts';
import { money } from './slot-conversation.ts';
import { transitLegText, tripDurationText } from './transit-text.ts';

type Resolved = NonNullable<ReturnType<typeof resolvePlanBrief>>;
type Save = (plan: TripPlan, context: TripContext) => { plan: TripPlan; context: TripContext };
export type InitialDialogueReply = {
  kind: 'need_details' | 'brief_preview' | 'planning_blocked' | 'initial_preview' | 'initial_saved' | 'intake_cancelled' | 'busy';
  message: string;
  saved?: ReturnType<Save>;
};

const travelLabels: Record<TravelMode, string> = { walk: '步行', train: '火车', tram: '电车', bus: '公交' };
const interestLabels = { art: '艺术', screen: '影视和游戏', books: '图书和文学' };

function describeBrief({ brief, budget }: Resolved, draft: BriefDraft): string {
  const after = localClockText(brief.startMinute);
  const before = localClockText(brief.endMinute);
  const userValues = [
    `日期：${brief.dates.join('、')}（墨尔本当地日期），每天从${brief.origin.label}出发`,
    draft.companion ? `同行：${brief.companionLabel}` : '同行人：未指定',
    draft.startMinute !== undefined || draft.endMinute !== undefined ? `${draft.startMinute !== undefined ? `每天 ${after} 后出发` : ''}${draft.startMinute !== undefined && draft.endMinute !== undefined ? '；' : ''}${draft.endMinute !== undefined ? `每天 ${before} 前结束` : ''}` : '',
    draft.modes ? `交通方式：${draft.modes.map((mode) => travelLabels[mode]).join('、')}` : '',
    draft.maxLegMinutes !== undefined ? `单段最多 ${brief.maxLegMinutes} 分钟（含候车）` : '',
    draft.pace ? `节奏：${draft.pace === 'relaxed' ? '每天一项活动和一顿午餐' : '每天两项活动和一顿午餐'}` : '',
    draft.interests?.length ? `优先考虑${draft.interests.map((interest) => interestLabels[interest]).join('、')}` : '',
    draft.freeActivitiesOnly ? '只选免费活动' : '',
  ].filter(Boolean);
  const suggested = [
    '在墨尔本 CBD 安排活动和午餐；行程到最后一站结束',
    draft.trip === undefined ? '按短住游客情境规划' : '',
    draft.startMinute === undefined ? `每天 ${after} 后出发` : '',
    draft.endMinute === undefined ? `每天 ${before} 前结束` : '',
    draft.modes === undefined ? '允许步行和公共交通' : '',
    draft.maxLegMinutes === undefined ? `单段最多 ${brief.maxLegMinutes} 分钟（含候车）` : '',
    draft.pace === undefined ? '每天两项活动和一顿午餐' : '',
  ].filter(Boolean);
  if (draft.trip) userValues.push(`出行情境：${draft.trip === 'local_weekend' ? '本地周末' : '短住游客'}`);
  let mealBudget = '午餐主菜未设上限。';
  if (budget.source !== 'none' && budget.budget) {
    mealBudget = `${budget.source === 'saved' ? '适用的历史偏好' : '本次要求'}：每人一份主菜${budget.budget.inclusive ? '不超过' : '低于'} ${money({ ...budget.budget, basis: 'one main' })}。`;
  } else if (budget.source === 'none' && budget.reason === 'conflict') mealBudget = '历史主菜预算互相冲突，本次未套用。你可以设一个本次上限。';
  return `请核对行程条件。\n本次输入：${userValues.join('；')}。\n系统建议：${suggested.join('；')}。\n${mealBudget}\n可先更改条件；核对后说「确认生成行程」。`;
}

function tripClock(instant: string, timeZone: string): string {
  return new Intl.DateTimeFormat('zh-CN', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(instant));
}

function travelText(candidate: Candidate, timeZone: string) {
  const mode = candidate.route.modes.map((item) => travelLabels[item]).join('＋');
  const detail = transitLegText(candidate.route, timeZone);
  return `${tripClock(candidate.readyAt, timeZone)} 可出发 · ${mode}共 ${tripDurationText(candidate.totalMinutes)}${candidate.waitMinutes ? `（含启程前等待 ${tripDurationText(candidate.waitMinutes)}）` : ''} · 预计 ${tripClock(candidate.route.arrival, timeZone)} 到${detail ? `。\n${detail}` : ''}`;
}

function offerText(item: ItineraryItem) {
  const cost = item.kind === 'meal' ? `${money(item.fare)}／人一份主菜`
    : item.fare?.minorUnits === 0 ? '免费入场' : `参考票价 ${money(item.fare)}`;
  return `${item.label}｜${cost}\n   ${(item.sourceUrl ?? '')}${item.meal ? ` · ${item.meal.restaurantName}` : ''}`;
}

function describePlan(plan: TripPlan, brief: Resolved['brief']) {
  const { timeZone } = plan.constraints;
  const all = plan.itinerary ?? [];
  const lines = all.flatMap((day, index) => {
    const outbound = index === 0 ? plan.outbound as Candidate : day.departure;
    return [
      `第 ${index + 1} 天 · ${day.date}`,
      ...(outbound ? [`   ${brief.origin.label} → 首站：${travelText(outbound, timeZone)}。`] : []),
      ...day.items.flatMap((item) => {
        const fromPrevious = day.connections?.find((link) => link.to.id === item.id);
        return [
          ...(fromPrevious?.kind === 'route' ? [`   上一站 → 此处：${travelText(fromPrevious.candidate, timeZone)}。`]
            : fromPrevious?.kind === 'same_venue' ? ['   同一场馆内，预留转场时间。'] : []),
          `   ${tripClock(item.startsAt, timeZone)}–${tripClock(item.endsAt, timeZone)} ${offerText(item)}`,
        ];
      }),
    ];
  });
  const routes = [plan.outbound, ...all.flatMap((day) => [day.departure, ...(day.connections?.flatMap((c) => c.kind === 'route' ? [c.candidate] : []) ?? [])])];
  const routeSources = [...new Set(routes.flatMap((route) => route?.evidence.source ? [`${route.evidence.source}${route.evidence.url ? ` ${route.evidence.url}` : ''}`] : []))];
  const mealFares = all.flatMap((day) => day.items.filter(({ kind }) => kind === 'meal').map(({ fare }) => fare));
  const firstFare = mealFares[0];
  const mealTotal = firstFare && mealFares.every((fare) => fare?.currency === firstFare.currency && fare?.basis === firstFare.basis)
    ? `午餐主菜参考合计 ${money({ ...firstFare, minorUnits: mealFares.reduce((sum, fare) => sum + (fare?.minorUnits ?? 0), 0) })}／人，未含饮料、加点及支付手续费。\n` : '';
  return `找到一份符合条件的 ${all.length} 天行程（墨尔本当地时间）。\n${lines.join('\n')}\n${mealTotal}路线依据：${routeSources.join('；')}。停留用时按本次安排估算。\n还没保存。核对后说「确认保存新行程」，或继续修改条件。`;
}

function explainBlock(result: Extract<InitialPlanResult, { status: 'blocked' }>, profile: PlanningProfile) {
  const date = result.date ? `${result.date}：` : '';
  const text = {
    invalid_brief: '出发或结束时间不成立，请修改时间。',
    unverified_catalogue: `这个日期的活动或菜单还没有可用快照。已核实的日期：${profile.availableDates.join('、')}。`,
    no_verified_activities: '在这些日期及票价条件下，没有足够的已核实活动。可以调整日期或减少每天活动数。',
    no_verified_meal: '没有符合日期、营业时段及主菜上限的已核实午餐。可以修改日期或预算。',
    catalogue_too_large: '候选超出本轮可验算范围，请缩小日期或地点。',
    unverified_connections: '部分接驳没有路线覆盖，现有记录不足以拼出完整行程。可以换集合点或查询日期。',
    no_fit: '按这些时间和交通约束，已核实的活动与午餐无法衔接。可以明确调整出发、结束时间、交通方式或单段用时上限。',
    repeat_conflict: '每天分别能排出行程，但现有活动不足以避免跨天重复。可以减少每天安排的活动数或调整日期。',
  }[result.reason];
  return `${date}${text} 没有生成可保存的行程，原行程保持不变。`;
}

export function createInitialConversation(profile: PlanningProfile, build: InitialPlanBuilder, save: Save, readMemory?: () => Omit<MealMemorySession, 'context'> | undefined) {
  let draft: BriefDraft = {};
  const blockers = new Map<BriefIssue['field'], string>();
  let card: Resolved | null = null;
  let proposal: { request: Resolved; plan: TripPlan } | null = null;
  let building = false;
  const reply = (kind: InitialDialogueReply['kind'], message: string, saved?: ReturnType<Save>): InitialDialogueReply => ({ kind, message, saved });
  const key = (resolved: Resolved) => JSON.stringify(resolved);
  const resolve = () => resolvePlanBrief(draft, profile, readMemory?.());

  function askOrReview() {
    const known = [draft.date, draft.days ? `${draft.days} 天` : '', draft.origin?.label, draft.companion?.label].filter(Boolean);
    const prefix = known.length ? `已记下：${known.join('、')}。\n` : '';
    if (blockers.size) return reply('need_details', `${prefix}${[...new Set(blockers.values())].join('\n')}`);
    const questions = [
      !draft.date ? `从哪一天开始？用具体日期就好（例如 ${profile.availableDates[0] ?? '2026-12-19'}）。` : '',
      !draft.days ? '打算玩 1 天还是连续 2 天？' : '',
      !draft.origin ? `每天从哪里集合出发？现有路线覆盖${profile.origins.map(({ label }) => label).join('和')}。` : '',
    ].filter(Boolean);
    if (questions.length) return reply('need_details', `${prefix}${questions.join('\n')}`);
    const ready = resolve();
    if (!ready || ready.brief.startMinute >= ready.brief.endMinute) return reply('need_details', '结束时间要晚于出发时间，请核对这两个时刻。');
    card = structuredClone(ready);
    return reply('brief_preview', describeBrief(card, draft));
  }

  const reset = () => { draft = {}; blockers.clear(); card = null; proposal = null; };
  async function tryBuild(brief: Resolved): Promise<InitialPlanResult> {
    try { return await build(structuredClone(brief.brief)); }
    catch { return { status: 'blocked', reason: 'unverified_catalogue' }; }
  }

  return {
    reset,
    async handleUserText(raw: string): Promise<InitialDialogueReply> {
      if (building) return reply('busy', '正在核对上一条需求，请等候片刻。');
      const text = normalizeUtterance(raw);
      const command = text.replace(/\s/g, '');
      building = true;
      try {
        if (/^(?:取消|放弃)(?:生成|新行程|新规划|这次规划)?$|^(?:退出新规划|回到已保存行程)$/.test(command)) {
          reset();
          return reply('intake_cancelled', '已取消新行程，已保存的安排照旧。');
        }
        if (/^确认(?:生成行程|生成新行程|条件并生成行程)$/.test(command)) {
          if (proposal) return reply('initial_preview', describePlan(proposal.plan, proposal.request.brief));
          const current = resolve();
          if (!card || !current || blockers.size || key(current) !== key(card)) return askOrReview();
          const generated = await tryBuild(card);
          if (generated.status !== 'ready') return reply('planning_blocked', explainBlock(generated, profile));
          proposal = { request: card, plan: generated.plan };
          return reply('initial_preview', describePlan(proposal.plan, proposal.request.brief));
        }
        if (/^确认保存新行程$/.test(command)) {
          if (!proposal) return askOrReview();
          const current = resolve();
          if (!current || blockers.size || key(current) !== key(proposal.request)) { proposal = null; return askOrReview(); }
          const checked = await tryBuild(proposal.request);
          if (checked.status !== 'ready') {
            proposal = null;
            return reply('planning_blocked', explainBlock(checked, profile));
          }
          if (initialOfferKey(checked.plan) !== initialOfferKey(proposal.plan)) {
            proposal = { request: proposal.request, plan: checked.plan };
            return reply('initial_preview', `资料变化，尚未保存，请核对新的行程。\n${describePlan(proposal.plan, proposal.request.brief)}`);
          }
          try {
            const saved = save(structuredClone(checked.plan), structuredClone(proposal.request.brief.context));
            reset();
            return reply('initial_saved', `已保存并打开这份 ${saved.plan.itinerary?.length ?? 0} 天的新行程。原来保存的行程也可继续查看。`, saved);
          } catch {
            return reply('initial_preview', `浏览器未保存新行程，预览仍在，可以重试确认。\n${describePlan(proposal.plan, proposal.request.brief)}`);
          }
        }

        const explicitScopeChoice = /^先按(?:可核实的范围|已核实的条件|墨尔本CBD|市区范围)继续$/.test(command);
        const parsed = parseBriefTurn(text, profile);
        if (explicitScopeChoice) blockers.delete('scope');
        const fields = Object.keys(parsed.patch) as (keyof BriefDraft)[];
        if (fields.length || parsed.issues.length || explicitScopeChoice) {
          for (const field of fields) blockers.delete(field);
          for (const issue of parsed.issues) blockers.set(issue.field, issue.message);
          if (parsed.addModes && parsed.patch.modes && draft.modes) parsed.patch.modes = [...new Set([...draft.modes, ...parsed.patch.modes])];
          Object.assign(draft, parsed.patch);
          card = null;
          proposal = null;
        }
        if (proposal) return reply('initial_preview', describePlan(proposal.plan, proposal.request.brief));
        return askOrReview();
      } finally { building = false; }
    },
  };
}
