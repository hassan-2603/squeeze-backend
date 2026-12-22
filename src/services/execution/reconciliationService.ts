import { OrderPurpose, OrderSide, OrderStatus, OrderType } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { d } from '../../utils/decimal.js';
import { getIstDateString } from '../../utils/clock.js';
import { IBrokerClient } from '../broker/types.js';
import { ZebuMarketWsClient } from '../broker/zebuWsClient.js';
import {
  ExecutionEngine,
  hasPendingBuyOrdersForContract,
  mapBrokerStatusToOrderStatus,
} from './executionEngine.js';
import { executionLogger } from '../logging/executionLogger.js';
import { IStrategy } from '../strategy/strategyInterface.js';

export interface ReconciliationSummary {
  ordersSynced: number;
  positionsPromoted: number;
  positionsClosedByBrokerSl: number;
  slDeltaQtyCovered: number;
  externalUnmatchedPositions: number;
}

/**
 * Automatic Delayed-Fill Promotion & Zero Reconciliation Mismatch Engine.
 *
 * - Runs on a fast 5-second interval whenever any ENTRY BUY slice is OPEN/PENDING
 *   (and every 30s in steady state when positions are open).
 * - Fetches Zebu OrderBook + TradeBook + PositionBook in parallel.
 * - Promotes delayed limit fills into Positions with exact broker `netqty` and `daybuyavgprc`,
 *   recalculates SL/Breakeven, subscribes live ticks, and idempotently places ONLY the
 *   uncovered delta of exchange-side `SL-LMT` orders.
 * - Detects broker-side SL-LMT fills and records verified closes cleanly.
 */
export class ReconciliationService {
  private fastTimer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private onReconciled?: () => void;
  private onAtmBrokerSlTriggered?: (
    strategyId: string,
    accountSlot: number,
    exitKind: 'SL_HIT' | 'BREAKEVEN_EXIT',
    atmSymbol: string
  ) => void | Promise<void>;

  private readonly scopedStrategyId?: string;
  private readonly scopedAccountSlot: number;
  private readonly ensureActiveSession?: () => Promise<boolean>;

  constructor(
    private readonly broker: IBrokerClient,
    private readonly wsClient: ZebuMarketWsClient,
    private readonly executionEngine: ExecutionEngine,
    private readonly getStrategy: (strategyId?: string) => IStrategy,
    options?: {
      strategyId?: string;
      accountSlot?: number;
      ensureActiveSession?: () => Promise<boolean>;
      onAtmBrokerSlTriggered?: (
        strategyId: string,
        accountSlot: number,
        exitKind: 'SL_HIT' | 'BREAKEVEN_EXIT',
        atmSymbol: string
      ) => void | Promise<void>;
    }
  ) {
    this.scopedStrategyId = options?.strategyId;
    this.scopedAccountSlot = options?.accountSlot ?? 1;
    this.ensureActiveSession = options?.ensureActiveSession;
    this.onAtmBrokerSlTriggered = options?.onAtmBrokerSlTriggered;
  }

  setOnReconciled(cb: () => void): void {
    this.onReconciled = cb;
  }

  setOnAtmBrokerSlTriggered(
    cb: (
      strategyId: string,
      accountSlot: number,
      exitKind: 'SL_HIT' | 'BREAKEVEN_EXIT',
      atmSymbol: string
    ) => void | Promise<void>
  ): void {
    this.onAtmBrokerSlTriggered = cb;
  }

  startLoop(): void {
    if (this.fastTimer) return;
    // Check every 5 seconds; only hits broker when pending ENTRY slices or OPEN positions exist
    this.fastTimer = setInterval(() => {
      void this.tickLoop();
    }, 5_000);
  }

  stopLoop(): void {
    if (this.fastTimer) {
      clearInterval(this.fastTimer);
      this.fastTimer = null;
    }
  }

  private async tickLoop(): Promise<void> {
    const strategyWhere = this.scopedStrategyId
        ? { strategyId: this.scopedStrategyId, accountSlot: this.scopedAccountSlot }
        : {};
    const [pendingEntryCount, openPositionCount] = await Promise.all([
      prisma.orderSlice.count({
        where: {
          ...strategyWhere,
          purpose: OrderPurpose.ENTRY,
          side: OrderSide.BUY,
          status: { in: [OrderStatus.SUBMITTED, OrderStatus.OPEN, OrderStatus.PARTIAL] },
        },
      }),
      prisma.position.count({
        where: { ...strategyWhere, status: 'OPEN' },
      }),
    ]);

    if (pendingEntryCount > 0 || openPositionCount > 0) {
      await this.reconcileNow();
    }
  }

