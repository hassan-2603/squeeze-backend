import { Decimal } from 'decimal.js';
import { d, estimateEntryBuyCharges, floorToTick } from '../../utils/decimal.js';

export const ALLOWED_STRIKE_COUNTS = [1, 2, 3, 5, 7, 9, 11] as const;
export type StrikeCount = (typeof ALLOWED_STRIKE_COUNTS)[number];
export type OptionDirection = 'CE' | 'PE';
export type CapitalAllocationMode = 'FIXED_LOTS' | 'FIXED_PREMIUM';

export interface StrikePatternSlot {
  role: string; // ATM, OTM_1, ITM_1, ...
  category: 'ATM' | 'OTM' | 'ITM';
  stepOffset: number; // positive = OTM distance, negative = ITM distance, 0 = ATM
  strikePrice: Decimal;
}

export interface StrikeQuoteInput {
  slot: StrikePatternSlot;
  tradingSymbol: string;
  exchange: string;
  token: string;
  expiryDate: string;
  ltp: Decimal;
  lotSize: number;
  tickSize: Decimal;
  freezeQty: number;
}

export interface StrikeAllocationLeg {
  role: string;
  category: 'ATM' | 'OTM' | 'ITM';
  strikePrice: Decimal;
  optionType: OptionDirection;
  tradingSymbol: string;
  exchange: string;
  token: string;
  expiryDate: string;
  ltp: Decimal;
  lotSize: number;
  tickSize: Decimal;
  freezeQty: number;
  intendedCapital: Decimal;
  lots: number;
  quantity: number;
  executableCapital: Decimal;
  estimatedCharges: Decimal;
  unusedResidual: Decimal;
  maxAcceptableUnitPrice: Decimal;
  marketableLimitPrice: Decimal;
  affordable: boolean;
  rejectionReason?: string;
}

export interface AllocationPlanResult {
  availableBalance: Decimal;
  capitalPercent: Decimal;
  availableTradeCapital: Decimal;
  allocationMode: CapitalAllocationMode;
  strikeCount: StrikeCount;
  perStrikeIntendedCapital: Decimal;
  totalExecutableCapital: Decimal;
  totalEstimatedCharges: Decimal;
  totalUnusedResidual: Decimal;
  allAffordable: boolean;
  legs: StrikeAllocationLeg[];
}

export function isValidStrikeCount(count: number): count is StrikeCount {
  return (ALLOWED_STRIKE_COUNTS as readonly number[]).includes(count);
}

/**
 * Computes nearest ATM strike rounded to the exchange strike step.
 */
export function computeAtmStrike(indexLtp: Decimal, strikeStep: number): Decimal {
  const step = d(strikeStep);
  return indexLtp.div(step).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).mul(step);
}

/**
 * Generates exact Multi-Strike pattern slots for 1, 2, 3, 5, 7, 9, or 11 strikes.
 *
 * Patterns:
 * - 1:  1 ATM
 * - 2:  1 ATM, 1 OTM
 * - 3:  1 ATM, 1 OTM, 1 ITM
 * - 5:  1 ATM, 2 OTM, 2 ITM
 * - 7:  1 ATM, 3 OTM, 3 ITM
 * - 9:  1 ATM, 4 OTM, 4 ITM
 * - 11: 1 ATM, 5 OTM, 5 ITM
 *
 * Direction mapping:
 * - CE: OTM = ATM + k * step, ITM = ATM - k * step
 * - PE: OTM = ATM - k * step, ITM = ATM + k * step
 */
export function buildStrikePattern(params: {
  atmStrike: Decimal;
  strikeStep: number;
  optionType: OptionDirection;
  strikeCount: StrikeCount;
}): StrikePatternSlot[] {
  const { atmStrike, strikeStep, optionType, strikeCount } = params;
  if (!isValidStrikeCount(strikeCount)) {
    throw new Error(`Unsupported strike count: ${strikeCount}. Allowed: ${ALLOWED_STRIKE_COUNTS.join(', ')}`);
  }

  const step = d(strikeStep);
  const otmSign = optionType === 'CE' ? 1 : -1;
  const itmSign = -otmSign;

  const slots: StrikePatternSlot[] = [
    {
      role: 'ATM',
      category: 'ATM',
      stepOffset: 0,
      strikePrice: atmStrike,
    },
  ];

  if (strikeCount === 1) return slots;

  if (strikeCount === 2) {
    slots.push({
      role: 'OTM_1',
      category: 'OTM',
      stepOffset: 1,
      strikePrice: atmStrike.plus(step.mul(otmSign)),
    });
    return slots;
  }

  const sidePairs = (strikeCount - 1) / 2;
  for (let i = 1; i <= sidePairs; i++) {
    slots.push({
      role: `OTM_${i}`,
      category: 'OTM',
      stepOffset: i,
      strikePrice: atmStrike.plus(step.mul(otmSign * i)),
    });
  }
  for (let i = 1; i <= sidePairs; i++) {
    slots.push({
      role: `ITM_${i}`,
      category: 'ITM',
      stepOffset: -i,
      strikePrice: atmStrike.plus(step.mul(itmSign * i)),
    });
  }

  return slots;
}

