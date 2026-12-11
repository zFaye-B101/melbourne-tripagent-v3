import type { CandidateSelector } from './departure-intent.ts';

export function numberedMatches<T extends { number: number }>(
  choices: readonly T[], selector: Pick<CandidateSelector, 'index' | 'position'>, focused: number | undefined, useFocus: boolean,
): T[] {
  let matching = choices.filter((choice) => selector.index === undefined || choice.number === selector.index);
  if (selector.position === 'first') return matching.slice(0, 1);
  if (selector.position === 'last') return matching.slice(-1);
  if (selector.position === 'previous' || selector.position === 'next') {
    const index = matching.findIndex((choice) => choice.number === focused);
    const next = index >= 0 ? index + (selector.position === 'next' ? 1 : -1)
      : matching.length === 2 ? (selector.position === 'next' ? 1 : 0) : undefined;
    if (next !== undefined) return next >= 0 && next < matching.length ? [matching[next]] : [];
    if (matching.length < 2) return [];
  }
  if (useFocus && selector.index === undefined && !selector.position && focused !== undefined) {
    matching = matching.filter((choice) => choice.number === focused);
  }
  return matching;
}
