import type { ActivityListing, ActivityScope, connectActivityAdjustment } from './activity-adjustment.ts';
import { createSlotConversation, money } from './slot-conversation.ts';
import type { SlotDialogueReply } from './slot-conversation.ts';

export type ActivityDialogueReply = SlotDialogueReply<ActivityListing>;

export function createActivityConversation(engine: ReturnType<typeof connectActivityAdjustment>) {
  return createSlotConversation<ActivityListing, ActivityScope>(engine, {
    noun: '活动', sourceLabel: '活动资料', priceLabel: '参考票价', example: '只换第二天下午的展',
    filter(text) {
      if (/改(?:到|成).{0,6}(?:午餐|晚餐|酒店)|安排两项|换两项/.test(text)) {
        return { issue: '目前一次替换同一时段的一项活动；餐饮、住宿等其他安排仍保留。' };
      }
      const freeOnly = /免费|不花钱|零元/.test(text) ? true : /不限制票价|不限票价/.test(text) ? false : undefined;
      const venue = /同馆|同一场馆|原场馆|不换(?:场)?馆|不跨馆/.test(text) ? 'same'
        : /跨馆|换(?:个|一个)?场馆|(?:别的|其他|不同)(?:场)?馆/.test(text) ? 'other' : undefined;
      return { scope: freeOnly !== undefined || venue ? { ...(freeOnly === undefined ? {} : { freeOnly }), ...(venue ? { venue } : {}) } : undefined };
    },
    choiceText: (listing) => `${listing.title}｜${listing.venueName}${listing.room ? ` · ${listing.room}` : ''}｜${listing.fare?.minorUnits === 0 ? '免费' : money(listing.fare)}\n   ${listing.ticketNote}｜${listing.sourceUrl}`,
  });
}
