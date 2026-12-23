import { Decimal } from 'decimal.js';
import { OrderPurpose, OrderSide, OrderStatus, OrderType, Position } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import {
  d,
  floorToTick,
  roundToTick,
} from '../../utils/decimal.js';
import { getIstDateString } from '../../utils/clock.js';
import { IBrokerClient, ZebuOrderBookEntry } from '../broker/types.js';
import { executionLogger } from '../logging/executionLogger.js';
import { StrikeAllocationLeg } from '../allocation/capitalAllocator.js';
import { sliceQuantityByFreezeLimit } from './freezeSlicer.js';

export interface SlPricePair {
  triggerPrice: Decimal;
  limitPrice: Decimal;
}

/**
 * Initial SL (inner 5-point offset):
 *   Trigger = Exact Website SL (rounded to tick)
 *   Limit   = Trigger - ₹5.00 (rounded to tick, floored at 1 tick)
 */
export function computeInitialSlPrices(
  exactSl: Decimal,
  tickSize: Decimal,
  offsetPoints: Decimal = d(5)
): SlPricePair {
  const triggerPrice = roundToTick(exactSl, tickSize);
  const rawLimit = triggerPrice.minus(offsetPoints);
  const limitPrice = Decimal.max(tickSize, roundToTick(rawLimit, tickSize));
  return { triggerPrice, limitPrice };
}

/**
 * Breakeven / Ratchet SL (outer 5-point offset):
 *   Limit   = Exact Website SL (rounded to tick)
 *   Trigger = Limit + ₹5.00 (rounded to tick)
 */
export function computeBreakevenSlPrices(
  exactSl: Decimal,
  tickSize: Decimal,
  offsetPoints: Decimal = d(5)
): SlPricePair {
  const limitPrice = Decimal.max(tickSize, roundToTick(exactSl, tickSize));
  const triggerPrice = roundToTick(limitPrice.plus(offsetPoints), tickSize);
  return { triggerPrice, limitPrice };
}

export function mapBrokerStatusToOrderStatus(brokerStatus: string): OrderStatus {
  const normalized = brokerStatus.trim().toUpperCase();
  if (normalized === 'COMPLETE' || normalized === 'FILLED') return 'COMPLETE';
  if (normalized === 'OPEN' || normalized === 'PENDING') return 'OPEN';
  if (normalized === 'TRIGGER_PENDING' || normalized === 'TRIGGER PENDING') {
    return 'TRIGGER_PENDING';
  }
  if (normalized === 'PARTIAL' || normalized === 'PARTIALLY_FILLED') return 'PARTIAL';
  if (normalized === 'CANCELED' || normalized === 'CANCELLED') return 'CANCELLED';
  if (normalized === 'REJECTED') return 'REJECTED';
  return 'SUBMITTED';
}

export function isBrokerOrderPending(brokerStatus: string): boolean {
  const s = brokerStatus.trim().toUpperCase();
  return (
    s === 'OPEN' ||
    s === 'PENDING' ||
    s === 'TRIGGER_PENDING' ||
    s === 'TRIGGER PENDING' ||
    s === 'PARTIAL' ||
    s === 'PARTIALLY_FILLED'
  );
}

export function hasPendingBuyOrdersForContract(
  orderBook: ZebuOrderBookEntry[],
  exchange: string,
  tradingSymbol: string
): boolean {
  return orderBook.some(
    (o) =>
      o.exch === exchange &&
      o.tsym === tradingSymbol &&
      o.trantype === 'B' &&
      isBrokerOrderPending(o.status)
  );
}

export interface EntryExecutionResult {
  submittedSlices: number;
  rejectedSlices: number;
  positionsCreated: Position[];
}

export interface ExitExecutionResult {
  positionId: string;
  tradingSymbol: string;
  cancelledSlCount: number;
  brokerNetQtyBeforeExit: number;
  sentExitOrders: number;
  alreadyClosedAtBroker: boolean;
  exitPrice: Decimal;
}

export class ExecutionEngine {
  private readonly slOffsetPoints: Decimal;
  private exitAttemptCounter = 0;
  private slAttemptCounter = 0;
  private activeEntryCount = 0;
  private activeExitCount = 0;
  private pendingBuyContracts = new Set<string>();
  private onOrderUpdated?: () => void;
  private onPositionUpdated?: () => void;

  setContractPendingBuy(exchange: string, tradingSymbol: string, hasPending: boolean): void {
    const key = `${exchange}|${tradingSymbol}`;
    if (hasPending) this.pendingBuyContracts.add(key);
    else this.pendingBuyContracts.delete(key);
  }

  hasPendingBuyForContract(exchange: string, tradingSymbol: string): boolean {
    return this.pendingBuyContracts.has(`${exchange}|${tradingSymbol}`);
  }

  isEntryInProgress(): boolean {
    return this.activeEntryCount > 0;
  }

  isExitInProgress(): boolean {
    return this.activeExitCount > 0;
  }

  constructor(
    private readonly broker: IBrokerClient,
    options?: {
      slOffsetPoints?: Decimal;
      onOrderUpdated?: () => void;
      onPositionUpdated?: () => void;
    }
  ) {
    this.slOffsetPoints = options?.slOffsetPoints ?? d(5);
    this.onOrderUpdated = options?.onOrderUpdated;
    this.onPositionUpdated = options?.onPositionUpdated;
  }

  setCallbacks(callbacks: { onOrderUpdated?: () => void; onPositionUpdated?: () => void }) {
    this.onOrderUpdated = callbacks.onOrderUpdated;
    this.onPositionUpdated = callbacks.onPositionUpdated;
  }

  /**
   * Executes budget-safe marketable limit BUY entries across all allocated legs,
   * freeze-sliced, through the global < 10 orders/sec rate limiter, then verifies
   * fills in parallel via OrderBook + TradeBook.
   */
  async executeMultiStrikeEntry(params: {
    strategyId?: string;
    accountSlot?: number;
    brokerClientId?: string | null;
    sessionId: string;
    signalId: string;
    legs: StrikeAllocationLeg[];
    computeInitialSl: (avgEntryPrice: Decimal) => {
      initialSl: Decimal;
      targetPrice?: Decimal;
      breakevenTrigger?: Decimal;
    };
    productType?: string;
  }): Promise<EntryExecutionResult> {
    this.activeEntryCount += 1;
    try {
      return await this.executeMultiStrikeEntryInternal(params);
    } finally {
      this.activeEntryCount = Math.max(0, this.activeEntryCount - 1);
    }
  }