/**
 * Computes exact Decimal capital allocation with ZERO hardcoded balances.
 *
 * Rules:
 * - AvailableTradeCapital = availableBalance * (capitalPercent / 100)
 * - Equal rupee allocation per individual option:
 *     perStrikeIntendedCapital = AvailableTradeCapital / strikeCount
 *   (never equal lots, never equal ATM/OTM/ITM category splits, never redistributes unused residual)
 * - FIXED_LOTS:
 *     Uses exact fixedLots per strike (subject to % cap); NEVER silently reduces lots.
 * - FIXED_PREMIUM:
 *     Buys maximum affordable whole lots within perStrikeIntendedCapital; NEVER rounds upward.
 * - Budget-safe marketable limit price:
 *     limitPrice = floorToTick(min(LTP * (1 + bufferPct/100), maxAcceptableUnitPrice), tickSize)
 *     so total cost + statutory buy charges NEVER exceed the allocated rupee cap.
 */
export function calculateCapitalAllocation(params: {
  availableBalance: Decimal;
  capitalPercent: Decimal;
  allocationMode: CapitalAllocationMode;
  fixedLots: number;
  multiStrikeEnabled: boolean;
  strikeCount: StrikeCount;
  optionType: OptionDirection;
  entryBufferPercent: Decimal;
  quotes: StrikeQuoteInput[];
}): AllocationPlanResult {
  const availableBalance = d(params.availableBalance);
  const capitalPercent = d(params.capitalPercent);

  if (availableBalance.lt(0)) {
    throw new Error('Available balance cannot be negative.');
  }
  if (capitalPercent.lte(0) || capitalPercent.gt(100)) {
    throw new Error('Capital Used Per Trade (%) must be between 0.01 and 100.');
  }

  const effectiveStrikeCount: StrikeCount = params.multiStrikeEnabled ? params.strikeCount : 1;
  if (!isValidStrikeCount(effectiveStrikeCount)) {
    throw new Error(`Invalid strike count: ${effectiveStrikeCount}`);
  }

  const selectedQuotes = params.quotes.slice(0, effectiveStrikeCount);
  const availableTradeCapital = availableBalance.mul(capitalPercent).div(100).toDecimalPlaces(4, Decimal.ROUND_FLOOR);
  const perStrikeIntendedCapital = availableTradeCapital
    .div(effectiveStrikeCount)
    .toDecimalPlaces(4, Decimal.ROUND_FLOOR);

  const bufferMultiplier = d(1).plus(d(params.entryBufferPercent).div(100));

  const legs: StrikeAllocationLeg[] = selectedQuotes.map((q) => {
    const ltp = d(q.ltp);
    const lotSize = Math.max(1, Math.floor(q.lotSize));
    const tickSize = d(q.tickSize, '0.05');

    if (ltp.lte(0)) {
      return {
        role: q.slot.role,
        category: q.slot.category,
        strikePrice: q.slot.strikePrice,
        optionType: params.optionType,
        tradingSymbol: q.tradingSymbol,
        exchange: q.exchange,
        token: q.token,
        expiryDate: q.expiryDate,
        ltp,
        lotSize,
        tickSize,
        freezeQty: q.freezeQty,
        intendedCapital: perStrikeIntendedCapital,
        lots: 0,
        quantity: 0,
        executableCapital: d(0),
        estimatedCharges: d(0),
        unusedResidual: perStrikeIntendedCapital,
        maxAcceptableUnitPrice: d(0),
        marketableLimitPrice: d(0),
        affordable: false,
        rejectionReason: 'Invalid option LTP (<= 0).',
      };
    }

    const costPerLotAtLtp = ltp.mul(lotSize);
    let lots = 0;
    let affordable = true;
    let rejectionReason: string | undefined;

    if (params.allocationMode === 'FIXED_LOTS') {
      const requestedLots = Math.max(1, Math.floor(params.fixedLots));
      const qty = requestedLots * lotSize;
      const sliceCount = Math.max(1, Math.ceil(qty / Math.max(lotSize, q.freezeQty)));
      const notional = ltp.mul(qty);
      const estCharges = estimateEntryBuyCharges(notional, sliceCount);

      // Strict: NEVER silently reduce lots in FIXED_LOTS mode
      if (notional.plus(estCharges).gt(perStrikeIntendedCapital)) {
        lots = requestedLots;
        affordable = false;
        rejectionReason = `Insufficient allocated capital for ${requestedLots} fixed lot(s): requires ₹${notional.plus(estCharges).toFixed(2)}, cap is ₹${perStrikeIntendedCapital.toFixed(2)}.`;
      } else {
        lots = requestedLots;
      }
    } else {
      // FIXED_PREMIUM: maximum affordable whole lots within cap; NEVER round upward
      let candidateLots = perStrikeIntendedCapital.div(costPerLotAtLtp).floor().toNumber();
      while (candidateLots > 0) {
        const qty = candidateLots * lotSize;
        const sliceCount = Math.max(1, Math.ceil(qty / Math.max(lotSize, q.freezeQty)));
        const notional = ltp.mul(qty);
        const estCharges = estimateEntryBuyCharges(notional, sliceCount);
        if (notional.plus(estCharges).lte(perStrikeIntendedCapital)) {
          break;
        }
        candidateLots -= 1;
      }
      lots = Math.max(0, candidateLots);
      if (lots === 0) {
        affordable = false;
        rejectionReason = `Allocated capital ₹${perStrikeIntendedCapital.toFixed(2)} cannot afford 1 whole lot (₹${costPerLotAtLtp.toFixed(2)} + charges).`;
      }
    }

    const quantity = affordable ? lots * lotSize : 0;
    const executableCapital = affordable ? ltp.mul(quantity).toDecimalPlaces(4) : d(0);
    const sliceCount = quantity > 0 ? Math.max(1, Math.ceil(quantity / Math.max(lotSize, q.freezeQty))) : 0;
    const estimatedCharges = quantity > 0 ? estimateEntryBuyCharges(executableCapital, sliceCount) : d(0);
    const unusedResidual = perStrikeIntendedCapital
      .minus(executableCapital)
      .toDecimalPlaces(4);

    // Budget-safe cap: maxAcceptableUnitPrice guarantees quantity * limitPrice + charges <= perStrikeIntendedCapital
    let maxAcceptableUnitPrice = d(0);
    let marketableLimitPrice = d(0);

    if (affordable && quantity > 0) {
      const budgetAfterFixedBrokerage = perStrikeIntendedCapital.minus(
        d(20).mul(sliceCount).mul('1.18')
      );
      // Variable buy-side rate: exchange(0.0003503) + sebi(0.000001) + gst on those(18%) + stamp(0.00003) ≈ 0.000444534
      const variableCostFactor = d('1.00045');
      const rawMaxUnit = budgetAfterFixedBrokerage.div(variableCostFactor).div(quantity);
      maxAcceptableUnitPrice = floorToTick(Decimal.max(ltp, rawMaxUnit), tickSize);
      const bufferedLtp = floorToTick(ltp.mul(bufferMultiplier), tickSize);
      marketableLimitPrice = floorToTick(
        Decimal.min(bufferedLtp, maxAcceptableUnitPrice),
        tickSize
      );
      // Final safety guard: ensure limit price * qty + estCharges <= perStrikeIntendedCapital
      while (
        marketableLimitPrice.gt(tickSize) &&
        marketableLimitPrice
          .mul(quantity)
          .plus(estimateEntryBuyCharges(marketableLimitPrice.mul(quantity), sliceCount))
          .gt(perStrikeIntendedCapital)
      ) {
        marketableLimitPrice = marketableLimitPrice.minus(tickSize).toDecimalPlaces(4);
      }
    }

    return {
      role: q.slot.role,
      category: q.slot.category,
      strikePrice: q.slot.strikePrice,
      optionType: params.optionType,
      tradingSymbol: q.tradingSymbol,
      exchange: q.exchange,
      token: q.token,
      expiryDate: q.expiryDate,
      ltp,
      lotSize,
      tickSize,
      freezeQty: q.freezeQty,
      intendedCapital: perStrikeIntendedCapital,
      lots: affordable ? lots : 0,
      quantity,
      executableCapital,
      estimatedCharges,
      unusedResidual: unusedResidual.lt(0) ? d(0) : unusedResidual,
      maxAcceptableUnitPrice,
      marketableLimitPrice,
      affordable,
      rejectionReason,
    };
  });

  const totalExecutableCapital = legs.reduce((acc, l) => acc.plus(l.executableCapital), d(0));
  const totalEstimatedCharges = legs.reduce((acc, l) => acc.plus(l.estimatedCharges), d(0));
  const totalUnusedResidual = legs.reduce((acc, l) => acc.plus(l.unusedResidual), d(0));
  const allAffordable = legs.length > 0 && legs.every((l) => l.affordable);

  return {
    availableBalance,
    capitalPercent,
    availableTradeCapital,
    allocationMode: params.allocationMode,
    strikeCount: effectiveStrikeCount,
    perStrikeIntendedCapital,
    totalExecutableCapital,
    totalEstimatedCharges,
    totalUnusedResidual,
    allAffordable,
    legs,
  };
}
