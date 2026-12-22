import { beforeEach, describe, expect, it, vi } from 'vitest';
import { d } from '../src/utils/decimal.js';
import {
  ACCOUNT_SLOTS,
  AccountSlot,
  getStrategyAccountBrokerName,
} from '../src/services/broker/strategyBrokerAuthService.js';
import { ExecutionEngine } from '../src/services/execution/executionEngine.js';
import { AccountExecutionBackend, StrategyEngine } from '../src/services/strategy/strategyEngine.js';
import { IBrokerClient } from '../src/services/broker/types.js';
import { ZebuMarketWsClient } from '../src/services/broker/zebuWsClient.js';

const { memOrderSlices, memPositions, memTrades, mockTradingConfig } = vi.hoisted(() => ({
  memOrderSlices: [] as Array<Record<string, unknown>>,
  memPositions: [] as Array<Record<string, unknown>>,
  memTrades: [] as Array<Record<string, unknown>>,
  mockTradingConfig: {
    id: 1,
    allocationMode: 'FIXED_PREMIUM',
    fixedLots: 1,
    capitalPercent: '10',
    multiStrikeEnabled: false,
    strikeCount: 1,
    tradingMode: 'LIVE_AUTO',
    exchange: 'BFO',
    underlyingExchange: 'BSE',
    underlyingSymbol: 'SENSEX',
    underlyingToken: '1',
    strikeStep: 100,
    confirmedLotSize: 20,
    entryBufferPercent: '1.50',
    slOffsetPoints: '5.00',
    entriesEnabled: true,
    sessionLocked: true,
    strategyConfirmations: {},
    strategyConfigs: {
      SENSEX_SQUEEZE: {
        enabled: true,
        allocationMode: 'FIXED_PREMIUM',
        fixedLots: 1,
        capitalPercent: 10,
        strikeCount: 1,
      },
      SENSEX_EXPIRY: {
        enabled: true,
        allocationMode: 'FIXED_PREMIUM',
        fixedLots: 1,
        capitalPercent: 10,
        strikeCount: 1,
      },
      NIFTY_INTRADAY: {
        enabled: true,
        allocationMode: 'FIXED_PREMIUM',
        fixedLots: 1,
        capitalPercent: 10,
        strikeCount: 1,
      },
    },
  },
}));
let idSeq = 1;

vi.mock('../src/db/prisma.js', () => {
  const txMock = {
    position: {
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = memPositions.find((p) => p.id === where.id);
        if (row) Object.assign(row, data);
        return row;
      }),
    },
    tradeRecord: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const rec = { id: `tr-${idSeq++}`, ...data };
        memTrades.push(rec);
        return rec;
      }),
      findMany: vi.fn(async ({ where }: { where?: Record<string, unknown> }) =>
        memTrades.filter((t) => !where?.sessionId || t.sessionId === where.sessionId)
      ),
    },
    tradingSession: {
      findUnique: vi.fn(async () => ({ id: 'sess-1', tradingDate: '2026-12-22', startingCapital: '1000000' })),
      update: vi.fn(async () => ({})),
    },
  };

  return {
    prisma: {
      $transaction: vi.fn(async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      executionLog: { create: vi.fn(async () => ({})) },
      tradingConfig: {
        findUnique: vi.fn(async () => mockTradingConfig),
        upsert: vi.fn(async () => mockTradingConfig),
      },
      tradingSession: {
        findUnique: vi.fn(async () => ({
          id: 'sess-1',
          tradingDate: '2026-12-22',
          startingCapital: '0',
        })),
        upsert: vi.fn(async () => ({
          id: 'sess-1',
          tradingDate: '2026-12-22',
          startingCapital: '0',
        })),
        update: vi.fn(async () => ({})),
      },
      orderSlice: {
        count: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
          return memOrderSlices.filter((o) => {
            if (where.sessionId && o.sessionId !== where.sessionId) return false;
            if (where.strategyId && o.strategyId !== where.strategyId) return false;
            if (where.accountSlot !== undefined && o.accountSlot !== where.accountSlot) return false;
            if (where.purpose && o.purpose !== where.purpose) return false;
            return true;
          }).length;
        }),
        findUnique: vi.fn(async ({ where }: { where: { idempotencyKey?: string } }) =>
          memOrderSlices.find((o) => o.idempotencyKey === where.idempotencyKey) ?? null
        ),
        findMany: vi.fn(async ({ where }: { where?: Record<string, unknown> }) =>
          memOrderSlices.filter((o) => !where?.positionId || o.positionId === where.positionId)
        ),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: `ord-${idSeq++}`, filledQty: 0, ...data };
          memOrderSlices.push(row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = memOrderSlices.find((o) => o.id === where.id);
          if (row) Object.assign(row, data);
          return row;
        }),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      position: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: `pos-${idSeq++}`, entryTime: new Date(), ...data };
          memPositions.push(row);
          return row;
        }),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          memPositions.find((p) => p.id === where.id) ?? null
        ),
        findMany: vi.fn(async ({ where }: { where?: Record<string, unknown> }) =>
          memPositions.filter((p) => {
            if (where?.status) {
              if (typeof where.status === 'string' && p.status !== where.status) return false;
              if (
                typeof where.status === 'object' &&
                where.status !== null &&
                'in' in where.status &&
                !(where.status as { in: string[] }).in.includes(String(p.status))
              ) {
                return false;
              }
            }
            if (where?.strategyId && p.strategyId !== where.strategyId) return false;
            if (where?.accountSlot !== undefined && p.accountSlot !== where.accountSlot) return false;
            return true;
          })
        ),
        count: vi.fn(async ({ where }: { where?: Record<string, unknown> }) =>
          memPositions.filter((p) => {
            if (where?.status && p.status !== where.status) return false;
            if (where?.strategyId && p.strategyId !== where.strategyId) return false;
            if (where?.accountSlot !== undefined && p.accountSlot !== where.accountSlot) return false;
            return true;
          }).length
        ),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = memPositions.find((p) => p.id === where.id);
          if (row) Object.assign(row, data);
          return row;
        }),
      },
    },
  };
});

