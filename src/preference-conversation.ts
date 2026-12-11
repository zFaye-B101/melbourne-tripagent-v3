import { hanNumber, textNumber } from './clock-text.ts';
import { normalizeUtterance, reviewCommand } from './departure-intent.ts';
import type { MealBudget } from './meal-adjustment.ts';
import { groupTotal, parseMealBudget } from './meal-budget-text.ts';
import type { MealBudgetMemory, TripContext } from './meal-preferences.ts';
import { validMemoryScope } from './preference-review.ts';
import type { MemoryProposal, MemoryScope, createPreferenceReview } from './preference-review.ts';

type Review = ReturnType<typeof createPreferenceReview>;
type ReplyKind = 'memory_preview' | 'memory_saved' | 'memory_list' | 'memory_cancelled' | 'memory_clarify' | 'memory_unavailable';
export type MemoryReply = { kind: ReplyKind; revision: number; message: string; memoryProposal?: MemoryProposal };

const numberedRecord = new RegExp(`^(?:删除|忘记|修改|把|将)\\s*第\\s*([0-9]{1,3}|[${hanNumber}]{1,3})\\s*条(?:长期)?(?:记忆|偏好)`);
const longWord = /以后|未来|长期|每次|平时|一贯/;
const thisTripWord = /这次|本次|这趟|这一次/;

export function isLongTermMealBudget(text: string): boolean {
  return (longWord.test(text) || /记住|记下/.test(text) && !thisTripWord.test(text))
    && /主菜|预算|人均|餐费|澳元|澳币|AUD/i.test(text);
}

function budgetLabel(budget: MealBudget): string {
  return `每人一份堂食主菜${budget.inclusive ? '不超过' : '低于'} AUD ${(budget.minorUnits / 100).toFixed(2)}`;
}

function scopeLabel(scope: Partial<TripContext>): string {
  const place = scope.city === 'melbourne' ? '墨尔本' : scope.city;
  const trip = scope.trip === 'local_weekend' ? '周末出游' : scope.trip === 'short_stay' ? '短住旅行' : undefined;
  const companions = scope.company === 'solo' ? '独自出游' : scope.company === 'with_guests' ? '有同行人' : undefined;
  return [place, trip, companions].filter(Boolean).join(' · ');
}

function explicitScope(text: string, city: string): MemoryScope | null {
  const solo = /独自|独行|一个人|自己去/.test(text);
  const guests = /带(?:朋友|同学|长辈|家人|父母)|(?:和|跟)(?:朋友|同学|家人|父母)|有同行人|结伴/.test(text);
  const weekend = /周末/.test(text);
  const visitor = /短住|短期来|短期旅游/.test(text);
  if (solo === guests || weekend === visitor) return null;
  return { city, trip: weekend ? 'local_weekend' : 'short_stay', company: solo ? 'solo' : 'with_guests' };
}

