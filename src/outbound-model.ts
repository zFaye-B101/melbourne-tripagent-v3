import { hanNumber } from './clock-text.ts';
import { normalizeUtterance, reviewCommand } from './departure-intent.ts';

export type OutboundHint = { action: 'lookup' | 'preview_change' | 'clarify'; offsetMinutes: number | null; sameVehicle: boolean };
export type OutboundModel = (text: string) => Promise<OutboundHint | null>;

export const hintSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['lookup', 'preview_change', 'clarify'] },
    offsetMinutes: { anyOf: [{ type: 'integer', minimum: -180, maximum: 180 }, { type: 'null' }] },
    sameVehicle: { type: 'boolean' },
  },
  required: ['action', 'offsetMinutes', 'sameVehicle'],
  additionalProperties: false,
} as const;

export const modelInstructions = `从用户的话中提取同一趟旅行的去程调时意图，输出 JSON。
action 只能是 lookup（只查询或比较）、preview_change（明确要求改时，仍只预览）、clarify（无法确定）。
offsetMinutes 为相对已保存的准备出发时刻的分钟数，晚一点为正，早点为负，没有明确数字填 null。
sameVehicle 仅在用户明确要求保留同一班车时为 true，如果问能否改但要求先查询，action 仍为 lookup。
如果现在的信息不足以确认相对时间，或用户要改日期、地点或其他安排，返回 clarify。
只输出 action、offsetMinutes、sameVehicle；不编造班次、时间或保存权限。`;

export function readOutboundHint(value: unknown): OutboundHint | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { action, offsetMinutes, sameVehicle } = value as Partial<OutboundHint>;
  if (action !== 'lookup' && action !== 'preview_change' && action !== 'clarify') return null;
  if (typeof sameVehicle !== 'boolean' || Object.keys(value).length !== 3) return null;
  if (offsetMinutes !== null && (typeof offsetMinutes !== 'number' || !Number.isInteger(offsetMinutes) || Math.abs(offsetMinutes) > 180)) return null;
  if (action !== 'clarify' && offsetMinutes === null) return null;
  return { action, offsetMinutes, sameVehicle };
}

const span = `(?:[0-9${hanNumber}一半]{1,5}\\s*(?:分钟?|个?小时)|[一二三123]刻钟|半小时)`;
const relative = new RegExp(
  `(?:早|晚|延后|推迟|提前|往前|往后|滞后|往晚|往早|再等).{0,7}${span}|${span}\\s*(?:后|前|再)\\s*(?:出发|出门|走|上车)`,
);
export const mentionsSameVehicle = (text: string) => /同一班(?:车)?|同班(?:车|次)|原(?:来)?(?:的)?那班(?:车)?|原班(?:车|次)|原车次|不换班次/.test(text);
export const mentionsRelativeTime = (text: string) => relative.test(text);
export const hintsAtOutbound = (text: string) => mentionsSameVehicle(text) ||
  /出发|出门|启程|去程|公交|火车|电车|班次|班车|上车/.test(text) && mentionsRelativeTime(text);

export function readModelInput(value: unknown): string | null {
  if (!value || typeof value !== 'object' || !('text' in value) || typeof value.text !== 'string') return null;
  const raw = value.text;
  if (raw.length > 280) return null;
  const text = normalizeUtterance(raw);
  return text && !reviewCommand(text) ? text : null;
}

export function permitsPreview(text: string): boolean {
  if (/先(?:帮我)?(?:查|看)|只(?:是)?(?:查|看|问)|[别不](?:改|保存)|不要(?:改|保存)/.test(text)) return false;
  return /(?:帮我|请|那就|就|直接|我想|我要|把).{0,20}(?:改|移|挪|调整|提前|推迟|延后)|(?:改到|改为|改成)/.test(text);
}