function createMockAccountBroker(opts: {
  uid: string;
  availableMargin: number;
  connected?: boolean;
  delayMs?: number;
  failPlaceOrder?: boolean;
}): IBrokerClient & { placedBuyOrders: number; placedSellOrders: number; placedSlOrders: number } {
  let ordCounter = 1;
  let heldQty = 0;
  const orderBook: Array<{
    norenordno: string;
    exch: string;
    tsym: string;
    trantype: 'B' | 'S';
    prctyp: string;
    qty: number;
    fillshares: number;
    prc: ReturnType<typeof d>;
    avgprc: ReturnType<typeof d>;
    status: string;
  }> = [];

  const mock: IBrokerClient & {
    placedBuyOrders: number;
    placedSellOrders: number;
    placedSlOrders: number;
  } = {
    placedBuyOrders: 0,
    placedSellOrders: 0,
    placedSlOrders: 0,
    isAuthenticated: () => opts.connected !== false,
    getSession: () =>
      opts.connected === false
        ? null
        : { uid: opts.uid, actid: opts.uid, susertoken: `tok-${opts.uid}` },
    getLimits: vi.fn(async () => ({
      cash: d(opts.availableMargin),
      payin: d(0),
      brkcollamt: d(0),
      marginused: d(0),
      availableMargin: d(opts.availableMargin),
      raw: {},
    })),
    searchScrip: vi.fn(async () => [
      {
        exchange: 'BFO',
        token: '999001',
        tradingSymbol: 'SENSEX26D2483000CE',
        displayName: 'SENSEX 83000 CE',
        lotSize: 20,
        tickSize: d('0.05'),
        optionType: 'CE' as const,
        strikePrice: d('83000'),
        expiryDate: '24-DEC-2026',
      },
    ]),
    getSecurityInfo: vi.fn(async () => ({
      exchange: 'BFO',
      token: '999001',
      tradingSymbol: 'SENSEX26D2483000CE',
      lotSize: 20,
      tickSize: d('0.05'),
      freezeQty: 1000,
      expiryDate: '24-DEC-2026',
      strikePrice: d('83000'),
      optionType: 'CE' as const,
    })),
    getQuotes: vi.fn(async () => ({
      exchange: 'BFO',
      token: '999001',
      tradingSymbol: 'SENSEX26D2483000CE',
      ltp: d('100'),
    })),
    placeOrder: vi.fn(async (req) => {
      if (opts.delayMs) {
        await new Promise((r) => setTimeout(r, opts.delayMs));
      }
      if (opts.failPlaceOrder) {
        return { stat: 'Not_Ok', emsg: `Simulated broker rejection on ${opts.uid}` };
      }
      const norenordno = `${opts.uid}-ORD-${ordCounter++}`;
      if (req.side === 'B') {
        mock.placedBuyOrders += 1;
        heldQty += req.quantity;
        orderBook.push({
          norenordno,
          exch: req.exchange,
          tsym: req.tradingSymbol,
          trantype: 'B',
          prctyp: req.orderType,
          qty: req.quantity,
          fillshares: req.quantity,
          prc: d(req.price),
          avgprc: d('100'),
          status: 'COMPLETE',
        });
      } else if (req.orderType === 'SL-LMT') {
        mock.placedSlOrders += 1;
        orderBook.push({
          norenordno,
          exch: req.exchange,
          tsym: req.tradingSymbol,
          trantype: 'S',
          prctyp: 'SL-LMT',
          qty: req.quantity,
          fillshares: 0,
          prc: d(req.price),
          avgprc: d(0),
          status: 'TRIGGER_PENDING',
        });
      } else {
        mock.placedSellOrders += 1;
        heldQty = Math.max(0, heldQty - req.quantity);
        orderBook.push({
          norenordno,
          exch: req.exchange,
          tsym: req.tradingSymbol,
          trantype: 'S',
          prctyp: req.orderType,
          qty: req.quantity,
          fillshares: req.quantity,
          prc: d(req.price),
          avgprc: d('120'),
          status: 'COMPLETE',
        });
      }
      return { stat: 'Ok', norenordno };
    }),
    modifyOrder: vi.fn(async () => ({ stat: 'Ok' })),
    cancelOrder: vi.fn(async (ordNo) => {
      const target = orderBook.find((o) => o.norenordno === ordNo);
      if (target) target.status = 'CANCELED';
      return { stat: 'Ok' };
    }),
    getOrderBook: vi.fn(async () => orderBook),
    getTradeBook: vi.fn(async () =>
      orderBook
        .filter((o) => o.status === 'COMPLETE')
        .map((o) => ({
          norenordno: o.norenordno,
          exch: o.exch,
          tsym: o.tsym,
          trantype: o.trantype,
          fillshares: o.fillshares,
          flprc: o.avgprc,
        }))
    ),
    getPositionBook: vi.fn(async () => [
      {
        exch: 'BFO',
        tsym: 'SENSEX26D2483000CE',
        token: '999001',
        prd: 'M',
        netqty: heldQty,
        daybuyqty: heldQty,
        daysellqty: 0,
        daybuyavgprc: d('100'),
        daysellavgprc: heldQty === 0 ? d('120') : d('0'),
        lp: d('120'),
        rpnl: d(0),
        urmtom: d(0),
      },
    ]),
  };
  return mock;
}

