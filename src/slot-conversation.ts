import type { Fare, TripPlan } from './contracts.ts';
import type { ItemMovement } from './itinerary-connections.ts';
import type { DayPart, SlotAdjustment, SlotListing, SlotOption, SlotProposal, SlotRejection, SlotResult, SlotScope } from './slot-adjustment.ts';
import { hanNumber, textNumber } from './clock-text.ts';
import { candidateSelector, normalizeUtterance, reviewCommand } from './departure-intent.ts';
import { transitLegText, tripDurationText } from './transit-text.ts';
import { numberedMatches } from './visible-options.ts';

type Choice<L extends SlotListing> = { number: number; listing: SlotOption<L> };
type Shown<L extends SlotListing, S extends SlotScope> = {
  revision: number; sourceVersion?: number; result: SlotResult<L>; choices: Choice<L>[]; focused?: number; appliedScope: S; hint?: string;
};

export type SlotDialogueReply<L extends SlotListing> = {
  kind: 'lookup' | 'choose_target' | 'choose' | 'preview' | 'saved' | 'cancelled' | 'clarify'
    | 'unsupported' | 'awaiting_confirmation' | 'no_proposal' | 'recheck_required' | 'busy';
  message: string;
  revision: number;
  proposal?: SlotProposal<L>;
  choices?: Choice<L>[];
};

type DialoguePolicy<L extends SlotListing, S extends SlotScope> = {
  noun: string;
  sourceLabel: string;
  priceLabel: string;
  example: string;
  filter(text: string): { scope?: Partial<S>; lookup?: boolean; resetTarget?: boolean; issue?: string };
  resolveScope?(scope: S): { scope: S; hint?: string };
  sourceVersion?(): number | undefined;
  choiceText(listing: L, plan: TripPlan): string;
  nameScore?(text: string, listing: L): number;
  details?(listing: L, plan: TripPlan): string;
};

const dayNumber = new RegExp(`第\\s*([0-9]{1,3}|[${hanNumber}]{1,3})\\s*天`, 'g');
const targetDay = new RegExp(`(?:替换|换掉|换|改)(?:一下|下)?\\s*第\\s*([0-9]{1,3}|[${hanNumber}]{1,3})\\s*天`);

export function actionableClauses(text: string): string {
  return text.split(/[,，;；。]/).filter((clause) => !/别动|不动|不变|照旧|保持|照常|不改|别改|保留/.test(clause)
    || /(?:预算|人均|一份主菜).{0,12}(?:不超过|不高于|以内|以下|澳元|澳币|AUD)/i.test(clause)
    || /(?<![不别])(?:换|改|替换|查|找)(?![场馆]).{0,8}(?:第|一[个家]|午[餐饭]|晚[餐饭]|早[餐饭]|出发|去程)/.test(clause)).join(' ');
}

function requestedScope(text: string): { day?: number; part?: DayPart; ambiguous: boolean } {
  const possible = actionableClauses(text);
  const explicitlyEdited = targetDay.exec(possible);
  const numbers = [...possible.matchAll(dayNumber)].map((entry) => textNumber(entry[1]));
  const unique = [...new Set(numbers)];
  const day = explicitlyEdited ? textNumber(explicitlyEdited[1]) : unique.length === 1 ? unique[0] : undefined;
  const aroundTarget = explicitlyEdited ? possible.slice(explicitlyEdited.index) : possible;
  const part = /下午/.test(aroundTarget) ? 'afternoon' : /上午|早上/.test(aroundTarget) ? 'morning' : /傍晚|晚上/.test(aroundTarget) ? 'evening' : undefined;
  return { day: day ?? undefined, part, ambiguous: unique.length > 1 };
}

function clock(instant: string, plan: TripPlan): string {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: plan.constraints.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(instant));
}

export function money(fare?: Fare, signed = false): string {
  if (!fare) return '待核实';
  const format = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: fare.currency, currencyDisplay: 'code', signDisplay: signed ? 'exceptZero' : 'auto' });
  return format.format(fare.minorUnits / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
}

export function hasName(text: string, name: string): boolean {
  const title = normalizeUtterance(name).toLowerCase();
  const shortTitle = title.split(':')[0].trim();
  return title.length > 1 && (text.toLowerCase().includes(title) || (shortTitle.length > 2 && text.toLowerCase().includes(shortTitle)));
}

