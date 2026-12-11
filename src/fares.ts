import type { Fare, FareChange } from './contracts.ts';

export function verifiedFare(fare: Fare | undefined): Fare | null {
  return fare && Number.isSafeInteger(fare.minorUnits) && fare.minorUnits >= 0
    && /^[A-Z]{3}$/.test(fare.currency) && fare.basis.trim() ? fare : null;
}

export function compareFares(oldFare: Fare | undefined, newFare: Fare | undefined): FareChange {
  const before = verifiedFare(oldFare);
  const after = verifiedFare(newFare);
  if (!before || !after) return { status: 'unknown', before, after };
  if (before.currency !== after.currency || before.basis !== after.basis) {
    return { status: 'different_basis', before, after };
  }
  return { status: 'comparable', before, after, deltaMinorUnits: after.minorUnits - before.minorUnits };
}