  private async executeMultiStrikeEntryInternal(params: {
    strategyId?: string;
    accountSlot?: number;
    brokerClientId?: string | null;
    sessionId: string;
    signalId: string;
    legs: StrikeAllocationLeg[];
    computeInitialSl: (avgEntryPrice: Decimal) => {
      initialSl: Decimal;
      targetPrice?: Decimal;
      breakevenTrigger?: Decimal;
    };
    productType?: string;
  }): Promise<EntryExecutionResult> {
    const strategyId = params.strategyId ?? 'SENSEX_SQUEEZE';
    const accountSlot = params.accountSlot ?? 1;
    const brokerClientId = params.brokerClientId ?? this.broker.getSession?.()?.uid ?? null;
    const productType = params.productType ?? 'M';
    const tradingDate = getIstDateString();
    let submittedSlices = 0;
    let rejectedSlices = 0;

    // Parallel quote refresh right before order dispatch
    const executableLegs = params.legs.filter((l) => l.affordable && l.quantity > 0);
    const liveQuotes = await Promise.all(
      executableLegs.map(async (leg) => {
        try {
          const q = await this.broker.getQuotes(leg.exchange, leg.token);
          return { token: leg.token, ltp: q.ltp.gt(0) ? q.ltp : leg.ltp };
        } catch {
          return { token: leg.token, ltp: leg.ltp };
        }
      })
    );
    const quoteMap = new Map(liveQuotes.map((q) => [q.token, q.ltp]));

    const submittedOrderIdsByLeg = new Map<string, string[]>();

    for (const leg of executableLegs) {
      const liveLtp = quoteMap.get(leg.token) ?? leg.ltp;
      // Enforce budget-safe marketable limit cap using latest live LTP:
      // min(liveLtp * (leg.marketableLimitPrice / leg.ltp), maxAcceptableUnitPrice)
      const impliedMultiplier = leg.ltp.gt(0) ? leg.marketableLimitPrice.div(leg.ltp) : d(1);
      const refreshedBuffered = liveLtp.mul(impliedMultiplier);
      const capPrice = floorToTick(
        Decimal.min(refreshedBuffered, leg.maxAcceptableUnitPrice),
        leg.tickSize
      );
      const finalLimitPrice = capPrice.gt(0) ? capPrice : leg.marketableLimitPrice;

      const slices = sliceQuantityByFreezeLimit({
        totalQuantity: leg.quantity,
        lotSize: leg.lotSize,
        freezeQty: leg.freezeQty,
        exchange: leg.exchange,
        baseIdempotencyKey:
          accountSlot === 1
            ? `ENTRY:${params.signalId}:${leg.token}`
            : `ENTRY:${params.signalId}:acct${accountSlot}:${leg.token}`,
      });

      const orderIds: string[] = [];

      for (const slice of slices) {
        const existing = await prisma.orderSlice.findUnique({
          where: { idempotencyKey: slice.idempotencyKey },
        });
        if (existing) {
          if (existing.brokerOrderId) orderIds.push(existing.brokerOrderId);
          continue;
        }

        const sliceRow = await prisma.orderSlice.create({
          data: {
            strategyId,
            accountSlot,
            brokerClientId,
            idempotencyKey: slice.idempotencyKey,
            sessionId: params.sessionId,
            mode: 'LIVE',
            exchange: leg.exchange,
            token: leg.token,
            tradingSymbol: leg.tradingSymbol,
            side: OrderSide.BUY,
            purpose: OrderPurpose.ENTRY,
            orderType: OrderType.LMT,
            productType,
            requestedQty: slice.quantity,
            limitPrice: finalLimitPrice.toFixed(4),
            status: OrderStatus.QUEUED,
          },
        });

        try {
          const resp = await this.broker.placeOrder({
            exchange: leg.exchange,
            tradingSymbol: leg.tradingSymbol,
            quantity: slice.quantity,
            price: finalLimitPrice.toFixed(2),
            productType,
            side: 'B',
            orderType: 'LMT',
            retention: 'DAY',
            remarks: slice.idempotencyKey.slice(0, 40),
          });

          if (resp.stat === 'Ok' && resp.norenordno) {
            submittedSlices += 1;
            orderIds.push(resp.norenordno);
            await prisma.orderSlice.update({
              where: { id: sliceRow.id },
              data: {
                brokerOrderId: resp.norenordno,
                status: OrderStatus.OPEN,
              },
            });
            await executionLogger.order(
              'ENTRY',
              `BUY LMT placed: ${leg.tradingSymbol} qty=${slice.quantity} @ ₹${finalLimitPrice.toFixed(2)} (Order #${resp.norenordno})`
            );
          } else {
            rejectedSlices += 1;
            await prisma.orderSlice.update({
              where: { id: sliceRow.id },
              data: {
                status: OrderStatus.REJECTED,
                rejectionReason: resp.emsg ?? 'Broker rejected order',
              },
            });
            await executionLogger.error(
              'ENTRY',
              `BUY LMT rejected for ${leg.tradingSymbol}: ${resp.emsg ?? 'Unknown reason'}`
            );
          }
        } catch (err) {
          rejectedSlices += 1;
          const msg = err instanceof Error ? err.message : String(err);
          await prisma.orderSlice.update({
            where: { id: sliceRow.id },
            data: { status: OrderStatus.FAILED, rejectionReason: msg },
          });
          await executionLogger.error('ENTRY', `BUY LMT failed for ${leg.tradingSymbol}: ${msg}`);
        }
      }

      submittedOrderIdsByLeg.set(leg.token, orderIds);
    }

    // Parallel OrderBook + TradeBook + PositionBook verification (up to 2 x 200ms fast poll for immediate fills)
    let orderBook: Awaited<ReturnType<IBrokerClient['getOrderBook']>> = [];
    let tradeBook: Awaited<ReturnType<IBrokerClient['getTradeBook']>> = [];
    let positionBook: Awaited<ReturnType<IBrokerClient['getPositionBook']>> = [];

    const allSubmittedIds = Array.from(submittedOrderIdsByLeg.values()).flat();
    for (let attempt = 0; attempt < 2; attempt++) {
      [orderBook, tradeBook, positionBook] = await Promise.all([
        this.broker.getOrderBook().catch(() => []),
        this.broker.getTradeBook().catch(() => []),
        this.broker.getPositionBook().catch(() => []),
      ]);
      const anyStillPending = allSubmittedIds.some((id) => {
        const ob = orderBook.find((o) => o.norenordno === id);
        return !ob || isBrokerOrderPending(ob.status);
      });
      if (!anyStillPending || attempt === 1) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    const obMap = new Map(orderBook.map((o) => [o.norenordno, o]));
    const posMap = new Map(positionBook.map((p) => [`${p.exch}|${p.tsym}`, p]));

    const positionsCreated: Position[] = [];

    for (const leg of executableLegs) {
      const orderIds = submittedOrderIdsByLeg.get(leg.token) ?? [];
      let totalFilledQty = 0;
      let weightedFillValue = d(0);

      for (const ordId of orderIds) {
        const ob = obMap.get(ordId);
        if (ob) {
          const mappedStatus = mapBrokerStatusToOrderStatus(ob.status);
          await prisma.orderSlice.updateMany({
            where: { brokerOrderId: ordId },
            data: {
              status: mappedStatus,
              filledQty: ob.fillshares,
              avgFillPrice: ob.avgprc.gt(0) ? ob.avgprc.toFixed(4) : undefined,
              rejectionReason: ob.rejreason,
            },
          });
        }

        const trades = tradeBook.filter((t) => t.norenordno === ordId);
        if (trades.length > 0) {
          for (const tr of trades) {
            totalFilledQty += tr.fillshares;
            weightedFillValue = weightedFillValue.plus(tr.flprc.mul(tr.fillshares));
          }
        } else if (ob && ob.fillshares > 0) {
          totalFilledQty += ob.fillshares;
          weightedFillValue = weightedFillValue.plus(ob.avgprc.mul(ob.fillshares));
        }
      }

      const brokerPos = posMap.get(`${leg.exchange}|${leg.tradingSymbol}`);
      const effectiveQty = brokerPos && brokerPos.netqty > 0 ? brokerPos.netqty : totalFilledQty;
      if (effectiveQty <= 0) {
        // Delayed limit fill — fast 5-second reconciliation will promote it automatically
        continue;
      }

      const avgEntry =
        brokerPos && brokerPos.daybuyavgprc.gt(0)
          ? brokerPos.daybuyavgprc
          : totalFilledQty > 0
            ? weightedFillValue.div(totalFilledQty).toDecimalPlaces(4)
            : leg.ltp;

      const { initialSl, targetPrice, breakevenTrigger } = params.computeInitialSl(avgEntry);
      const liveLtp = quoteMap.get(leg.token) ?? avgEntry;
      const unrealizedPnl = liveLtp.minus(avgEntry).mul(effectiveQty).toDecimalPlaces(4);

      const position = await prisma.position.create({
        data: {
          strategyId,
          accountSlot,
          brokerClientId,
          sessionId: params.sessionId,
          tradingDate,
          exchange: leg.exchange,
          token: leg.token,
          tradingSymbol: leg.tradingSymbol,
          strikePrice: leg.strikePrice.toFixed(2),
          optionType: leg.optionType,
          expiryDate: leg.expiryDate,
          strikeRole: leg.role,
          lotSize: leg.lotSize,
          tickSize: leg.tickSize.toFixed(4),
          freezeQty: leg.freezeQty,
          requestedLots: leg.lots,
          filledLots: Math.floor(effectiveQty / leg.lotSize),
          quantity: effectiveQty,
          avgEntryPrice: avgEntry.toFixed(4),
          liveLtp: liveLtp.toFixed(4),
          initialSlPrice: initialSl.toFixed(4),
          activeSlPrice: initialSl.toFixed(4),
          targetPrice: targetPrice ? targetPrice.toFixed(4) : null,
          breakevenTriggerPrice: breakevenTrigger ? breakevenTrigger.toFixed(4) : null,
          unrealizedPnl: unrealizedPnl.toFixed(4),
          status: 'OPEN',
        },
      });

      await prisma.orderSlice.updateMany({
        where: { brokerOrderId: { in: orderIds } },
        data: { positionId: position.id },
      });

      positionsCreated.push(position);

      // Strict rule: place MYNT SL-LMT immediately ONLY if ALL BUY orders for this contract are completed.
      // If any BUY order is still OPEN/PENDING/PARTIAL, defer both exchange SL-LMT and software SL until 0 pending BUYs remain.
      const hasPendingBuy = hasPendingBuyOrdersForContract(orderBook, leg.exchange, leg.tradingSymbol);
      this.setContractPendingBuy(leg.exchange, leg.tradingSymbol, hasPendingBuy);
      if (hasPendingBuy) {
        await executionLogger.risk(
          'EXCHANGE_SL_DEFERRED',
          `Deferring SL for ${position.tradingSymbol}: pending BUY orders still open. SL will activate once all pending BUY quantity is bought.`
        );
      } else {
        await this.ensureExchangeSlCoverage(position, productType, orderBook);
      }
    }

    this.onOrderUpdated?.();
    this.onPositionUpdated?.();

    return { submittedSlices, rejectedSlices, positionsCreated };
  }

  /**
   * Idempotently places exchange-side `SL-LMT` SELL orders on Zebu MYNT ONLY for the
   * uncovered quantity delta (`position.quantity - activeSlCoveredQty`).
   *
   * Uses Initial SL inner 5-point offset:
   *   Trigger = Exact Website SL, Limit = Trigger - ₹5.00
   */
  async ensureExchangeSlCoverage(
    position: Position,
    productType = 'M',
    brokerOrderBook?: ZebuOrderBookEntry[]
  ): Promise<number> {
    if (this.isExitInProgress()) return 0;
    if (position.status !== 'OPEN' || position.quantity <= 0) return 0;
    if (
      brokerOrderBook &&
      hasPendingBuyOrdersForContract(brokerOrderBook, position.exchange, position.tradingSymbol)
    ) {
      return 0;
    }

    let coveredQty = 0;
    if (brokerOrderBook) {
      coveredQty = brokerOrderBook
        .filter(
          (o) =>
            o.exch === position.exchange &&
            o.tsym === position.tradingSymbol &&
            o.trantype === 'S' &&
            o.prctyp.toUpperCase().startsWith('SL') &&
            isBrokerOrderPending(o.status)
        )
        .reduce((sum, o) => sum + Math.max(0, o.qty - o.fillshares), 0);
    } else {
      const existingActiveSlSlices = await prisma.orderSlice.findMany({
        where: {
          positionId: position.id,
          side: OrderSide.SELL,
          orderType: OrderType.SL_LMT,
          status: { in: [OrderStatus.QUEUED, OrderStatus.SUBMITTED, OrderStatus.OPEN, OrderStatus.TRIGGER_PENDING] },
        },
      });
      coveredQty = existingActiveSlSlices.reduce(
        (sum, o) => sum + Math.max(0, o.requestedQty - o.filledQty),
        0
      );
    }

    const uncoveredDelta = position.quantity - coveredQty;
    if (uncoveredDelta <= 0) return 0;

    const tickSize = d(position.tickSize, '0.05');
    // Resting exchange SL-LMT orders ALWAYS stay at the initial hard SL (-20% Expiry/NIFTY, -50% Squeeze).
    // Breakeven (+50% -> avgEntry) is tracked cleanly in-engine without modifying or replacing resting MYNT SL-LMT orders,
    // so uncovered-delta top-ups never place mismatched Trigger=(avgEntry + ₹5) orders.
    const exactSl = d(position.initialSlPrice).gt(0)
      ? d(position.initialSlPrice)
      : d(position.activeSlPrice);
    const { triggerPrice, limitPrice } = computeInitialSlPrices(
      exactSl,
      tickSize,
      this.slOffsetPoints
    );

    const purpose = OrderPurpose.INITIAL_SL;

    const baseIdempotencyKey = brokerOrderBook
      ? `SL:${position.id}:b${coveredQty}:d${uncoveredDelta}:a${++this.slAttemptCounter}`
      : `SL:${position.id}:cov${coveredQty}:delta${uncoveredDelta}`;

    const slices = sliceQuantityByFreezeLimit({
      totalQuantity: uncoveredDelta,
      lotSize: position.lotSize,
      freezeQty: position.freezeQty,
      exchange: position.exchange,
      baseIdempotencyKey,
    });

    let placedQty = 0;
    for (const slice of slices) {
      if (this.isExitInProgress()) break;

      const dup = await prisma.orderSlice.findUnique({
        where: { idempotencyKey: slice.idempotencyKey },
      });
      if (dup) continue;

      const row = await prisma.orderSlice.create({
        data: {
          strategyId: position.strategyId,
          accountSlot: position.accountSlot ?? 1,
          brokerClientId: position.brokerClientId ?? this.broker.getSession?.()?.uid ?? null,
          idempotencyKey: slice.idempotencyKey,
          sessionId: position.sessionId,
          positionId: position.id,
          mode: 'LIVE',
          exchange: position.exchange,
          token: position.token,
          tradingSymbol: position.tradingSymbol,
          side: OrderSide.SELL,
          purpose,
          orderType: OrderType.SL_LMT,
          productType,
          requestedQty: slice.quantity,
          triggerPrice: triggerPrice.toFixed(4),
          limitPrice: limitPrice.toFixed(4),
          status: OrderStatus.QUEUED,
        },
      });

      try {
        const resp = await this.broker.placeOrder({
          exchange: position.exchange,
          tradingSymbol: position.tradingSymbol,
          quantity: slice.quantity,
          price: limitPrice.toFixed(2),
          triggerPrice: triggerPrice.toFixed(2),
          productType,
          side: 'S',
          orderType: 'SL-LMT',
          retention: 'DAY',
          remarks: slice.idempotencyKey.slice(0, 40),
        });

        if (resp.stat === 'Ok' && resp.norenordno) {
          placedQty += slice.quantity;
          await prisma.orderSlice.update({
            where: { id: row.id },
            data: {
              brokerOrderId: resp.norenordno,
              status: OrderStatus.TRIGGER_PENDING,
            },
          });
          await executionLogger.risk(
            'EXCHANGE_SL',
            `MYNT SL-LMT placed: ${position.tradingSymbol} qty=${slice.quantity} trig=₹${triggerPrice.toFixed(2)} lmt=₹${limitPrice.toFixed(2)} (#${resp.norenordno})`
          );
        } else {
          await prisma.orderSlice.update({
            where: { id: row.id },
            data: {
              status: OrderStatus.REJECTED,
              rejectionReason: resp.emsg ?? 'Broker rejected SL-LMT',
            },
          });
          await executionLogger.error(
            'EXCHANGE_SL',
            `MYNT SL-LMT rejected for ${position.tradingSymbol}: ${resp.emsg ?? 'Unknown'}`
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await prisma.orderSlice.update({
          where: { id: row.id },
          data: { status: OrderStatus.FAILED, rejectionReason: msg },
        });
        await executionLogger.error('EXCHANGE_SL', `MYNT SL-LMT error for ${position.tradingSymbol}: ${msg}`);
      }
    }

    this.onOrderUpdated?.();
    return placedQty;
  }

  /**
   * Modifies all existing resting MYNT `SL-LMT` orders for a position when the weighted
   * average entry price changes (e.g., after a manual buy on MYNT/Zebu or delayed fill)
   * so 100% of resting SL orders match the exact new 50% SL.
   */
  async syncExistingSlPrices(
    position: Position,
    newExactSl: Decimal,
    brokerOrderBook?: ZebuOrderBookEntry[]
  ): Promise<number> {
    if (this.isExitInProgress()) return 0;
    if (position.status !== 'OPEN' || position.quantity <= 0) return 0;
    if (position.breakevenActivated) return 0;

    const tickSize = d(position.tickSize, '0.05');
    const { triggerPrice, limitPrice } = computeInitialSlPrices(
      newExactSl,
      tickSize,
      this.slOffsetPoints
    );

    const ob = brokerOrderBook ?? (await this.broker.getOrderBook());
    const restingSlOrders = ob.filter(
      (o) =>
        o.exch === position.exchange &&
        o.tsym === position.tradingSymbol &&
        o.trantype === 'S' &&
        o.prctyp.toUpperCase().startsWith('SL') &&
        isBrokerOrderPending(o.status)
    );

    let modifiedCount = 0;
    for (const order of restingSlOrders) {
      if (this.isExitInProgress()) break;
      const remainingQty = Math.max(0, order.qty - order.fillshares);
      if (remainingQty <= 0) continue;

      const curTrig = order.trgprc ?? d(0);
      const curLim = order.prc;
      if (curTrig.eq(triggerPrice) && curLim.eq(limitPrice)) continue;

      try {
        const resp = await this.broker.modifyOrder({
          orderNumber: order.norenordno,
          exchange: position.exchange,
          tradingSymbol: position.tradingSymbol,
          quantity: remainingQty,
          orderType: 'SL-LMT',
          price: limitPrice.toFixed(2),
          triggerPrice: triggerPrice.toFixed(2),
        });

        if (resp.stat === 'Ok') {
          modifiedCount += 1;
          await prisma.orderSlice.updateMany({
            where: { brokerOrderId: order.norenordno },
            data: {
              triggerPrice: triggerPrice.toFixed(4),
              limitPrice: limitPrice.toFixed(4),
            },
          });
        } else {
          await executionLogger.warn(
            'EXCHANGE_SL',
            `ModifyOrder rejected while syncing SL #${order.norenordno}: ${resp.emsg ?? 'Unknown'}`
          );
        }
      } catch (err) {
        await executionLogger.error(
          'EXCHANGE_SL',
          `ModifyOrder error while syncing SL #${order.norenordno}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (modifiedCount > 0) {
      await executionLogger.risk(
        'EXCHANGE_SL',
        `Synced ${modifiedCount} existing MYNT SL-LMT slice(s) for ${position.tradingSymbol} -> Trigger=₹${triggerPrice.toFixed(2)}, Limit=₹${limitPrice.toFixed(2)}`
      );
      this.onOrderUpdated?.();
    }

    return modifiedCount;
  }

  /**
   * Ratchets resting MYNT `SL-LMT` orders upward when Breakeven or Trailing SL activates.
   * Uses outer 5-point offset:
   *   Limit = Exact Website SL, Trigger = Limit + ₹5.00
   */
  async ratchetExchangeSl(params: {
    position: Position;
    newExactSl: Decimal;
    isBreakeven: boolean;
  }): Promise<number> {
    const { position, newExactSl, isBreakeven } = params;
    const currentSl = d(position.activeSlPrice);
    if (newExactSl.lte(currentSl)) return 0;

    const tickSize = d(position.tickSize, '0.05');
    const { triggerPrice, limitPrice } = computeBreakevenSlPrices(
      newExactSl,
      tickSize,
      this.slOffsetPoints
    );

    // 1. Persist breakeven state FIRST so reconciliation & rapid ticks never revert or duplicate this swap.
    await prisma.position.update({
      where: { id: position.id },
      data: {
        activeSlPrice: limitPrice.toFixed(4),
        breakevenActivated: position.breakevenActivated || isBreakeven,
      },
    });

    // 2. Hold exit lock while replacing earlier SL orders -> zero interference from 5-sec reconciliation!
    //    NEVER uses ModifyOrder: cancels ALL earlier resting SL-LMT orders first, confirms 0 remain,
    //    then places fresh Breakeven SL-LMT slices for exact live PositionBook netqty.
    let placedSlices = 0;
    await this.withExitLock(async () => {
      // Step A: Cancel all earlier resting SL-LMT SELL orders on Zebu MYNT for this contract
      let cancelledCount = 0;
      for (let check = 0; check < 3; check++) {
        const ob = await this.broker.getOrderBook().catch(() => []);
        const oldSls = ob.filter(
          (o) =>
            o.exch === position.exchange &&
            o.tsym === position.tradingSymbol &&
            o.trantype === 'S' &&
            o.prctyp.toUpperCase().startsWith('SL') &&
            isBrokerOrderPending(o.status)
        );
        if (oldSls.length === 0) break;

        for (const old of oldSls) {
          try {
            const cResp = await this.broker.cancelOrder(old.norenordno);
            if (cResp.stat === 'Ok') {
              cancelledCount += 1;
              await prisma.orderSlice.updateMany({
                where: { brokerOrderId: old.norenordno },
                data: { status: OrderStatus.CANCELLED },
              });
            }
          } catch {
            // Will re-check on next pass
          }
        }
        if (check < 2) {
          await new Promise((r) => setTimeout(r, 200));
        }
      }

      // Step B: Verify exact live netqty from Zebu PositionBook (never place SL if already flat)
      const pb = await this.broker.getPositionBook().catch(() => []);
      const brokerPos = pb.find(
        (p) => p.exch === position.exchange && p.tsym === position.tradingSymbol
      );
      const liveNetQty = brokerPos ? brokerPos.netqty : position.quantity;
      if (liveNetQty <= 0) {
        await executionLogger.risk(
          'EXCHANGE_SL',
          `Breakeven SL skipped for ${position.tradingSymbol}: live netqty=0 after cancelling ${cancelledCount} old SL order(s).`
        );
        return;
      }

      // Step C: Place fresh Breakeven SL-LMT orders (Limit = avgEntry, Trigger = avgEntry + ₹5)
      const slices = sliceQuantityByFreezeLimit({
        totalQuantity: liveNetQty,
        lotSize: position.lotSize,
        freezeQty: position.freezeQty,
        exchange: position.exchange,
        baseIdempotencyKey: `BESL:${position.id}:a${++this.slAttemptCounter}`,
      });

      const purpose = isBreakeven ? OrderPurpose.BREAKEVEN_SL : OrderPurpose.TRAILING_SL;
      for (const slice of slices) {
        const row = await prisma.orderSlice.create({
          data: {
            strategyId: position.strategyId,
            accountSlot: position.accountSlot ?? 1,
            brokerClientId: position.brokerClientId ?? this.broker.getSession?.()?.uid ?? null,
            idempotencyKey: slice.idempotencyKey,
            sessionId: position.sessionId,
            positionId: position.id,
            mode: 'LIVE',
            exchange: position.exchange,
            token: position.token,
            tradingSymbol: position.tradingSymbol,
            side: OrderSide.SELL,
            purpose,
            orderType: OrderType.SL_LMT,
            productType: 'M',
            requestedQty: slice.quantity,
            triggerPrice: triggerPrice.toFixed(4),
            limitPrice: limitPrice.toFixed(4),
            status: OrderStatus.QUEUED,
          },
        });

        try {
          const resp = await this.broker.placeOrder({
            exchange: position.exchange,
            tradingSymbol: position.tradingSymbol,
            quantity: slice.quantity,
            price: limitPrice.toFixed(2),
            triggerPrice: triggerPrice.toFixed(2),
            productType: 'M',
            side: 'S',
            orderType: 'SL-LMT',
            retention: 'DAY',
            remarks: slice.idempotencyKey.slice(0, 40),
          });

          if (resp.stat === 'Ok' && resp.norenordno) {
            placedSlices += 1;
            await prisma.orderSlice.update({
              where: { id: row.id },
              data: {
                brokerOrderId: resp.norenordno,
                status: OrderStatus.TRIGGER_PENDING,
              },
            });
          } else {
            await prisma.orderSlice.update({
              where: { id: row.id },
              data: {
                status: OrderStatus.REJECTED,
                rejectionReason: resp.emsg ?? 'Breakeven SL-LMT rejected',
              },
            });
          }
        } catch (err) {
          await prisma.orderSlice.update({
            where: { id: row.id },
            data: {
              status: OrderStatus.FAILED,
              rejectionReason: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }

      await executionLogger.risk(
        'EXCHANGE_SL',
        `Breakeven SL swapped for ${position.tradingSymbol}: removed ${cancelledCount} earlier SL(s) -> placed ${placedSlices} new MYNT SL-LMT slice(s) (Trigger=₹${triggerPrice.toFixed(2)}, Limit=₹${limitPrice.toFixed(2)}).`
      );
    });

    this.onOrderUpdated?.();
    this.onPositionUpdated?.();
    return placedSlices;
  }

  /**
   * Mandatory Pre-Exit MYNT SL Cleanup & Double-Sell Prevention:
   *   1. Cancel ALL pending/trigger-pending SELL/SL orders on Zebu MYNT for that contract
   *      and confirm 0 pending remain.
   *   2. Read live Zebu PositionBook `netqty`.
   *   3. If `netqty <= 0` (meaning MYNT's SL-LMT already closed the position), send ZERO
   *      duplicate SELL orders and record the verified broker close.
   *   4. Otherwise immediately sell ONLY the exact remaining `netqty` in freeze-quantity slices
   *      through the global rate limiter.
   */
  async withExitLock<T>(fn: () => Promise<T>): Promise<T> {
    this.activeExitCount += 1;
    try {
      return await fn();
    } finally {
      this.activeExitCount = Math.max(0, this.activeExitCount - 1);
    }
  }

  async exitPositionSafely(params: {
    positionId: string;
    purpose: 'MANUAL_EXIT' | 'TIME_EXIT' | 'STRATEGY_EXIT' | 'EMERGENCY_EXIT';
    reason: string;
    productType?: string;
  }): Promise<ExitExecutionResult> {
    return this.withExitLock(() => this.exitPositionSafelyInternal(params));
  }

  private async exitPositionSafelyInternal(params: {
    positionId: string;
    purpose: 'MANUAL_EXIT' | 'TIME_EXIT' | 'STRATEGY_EXIT' | 'EMERGENCY_EXIT';
    reason: string;
    productType?: string;
  }): Promise<ExitExecutionResult> {
    const position = await prisma.position.findUnique({ where: { id: params.positionId } });
    if (!position) {
      throw new Error(`Position ${params.positionId} not found.`);
    }

    await prisma.position.update({
      where: { id: position.id },
      data: { status: 'CLOSING' },
    });

    // STEP 1: Cancel ALL pending/trigger-pending orders (SELL/SL AND any leftover unfilled ENTRY BUY)
    // on Zebu MYNT for this contract so no stray BUY can fill after exit and no resting SL blocks margin.
    let cancelledSlCount = 0;
    const orderBookBefore = await this.broker.getOrderBook();
    const pendingContractOrders = orderBookBefore.filter(
      (o) =>
        o.exch === position.exchange &&
        o.tsym === position.tradingSymbol &&
        (o.trantype === 'S' || o.trantype === 'B') &&
        isBrokerOrderPending(o.status)
    );

    for (const pending of pendingContractOrders) {
      const cancelResp = await this.broker.cancelOrder(pending.norenordno);
      if (cancelResp.stat === 'Ok') {
        if (pending.trantype === 'S') cancelledSlCount += 1;
        await prisma.orderSlice.updateMany({
          where: { brokerOrderId: pending.norenordno },
          data: { status: OrderStatus.CANCELLED },
        });
      }
    }

    // Confirm 0 pending orders remain for this contract before sending any exit (up to 3 fast checks)
    if (pendingContractOrders.length > 0) {
      let remainingPending: typeof pendingContractOrders = [];
      for (let check = 0; check < 3; check++) {
        const verifyOrderBook = await this.broker.getOrderBook();
        remainingPending = verifyOrderBook.filter(
          (o) =>
            o.exch === position.exchange &&
            o.tsym === position.tradingSymbol &&
            (o.trantype === 'S' || o.trantype === 'B') &&
            isBrokerOrderPending(o.status)
        );
        if (remainingPending.length === 0) break;
        for (const p of remainingPending) {
          await this.broker.cancelOrder(p.norenordno);
        }
        if (check < 2) {
          await new Promise((r) => setTimeout(r, 150));
        }
      }

      if (remainingPending.length > 0) {
        await prisma.position.update({
          where: { id: position.id },
          data: { status: 'OPEN' },
        });
        throw new Error(
          `Aborting exit for ${position.tradingSymbol}: ${remainingPending.length} pending order(s) could not be cancelled.`
        );
      }
    }
    this.setContractPendingBuy(position.exchange, position.tradingSymbol, false);

    // STEP 2: Read live Zebu PositionBook `netqty`
    const positionBook = await this.broker.getPositionBook();
    const liveBrokerPos = positionBook.find(
      (p) => p.exch === position.exchange && p.tsym === position.tradingSymbol
    );
    const brokerNetQty = liveBrokerPos ? liveBrokerPos.netqty : 0;

    // STEP 3: If netqty <= 0, MYNT already closed the position (e.g. SL-LMT filled) -> ZERO duplicate SELLs!
    if (brokerNetQty <= 0) {
      const verifiedExitPrice =
        liveBrokerPos && liveBrokerPos.daysellavgprc.gt(0)
          ? liveBrokerPos.daysellavgprc
          : d(position.liveLtp).gt(0)
            ? d(position.liveLtp)
            : d(position.activeSlPrice);

      await this.finalizeClosedPosition({
        position,
        exitPrice: verifiedExitPrice,
        exitReason: `BROKER_SL_ALREADY_CLOSED (${params.reason})`,
      });

      await executionLogger.risk(
        'DOUBLE_SELL_GUARD',
        `Skipped duplicate SELL for ${position.tradingSymbol}: live Zebu PositionBook netqty=${brokerNetQty}. Recorded verified broker close @ ₹${verifiedExitPrice.toFixed(2)}.`
      );

      this.onOrderUpdated?.();
      this.onPositionUpdated?.();

      return {
        positionId: position.id,
        tradingSymbol: position.tradingSymbol,
        cancelledSlCount,
        brokerNetQtyBeforeExit: brokerNetQty,
        sentExitOrders: 0,
        alreadyClosedAtBroker: true,
        exitPrice: verifiedExitPrice,
      };
    }

    // STEP 4: Sell ONLY Math.min(localOpenQty, brokerNetQty) in freeze-quantity slices
    // with monotonic retry counter so partial-exit retries always get fresh idempotency keys
    const safeExitQty = Math.min(position.quantity, brokerNetQty);
    this.exitAttemptCounter += 1;
    const exitSlices = sliceQuantityByFreezeLimit({
      totalQuantity: safeExitQty,
      lotSize: position.lotSize,
      freezeQty: position.freezeQty,
      exchange: position.exchange,
      baseIdempotencyKey: `EXIT:${position.id}:${params.purpose}:a${this.exitAttemptCounter}:${Date.now()}`,
    });

    const productType = params.productType ?? 'M';
    const exitOrderIds: string[] = [];

    // BSE BFO options frequently reject pure MKT orders -> use marketable LMT SELL (LTP * 0.85, min 1 tick)
    const tickSize = d(position.tickSize, '0.05');
    let exitRefLtp = d(position.liveLtp);
    try {
      const q = await this.broker.getQuotes(position.exchange, position.token);
      if (q.ltp.gt(0)) exitRefLtp = q.ltp;
    } catch {
      // Fallback to stored liveLtp
    }
    const useMarketableLmt = exitRefLtp.gt(0);
    const marketableExitPrice = useMarketableLmt
      ? Decimal.max(tickSize, floorToTick(exitRefLtp.mul('0.85'), tickSize))
      : d(0);

    for (const slice of exitSlices) {
      const row = await prisma.orderSlice.create({
        data: {
          strategyId: position.strategyId,
          accountSlot: position.accountSlot ?? 1,
          brokerClientId: position.brokerClientId ?? this.broker.getSession?.()?.uid ?? null,
          idempotencyKey: slice.idempotencyKey,
          sessionId: position.sessionId,
          positionId: position.id,
          mode: 'LIVE',
          exchange: position.exchange,
          token: position.token,
          tradingSymbol: position.tradingSymbol,
          side: OrderSide.SELL,
          purpose: params.purpose,
          orderType: useMarketableLmt ? OrderType.LMT : OrderType.MKT,
          productType,
          requestedQty: slice.quantity,
          limitPrice: useMarketableLmt ? marketableExitPrice.toFixed(4) : '0.0000',
          status: OrderStatus.QUEUED,
        },
      });

      const resp = await this.broker.placeOrder({
        exchange: position.exchange,
        tradingSymbol: position.tradingSymbol,
        quantity: slice.quantity,
        price: useMarketableLmt ? marketableExitPrice.toFixed(2) : '0',
        productType,
        side: 'S',
        orderType: useMarketableLmt ? 'LMT' : 'MKT',
        retention: 'DAY',
        remarks: `${params.purpose}:${slice.sliceIndex}/${slice.totalSlices}`,
      });

      if (resp.stat === 'Ok' && resp.norenordno) {
        exitOrderIds.push(resp.norenordno);
        await prisma.orderSlice.update({
          where: { id: row.id },
          data: {
            brokerOrderId: resp.norenordno,
            status: OrderStatus.SUBMITTED,
          },
        });
      } else {
        await prisma.orderSlice.update({
          where: { id: row.id },
          data: {
            status: OrderStatus.REJECTED,
            rejectionReason: resp.emsg ?? 'Exit order rejected',
          },
        });
      }
    }

    // Verify actual exit fill status, fill price, and remaining broker netqty in parallel.
    // Poll up to 3 checks (250ms apart) if exit orders were accepted and PositionBook hasn't settled to 0 yet.
    let postOrderBook: Awaited<ReturnType<IBrokerClient['getOrderBook']>> = [];
    let postTradeBook: Awaited<ReturnType<IBrokerClient['getTradeBook']>> = [];
    let postPositionBook: Awaited<ReturnType<IBrokerClient['getPositionBook']>> = [];
    let postBrokerPos: Awaited<ReturnType<IBrokerClient['getPositionBook']>>[number] | undefined;
    let remainingBrokerNetQty = brokerNetQty;

    const maxVerifyAttempts = exitOrderIds.length > 0 ? 3 : 1;
    for (let verifyAttempt = 0; verifyAttempt < maxVerifyAttempts; verifyAttempt++) {
      [postOrderBook, postTradeBook, postPositionBook] = await Promise.all([
        this.broker.getOrderBook().catch(() => []),
        this.broker.getTradeBook().catch(() => []),
        this.broker.getPositionBook().catch(() => []),
      ]);
      postBrokerPos = postPositionBook.find(
        (p) => p.exch === position.exchange && p.tsym === position.tradingSymbol
      );
      remainingBrokerNetQty = postBrokerPos ? postBrokerPos.netqty : 0;
      if (remainingBrokerNetQty <= 0) break;
      if (verifyAttempt < maxVerifyAttempts - 1) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    let filledExitQty = 0;
    let exitValue = d(0);
    for (const ordId of exitOrderIds) {
      const ob = postOrderBook.find((o) => o.norenordno === ordId);
      const trades = postTradeBook.filter((t) => t.norenordno === ordId);

      let ordFilled = 0;
      let ordVal = d(0);
      if (trades.length > 0) {
        for (const tr of trades) {
          ordFilled += tr.fillshares;
          ordVal = ordVal.plus(tr.flprc.mul(tr.fillshares));
        }
      } else if (ob && ob.fillshares > 0) {
        ordFilled = ob.fillshares;
        ordVal = ob.avgprc.mul(ob.fillshares);
      }

      filledExitQty += ordFilled;
      exitValue = exitValue.plus(ordVal);

      if (ob) {
        await prisma.orderSlice.updateMany({
          where: { brokerOrderId: ordId },
          data: {
            status: mapBrokerStatusToOrderStatus(ob.status),
            filledQty: ob.fillshares,
            avgFillPrice: ob.avgprc.gt(0) ? ob.avgprc.toFixed(4) : undefined,
            rejectionReason: ob.rejreason,
          },
        });
      }
    }

    // Never falsely close a position in PostgreSQL if exit was rejected or only partially filled
    if (exitOrderIds.length === 0 || remainingBrokerNetQty > 0) {
      const nextQty = remainingBrokerNetQty > 0 ? remainingBrokerNetQty : brokerNetQty;
      await prisma.position.update({
        where: { id: position.id },
        data: {
          status: 'OPEN',
          quantity: nextQty,
          filledLots: Math.floor(nextQty / Math.max(1, position.lotSize)),
        },
      });
      await executionLogger.error(
        params.purpose,
        `Exit incomplete/rejected for ${position.tradingSymbol}: sent=${exitOrderIds.length}, remainingBrokerNetQty=${nextQty}. Position kept OPEN for continued risk management.`
      );
      this.onOrderUpdated?.();
      this.onPositionUpdated?.();
      throw new Error(
        `Exit incomplete for ${position.tradingSymbol}: broker still holds netqty=${nextQty}.`
      );
    }

    // Prefer Zebu MYNT's settled PositionBook daysellavgprc & rpnl (exact real broker P&L across all slices)
    const avgExitPrice =
      postBrokerPos && postBrokerPos.daysellavgprc.gt(0)
        ? postBrokerPos.daysellavgprc
        : filledExitQty > 0
          ? exitValue.div(filledExitQty).toDecimalPlaces(4)
          : d(position.liveLtp).gt(0)
            ? d(position.liveLtp)
            : d(position.avgEntryPrice);

    const brokerGrossPnl =
      postBrokerPos && postBrokerPos.daysellqty === position.quantity
        ? postBrokerPos.rpnl
        : undefined;

    await this.finalizeClosedPosition({
      position,
      exitPrice: avgExitPrice,
      exitReason: params.reason,
      exitOrderIds,
      brokerGrossPnl,
    });

    await executionLogger.order(
      params.purpose,
      `Closed ${position.tradingSymbol} qty=${brokerNetQty} in ${exitOrderIds.length} slice(s) @ ₹${avgExitPrice.toFixed(2)} (${params.reason})`
    );

    this.onOrderUpdated?.();
    this.onPositionUpdated?.();

    return {
      positionId: position.id,
      tradingSymbol: position.tradingSymbol,
      cancelledSlCount,
      brokerNetQtyBeforeExit: brokerNetQty,
      sentExitOrders: exitOrderIds.length,
      alreadyClosedAtBroker: false,
      exitPrice: avgExitPrice,
    };
  }

  /**
   * Records closed Position, creates permanent TradeRecord, and recalculates
   * TradingSession daily financial results in a PostgreSQL transaction.
   */
  async finalizeClosedPosition(params: {
    position: Position;
    exitPrice: Decimal;
    exitReason: string;
    exitOrderIds?: string[];
    brokerGrossPnl?: Decimal;
  }): Promise<void> {
    const { position, exitPrice, exitReason } = params;
    const avgEntry = d(position.avgEntryPrice);
    const qty = position.quantity;

    const buyTurnover = avgEntry.mul(qty);
    const sellTurnover = exitPrice.mul(qty);
    const grossPnl = params.brokerGrossPnl
      ? params.brokerGrossPnl.toDecimalPlaces(4)
      : sellTurnover.minus(buyTurnover).toDecimalPlaces(4);

    const existingOrders = await prisma.orderSlice.findMany({
      where: { positionId: position.id },
    });
    const entryOrderIds = existingOrders
      .filter((o) => o.side === OrderSide.BUY && o.brokerOrderId)
      .map((o) => o.brokerOrderId as string);
    const allExitOrderIds =
      params.exitOrderIds && params.exitOrderIds.length > 0
        ? params.exitOrderIds
        : existingOrders
            .filter((o) => o.side === OrderSide.SELL && o.status === OrderStatus.COMPLETE && o.brokerOrderId)
            .map((o) => o.brokerOrderId as string);

    // Charges calculation disabled: record pure gross P&L with zero charges deducted.
    const charges = {
      brokerage: d(0),
      exchangeCharges: d(0),
      taxes: d(0),
      totalCharges: d(0),
    };

    const netPnl = grossPnl.toDecimalPlaces(4);
    const exitTime = new Date();

    await prisma.$transaction(async (tx) => {
      await tx.position.update({
        where: { id: position.id },
        data: {
          status: 'CLOSED',
          exitPrice: exitPrice.toFixed(4),
          exitTime,
          exitReason,
          liveLtp: exitPrice.toFixed(4),
          unrealizedPnl: '0.0000',
          grossPnl: grossPnl.toFixed(4),
          brokerage: charges.brokerage.toFixed(4),
          exchangeCharges: charges.exchangeCharges.toFixed(4),
          taxes: charges.taxes.toFixed(4),
          netPnl: netPnl.toFixed(4),
        },
      });

      await tx.tradeRecord.create({
        data: {
          strategyId: position.strategyId,
          accountSlot: position.accountSlot ?? 1,
          brokerClientId: position.brokerClientId ?? this.broker.getSession?.()?.uid ?? null,
          sessionId: position.sessionId,
          positionId: position.id,
          tradingDate: position.tradingDate,
          exchange: position.exchange,
          tradingSymbol: position.tradingSymbol,
          direction: position.optionType === 'CE' ? 'LONG_CE' : 'LONG_PE',
          strikeRole: position.strikeRole,
          lotSize: position.lotSize,
          requestedLots: position.requestedLots,
          filledLots: position.filledLots || Math.floor(qty / position.lotSize),
          quantity: qty,
          entryOrderIds,
          exitOrderIds: allExitOrderIds,
          avgEntryPrice: avgEntry.toFixed(4),
          avgExitPrice: exitPrice.toFixed(4),
          initialSl: d(position.initialSlPrice).toFixed(4),
          breakevenPrice: position.breakevenTriggerPrice
            ? d(position.breakevenTriggerPrice).toFixed(4)
            : null,
          finalSl: d(position.activeSlPrice).toFixed(4),
          entryTime: position.entryTime,
          exitTime,
          exitReason,
          grossPnl: grossPnl.toFixed(4),
          brokerage: charges.brokerage.toFixed(4),
          exchangeCharges: charges.exchangeCharges.toFixed(4),
          taxes: charges.taxes.toFixed(4),
          totalCharges: charges.totalCharges.toFixed(4),
          netPnl: netPnl.toFixed(4),
        },
      });

      // Recalculate TradingSession daily aggregates from all trades in that session
      const sessionTrades = await tx.tradeRecord.findMany({
        where: { sessionId: position.sessionId },
      });
      const session = await tx.tradingSession.findUnique({
        where: { id: position.sessionId },
      });

      const sumGross = sessionTrades.reduce((a, t) => a.plus(d(t.grossPnl)), d(0));
      const sumBrok = sessionTrades.reduce((a, t) => a.plus(d(t.brokerage)), d(0));
      const sumExch = sessionTrades.reduce((a, t) => a.plus(d(t.exchangeCharges)), d(0));
      const sumTax = sessionTrades.reduce((a, t) => a.plus(d(t.taxes)), d(0));
      const sumTotalCharges = sessionTrades.reduce((a, t) => a.plus(d(t.totalCharges)), d(0));
      const sumNet = sessionTrades.reduce((a, t) => a.plus(d(t.netPnl)), d(0));

      const baseCap = session && d(session.startingCapital).gt(0)
        ? d(session.startingCapital)
        : session && d(session.usedCapital).gt(0)
          ? d(session.usedCapital)
          : d(0);
      const roi = baseCap.gt(0) ? sumNet.div(baseCap).mul(100).toDecimalPlaces(4) : d(0);

      await tx.tradingSession.update({
        where: { id: position.sessionId },
        data: {
          grossPnl: sumGross.toFixed(4),
          brokerage: sumBrok.toFixed(4),
          exchangeCharges: sumExch.toFixed(4),
          taxes: sumTax.toFixed(4),
          totalCharges: sumTotalCharges.toFixed(4),
          netPnl: sumNet.toFixed(4),
          roiPercent: roi.toFixed(4),
          dayStatus: sumNet.gte(0) ? 'PROFIT' : 'LOSS',
        },
      });
    });
  }
}
