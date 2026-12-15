import { DEFAULT_FREEZE_QTY } from '../broker/zebuClient.js';

export interface OrderQuantitySlice {
  sliceIndex: number;
  totalSlices: number;
  quantity: number;
  idempotencyKey: string;
}

/**
 * Slices any BUY or SELL order quantity exceeding the contract's freeze quantity (frzqty)
 * into sequential valid child orders with deterministic, unique database idempotency keys.
 */
export function sliceQuantityByFreezeLimit(params: {
  totalQuantity: number;
  lotSize: number;
  freezeQty?: number | null;
  exchange: string;
  baseIdempotencyKey: string;
}): OrderQuantitySlice[] {
  const totalQty = Math.floor(params.totalQuantity);
  const lotSize = Math.max(1, Math.floor(params.lotSize));

  if (totalQty <= 0) return [];

  const rawFreeze =
    params.freezeQty && params.freezeQty > 0
      ? Math.floor(params.freezeQty)
      : DEFAULT_FREEZE_QTY[params.exchange] ?? 1000;

  // Ensure each slice is a valid multiple of lotSize and <= rawFreeze
  const maxSliceQty = Math.max(lotSize, Math.floor(rawFreeze / lotSize) * lotSize);

  const quantities: number[] = [];
  let remaining = totalQty;
  while (remaining > 0) {
    const qty = Math.min(remaining, maxSliceQty);
    quantities.push(qty);
    remaining -= qty;
  }

  const totalSlices = quantities.length;
  return quantities.map((quantity, idx) => ({
    sliceIndex: idx + 1,
    totalSlices,
    quantity,
    idempotencyKey: `${params.baseIdempotencyKey}:s${idx + 1}of${totalSlices}:q${quantity}`,
  }));
}
