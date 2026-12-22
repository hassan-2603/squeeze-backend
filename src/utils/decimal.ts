import { Decimal } from 'decimal.js';

Decimal.set({
  precision: 28,
  rounding: Decimal.ROUND_HALF_UP,
});

export type DecimalInput = Decimal.Value | { toString(): string } | null | undefined;

export function d(value: DecimalInput, fallback: Decimal.Value = 0): Decimal {
  if (value === null || value === undefined || value === '') {
    return new Decimal(fallback);
  }
  try {
    const str = typeof value === 'object' ? value.toString() : value;
    const dec = new Decimal(str);
    return dec.isFinite() ? dec : new Decimal(fallback);
  } catch {
    return new Decimal(fallback);
  }
}

export function roundToTick(price: DecimalInput, tickSize: DecimalInput = '0.05'): Decimal {
  const p = d(price);
  const tick = d(tickSize, '0.05');
  if (tick.lte(0)) return p.toDecimalPlaces(2);
  return p.div(tick).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).mul(tick).toDecimalPlaces(4);
}

export function floorToTick(price: DecimalInput, tickSize: DecimalInput = '0.05'): Decimal {
  const p = d(price);
  const tick = d(tickSize, '0.05');
  if (tick.lte(0)) return p.toDecimalPlaces(2, Decimal.ROUND_FLOOR);
  return p.div(tick).floor().mul(tick).toDecimalPlaces(4);
}

export function ceilToTick(price: DecimalInput, tickSize: DecimalInput = '0.05'): Decimal {
  const p = d(price);
  const tick = d(tickSize, '0.05');
  if (tick.lte(0)) return p.toDecimalPlaces(2, Decimal.ROUND_CEIL);
  return p.div(tick).ceil().mul(tick).toDecimalPlaces(4);
}

export function toMoneyString(value: DecimalInput, dp = 2): string {
  return d(value).toFixed(dp);
}

export interface TradeChargesBreakdown {
  brokerage: Decimal;
  exchangeCharges: Decimal;
  taxes: Decimal;
  totalCharges: Decimal;
}

/**
 * Charges calculation disabled — returns 0 across all charge fields so all P&L and allocation
 * figures reflect pure trade P&L without estimated or deducted brokerage/statutory charges.
 */
export function calculateOptionTradeCharges(_params: {
  buyTurnover: DecimalInput;
  sellTurnover: DecimalInput;
  orderLegs?: number;
  brokeragePerOrder?: DecimalInput;
}): TradeChargesBreakdown {
  return {
    brokerage: d(0),
    exchangeCharges: d(0),
    taxes: d(0),
    totalCharges: d(0),
  };
}

/**
 * Buy-side charges estimation disabled — returns 0.
 */
export function estimateEntryBuyCharges(_buyTurnover: DecimalInput, _slicesCount = 1): Decimal {
  return d(0);
}