const excludedLabel: Record<SlotRejection, string> = {
  missing_fields: '资料字段不全', stale_evidence: '超过核实期限', wrong_date: '日期不匹配',
  outside_open_hours: '开放时段放不进原安排', requires_timed_entry: '原时段的预约场次未核实',
  not_free: '不符合免费条件', connection_unverified: '更换场馆后前后接驳待核实', already_scheduled: '已在该时段安排',
  over_budget: '含当日附加费后超出预算', budget_unverified: '无法按指定预算口径比较',
  venue_filter: '不符合场馆筛选', missing_connection_anchor: '缺少上一站或下一站的位置',
  inbound_unverified: '上一站到候选的路线待核实', onward_unverified: '从候选到下一站的路线待核实',
  inbound_overruns: '没有符合出行条件、能按时抵达的路线', onward_overruns: '没有符合出行条件、能按时抵达下一站的路线',
};

const modeNames = { walk: '步行', train: '火车', tram: '电车', bus: '公交' };

function movementText(movement: ItemMovement, plan: TripPlan, noun: string): string {
  if (movement.kind === 'unchanged') return noun === '活动' ? '同一场馆，原馆外路线保持；馆内步行请预留时间。' : '同一家餐厅，原接驳路线保持。';
  return movement.connections.map((leg, index) => {
    const label = index === 0 ? `到新${noun === '活动' ? '活动' : '餐厅'}` : '到下一站';
    if (leg.kind === 'same_venue') return `${label}：同一地点，无需另外接驳。`;
    const { candidate } = leg;
    const distance = candidate.route.distanceMeters === undefined ? '' : `约 ${Math.round(candidate.route.distanceMeters)} 米，`;
    const slack = Math.floor((Date.parse(leg.arriveBy) - Date.parse(candidate.route.arrival)) / 60_000);
    const depart = candidate.waitMinutes ? `，${clock(candidate.route.departure, plan)} 启程` : '';
    const route = `${clock(leg.readyAt, plan)} 可出发${depart}，预计 ${clock(candidate.route.arrival, plan)} 到，距${index === 0 ? noun : '下一站'}开始余 ${slack} 分钟`;
    const attribution = `${candidate.evidence.source}${candidate.evidence.url ? ` · ${candidate.evidence.url}` : ''}${candidate.evidence.mapCorrectionUrl ? ` · 地图纠错 ${candidate.evidence.mapCorrectionUrl}` : ''}`;
    const detail = transitLegText(candidate.route, plan.constraints.timeZone);
    return `${label}：${leg.from.label} → ${leg.to.label}｜${candidate.route.modes.map((mode) => modeNames[mode]).join('＋')} ${distance}共 ${tripDurationText(candidate.totalMinutes)}${candidate.waitMinutes ? `（启程前等候 ${tripDurationText(candidate.waitMinutes)}）` : ''}；${route}。${detail ? `\n${detail}` : ''}\n路线依据：${attribution}`;
  }).join('\n');
}