describe('Four Parallel Zebu Accounts Execution Architecture', () => {
  beforeEach(() => {
    memOrderSlices.length = 0;
    memPositions.length = 0;
    memTrades.length = 0;
    idSeq = 1;
  });

  it('preserves backward-compatible Slot 1 broker names and assigns unique keys for Slots 2-4', () => {
    expect(getStrategyAccountBrokerName('SENSEX_SQUEEZE', 1)).toBe('Zebu MYNT');
    expect(getStrategyAccountBrokerName('SENSEX_SQUEEZE', 2)).toBe('zebu_strategy_sensex_squeeze_2');
    expect(getStrategyAccountBrokerName('SENSEX_EXPIRY', 1)).toBe('zebu_strategy_sensex_expiry');
    expect(getStrategyAccountBrokerName('SENSEX_EXPIRY', 4)).toBe('zebu_strategy_sensex_expiry_4');
    expect(getStrategyAccountBrokerName('NIFTY_INTRADAY', 1)).toBe('zebu_strategy_nifty_intraday');
    expect(getStrategyAccountBrokerName('NIFTY_INTRADAY', 3)).toBe('zebu_strategy_nifty_intraday_3');

    const allKeys = new Set<string>();
    for (const sid of ['SENSEX_SQUEEZE', 'SENSEX_EXPIRY', 'NIFTY_INTRADAY'] as const) {
      for (const slot of ACCOUNT_SLOTS) {
        allKeys.add(getStrategyAccountBrokerName(sid, slot));
      }
    }
    expect(allKeys.size).toBe(12);
  });

  it('fans out one strategy signal to all 4 accounts IN PARALLEL with independent capital sizing, SL, parallel exit, and duplicate protection', async () => {
    // 4 accounts with different capital: ₹10L, ₹20L, ₹30L, ₹40L (at 10% cap, ₹100 LTP, LS 20 = ₹2000/lot)
    // Expected lots per account (NEVER divided by 4): 50 lots (1000 qty), 100 lots (2000 qty), 150 lots (3000 qty), 200 lots (4000 qty)
    const brokers = [
      createMockAccountBroker({ uid: 'ACCT-1', availableMargin: 1_000_000, delayMs: 40 }),
      createMockAccountBroker({ uid: 'ACCT-2', availableMargin: 2_000_000, delayMs: 40 }),
      createMockAccountBroker({ uid: 'ACCT-3', availableMargin: 3_000_000, delayMs: 40 }),
      createMockAccountBroker({ uid: 'ACCT-4', availableMargin: 4_000_000, delayMs: 40 }),
    ];

    const backends: AccountExecutionBackend[] = brokers.map((b, idx) => ({
      accountSlot: (idx + 1) as AccountSlot,
      broker: b,
      executionEngine: new ExecutionEngine(b),
    }));

    const mockWs = {
      getFeedHealth: () => 'LIVE',
      subscribe: vi.fn(),
    } as unknown as ZebuMarketWsClient;

    const engine = new StrategyEngine(
      brokers[0],
      mockWs,
      backends[0].executionEngine,
      undefined,
      undefined,
      { SENSEX_SQUEEZE: backends }
    );

    const signal = {
      signalId: 'SQD:2026-12-22:10:30:CE',
      direction: 'CE' as const,
      triggerPrice: d('83000'),
      reason: 'Squeeze breakout',
      timestampMs: Date.now(),
      signalCandleBucket: 1797915600,
      executeAtBucket: 1797915660,
    };

    const t0 = Date.now();
    await engine.handleSignalForStrategy('SENSEX_SQUEEZE', signal);
    const elapsedMs = Date.now() - t0;

    // 1. All 4 accounts received independent positions with their own exact capital sizing
    expect(memPositions).toHaveLength(4);
    const bySlot = new Map(memPositions.map((p) => [p.accountSlot, p]));
    expect(bySlot.get(1)?.quantity).toBe(1000);
    expect(bySlot.get(2)?.quantity).toBe(2000);
    expect(bySlot.get(3)?.quantity).toBe(3000);
    expect(bySlot.get(4)?.quantity).toBe(4000);
    expect(bySlot.get(1)?.brokerClientId).toBe('ACCT-1');
    expect(bySlot.get(4)?.brokerClientId).toBe('ACCT-4');

    // 2. Every account independently placed its own resting MYNT SL-LMT orders
    for (const b of brokers) {
      expect(b.placedBuyOrders).toBeGreaterThan(0);
      expect(b.placedSlOrders).toBeGreaterThan(0);
    }

    // 3. True parallel concurrency: 10+ total slices across 4 accounts ran concurrently (not 4x sequential sum)
    // Sequential minimum across 1+2+3+4 buy slices + 1+2+3+4 SL slices = 20 * 40ms = 800ms;
    // Parallel max is Acct 4's 4+4 = 8 * 40ms = ~320ms (< 650ms).
    expect(elapsedMs).toBeLessThan(700);

    // 4. Duplicate signal protection: re-firing exact same signal places ZERO additional orders in any account
    const prevOrderCount = memOrderSlices.length;
    await engine.handleSignalForStrategy('SENSEX_SQUEEZE', signal);
    expect(memOrderSlices.length).toBe(prevOrderCount);

    // 5. Parallel exit across all 4 accounts (e.g. ISL or 15:15 TIME exit)
    await engine.executeAtomicStrategyExit(
      { reason: 'TIME', label: 'MANDATORY_TIME_EXIT_15:15:00_IST', immediate: true },
      'SENSEX_SQUEEZE'
    );
    expect(memPositions.every((p) => p.status === 'CLOSED')).toBe(true);
    expect(memTrades).toHaveLength(4);
    for (const b of brokers) {
      expect(b.placedSellOrders).toBeGreaterThan(0);
    }
  });

  it('isolates account failures: disconnected Account 1 and failing Account 2 do not affect Accounts 3 & 4', async () => {
    const brokers = [
      createMockAccountBroker({ uid: 'ACCT-1', availableMargin: 1_000_000, connected: false }),
      createMockAccountBroker({ uid: 'ACCT-2', availableMargin: 1_000_000, failPlaceOrder: true }),
      createMockAccountBroker({ uid: 'ACCT-3', availableMargin: 1_000_000 }),
      createMockAccountBroker({ uid: 'ACCT-4', availableMargin: 2_000_000 }),
    ];

    const backends: AccountExecutionBackend[] = brokers.map((b, idx) => ({
      accountSlot: (idx + 1) as AccountSlot,
      broker: b,
      executionEngine: new ExecutionEngine(b),
    }));

    const mockWs = {
      getFeedHealth: () => 'LIVE',
      subscribe: vi.fn(),
    } as unknown as ZebuMarketWsClient;

    const engine = new StrategyEngine(
      brokers[2], // market quote source (connected)
      mockWs,
      backends[0].executionEngine,
      undefined,
      undefined,
      { SENSEX_SQUEEZE: backends }
    );

    await engine.handleSignalForStrategy('SENSEX_SQUEEZE', {
      signalId: 'SQD:2026-12-22:11:00:CE',
      direction: 'CE',
      triggerPrice: d('83000'),
      reason: 'Squeeze breakout',
      timestampMs: Date.now(),
      signalCandleBucket: 1797917400,
      executeAtBucket: 1797917460,
    });

    // Accounts 1 (disconnected) and 2 (rejected) produced 0 positions, while Accounts 3 & 4 succeeded cleanly!
    expect(memPositions).toHaveLength(2);
    expect(memPositions.map((p) => p.accountSlot).sort()).toEqual([3, 4]);
    expect(brokers[0].placedBuyOrders).toBe(0);
    expect(brokers[2].placedBuyOrders).toBe(1);
    expect(brokers[3].placedBuyOrders).toBe(2);
  });

  it('activates +50% breakeven for SENSEX_EXPIRY and NIFTY_INTRADAY without ModifyOrder and exits cleanly on breakeven hit', async () => {
    const brokerAcct1 = createMockAccountBroker({ uid: 'NIF-1', availableMargin: 1_000_000 });
    const exec1 = new ExecutionEngine(brokerAcct1);
    const mockWs = {
      getFeedHealth: () => 'LIVE',
      subscribe: vi.fn(),
    } as unknown as ZebuMarketWsClient;

    const engine = new StrategyEngine(
      brokerAcct1,
      mockWs,
      exec1,
      undefined,
      undefined,
      {
        NIFTY_INTRADAY: [{ accountSlot: 1, broker: brokerAcct1, executionEngine: exec1 }],
        SENSEX_EXPIRY: [{ accountSlot: 1, broker: brokerAcct1, executionEngine: exec1 }],
      }
    );

    // Seed an open NIFTY_INTRADAY ATM position bought @ ₹100 (initial SL ₹80, breakeven trigger ₹150)
    memPositions.push({
      id: 'pos-nif-atm',
      strategyId: 'NIFTY_INTRADAY',
      accountSlot: 1,
      brokerClientId: 'NIF-1',
      sessionId: 'sess-1',
      tradingDate: '2026-12-22',
      exchange: 'NFO',
      token: '555001',
      tradingSymbol: 'NIFTY22DEC26P25400',
      strikePrice: '25400.00',
      optionType: 'PE',
      expiryDate: '22-DEC-2026',
      strikeRole: 'ATM',
      lotSize: 65,
      tickSize: '0.0500',
      freezeQty: 1755,
      requestedLots: 10,
      filledLots: 10,
      quantity: 650,
      avgEntryPrice: '100.0000',
      liveLtp: '100.0000',
      initialSlPrice: '80.0000',
      activeSlPrice: '80.0000',
      targetPrice: '300.0000',
      breakevenTriggerPrice: '150.0000',
      breakevenActivated: false,
      status: 'OPEN',
      entryTime: new Date(),
    });
    await engine.refreshOpenPositionsCache();

    // 1. Option rises to ₹150 (+50%) -> activates breakeven at ₹100 with ZERO ModifyOrder calls
    await engine.onTick({
      exchange: 'NFO',
      token: '555001',
      ltp: d('150'),
      timestampMs: Date.now(),
    });
    const updatedPos = memPositions.find((p) => p.id === 'pos-nif-atm');
    expect(updatedPos?.breakevenActivated).toBe(true);
    expect(Number(updatedPos?.activeSlPrice)).toBe(100);
    expect(brokerAcct1.modifyOrder).not.toHaveBeenCalled();

    // 2. Option drops back to ₹99.50 (<= breakeven ₹100) -> exits cleanly without touching resting SLs via ModifyOrder
    await engine.onTick({
      exchange: 'NFO',
      token: '555001',
      ltp: d('99.50'),
      timestampMs: Date.now(),
    });
    expect(updatedPos?.status).toBe('CLOSED');
  });
});
