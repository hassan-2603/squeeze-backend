import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { d } from '../src/utils/decimal.js';
import {
  computeNextSixAmIstUtc,
  decryptSecret,
  encryptSecret,
  generateFernetKey,
  resolveTotp,
} from '../src/utils/crypto.js';
import { ZebuMyntClient } from '../src/services/broker/zebuClient.js';
import { sliceQuantityByFreezeLimit } from '../src/services/execution/freezeSlicer.js';
import {
  computeInitialSlPrices,
  computeBreakevenSlPrices,
  ExecutionEngine,
} from '../src/services/execution/executionEngine.js';
import { IBrokerClient, ZebuOrderBookEntry, ZebuPositionBookEntry } from '../src/services/broker/types.js';
import { prisma } from '../src/db/prisma.js';

describe('Freeze-Quantity Slicing, Encryption, and MYNT SL-LMT Math', () => {
  it('slices BUY and SELL quantities exceeding BFO frzqty (1000) with unique idempotency keys', () => {
    const buySlices = sliceQuantityByFreezeLimit({
      totalQuantity: 2440,
      lotSize: 20,
      freezeQty: 1000,
      exchange: 'BFO',
      baseIdempotencyKey: 'ENTRY:sig1:tok1',
    });

    expect(buySlices.map((s) => s.quantity)).toEqual([1000, 1000, 440]);
    expect(new Set(buySlices.map((s) => s.idempotencyKey)).size).toBe(3);

    // Fallback to safe BFO freeze qty (1000) when frzqty is missing
    const sellSlices = sliceQuantityByFreezeLimit({
      totalQuantity: 1500,
      lotSize: 20,
      freezeQty: null,
      exchange: 'BFO',
      baseIdempotencyKey: 'EXIT:pos1',
    });
    expect(sellSlices.map((s) => s.quantity)).toEqual([1000, 500]);
  });

  it('computes Initial SL (inner 5-pt offset) and Breakeven SL (outer 5-pt offset) rounded to tick', () => {
    const initial = computeInitialSlPrices(d('182.33'), d('0.05'), d('5'));
    expect(initial.triggerPrice.toFixed(2)).toBe('182.35');
    expect(initial.limitPrice.toFixed(2)).toBe('177.35');

    const breakeven = computeBreakevenSlPrices(d('230.02'), d('0.05'), d('5'));
    expect(breakeven.limitPrice.toFixed(2)).toBe('230.00');
    expect(breakeven.triggerPrice.toFixed(2)).toBe('235.00');
  });

  it('encrypts and decrypts Zebu secrets via Fernet, resolves TOTP, computes 06:00 IST expiry, and builds exact QuickAuth payload', () => {
    const fernetKey = generateFernetKey();
    const raw = JSON.stringify({ uid: '47000S24', actid: '47000S24', susertoken: 'tok_abc123' });
    const encrypted = encryptSecret(raw, fernetKey);
    expect(encrypted).not.toContain('tok_abc123');
    expect(decryptSecret(encrypted, fernetKey)).toBe(raw);

    // 6-digit TOTP passthrough + Base32 secret generation
    expect(resolveTotp(' 123 456 ')).toBe('123456');
    const generatedTotp = resolveTotp('JBSWY3DPEHPK3PXP', 1700000000000);
    expect(generatedTotp).toMatch(/^\d{6}$/);

    // 06:00 AM IST expiry logic
    // 05:30 IST = 00:00 UTC -> expires same day 06:00 IST = 00:30 UTC
    const before6am = computeNextSixAmIstUtc(new Date('2026-12-15T00:00:00.000Z'));
    expect(before6am.toISOString()).toBe('2026-12-15T00:30:00.000Z');
    // 09:15 IST = 03:45 UTC -> expires next day 06:00 IST = 2026-12-16T00:30:00.000Z
    const after6am = computeNextSixAmIstUtc(new Date('2026-12-15T03:45:00.000Z'));
    expect(after6am.toISOString()).toBe('2026-12-16T00:30:00.000Z');

    // QuickAuth payload hashing: appkey MUST be sha256(uid|api_secret), NEVER vc|api_secret
    const client = new ZebuMyntClient();
    const payload = client.buildQuickAuthPayload({
      clientId: '47000S24',
      password: 'MyPassword123',
      totpOrSecret: '654321',
      vendorCode: '47000S24_U',
      baseKey: 'secret_xyz',
    });
    expect(payload.uid).toBe('47000S24');
    expect(payload.vc).toBe('47000S24_U');
    expect(payload.factor2).toBe('654321');
    expect(payload.imei).toBe('abc1234');
    expect(payload.source).toBe('API');
    expect(payload.pwd).toBe(crypto.createHash('sha256').update('MyPassword123').digest('hex'));
    expect(payload.appkey).toBe(crypto.createHash('sha256').update('47000S24|secret_xyz').digest('hex'));
  });
});