export function createPreferenceConversation(review: Review, planRevision: () => number, city = 'melbourne') {
  let shown: { revision: number; records: MealBudgetMemory[] } | null = null;
  let filling: { scope?: MemoryScope; budget?: MealBudget } | null = null;
  const reply = (kind: ReplyKind, message: string, memoryProposal?: MemoryProposal): MemoryReply => ({ kind, revision: planRevision(), message, memoryProposal });

  function unavailable() { return reply('memory_unavailable', '暂时无法读取或写入浏览器记忆。已保存的数据保持原样，请稍后重试。'); }

  function stageResult(result: ReturnType<Review['stageBudget']>): MemoryReply {
    if (result.status === 'storage_error') return unavailable();
    if (result.status === 'disabled') return reply('memory_clarify', '长期记忆目前已关闭。打开后可以重新提出并确认这条偏好。');
    if (result.status === 'no_change') return reply('memory_list', '这条偏好已经保存，内容和适用范围相同。');
    if (result.status !== 'preview') return reply('memory_clarify', '记忆记录或适用范围不匹配，请查看记忆后重试。');
    const proposal = result.proposal;
    const prompt = proposal.action === 'save_budget'
      ? `将${proposal.before ? '更新' : '保存'}一条长期偏好。\n适用范围：${scopeLabel(proposal.after.scope)}。\n${proposal.before ? `原来：${budgetLabel(proposal.before.budget)}。\n` : ''}拟保存：${budgetLabel(proposal.after.budget)}。下次符合情境时才作为默认条件。\n未写入。核对后说「确认保存记忆」，也可以说「取消记忆修改」。`
      : `将删除这条长期偏好：${scopeLabel(proposal.before.scope)}，${budgetLabel(proposal.before.budget)}。\n删除后新查询不会再使用它，已保存的行程照旧。\n未删除。核对后说「确认删除记忆」。`;
    return reply('memory_preview', prompt, proposal);
  }

  return {
    discardPreview() { filling = null; review.discard(); },
    handleUserText(raw: string): MemoryReply | null {
      const text = normalizeUtterance(raw);
      const command = text.replace(/\s/g, '').replace(/。$/, '');
      const pending = review.pending();
      if (/^(?:请)?确认(?:保存|删除)记忆$/.test(command)) {
        const action = command.includes('删除') ? 'delete_budget' : 'save_budget';
        if (pending?.action !== action) return reply('memory_clarify', '当前没有这类可确认的记忆预览，请先核对要保存或删除的内容。');
        const result = review.confirm(pending.id);
        if (result.status === 'storage_error') return reply('memory_unavailable', '浏览器未保存这次修改。预览仍在，可以重试确认。', pending);
        if (result.status !== 'saved') return reply('memory_clarify', '记忆已经变化，未应用这个预览。请查看后重新提出修改。');
        shown = null;
        return reply('memory_saved', action === 'save_budget' ? '已保存这条长期偏好。它会用于符合范围的出游，可以查看、更正或删除。' : '已删除这条记忆。它不再用于新的推荐。');
      }
      if (/^(?:取消|放弃)(?:这条|这次)?记忆(?:修改|预览)?$/.test(command) || pending && reviewCommand(text) === 'cancel') {
        const hasDraft = pending || filling;
        filling = null;
        review.discard();
        return reply('memory_cancelled', hasDraft ? '已取消这次记忆修改，原记忆保持不变。' : '当前没有待修改的记忆。');
      }
      if (pending && (reviewCommand(text) === 'confirm' || /^(?:可以|好|好吧|同意|保存|确认)(?:了|吧)?$/.test(command))) {
        const verb = pending.action === 'save_budget' ? '保存' : '删除';
        return reply('memory_clarify', `这是一条记忆预览。核对后请说「确认${verb}记忆」。`, pending);
      }
      if (/^(?:请)?(?:看(?:看|一下)?|查看|列出|管理)(?:我的|已保存的)?(?:长期)?(?:记忆|偏好)$/.test(command) || /^(?:我的记忆|记住了什么)$/.test(command)) {
        filling = null;
        review.discard();
        try {
          const state = review.read();
          shown = { revision: state.revision, records: state.records };
          const lines = state.records.map((record, i) => `${i + 1}. ${scopeLabel(record.scope)}：${budgetLabel(record.budget)}。`);
          return reply('memory_list', `长期记忆${state.enabled ? '已开启' : '已关闭，现有条目保留'}。\n${lines.length ? `${lines.join('\n')}\n可说「修改第1条记忆，每人最多 35 澳元」或「删除第1条记忆」。` : '还没有已保存的偏好。'}`);
        } catch { return unavailable(); }
      }
      if (/^(?:暂停|关闭|启用|开启|打开)(?:长期)?记忆$/.test(command)) {
        filling = null;
        const enabled = /^(?:启用|开启|打开)/.test(command);
        const result = review.setEnabled(enabled);
        shown = null;
        if (result.status === 'storage_error') return unavailable();
        if (result.status !== 'saved') return reply('memory_clarify', '记忆设置已改变，请查看后重试。');
        return reply('memory_saved', enabled ? '已开启长期记忆，可按适用范围使用已保存的偏好。' : '已关闭长期记忆。现有记录保留；新推荐不会使用或新增长期偏好。');
      }
      const chosen = numberedRecord.exec(text);
      if (chosen) {
        filling = null;
        review.discard();
        const number = textNumber(chosen[1]);
        const record = number ? shown?.records[number - 1] : undefined;
        if (!record || !shown) return reply('memory_clarify', '请先说「查看记忆」，再用列表编号指定要改的条目。');
        if (/^(?:删除|忘记)/.test(text)) return stageResult(review.stageDelete(record.id, shown.revision));
        const budget = parseMealBudget(text);
        if (!validMemoryScope(record.scope) || !budget.budget || budget.needsAmount || groupTotal.test(text)) {
          return reply('memory_clarify', '请给这条记忆一个新的一份主菜上限，例如「修改第1条记忆，每人最多 35 澳元」。');
        }
        return stageResult(review.stageBudget(record.scope, budget.budget, shown.revision));
      }
      const startsMemory = isLongTermMealBudget(text);
      const scope = explicitScope(text, city);
      const bareAmount = /^(?:AUD\s*)?\d+(?:\.\d{1,2})?\s*(?:澳元|澳币|AUD)$/i.test(text);
      const parsed = parseMealBudget(bareAmount && filling ? `最多 ${text}` : text);
      const continuesMemory = filling && !thisTripWord.test(text) && !/换餐|换午餐|换展|去程|第[\d一二三四五六七八九十两]+天/.test(text)
        && (scope || parsed.budget);
      if (!startsMemory && !continuesMemory) return null;
      review.discard();
      if (/不要记|别记|不用记|不想记/.test(text)) { filling = null; return reply('memory_cancelled', '这句话没有被记为长期偏好。'); }
      if (thisTripWord.test(text)) { filling = null; return reply('memory_clarify', '这句话同时提到了本次和未来。请单独说清长期偏好的适用情境和主菜上限。'); }
      if (groupTotal.test(text)) { filling = null; return reply('memory_clarify', '长期预算目前按每人一份主菜记录。请给出这项的澳元上限。'); }
      const nextScope = scope ?? (startsMemory ? undefined : filling?.scope);
      const nextBudget = parsed.budget ?? (startsMemory ? undefined : filling?.budget);
      if (!nextScope || !nextBudget) {
        filling = { scope: nextScope, budget: nextBudget };
        if (nextBudget) return reply('memory_clarify', `已收到金额：${budgetLabel(nextBudget)}。这条偏好适用于哪种出行？例如「独自周末出游」。`);
        if (nextScope) return reply('memory_clarify', `拟用于${scopeLabel(nextScope)}。这类出游每人一份主菜的澳元上限是多少？`);
        return reply('memory_clarify', '请说明长期偏好适用于哪类旅行、是否独自出游，以及一份主菜的澳元上限。例如「以后独自周末出游，每份主菜最多 30 澳元」。');
      }
      filling = null;
      return stageResult(review.stageBudget(nextScope, nextBudget));
    },
  };
}
