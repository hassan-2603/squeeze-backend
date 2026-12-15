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
 * Estimates Indian equity/index options statutory charges using strict Decimal arithmetic:
 * - Brokerage: flat ₹20 per executed order leg (entry + exit = ₹40 default)
 * - Exchange txn charges: ~0.03503% on total turnover (BFO/NFO options)
 * - STT: 0.1% on sell turnover
 * - SEBI charges: ₹10 per crore (0.0001%)
 * - Stamp duty: 0.003% on buy turnover
 * - GST: 18% on (brokerage + exchange txn + SEBI)
 */
export function calculateOptionTradeCharges(params: {
  buyTurnover: DecimalInput;
  sellTurnover: DecimalInput;
  orderLegs?: number;
  brokeragePerOrder?: DecimalInput;
}): TradeChargesBreakdown {
  const buyVal = d(params.buyTurnover);
  const sellVal = d(params.sellTurnover);
  const totalTurnover = buyVal.plus(sellVal);
  const legs = params.orderLegs ?? 2;
  const brokerage = d(params.brokeragePerOrder ?? 20).mul(legs);

  const exchangeTxn = totalTurnover.mul('0.0003503');
  const sebiCharges = totalTurnover.mul('0.000001');
  const exchangeCharges = exchangeTxn.plus(sebiCharges).toDecimalPlaces(4);

  const stt = sellVal.mul('0.001');
  const stampDuty = buyVal.mul('0.00003');
  const gst = brokerage.plus(exchangeCharges).mul('0.18');
  const taxes = stt.plus(stampDuty).plus(gst).toDecimalPlaces(4);

  const totalCharges = brokerage.plus(exchangeCharges).plus(taxes).toDecimalPlaces(4);

  return {
    brokerage: brokerage.toDecimalPlaces(4),
    exchangeCharges,
    taxes,
    totalCharges,
  };
}

/**
 * Conservative buy-side statutory charge & brokerage buffer to guarantee
 * entry cost + charges never exceed the configured capital cap.
 */
export function estimateEntryBuyCharges(buyTurnover: DecimalInput, slicesCount = 1): Decimal {
  const buyVal = d(buyTurnover);
  const brokerage = d(20).mul(Math.max(1, slicesCount));
  const exchangeTxn = buyVal.mul('0.0003503');
  const sebi = buyVal.mul('0.000001');
  const stampDuty = buyVal.mul('0.00003');
  const gst = brokerage.plus(exchangeTxn).plus(sebi).mul('0.18');
  return brokerage.plus(exchangeTxn).plus(sebi).plus(stampDuty).plus(gst).toDecimalPlaces(4);
}