describe('ExecutionEngine: Pre-Exit SL Cleanup, Zero Double-Sell, Delta SL Coverage & Breakeven Modify', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  function createMockBroker(overrides: Partial<IBrokerClient> = {}): IBrokerClient {
    return {
      getLimits: vi.fn(),
      getSecurityInfo: vi.fn(),
      getQuotes: vi.fn(),
      searchScrip: vi.fn(),
      placeOrder: vi.fn().mockResolvedValue({ stat: 'Ok', norenordno: 'ORD-NEW-1', raw: {} }),
      modifyOrder: vi.fn().mockResolvedValue({ stat: 'Ok', norenordno: 'ORD-SL-1', raw: {} }),
      cancelOrder: vi.fn().mockResolvedValue({ stat: 'Ok', norenordno: 'ORD-SL-1', raw: {} }),
      getOrderBook: vi.fn().mockResolvedValue([]),
      getTradeBook: vi.fn().mockResolvedValue([]),
      getPositionBook: vi.fn().mockResolvedValue([]),
      ...overrides,
    };
  }

  it('cancels pending MYNT SL-LMT orders and sends ZERO duplicate SELL orders when broker netqty <= 0', async () => {
    const orderBookCalls = [
      [
        {
          norenordno: 'SL-101',
          exch: 'BFO',
          tsym: 'SENSEX25DEC81500CE',
          trantype: 'S',
          prctyp: 'SL-LMT',
          prd: 'M',
          qty: 100,
          fillshares: 0,
          prc: d('175'),
          trgprc: d('180'),
          avgprc: d('0'),
          status: 'TRIGGER_PENDING',
        } as ZebuOrderBookEntry,
      ],
      [], // After cancel, 0 pending remain
    ];
    let obIdx = 0;

    const broker = createMockBroker({
      getOrderBook: vi.fn().mockImplementation(async () => orderBookCalls[Math.min(obIdx++, 1)]),
      getPositionBook: vi.fn().mockResolvedValue([
        {
          exch: 'BFO',
          tsym: 'SENSEX25DEC81500CE',
          token: '50001',
          prd: 'M',
          netqty: 0, // Already closed on exchange!
          daybuyqty: 100,
          daysellqty: 100,
          daybuyavgprc: d('220'),
          daysellavgprc: d('179.50'),
          lp: d('179.00'),
          rpnl: d('-4050'),
          urmtom: d('0'),
        } as ZebuPositionBookEntry,
      ]),
    });

    const mockPosition = {
      id: 'pos-1',
      sessionId: 'sess-1',
      tradingDate: '2026-12-15',
      exchange: 'BFO',
      token: '50001',
      tradingSymbol: 'SENSEX25DEC81500CE',
      strikePrice: d('81500'),
      optionType: 'CE',
      expiryDate: '2026-12-18',
      strikeRole: 'ATM',
      lotSize: 20,
      tickSize: d('0.05'),
      freezeQty: 1000,
      requestedLots: 5,
      filledLots: 5,
      quantity: 100,
      avgEntryPrice: d('220'),
      liveLtp: d('179'),
      initialSlPrice: d('180'),
      activeSlPrice: d('180'),
      breakevenTriggerPrice: d('264'),
      breakevenActivated: false,
      status: 'OPEN',
      entryTime: new Date(),
    };

    vi.spyOn(prisma.position, 'findUnique').mockResolvedValue(mockPosition as never);
    vi.spyOn(prisma.position, 'update').mockResolvedValue(mockPosition as never);
    vi.spyOn(prisma.orderSlice, 'updateMany').mockResolvedValue({ count: 1 } as never);
    vi.spyOn(prisma.executionLog, 'create').mockResolvedValue({
      id: 'log1',
      level: 'RISK',
      category: 'DOUBLE_SELL_GUARD',
      message: '',
      metadata: null,
      createdAt: new Date(),
    } as never);

    const engine = new ExecutionEngine(broker);
    const finalizeSpy = vi.spyOn(engine, 'finalizeClosedPosition').mockResolvedValue();

    const result = await engine.exitPositionSafely({
      positionId: 'pos-1',
      purpose: 'TIME_EXIT',
      reason: 'MANDATORY_TIME_EXIT',
    });

    expect(broker.cancelOrder).toHaveBeenCalledWith('SL-101');
    expect(broker.placeOrder).not.toHaveBeenCalled(); // ZERO duplicate SELL!
    expect(result.alreadyClosedAtBroker).toBe(true);
    expect(result.sentExitOrders).toBe(0);
    expect(result.exitPrice.toFixed(2)).toBe('179.50');
    expect(finalizeSpy).toHaveBeenCalledTimes(1);
  });

  it('idempotently places SL-LMT only for uncovered delta on delayed fills and modifies resting SL on Breakeven', async () => {
    const broker = createMockBroker();
    const engine = new ExecutionEngine(broker);

    const mockPosition = {
      id: 'pos-delta',
      sessionId: 'sess-1',
      tradingDate: '2026-12-15',
      exchange: 'BFO',
      token: '50002',
      tradingSymbol: 'SENSEX25DEC81600CE',
      lotSize: 20,
      tickSize: d('0.05'),
      freezeQty: 1000,
      quantity: 200, // 200 filled total
      activeSlPrice: d('150'),
      breakevenActivated: false,
      status: 'OPEN',
    };

    // 120 qty already covered by an existing resting SL-LMT -> uncovered delta = 80
    vi.spyOn(prisma.orderSlice, 'findMany').mockResolvedValue([
      {
        id: 'sl-existing',
        brokerOrderId: 'ORD-SL-EXISTING',
        requestedQty: 120,
        filledQty: 0,
      },
    ] as never);
    vi.spyOn(prisma.orderSlice, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.orderSlice, 'create').mockResolvedValue({ id: 'sl-delta-row' } as never);
    vi.spyOn(prisma.orderSlice, 'update').mockResolvedValue({} as never);
    vi.spyOn(prisma.position, 'update').mockResolvedValue({} as never);
    vi.spyOn(prisma.executionLog, 'create').mockResolvedValue({
      id: 'log2',
      level: 'RISK',
      category: 'EXCHANGE_SL',
      message: '',
      metadata: null,
      createdAt: new Date(),
    } as never);

    const deltaPlaced = await engine.ensureExchangeSlCoverage(mockPosition as never);
    expect(deltaPlaced).toBe(80);
    expect(broker.placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        quantity: 80,
        orderType: 'SL-LMT',
        triggerPrice: '150.00',
        price: '145.00', // inner 5-pt offset
      })
    );

    // Now test Breakeven ratchet (outer 5-pt offset: Limit=200.00, Trigger=205.00)
    const modified = await engine.ratchetExchangeSl({
      position: mockPosition as never,
      newExactSl: d('200'),
      isBreakeven: true,
    });
    expect(modified).toBe(1);
    expect(broker.modifyOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        orderNumber: 'ORD-SL-EXISTING',
        orderType: 'SL-LMT',
        price: '200.00',
        triggerPrice: '205.00',
      })
    );
  });
});
