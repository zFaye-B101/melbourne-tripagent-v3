import type { MealBudget, MealPeriod, TripPlan } from './contracts.ts';
import type { MealListing, MealScope, connectMealAdjustment } from './meal-adjustment.ts';
import { groupTotal, parseMealBudget } from './meal-budget-text.ts';
import { resolveMealBudget } from './meal-preferences.ts';
import type { MealMemorySession, TripContext } from './meal-preferences.ts';
import { createSlotConversation, hasName, money } from './slot-conversation.ts';

function filterMeal(text: string): { scope?: Partial<MealScope>; lookup?: boolean; resetTarget?: boolean; issue?: string } {
  if ((/以后|长期|每次|平时/.test(text) || /记住|记下/.test(text) && !/这次|本次|这趟/.test(text)) && /主菜|预算|澳元|澳币|人均/.test(text)) {
    return { issue: '这是未来出行的偏好，目前还未保存。要只调这趟，可以说「这次每人不超过 30 澳元」。' };
  }
  if (groupTotal.test(text) || /过敏|无障碍|代(?:订|点)|下单|(?:只吃|不吃)(?:素|肉|牛|猪|鱼|辣)|无麸质/.test(text)) {
    return { issue: '现有菜单可核对一人堂食的一份主菜和当天附加费。整桌总价、特殊饮食或无障碍要求还没有可核实的数据。' };
  }
  const periods: MealPeriod[] = [];
  if (/早[餐饭]|吃早饭/.test(text)) periods.push('breakfast');
  if (/午[餐饭]|中午|午间/.test(text)) periods.push('lunch');
  if (/晚[餐饭]|夜宵/.test(text)) periods.push('dinner');
  if (periods.length > 1 || /换(?:两|2)(?:餐|顿)|早餐和午餐|午晚餐/.test(text)) {
    return { issue: '一次只换一餐。请指定早餐、午餐或晚餐。' };
  }
  const specifyMeal = periods.length > 0 && /换|改|查|找|第[\d一二三四五六七八九十两]+天/.test(text);
  const venue = /同(?:一|这|原)?家|原餐厅|不换餐厅/.test(text) ? 'same'
    : /换一家|换(?:个|家)餐厅|别家|别的餐厅|其他餐厅/.test(text) ? 'other' : undefined;
  const cap = parseMealBudget(text);
  if (cap.mentioned && cap.needsAmount) return { issue: '请给这一餐的主菜一个明确的澳元上限，例如「每人不超过 30 澳元」。' };
  const scope: Partial<MealScope> = {};
  if (specifyMeal) scope.period = periods[0];
  if (venue) scope.venue = venue;
  if (cap.mentioned) scope.budget = cap.budget;
  return { scope: Object.keys(scope).length ? scope : undefined, resetTarget: specifyMeal, lookup: /换(?:个|一项)?(?:餐厅|菜品|主菜)|改(?:一下|下)?(?:餐厅|这餐)/.test(text) };
}

function mealText(listing: MealListing, plan: TripPlan): string {
  const checked = new Intl.DateTimeFormat('sv-SE', { timeZone: plan.constraints.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(listing.verifiedAt));
  const menu = money({ ...listing.fare!, minorUnits: listing.menuMinorUnits! });
  const surcharge = listing.surchargeBps ? `＋当天 ${listing.surchargeBps / 100}% 附加费` : '；当天无另列菜单附加费';
  const terms = listing.termsUrl === listing.sourceUrl ? '' : ` · 价格条款：${listing.termsUrl}`;
  return `${listing.restaurantAddress}｜${listing.day} 一份堂食主菜 ${money(listing.fare)}（菜单 ${menu}${surcharge}）\n${listing.note}。核实于 ${checked}。\n菜单：${listing.sourceUrl} · 营业时段：${listing.hoursUrl}${terms}`;
}

function companyForThisTrip(text: string): TripContext['company'] | undefined {
  if (!/这次|本次|这趟/.test(text)) return undefined;
  const solo = /自己一个人|只有我|独自出游|一个人去/.test(text);
  const guests = /(?:跟|和|带|陪)(?:我(?:的)?)?(?:朋友|家人|父母|爸妈|同学|长辈)/.test(text);
  return solo && guests ? 'unknown' : solo ? 'solo' : guests ? 'with_guests' : undefined;
}

export function createMealConversation(
  engine: ReturnType<typeof connectMealAdjustment>,
  source?: MealMemorySession | (() => MealMemorySession | undefined),
  saveContext?: (context: TripContext) => boolean,
  confirmedTripBudget?: MealBudget | null,
) {
  const getMemory = typeof source === 'function' ? source : () => source;
  let context = getMemory()?.context;
  return createSlotConversation<MealListing, MealScope>(engine, {
    noun: '餐饮', sourceLabel: '菜单资料', priceLabel: '参考餐费', example: '只换第二天的午餐，一份主菜不超过 30 澳元',
    filter(text) {
      const result = filterMeal(text);
      const company = companyForThisTrip(text);
      if (context && company && !result.issue) {
        const updated = { ...context, company };
        if (saveContext && !saveContext(updated)) return { issue: '浏览器未能保存本次的同行条件，先保留原设置。请重试。' };
        context = updated;
        return { ...result, lookup: true };
      }
      return result;
    },
    sourceVersion: () => getMemory()?.revision,
    resolveScope(scope) {
      const memory = getMemory();
      const fromTrip = scope.budget === undefined && confirmedTripBudget !== undefined;
      const result = resolveMealBudget(fromTrip ? confirmedTripBudget : scope.budget, memory && context ? { ...memory, context } : undefined);
      if (result.source === 'none') return { scope, hint: result.reason === 'conflict' ? '有两条适用的历史预算互相冲突。这次可以单独设一个主菜上限。' : undefined };
      if (!result.budget) return { scope, hint: '本次不限制主菜预算。' };
      const { budget } = result;
      const amount = money({ ...budget, basis: 'single main' });
      const cap = `每人一份主菜${budget.inclusive ? '不超过' : '低于'} ${amount}`;
      return { scope: { ...scope, budget }, hint: result.source === 'current' ? `${fromTrip ? '已确认的行程条件' : '本次条件'}：${cap}。`
        : `沿用适用于这趟的历史偏好：${cap}。可以只调整本次。` };
    },
    choiceText: (listing, plan) => `${listing.dish}｜${listing.venueName}\n${mealText(listing, plan)}`,
    details: mealText,
    nameScore(text, listing) {
      const names = listing.dish.split(/[（()）]/).map((part) => part.trim()).filter(Boolean);
      return hasName(text, listing.title) ? 3 : names.some((part) => hasName(text, part)) ? 2 : Number(hasName(text, listing.venueName));
    },
  });
}
