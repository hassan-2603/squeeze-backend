import { describe, it, expect, vi, beforeEach } from 'vitest';
import { d } from '../src/utils/decimal.js';
import { getIstClock } from '../src/utils/clock.js';
import { prisma } from '../src/db/prisma.js';
import { IBrokerClient } from '../src/services/broker/types.js';
import { ZebuMarketWsClient } from '../src/services/broker/zebuWsClient.js';
import { ExecutionEngine } from '../src/services/execution/executionEngine.js';
import { ReconciliationService } from '../src/services/execution/reconciliationService.js';
import { SensexSqueezeEverydayStrategy } from '../src/services/strategy/sensexSqueezeEverydayStrategy.js';

describe('Production Real-Money Checklist (Checks 3, 5, 8)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('Check 3: flags RECONCILIATION_REQUIRED for unrelated external broker positions', async () => {
    const mockBroker: Partial<IBrokerClient> = {
      getOrderBook: vi.fn().mockResolvedValue([]),
      getTradeBook: vi.fn().mockResolvedValue([]),
      getPositionBook: vi.fn().mockResolvedValue([
        {
          exch: 'BFO',
          tsym: 'SENSEX26D1785000CE',
          token: '829999',
          prd: 'M',
          netqty: 60, // External manual position our strategy never opened!
          daybuyqty: 60,
          daysellqty: 0,
          daybuyavgprc: d('150'),
          daysellavgprc: d('0'),
          lp: d('155'),
          rpnl: d('0'),
          urmtom: d('300'),
        },
      ]),
    };

    vi.spyOn(prisma.position, 'count').mockResolvedValue(0);
    vi.spyOn(prisma.tradingConfig, 'findUnique').mockResolvedValue({
      id: 1,
      exchange: 'BFO',
      underlyingSymbol: 'SENSEX',
    } as never);
    vi.spyOn(prisma.orderSlice, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.position, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.executionLog, 'create').mockResolvedValue({
      id: 'log-ext',
      level: 'WARN',
      category: 'RECONCILIATION_REQUIRED',
      message: '',
      metadata: null,
      createdAt: new Date(),
    } as never);

    const strategy = new SensexSqueezeEverydayStrategy();
    strategy.resetForNewSession('2026-12-16');
    const ws = new ZebuMarketWsClient();
    const exec = new ExecutionEngine(mockBroker as IBrokerClient);
    const recon = new ReconciliationService(mockBroker as IBrokerClient, ws, exec, () => strategy);

    const summary = await recon.reconcileNow();
    expect(summary.externalUnmatchedPositions).toBe(1);
    expect(strategy.getState().status).toBe('RECONCILIATION_REQUIRED');
  });

  it('Check 5: exitPositionSafely sells ONLY Math.min(localOpenQty, brokerNetQty) to protect external holdings', async () => {
    const placeOrder = vi.fn().mockResolvedValue({ stat: 'Ok', norenordno: 'EXIT-1', raw: {} });
    const mockBroker: Partial<IBrokerClient> = {
      getOrderBook: vi.fn().mockResolvedValue([]),
      getTradeBook: vi.fn().mockResolvedValue([
        {
          norenordno: 'EXIT-1',
          exch: 'BFO',
          tsym: 'SENSEX26D1784500CE',
          trantype: 'S',
          fillshares: 100,
          flprc: d('250'),
        },
      ]),
      getPositionBook: vi
        .fn()
        .mockResolvedValueOnce([
          {
            exch: 'BFO',
            tsym: 'SENSEX26D1784500CE',
            token: '824485',
            prd: 'M',
            netqty: 300, // Broker holds 300 (100 strategy + 200 external)
            daybuyqty: 300,
            daysellqty: 0,
            daybuyavgprc: d('200'),
            daysellavgprc: d('0'),
            lp: d('250'),
            rpnl: d('0'),
            urmtom: d('15000'),
          },
        ])
        .mockResolvedValueOnce([
          {
            exch: 'BFO',
            tsym: 'SENSEX26D1784500CE',
            token: '824485',
            prd: 'M',
            netqty: 0,
            daybuyqty: 100,
            daysellqty: 100,
            daybuyavgprc: d('200'),
            daysellavgprc: d('250'),
            lp: d('250'),
            rpnl: d('5000'),
            urmtom: d('0'),
          },
        ]),
      getQuotes: vi.fn().mockResolvedValue({ exchange: 'BFO', token: '824485', ltp: d('250') }),
      placeOrder,
      cancelOrder: vi.fn().mockResolvedValue({ stat: 'Ok', raw: {} }),
    };

    const mockPos = {
      id: 'pos-cap',
      sessionId: 'sess-1',
      tradingDate: '2026-12-16',
      exchange: 'BFO',
      token: '824485',
      tradingSymbol: 'SENSEX26D1784500CE',
      lotSize: 20,
      tickSize: d('0.05'),
      freezeQty: 1000,
      quantity: 100, // Local strategy open qty = 100
      avgEntryPrice: d('200'),
      liveLtp: d('250'),
      activeSlPrice: d('100'),
      status: 'OPEN',
    };

    vi.spyOn(prisma.position, 'findUnique').mockResolvedValue(mockPos as never);
    vi.spyOn(prisma.position, 'update').mockResolvedValue(mockPos as never);
    vi.spyOn(prisma.orderSlice, 'create').mockResolvedValue({ id: 'slice-1' } as never);
    vi.spyOn(prisma.orderSlice, 'update').mockResolvedValue({} as never);
    vi.spyOn(prisma.orderSlice, 'updateMany').mockResolvedValue({ count: 1 } as never);
    vi.spyOn(prisma.executionLog, 'create').mockResolvedValue({
      id: 'log-exit',
      level: 'ORDER',
      category: 'MANUAL_EXIT',
      message: '',
      metadata: null,
      createdAt: new Date(),
    } as never);

    const engine = new ExecutionEngine(mockBroker as IBrokerClient);
    vi.spyOn(engine, 'finalizeClosedPosition').mockResolvedValue();

    await engine.exitPositionSafely({
      positionId: 'pos-cap',
      purpose: 'MANUAL_EXIT',
      reason: 'TEST_MIN_QTY',
    });

    // Must sell ONLY Math.min(100, 300) = 100, NEVER 300!
    expect(placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        side: 'S',
        quantity: 100,
      })
    );
  });

  it('Check 8: late login at 09:35 IST NEVER uses 09:35 candle as openingReference; only official 09:15 candle qualifies', () => {
    const strategy = new SensexSqueezeEverydayStrategy();
    strategy.resetForNewSession('2026-12-16');

    // 09:35 IST = 04:05 UTC
    const lateBucket = Math.floor(Date.UTC(2026, 11, 16, 4, 5, 0) / 1000);
    strategy.onCandleClose(
      {
        exchange: 'BSE',
        token: '1',
        symbol: 'SENSEX',
        tradingDate: '2026-12-16',
        bucketTime: lateBucket,
        open: d('84900'),
        high: d('84920'),
        low: d('84880'),
        close: d('84910'),
        volume: 100,
      },
      getIstClock(new Date(lateBucket * 1000))
    );
    expect(strategy.getState().openingReference).toBeNull();

    // Official 09:15 IST = 03:45 UTC (e.g. from TPSeries backfill)
    const openBucket = Math.floor(Date.UTC(2026, 11, 16, 3, 45, 0) / 1000);
    strategy.hydrateHistoricalCandles('2026-12-16', [
      {
        exchange: 'BSE',
        token: '1',
        symbol: 'SENSEX',
        tradingDate: '2026-12-16',
        bucketTime: openBucket,
        open: d('84500'),
        high: d('84540'),
        low: d('84480'),
        close: d('84520'),
        volume: 500,
      },
    ]);
    expect(strategy.getState().openingReference?.toFixed(2)).toBe('84500.00');
  });

  it('Exit lock hardening: ensureExchangeSlCoverage places ZERO SL-LMT orders while exit lock is active and releases cleanly in finally', async () => {
    const placeOrder = vi.fn().mockResolvedValue({ stat: 'Ok', norenordno: 'SL_SHOULD_NOT_SEND' });
    const mockBroker: Partial<IBrokerClient> = { placeOrder };
    const engine = new ExecutionEngine(mockBroker as IBrokerClient);

    const fakeOpenPos = {
      id: 'pos-lock',
      sessionId: 'sess-lock',
      tradingDate: '2026-12-17',
      exchange: 'BFO',
      token: '858017',
      tradingSymbol: 'SENSEX26D1784000CE',
      strikePrice: '84000.00',
      optionType: 'CE',
      expiryDate: '17-DEC-2026',
      strikeRole: 'ATM',
      lotSize: 20,
      tickSize: '0.0500',
      freezeQty: 1000,
      requestedLots: 50,
      filledLots: 50,
      quantity: 1000,
      avgEntryPrice: '300.0000',
      liveLtp: '260.0000',
      initialSlPrice: '150.0000',
      activeSlPrice: '150.0000',
      targetPrice: '600.0000',
      breakevenTriggerPrice: null,
      breakevenActivated: false,
      unrealizedPnl: '-40000.0000',
      status: 'OPEN',
      openedAt: new Date(),
      closedAt: null,
      exitPrice: null,
      exitReason: null,
    } as never;

    expect(engine.isExitInProgress()).toBe(false);
    await engine.withExitLock(async () => {
      expect(engine.isExitInProgress()).toBe(true);
      const placed = await engine.ensureExchangeSlCoverage(fakeOpenPos);
      expect(placed).toBe(0);
    });
    expect(engine.isExitInProgress()).toBe(false);
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it('Pending-BUY SL guard: places ZERO SL-LMT orders while any BUY order is OPEN/PARTIAL, then places 100% SL once all BUYs are COMPLETE', async () => {
    const placeOrder = vi.fn().mockResolvedValue({ stat: 'Ok', norenordno: 'SL_AFTER_BUYS_DONE' });
    const mockBroker: Partial<IBrokerClient> = { placeOrder };

    vi.spyOn(prisma.orderSlice, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.orderSlice, 'create').mockResolvedValue({ id: 'sl-row-1' } as never);
    vi.spyOn(prisma.orderSlice, 'update').mockResolvedValue({ id: 'sl-row-1' } as never);
    vi.spyOn(prisma.executionLog, 'create').mockResolvedValue({
      id: 'log-sl',
      level: 'RISK',
      category: 'EXCHANGE_SL',
      message: '',
      metadata: null,
      createdAt: new Date(),
    } as never);

    const engine = new ExecutionEngine(mockBroker as IBrokerClient);
    const fakePos = {
      id: 'pos-wait-buy',
      sessionId: 'sess-wait',
      tradingDate: '2026-12-18',
      exchange: 'BFO',
      token: '822640',
      tradingSymbol: 'SENSEX26D1783400CE',
      strikePrice: '83400.00',
      optionType: 'CE',
      expiryDate: '17-DEC-2026',
      strikeRole: 'ATM',
      lotSize: 20,
      tickSize: '0.0500',
      freezeQty: 1000,
      requestedLots: 100,
      filledLots: 50,
      quantity: 1000,
      avgEntryPrice: '150.0000',
      liveLtp: '152.0000',
      initialSlPrice: '75.0000',
      activeSlPrice: '75.0000',
      targetPrice: '300.0000',
      breakevenTriggerPrice: null,
      breakevenActivated: false,
      unrealizedPnl: '2000.0000',
      status: 'OPEN',
      openedAt: new Date(),
      closedAt: null,
      exitPrice: null,
      exitReason: null,
    } as never;

    // 1. One BUY slice COMPLETE, one BUY slice still OPEN -> MUST NOT place any SL-LMT!
    const obWithPendingBuy = [
      {
        norenordno: 'B1',
        exch: 'BFO',
        tsym: 'SENSEX26D1783400CE',
        trantype: 'B' as const,
        prctyp: 'LMT',
        prd: 'M',
        qty: 1000,
        fillshares: 1000,
        prc: d('150'),
        avgprc: d('150'),
        status: 'COMPLETE',
      },
      {
        norenordno: 'B2',
        exch: 'BFO',
        tsym: 'SENSEX26D1783400CE',
        trantype: 'B' as const,
        prctyp: 'LMT',
        prd: 'M',
        qty: 1000,
        fillshares: 0,
        prc: d('150'),
        avgprc: d('0'),
        status: 'OPEN',
      },
    ];
    const placedWhilePending = await engine.ensureExchangeSlCoverage(fakePos, 'M', obWithPendingBuy);
    expect(placedWhilePending).toBe(0);
    expect(placeOrder).not.toHaveBeenCalled();

    // 2. All BUY slices COMPLETE -> MUST immediately place SL-LMT for 100% of quantity!
    const obAllComplete = obWithPendingBuy.map((o) => ({ ...o, status: 'COMPLETE', fillshares: 1000 }));
    const placedAfterComplete = await engine.ensureExchangeSlCoverage(fakePos, 'M', obAllComplete);
    expect(placedAfterComplete).toBe(1000);
    expect(placeOrder).toHaveBeenCalledTimes(1);
    expect(placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        side: 'S',
        orderType: 'SL-LMT',
        quantity: 1000,
        triggerPrice: '75.00',
        price: '70.00',
      })
    );
  });
});