export function createSlotConversation<L extends SlotListing, S extends SlotScope>(engine: SlotAdjustment<L, S>, policy: DialoguePolicy<L, S>) {
  type Reply = SlotDialogueReply<L>;
  const { noun, sourceLabel, priceLabel } = policy;
  let scope: S | null = null;
  let requestedPart: DayPart | undefined;
  let requestedFilters: Partial<S> = {};
  let shown: Shown<L, S> | null = null;
  let displayed: SlotProposal<L> | null = null;
  let selecting: 'inspect' | 'pick' | null = null;
  const nameScore = policy.nameScore ?? ((text: string, listing: L) => Number(hasName(text, listing.title)));

  const reply = (kind: Reply['kind'], message: string, extra: Pick<Reply, 'choices' | 'proposal'> = {}): Reply =>
    structuredClone({ kind, message, revision: engine.readPlan().revision, ...extra });
  const discardPreview = () => {
    if (displayed) engine.review.cancel(displayed.id);
    displayed = null;
  };

  function describe(result: SlotResult<L>) {
    if (result.status === 'locked') return `这项${noun}已锁定，先保留。请选择另一项可调整${noun}。`;
    if (result.status === 'no_target') return `这个时段没有可替换的${noun}。请选择行程里的一项${noun}。`;
    if (result.status === 'invalid_schedule') return '原日程有重叠或时间不完整，先核对这一日的安排。';
    if (result.status === 'unverified') return `暂时查不到符合该日期的可靠${sourceLabel}，这次保留旧安排。`;
    return '原候选已变化，请重新查询这一档安排。';
  }

  function list(current: Shown<L, S>, choices = current.choices, lead = ''): Reply {
    const result = current.result;
    const plan = engine.readPlan();
    if (result.status === 'choose_target') {
      const targets = result.items.map((item, i) => `${i + 1}. ${clock(item.startsAt, plan)} ${item.label}${item.locked ? '（已锁定）' : ''}`);
      return reply('choose_target', `这段有 ${result.items.length} 项${noun}。你想替换哪一项？\n${targets.join('\n')}`);
    }
    if (result.status !== 'options') return reply('clarify', describe(result));
    const rows = choices.map(({ number, listing }) => {
      const transfer = listing.movement.kind === 'rerouted'
        ? choices.length === 1 ? `\n${movementText(listing.movement, plan, noun)}` : '\n   前后两段已验算。' : '';
      return `${number}. ${policy.choiceText(listing, plan)}${transfer}`;
    });
    const skipped = [...new Set(result.rejected.filter((item) => item.reason !== 'already_scheduled' && item.reason !== 'venue_filter').map((item) => excludedLabel[item.reason]))];
    const { date, item } = result.target;
    const leads = `${date} ${clock(item.startsAt, plan)}–${clock(item.endsAt, plan)}：${item.label}。`;
    return reply('lookup', `${lead}${leads}\n${current.hint ? `${current.hint}\n` : ''}${rows.length ? rows.join('\n') : '本轮没有已核实、能放进原时段的候选。'}${skipped.length ? `\n其余候选：${skipped.join('；')}。` : ''}\n原行程未修改。`, { choices });
  }

  async function load(next: S) {
    discardPreview();
    scope = next;
    shown = null;
    selecting = null;
    const sourceVersion = policy.sourceVersion?.();
    const resolved = policy.resolveScope?.(next) ?? { scope: next };
    const answer = await engine.agent.lookup(resolved.scope);
    if (answer.revision !== engine.readPlan().revision || sourceVersion !== policy.sourceVersion?.()) return reply('clarify', '行程或条件刚更新，请重新查。');
    const choices = answer.result.status === 'options' ? answer.result.options.map((listing, index) => ({ number: index + 1, listing })) : [];
    shown = { ...answer, choices, sourceVersion, appliedScope: resolved.scope, hint: resolved.hint };
    if (answer.result.status === 'options') scope = { ...next, itemId: answer.result.target.item.id };
    return list(shown);
  }

  async function useChoice(text: string, inspect: boolean): Promise<Reply> {
    if (!inspect) discardPreview();
    const current = shown;
    if (!current || !scope) return reply('clarify', `先告诉我想查或替换第几天、什么时段的${noun}。`);
    const selector = candidateSelector(text);
    if (current.result.status === 'choose_target') {
      const targets = current.result.items.map((item, i) => ({ number: i + 1, item }));
      const selected = numberedMatches(targets, selector, undefined, false);
      return selected.length === 1 ? load({ ...scope, itemId: selected[0].item.id }) : list(current);
    }
    if (!current.choices.length) return list(current);
    const best = Math.max(0, ...current.choices.map(({ listing }) => nameScore(text, listing)));
    const named = best ? current.choices.filter(({ listing }) => nameScore(text, listing) === best) : [];
    const matches = numberedMatches(named.length ? named : current.choices, selector, current.focused, !named.length);
    if (matches.length !== 1) {
      selecting = inspect ? 'inspect' : 'pick';
      current.focused = undefined;
      discardPreview();
      return { ...list(current, current.choices, inspect ? '你想查看第几个？\n' : '你想选用第几个？\n'), kind: 'choose' };
    }
    const choice = matches[0];
    selecting = null;
    current.focused = choice.number;
    if (inspect) {
      if (displayed?.listing.id === choice.listing.id) {
        const details = list(current, [{ ...choice, listing: displayed.listing }]);
        return { ...details, message: `${details.message}\n这项替换仍在预览中。核对后说「确认保存」。`, proposal: structuredClone(displayed) };
      }
      discardPreview();
      return list(current, [choice]);
    }

    const draft = await engine.agent.preview(current.revision, current.appliedScope, choice.listing.id);
    if (draft.status !== 'proposed') {
      shown = null;
      return reply('recheck_required', draft.status === 'selection_unavailable' ? describe(draft.result) : '行程已有更新，请重新查。');
    }
    const { proposal } = draft;
    const plan = engine.readPlan();
    const other = plan.itinerary?.find((entry) => entry.date === proposal.date)?.items.filter((item) => item.id !== proposal.before.id) ?? [];
    const fare = proposal.fareChange.status === 'comparable'
      ? `本项${priceLabel} ${money(proposal.fareChange.before)} → ${money(proposal.fareChange.after)}，差额 ${money({ ...proposal.fareChange.after, minorUnits: proposal.fareChange.deltaMinorUnits }, true)}（${proposal.fareChange.after.basis}）。`
      : proposal.fareChange.status === 'different_basis' ? `前后${priceLabel}条件不同，暂不计算差额。`
        : `原${priceLabel}待核实；新候选 ${money(proposal.fareChange.after ?? undefined)}，暂不计算差额。`;
    const details = policy.details?.(proposal.listing, plan);
    const answer = reply('preview', `${proposal.date} ${clock(proposal.before.startsAt, plan)}–${clock(proposal.before.endsAt, plan)}：${proposal.before.label} → ${proposal.after.label}。\n${current.hint ? `${current.hint}\n` : ''}${movementText(proposal.listing.movement, plan, noun)}\n保留原时段、其他各天，以及当天的${other.length ? other.map((item) => item.label).join('、') : '其余安排'}。\n${fare}\n${details ?? `${sourceLabel}：${proposal.listing.sourceUrl}`}\n还没保存。核对后说「确认保存」，也可以说「取消修改」。`, { proposal });
    displayed = proposal;
    return answer;
  }

  return {
    discardPreview,
    async handleUserText(raw: string): Promise<Reply> {
      const text = normalizeUtterance(raw);
      const rev = engine.readPlan().revision;
      if (shown && shown.revision !== rev) shown = null;
      if (shown && shown.sourceVersion !== policy.sourceVersion?.()) {
        shown = null;
        selecting = null;
        discardPreview();
      }
      if (displayed && engine.review.pending()?.id !== displayed.id) displayed = null;
      const command = reviewCommand(text);
      if (command === 'confirm') {
        if (!displayed) return reply('no_proposal', `当前没有可确认的${noun}预览。`);
        const result = await engine.review.confirm(displayed.id);
        if (result.status === 'saved') {
          const { after, listing } = displayed;
          displayed = null;
          shown = null;
          return reply('saved', `已保存：只把这一项换成 ${after.label}${listing.movement.kind === 'rerouted' ? '，同时更新前后两段接驳' : ''}。原时段和其他安排照旧。`);
        }
        if (result.status === 'storage_error') return reply('recheck_required', '浏览器未能保存行程。预览仍在，可以重试确认。', { proposal: displayed });
        if (result.status === 'recheck_required' && result.reason === 'source_unverified') return reply('recheck_required', `暂时无法复核${noun}或接驳资料，未保存。`);
        displayed = null;
        shown = null;
        return reply('recheck_required', `${noun}、接驳或行程已变化，未保存。请重新查询。`);
      }
      if (command === 'cancel') {
        if (!displayed) return reply('no_proposal', `当前没有要取消的${noun}预览。`);
        discardPreview();
        return reply('cancelled', `已取消${noun}修改，已保存的行程保持原样。`);
      }
      if (command === 'hold') return reply('awaiting_confirmation', `保留原${noun}，暂不保存改动。`);

      const parsed = requestedScope(text);
      if (parsed.ambiguous) { discardPreview(); return reply('clarify', `请明确要改的是第几天的一项${noun}。`); }
      const filter = policy.filter(actionableClauses(text));
      if (filter.issue) {
        discardPreview();
        return reply('clarify', filter.issue);
      }
      if (parsed.day !== undefined || (parsed.part && /换|改|查|找/.test(text)) || filter.lookup || filter.scope) {
        requestedPart = parsed.part ?? requestedPart;
        requestedFilters = { ...requestedFilters, ...filter.scope };
        const day = parsed.day ?? scope?.day;
        if (day === undefined) return reply('clarify', `你想查或替换第几天的${noun}？`);
        const stayInScope = scope?.day === day;
        const next = {
          ...(stayInScope ? scope : {}), ...requestedFilters, day,
          part: requestedPart ?? (filter.resetTarget ? 'all' : stayInScope ? scope?.part ?? 'all' : 'all'),
          itemId: stayInScope && !parsed.part && !filter.resetTarget ? scope?.itemId : undefined,
        } as S;
        requestedPart = undefined;
        requestedFilters = {};
        const listReply = await load(next);
        if (listReply.kind === 'lookup' && /换成|改成|选用/.test(text) && listReply.choices?.some(({ listing }) => nameScore(text, listing))) {
          return useChoice(text, false);
        }
        return listReply;
      }

      const selector = candidateSelector(text);
      const explicitPick = /选(?!项)|就用|换成|改成|就要|按这(?:个|条|项)/.test(text);
      const points = selector.index !== undefined || selector.position !== undefined || /[这那](?:一)?(?:个|项|条|道|家)/.test(text)
        || shown?.choices.some(({ listing }) => nameScore(text, listing));
      const asks = /看看|查看|看一下|看下|详情|多少钱|票价|价格|要预约|要票|哪个展|什么展|怎么走|怎么到|接驳|路线|附加费/.test(text);
      if (points && (explicitPick || asks || selector.index !== undefined || selector.position)) {
        return useChoice(text, !explicitPick && (asks || selecting === 'inspect'));
      }
      if (displayed) return reply('awaiting_confirmation', '这个修改还在预览中。你可以确认保存，也可以取消。');
      if (scope && /再查|再看看|其他活动|还有什么展|还有什么菜|其他餐厅/.test(text)) return load(scope);
      return reply('clarify', `请指定第几天、什么时段要看的${noun}，例如「${policy.example}」。`);
    },
  };
}
