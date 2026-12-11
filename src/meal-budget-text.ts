import { hanNumber, textNumber } from './clock-text.ts';
import type { MealBudget } from './meal-adjustment.ts';

const amount = `(?:[0-9]{1,5}(?:\\.[0-9]{1,2})?|[${hanNumber}]{1,3})`;
const currency = '(?:澳元|澳币|澳刀|AUD)';
const upperBefore = new RegExp(`(不超过|不高于|最多|至多|(?<!不)低于|少于|不到|(?<!不)小于)\\s*(?:AUD\\s*)?(${amount})\\s*${currency}`, 'i');
const upperAfter = new RegExp(`(?<![\\d.])(?:AUD\\s*)?(${amount})\\s*(?:${currency}\\s*)?(以内|以下|之内)`, 'i');
const namedBudget = new RegExp(`(?:预算(?:上限)?|人均)\\s*(?:是|为|改到|改成|[:：])?\\s*(?:AUD\\s*)?(${amount})\\s*${currency}`, 'i');

export const groupTotal = /套餐总价|整桌|合计|(?:总共|一共).{0,10}(?:澳|AUD)|(?:含|包括)饮料/;

export function parseMealBudget(text: string): { mentioned: boolean; budget?: MealBudget | null; needsAmount?: boolean } {
  if (/不限(?:价格|价|预算)|不限制(?:价格|价|预算)/.test(text)) return { mentioned: true, budget: null };
  if (/不低于|不小于|至少|最低/.test(text)) return { mentioned: true, needsAmount: true };
  const before = upperBefore.exec(text);
  const caps = [before?.[2], upperAfter.exec(text)?.[1], namedBudget.exec(text)?.[1]].filter((n): n is string => n !== undefined);
  if (new Set(caps.map((n) => /^\d/.test(n) ? Number(n) : textNumber(n))).size > 1) return { mentioned: true, needsAmount: true };
  const raw = caps[0];
  if (!raw) return { mentioned: /预算|人均|澳元|澳币|澳刀|\baud\b/i.test(text), needsAmount: true };
  const value = /^\d/.test(raw) ? Number(raw) : textNumber(raw);
  if (value === null || value < 0 || !Number.isFinite(value)) return { mentioned: true, needsAmount: true };
  return { mentioned: true, budget: { currency: 'AUD', minorUnits: Math.round(value * 100), inclusive: !/低于|少于|不到|小于/.test(before?.[1] ?? '') } };
}
