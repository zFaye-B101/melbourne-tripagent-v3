import type { createOutboundConversation } from './conversation.ts';
import type { createActivityConversation } from './activity-conversation.ts';
import type { createMealConversation } from './meal-conversation.ts';
import type { createPreferenceConversation } from './preference-conversation.ts';
import { readClocks } from './clock-text.ts';
import { hintsAtOutbound } from './outbound-model.ts';
import { actionableClauses } from './slot-conversation.ts';

type Domain = 'outbound' | 'activity' | 'meal';

/** A session routes each turn to the last relevant capability; each uses the same saved plan. */
export function createTripConversation(
  outbound: ReturnType<typeof createOutboundConversation>,
  activity: ReturnType<typeof createActivityConversation>,
  initial: Domain = 'outbound',
  revision: () => number,
  meal?: ReturnType<typeof createMealConversation>,
  preferences?: ReturnType<typeof createPreferenceConversation>,
) {
  const handlers = { outbound, activity, meal };
  let current = initial === 'meal' && !meal ? 'activity' : initial;
  let busy = false;
  return {
    async handleUserText(text: string) {
      if (busy) return { kind: 'busy' as const, revision: revision(), message: '正在查上一条，请等结果出来再操作。' };
      busy = true;
      try {
        const memoryReply = preferences?.handleUserText(text);
        if (memoryReply) {
          handlers[current]?.discardPreview();
          return memoryReply;
        }
        preferences?.discardPreview();
        const action = actionableClauses(text);
        const outboundText = action || text;
        const asksAboutOutbound = hintsAtOutbound(outboundText.normalize('NFKC')) ||
          /去程|查(?:一下|看)?(?:车次|路线)|出发(?:时段|时间)|几点(?:上车|发车|出门)|(?:火车|电车|公交).{0,8}(?:出发|发车)/.test(action)
          || /出发|出门/.test(outboundText) && readClocks(outboundText.normalize('NFKC')).minutes.length > 0;
        const asksAboutMeal = /餐饮|餐厅|早[餐饭]|午[餐饭]|晚[餐饭]|这(?:一)?餐|菜品|菜单|主菜|堂食|换一家/.test(action);
        const asksAboutActivity = /活动|展览|换展|看展|门票|换(?:个|一个)?场馆|跨馆|别的(?:场)?馆/.test(action)
          || !asksAboutMeal && current !== 'meal' && /免费|第\s*[0-9零一二三四五六七八九十两]{1,3}\s*天\s*(?:上午|下午|晚上)/.test(action);
        const requested: Domain[] = [...(asksAboutOutbound ? ['outbound' as const] : []), ...(asksAboutActivity ? ['activity' as const] : []), ...(asksAboutMeal ? ['meal' as const] : [])];
        if (requested.length > 1) {
          handlers[current]?.discardPreview();
          return { kind: 'clarify' as const, revision: revision(), message: '一次先处理一项。你想先查去程、活动，还是餐饮？' };
        }
        const next = requested[0] ?? current;
        const handler = handlers[next];
        if (next !== current) handlers[current]?.discardPreview();
        if (!handler) return { kind: 'unsupported' as const, revision: revision(), message: '这份演示暂无可核实的餐饮资料。' };
        current = next;
        return await handler.handleUserText(text);
      } finally {
        busy = false;
      }
    },
  };
}