  async reconcileNow(): Promise<ReconciliationSummary> {
    const emptySummary: ReconciliationSummary = {
      ordersSynced: 0,
      positionsPromoted: 0,
      positionsClosedByBrokerSl: 0,
      slDeltaQtyCovered: 0,
      externalUnmatchedPositions: 0,
    };

    // CRITICAL: Acquire synchronous re-entrancy lock BEFORE any `await` so concurrent
    // NorenWSTP order-update bursts can NEVER run two reconciliations at the same time!
    if (
      this.isRunning ||
      this.executionEngine.isEntryInProgress() ||
      this.executionEngine.isExitInProgress()
    ) {
      return emptySummary;
    }

    this.isRunning = true;
    const summary: ReconciliationSummary = {
      ordersSynced: 0,
      positionsPromoted: 0,
      positionsClosedByBrokerSl: 0,
      slDeltaQtyCovered: 0,
      externalUnmatchedPositions: 0,
    };

    try {
      // Dedicated strategy reconcilers MUST verify their own active session (never fall back to main)
      if (this.ensureActiveSession) {
        const ok = await this.ensureActiveSession();
        if (!ok) return emptySummary;
      }

      const strategyWhere = this.scopedStrategyId
        ? { strategyId: this.scopedStrategyId, accountSlot: this.scopedAccountSlot }
        : {};
      const closingCount = await prisma.position.count({ where: { ...strategyWhere, status: 'CLOSING' } });
      if (closingCount > 0) {
        return emptySummary;
      }
      const [orderBook, tradeBook, positionBook] = await Promise.all([
        this.broker.getOrderBook(),
        this.broker.getTradeBook(),
        this.broker.getPositionBook(),
      ]);

      const obById = new Map(orderBook.map((o) => [o.norenordno, o]));
      const posByKey = new Map(positionBook.map((p) => [`${p.exch}|${p.tsym}`, p]));

      // 1. Sync tracked OrderSlices against live Zebu OrderBook
      const trackedOrders = await prisma.orderSlice.findMany({
        where: {
          ...strategyWhere,
          brokerOrderId: { not: null },
          status: {
            in: [
              OrderStatus.QUEUED,
              OrderStatus.SUBMITTED,
              OrderStatus.OPEN,
              OrderStatus.TRIGGER_PENDING,
              OrderStatus.PARTIAL,
            ],
          },
        },
      });

      for (const slice of trackedOrders) {
        if (!slice.brokerOrderId) continue;
        const ob = obById.get(slice.brokerOrderId);
        if (!ob) continue;

        const mappedStatus = mapBrokerStatusToOrderStatus(ob.status);
        if (
          mappedStatus !== slice.status ||
          ob.fillshares !== slice.filledQty ||
          (ob.avgprc.gt(0) && !ob.avgprc.eq(d(slice.avgFillPrice)))
        ) {
          await prisma.orderSlice.update({
            where: { id: slice.id },
            data: {
              status: mappedStatus,
              filledQty: ob.fillshares,
              avgFillPrice: ob.avgprc.gt(0) ? ob.avgprc.toFixed(4) : undefined,
              rejectionReason: ob.rejreason,
            },
          });
          summary.ordersSynced += 1;
        }
      }

      // 2. Promote delayed ENTRY BUY fills (today's IST session only) into Positions & cover uncovered SL delta
      const tradingDate = getIstDateString();
      const todayIstStartUtc = new Date(`${tradingDate}T00:00:00+05:30`);
      const entrySlicesToday = await prisma.orderSlice.findMany({
        where: {
          ...strategyWhere,
          purpose: OrderPurpose.ENTRY,
          side: OrderSide.BUY,
          filledQty: { gt: 0 },
          createdAt: { gte: todayIstStartUtc },
        },
      });

      const groupedByContract = new Map<string, typeof entrySlicesToday>();
      for (const slice of entrySlicesToday) {
        const key = `${slice.exchange}|${slice.tradingSymbol}`;
        const list = groupedByContract.get(key) ?? [];
        list.push(slice);
        groupedByContract.set(key, list);
      }

      const strategy = this.getStrategy();

      for (const [contractKey, slices] of groupedByContract.entries()) {
        const brokerPos = posByKey.get(contractKey);
        if (!brokerPos || brokerPos.netqty <= 0) continue;

        const firstSlice = slices[0];
        const sliceStrategyId = firstSlice.strategyId || 'SENSEX_SQUEEZE';
        const contractStrategy = this.getStrategy(sliceStrategyId);
        let position = await prisma.position.findFirst({
          where: {
            ...strategyWhere,
            exchange: firstSlice.exchange,
            tradingSymbol: firstSlice.tradingSymbol,
            status: { in: ['OPEN', 'CLOSING'] },
          },
        });
        if (position?.status === 'CLOSING') {
          // Position is actively being exited — never promote or place new SL-LMT orders!
          continue;
        }

        const avgEntry = brokerPos.daybuyavgprc.gt(0)
          ? brokerPos.daybuyavgprc
          : d(firstSlice.avgFillPrice ?? firstSlice.limitPrice ?? 0);

        const { initialSl, targetPrice, breakevenTrigger } = contractStrategy.computeInitialSl(avgEntry);
        const liveLtp = brokerPos.lp.gt(0) ? brokerPos.lp : avgEntry;
        const previousQty = position ? position.quantity : 0;
        const wasJustPromoted = !position;
        const quantityIncreased = brokerPos.netqty > previousQty;

        if (!position) {
          const sessionId =
            firstSlice.sessionId ??
            (
              await prisma.tradingSession.upsert({
                where: { tradingDate },
                update: {},
                create: { tradingDate },
              })
            ).id;

          const secInfo = await this.broker
            .getSecurityInfo(firstSlice.exchange, firstSlice.token)
            .catch(() => null);

          const lotSize = secInfo?.lotSize ?? brokerPos.ls ?? 20;
          const totalReqQty = slices.reduce((s, o) => s + o.requestedQty, 0);

          position = await prisma.position.create({
            data: {
              strategyId: sliceStrategyId,
              accountSlot: this.scopedAccountSlot,
              brokerClientId: firstSlice.brokerClientId ?? this.broker.getSession?.()?.uid ?? null,
              sessionId,
              tradingDate,
              exchange: firstSlice.exchange,
              token: firstSlice.token || brokerPos.token,
              tradingSymbol: firstSlice.tradingSymbol,
              strikePrice: secInfo?.strikePrice?.toFixed(2) ?? '0.00',
              optionType: secInfo?.optionType ?? (firstSlice.tradingSymbol.endsWith('PE') ? 'PE' : 'CE'),
              expiryDate: secInfo?.expiryDate ?? '',
              strikeRole: 'PROMOTED',
              lotSize,
              tickSize: secInfo?.tickSize.toFixed(4) ?? '0.0500',
              freezeQty: secInfo?.freezeQty ?? 1000,
              requestedLots: Math.max(1, Math.floor(totalReqQty / lotSize)),
              filledLots: Math.floor(brokerPos.netqty / lotSize),
              quantity: brokerPos.netqty,
              avgEntryPrice: avgEntry.toFixed(4),
              liveLtp: liveLtp.toFixed(4),
              initialSlPrice: initialSl.toFixed(4),
              activeSlPrice: initialSl.toFixed(4),
              targetPrice: targetPrice ? targetPrice.toFixed(4) : null,
              breakevenTriggerPrice: breakevenTrigger ? breakevenTrigger.toFixed(4) : null,
              unrealizedPnl: liveLtp.minus(avgEntry).mul(brokerPos.netqty).toFixed(4),
              status: 'OPEN',
            },
          });

          await prisma.orderSlice.updateMany({
            where: { id: { in: slices.map((s) => s.id) } },
            data: { positionId: position.id },
          });

          this.wsClient.subscribe([{ exchange: position.exchange, token: position.token }]);
          contractStrategy.setLifecycleState?.('POSITION_OPEN');
          summary.positionsPromoted += 1;

          await executionLogger.risk(
            'RECONCILE_PROMOTE',
            `Delayed fill promoted for ${position.tradingSymbol}: netqty=${brokerPos.netqty} @ ₹${avgEntry.toFixed(2)}.`
          );
        } else if (
          position.quantity !== brokerPos.netqty ||
          !d(position.avgEntryPrice).eq(avgEntry)
        ) {
          position = await prisma.position.update({
            where: { id: position.id },
            data: {
              quantity: brokerPos.netqty,
              filledLots: Math.floor(brokerPos.netqty / Math.max(1, position.lotSize)),
              avgEntryPrice: avgEntry.toFixed(4),
              initialSlPrice: initialSl.toFixed(4),
              activeSlPrice: position.breakevenActivated
                ? position.activeSlPrice
                : initialSl.toFixed(4),
              targetPrice: targetPrice ? targetPrice.toFixed(4) : null,
              breakevenTriggerPrice: breakevenTrigger ? breakevenTrigger.toFixed(4) : null,
              liveLtp: liveLtp.toFixed(4),
              unrealizedPnl: liveLtp.minus(avgEntry).mul(brokerPos.netqty).toFixed(4),
            },
          });
          summary.positionsPromoted += 1;

          await executionLogger.risk(
            'RECONCILE_SYNC',
            `Updated ${position.tradingSymbol}: totalQty=${brokerPos.netqty} (${Math.floor(brokerPos.netqty / Math.max(1, position.lotSize))} lots), newAvg=₹${avgEntry.toFixed(2)}, newSL=₹${initialSl.toFixed(2)}, newTarget=${targetPrice ? `₹${targetPrice.toFixed(2)}` : '—'}.`
          );
        }

        // Strict rule: wait until ALL pending/open/partial BUY orders for this contract are completed
        // before activating SL (both exchange SL-LMT and software backup SL)
        const hasPendingBuy = hasPendingBuyOrdersForContract(
          orderBook,
          position.exchange,
          position.tradingSymbol
        );
        this.executionEngine.setContractPendingBuy(
          position.exchange,
          position.tradingSymbol,
          hasPendingBuy
        );
        if (hasPendingBuy) {
          continue;
        }

        // Sync existing resting SL-LMT prices ONLY when a new BUY changed avgEntryPrice (never after breakeven)
        if (quantityIncreased && !position.breakevenActivated && !this.executionEngine.isExitInProgress()) {
          await this.executionEngine.syncExistingSlPrices(position, initialSl, orderBook);
        }

        // Strict one-time SL placement & manual-cancel non-interference rule:
        // Place MYNT SL-LMT ONCE when all BUYs complete, or top up ONLY if a new BUY increased netqty.
        // If the user manually cancels SL orders on MYNT (or after breakeven), NEVER re-place them!
        if (this.executionEngine.isExitInProgress()) continue;
        const priorSlCount = await prisma.orderSlice.count({
          where: {
            positionId: position.id,
            side: OrderSide.SELL,
            orderType: OrderType.SL_LMT,
            status: { notIn: [OrderStatus.REJECTED, OrderStatus.FAILED] },
          },
        });
        const shouldPlaceSl = priorSlCount === 0 || wasJustPromoted || quantityIncreased;
        if (shouldPlaceSl) {
          const deltaCovered = await this.executionEngine.ensureExchangeSlCoverage(
            position,
            'M',
            orderBook
          );
          summary.slDeltaQtyCovered += deltaCovered;
        }
      }

      // 3. Detect open DB positions that were already closed on Zebu MYNT (e.g. SL-LMT triggered)
      const openDbPositions = await prisma.position.findMany({
        where: { ...strategyWhere, status: 'OPEN' },
      });
      for (const pos of openDbPositions) {
        const brokerPos = posByKey.get(`${pos.exchange}|${pos.tradingSymbol}`);
        const netQty = brokerPos ? brokerPos.netqty : 0;
        if (netQty <= 0) {
          // Determine verified exit price from TradeBook or PositionBook
          const sellTrades = tradeBook.filter(
            (t) => t.exch === pos.exchange && t.tsym === pos.tradingSymbol && t.trantype === 'S'
          );
          let exitPrice = d(pos.activeSlPrice);
          if (sellTrades.length > 0) {
            const totalQty = sellTrades.reduce((s, t) => s + t.fillshares, 0);
            const totalVal = sellTrades.reduce((s, t) => s.plus(t.flprc.mul(t.fillshares)), d(0));
            if (totalQty > 0) exitPrice = totalVal.div(totalQty).toDecimalPlaces(4);
          } else if (brokerPos && brokerPos.daysellavgprc.gt(0)) {
            exitPrice = brokerPos.daysellavgprc;
          }

          // Distinguish genuine exchange SL-LMT fill vs manual exit from Zebu MYNT / external website
          const filledSlOrderExists = orderBook.some(
            (o) =>
              o.exch === pos.exchange &&
              o.tsym === pos.tradingSymbol &&
              o.trantype === 'S' &&
              o.prctyp.toUpperCase().startsWith('SL') &&
              o.fillshares > 0
          );

          const exitReason = !filledSlOrderExists
            ? 'MANUAL_BROKER_EXIT'
            : pos.breakevenActivated
              ? 'EXCHANGE_BREAKEVEN_SL_TRIGGERED'
              : 'EXCHANGE_SL_LMT_TRIGGERED';

          await this.executionEngine.finalizeClosedPosition({
            position: pos,
            exitPrice,
            exitReason,
          });
          summary.positionsClosedByBrokerSl += 1;

          await executionLogger.risk(
            'RECONCILE_CLOSE',
            `Verified broker-side close for ${pos.tradingSymbol} @ ₹${exitPrice.toFixed(2)} (${exitReason}, PositionBook netqty=0).`
          );

          const remainingForAccount = await prisma.position.count({
            where: {
              status: 'OPEN',
              strategyId: pos.strategyId,
              accountSlot: pos.accountSlot ?? 1,
            },
          });
          const remainingForStrategy = await prisma.position.count({
            where: { status: 'OPEN', strategyId: pos.strategyId },
          });
          if (remainingForStrategy === 0) {
            this.getStrategy(pos.strategyId).markDayCompleted?.(
              `Day completed via ${exitReason}`
            );
          }
          if (remainingForAccount > 0 && pos.strikeRole === 'ATM' && filledSlOrderExists) {
            // ATM rule: cascade ONLY within THIS (strategyId, accountSlot) when ATM closed via an actual exchange SL / Breakeven SL fill.
            // Other accounts (1..4) and manual exits on MYNT remain completely unaffected!
            const exitKind = pos.breakevenActivated ? 'BREAKEVEN_EXIT' : 'SL_HIT';
            void this.onAtmBrokerSlTriggered?.(
              pos.strategyId,
              pos.accountSlot ?? 1,
              exitKind,
              pos.tradingSymbol
            );
          }
        }
      }

      // 4. Flag unrelated external broker positions ONLY for this strategy's exchange & underlying (e.g. BFO:SENSEX)
      //    Unrelated NFO/NSE/MCX holdings (like NIFTY options or stocks) in the same account are safely ignored.
      const cfg = await prisma.tradingConfig.findUnique({ where: { id: 1 } });
      const targetExch =
        this.scopedStrategyId === 'NIFTY_INTRADAY'
          ? 'NFO'
          : (cfg?.exchange ?? 'BFO').toUpperCase();
      const targetSym =
        this.scopedStrategyId === 'NIFTY_INTRADAY'
          ? 'NIFTY'
          : (cfg?.underlyingSymbol ?? 'SENSEX').toUpperCase();
      const trackedOpenKeys = new Set(
        (await prisma.position.findMany({ where: { ...strategyWhere, status: 'OPEN' } })).map(
          (p) => `${p.exchange}|${p.tradingSymbol}`
        )
      );
      for (const bp of positionBook) {
        if (bp.netqty === 0) continue;
        const isSameStrategyInstrument =
          bp.exch.toUpperCase() === targetExch &&
          bp.tsym.toUpperCase().startsWith(targetSym) &&
          !/^SENSEX50/i.test(bp.tsym);
        if (!isSameStrategyInstrument) continue;

        const key = `${bp.exch}|${bp.tsym}`;
        if (!trackedOpenKeys.has(key) && !groupedByContract.has(key)) {
          summary.externalUnmatchedPositions += 1;
          strategy.setLifecycleState?.('RECONCILIATION_REQUIRED');
          await executionLogger.warn(
            'RECONCILIATION_REQUIRED',
            `Unmatched external ${targetExch}:${targetSym} broker position detected: ${bp.exch}:${bp.tsym} netqty=${bp.netqty} (not opened by strategy).`
          );
        }
      }

      this.onReconciled?.();
    } catch (err) {
      await executionLogger.warn(
        'RECONCILE',
        `Broker reconciliation skipped/failed: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      this.isRunning = false;
    }

    return summary;
  }
}
