import { describe, it, expect } from 'vitest';
import { d, estimateEntryBuyCharges } from '../src/utils/decimal.js';
import {
  ALLOWED_STRIKE_COUNTS,
  buildStrikePattern,
  calculateCapitalAllocation,
  computeAtmStrike,
  StrikeCount,
  StrikeQuoteInput,
} from '../src/services/allocation/capitalAllocator.js';

function makeQuotesForPattern(
  atm: number,
  step: number,
  optionType: 'CE' | 'PE',
  strikeCount: StrikeCount,
  ltps: number[]
): StrikeQuoteInput[] {
  const slots = buildStrikePattern({
    atmStrike: d(atm),
    strikeStep: step,
    optionType,
    strikeCount,
  });

  return slots.map((slot, idx) => ({
    slot,
    tradingSymbol: `SENSEX25DEC${slot.strikePrice.toFixed(0)}${optionType}`,
    exchange: 'BFO',
    token: String(50000 + idx),
    expiryDate: '2026-12-18',
    ltp: d(ltps[idx] ?? 200),
    lotSize: 20,
    tickSize: d('0.05'),
    freezeQty: 1000,
  }));
}

describe('CapitalAllocator (Exact Decimal, Zero Hardcoded Balances, All 7 Multi-Strike Patterns)', () => {
  it('verifies all 7 Multi-Strike patterns (1, 2, 3, 5, 7, 9, 11) for both CE and PE', () => {
    const expectedComposition: Record<StrikeCount, { atm: number; otm: number; itm: number }> = {
      1: { atm: 1, otm: 0, itm: 0 },
      2: { atm: 1, otm: 1, itm: 0 },
      3: { atm: 1, otm: 1, itm: 1 },
      5: { atm: 1, otm: 2, itm: 2 },
      7: { atm: 1, otm: 3, itm: 3 },
      9: { atm: 1, otm: 4, itm: 4 },
      11: { atm: 1, otm: 5, itm: 5 },
    };

    const atm = computeAtmStrike(d('81465'), 100);
    expect(atm.toFixed(0)).toBe('81500');

    for (const count of ALLOWED_STRIKE_COUNTS) {
      for (const dir of ['CE', 'PE'] as const) {
        const slots = buildStrikePattern({
          atmStrike: atm,
          strikeStep: 100,
          optionType: dir,
          strikeCount: count,
        });

        expect(slots).toHaveLength(count);
        expect(slots.filter((s) => s.category === 'ATM')).toHaveLength(expectedComposition[count].atm);
        expect(slots.filter((s) => s.category === 'OTM')).toHaveLength(expectedComposition[count].otm);
        expect(slots.filter((s) => s.category === 'ITM')).toHaveLength(expectedComposition[count].itm);

        for (const s of slots) {
          if (s.category === 'OTM') {
            if (dir === 'CE') expect(s.strikePrice.gt(atm)).toBe(true);
            else expect(s.strikePrice.lt(atm)).toBe(true);
          }
          if (s.category === 'ITM') {
            if (dir === 'CE') expect(s.strikePrice.lt(atm)).toBe(true);
            else expect(s.strikePrice.gt(atm)).toBe(true);
          }
        }
      }
    }
  });

  it('enforces equal rupee allocation per individual strike (never equal lots, never redistributes unused residual)', () => {
    // Live balance ₹1,00,000, 100% cap, 5 strikes => ₹20,000 per strike
    const quotes = makeQuotesForPattern(81500, 100, 'CE', 5, [300, 180, 110, 420, 560]);

    const plan = calculateCapitalAllocation({
      availableBalance: d('100000'),
      capitalPercent: d('100'),
      allocationMode: 'FIXED_PREMIUM',
      fixedLots: 1,
      multiStrikeEnabled: true,
      strikeCount: 5,
      optionType: 'CE',
      entryBufferPercent: d('1.5'),
      quotes,
    });

    expect(plan.perStrikeIntendedCapital.toFixed(2)).toBe('20000.00');
    expect(plan.legs).toHaveLength(5);

    for (const leg of plan.legs) {
      // Every strike gets the exact same ₹20,000 budget
      expect(leg.intendedCapital.toFixed(2)).toBe('20000.00');
      // Never rounds upward: executableCapital + charges <= ₹20,000
      expect(leg.executableCapital.plus(leg.estimatedCharges).lte(leg.intendedCapital)).toBe(true);
      // Budget-safe marketable limit cap never breaches ₹20,000 including charges
      if (leg.quantity > 0) {
        const maxNotional = leg.marketableLimitPrice.mul(leg.quantity);
        const charges = estimateEntryBuyCharges(maxNotional, 1);
        expect(maxNotional.plus(charges).lte(leg.intendedCapital)).toBe(true);
      }
      // Unused residual is kept per leg and never redistributed to other legs
      expect(leg.executableCapital.plus(leg.unusedResidual).eq(leg.intendedCapital)).toBe(true);
    }

    // Cheaper OTM strike gets more lots than expensive ITM strike (proving rupee equality, not lot equality)
    const otm2 = plan.legs.find((l) => l.role === 'OTM_2')!;
    const itm2 = plan.legs.find((l) => l.role === 'ITM_2')!;
    expect(otm2.lots).toBeGreaterThan(itm2.lots);
  });

  it('FIXED_LOTS mode never silently reduces lots when capital is insufficient', () => {
    const quotes = makeQuotesForPattern(81500, 100, 'PE', 1, [400]);
    // 10 lots * 20 qty * ₹400 = ₹80,000 > ₹50,000 cap
    const plan = calculateCapitalAllocation({
      availableBalance: d('100000'),
      capitalPercent: d('50'),
      allocationMode: 'FIXED_LOTS',
      fixedLots: 10,
      multiStrikeEnabled: false,
      strikeCount: 1,
      optionType: 'PE',
      entryBufferPercent: d('1.5'),
      quotes,
    });

    expect(plan.allAffordable).toBe(false);
    expect(plan.legs[0].affordable).toBe(false);
    expect(plan.legs[0].lots).toBe(0);
    expect(plan.legs[0].rejectionReason).toContain('Insufficient allocated capital');
  });
});
