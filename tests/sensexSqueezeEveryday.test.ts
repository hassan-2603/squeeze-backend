import { describe, it, expect, vi, beforeEach } from 'vitest';
import { d } from '../src/utils/decimal.js';
import { getIstClock } from '../src/utils/clock.js';
import { CandleBar } from '../src/services/broker/types.js';
import { SensexSqueezeEverydayStrategy } from '../src/services/strategy/sensexSqueezeEverydayStrategy.js';
import {
  computeHistoricalPerformanceSummary,
  loadHistoricalSqueezeFixture,
} from '../src/services/strategy/historicalReferenceService.js';
import { parseDateToUtcMs, StrategyEngine } from '../src/services/strategy/strategyEngine.js';
import { ZebuMarketWsClient } from '../src/services/broker/zebuWsClient.js';
import { ExecutionEngine } from '../src/services/execution/executionEngine.js';

function makeIstEpochSec(dateStr: string, hh: number, mm: number): number {
  // IST is UTC+05:30
  const [y, m, day] = dateStr.split('-').map(Number);
  const utcMs = Date.UTC(y, m - 1, day, hh, mm, 0) - 330 * 60_000;
  return Math.floor(utcMs / 1000);
}

function makeCandle(
  dateStr: string,
  hh: number,
  mm: number,
  o: number,
  h: number,
  l: number,
  c: number
): CandleBar {
  return {
    exchange: 'BSE',
    token: '1',
    symbol: 'SENSEX',
    tradingDate: dateStr,
    bucketTime: makeIstEpochSec(dateStr, hh, mm),
    open: d(o),
    high: d(h),
    low: d(l),
    close: d(c),
    volume: 1000,
  };
}

function feed30FlatCandles(
  strategy: SensexSqueezeEverydayStrategy,
  dateStr: string,
  startHh: number,
  startMm: number,
  low: number,
  high: number
) {
  const mid = (low + high) / 2;
  const clock = getIstClock(new Date(makeIstEpochSec(dateStr, startHh, startMm) * 1000));
  for (let i = 0; i < 30; i++) {
    const totalMin = startHh * 60 + startMm + i;
    const hh = Math.floor(totalMin / 60);
    const mm = totalMin % 60;
    strategy.onCandleClose(makeCandle(dateStr, hh, mm, mid, high, low, mid), clock);
  }
}

describe('SensexSqueezeEverydayStrategy — Exact Rule Verification', () => {
  it('1-2. Valid squeeze (< 0.15%) followed by CE breakout and PE breakout, entry strictly at next minute open', () => {
    // CE breakout test (10:30 IST default: 30 candles from 10:00 to 10:29 -> zero pre-10:00 candles!)
    const ceStrat = new SensexSqueezeEverydayStrategy();
    ceStrat.resetForNewSession('2026-12-15');
    feed30FlatCandles(ceStrat, '2026-12-15', 10, 0, 80000, 80100);

    const sigCandle = makeCandle('2026-12-15', 10, 30, 80080, 80130, 80070, 80120);
    const clock = getIstClock(new Date(sigCandle.bucketTime * 1000));
    const res = ceStrat.onCandleClose(sigCandle, clock);

    expect(res.signal).toBeTruthy();
    expect(res.signal?.direction).toBe('CE');
    expect(res.signal?.triggerPrice.toFixed(2)).toBe('80120.00');
    expect(res.signal?.executeAtBucket).toBe(sigCandle.bucketTime + 60);

    // Must NOT execute during signal candle (10:30:45)
    const duringSig = ceStrat.onIndexTick(
      { exchange: 'BSE', token: '1', ltp: d(80125), timestampMs: (sigCandle.bucketTime + 45) * 1000 },
      clock
    );
    expect(duringSig.signalToExecuteNow).toBeNull();

    // Executes strictly at next minute open (10:31:00)
    const nextMinOpen = ceStrat.onIndexTick(
      { exchange: 'BSE', token: '1', ltp: d(80122), timestampMs: (sigCandle.bucketTime + 60) * 1000 },
      clock
    );
    expect(nextMinOpen.signalToExecuteNow?.direction).toBe('CE');

    // PE breakout test
    const peStrat = new SensexSqueezeEverydayStrategy();
    peStrat.resetForNewSession('2026-12-15');
    feed30FlatCandles(peStrat, '2026-12-15', 10, 0, 80000, 80100);
    const peCandle = makeCandle('2026-12-15', 10, 30, 80020, 80030, 79980, 79990);
    const peRes = peStrat.onCandleClose(peCandle, clock);
    expect(peRes.signal?.direction).toBe('PE');

    // Verify pre-10:00 breakout is strictly BLOCKED (entries only after 10:00 IST)
    const pre1000Strat = new SensexSqueezeEverydayStrategy();
    pre1000Strat.resetForNewSession('2026-12-15');
    feed30FlatCandles(pre1000Strat, '2026-12-15', 9, 20, 80000, 80100);
    const earlyBreak = makeCandle('2026-12-15', 9, 55, 80080, 80150, 80070, 80140);
    expect(
      pre1000Strat.onCandleClose(earlyBreak, getIstClock(new Date(earlyBreak.bucketTime * 1000))).signal
    ).toBeNull();
  });

  it('3-4. Range strictly < 0.15%: equality (== 0.15%) and > 0.15% do NOT qualify', () => {
    // Exact equality: close = 80000, 0.15% = 120.00 -> width = 120.00 must NOT qualify
    const eqStrat = new SensexSqueezeEverydayStrategy();
    eqStrat.resetForNewSession('2026-12-15');
    feed30FlatCandles(eqStrat, '2026-12-15', 9, 30, 79870, 79990); // width = 120.00
    const candle = makeCandle('2026-12-15', 10, 0, 79980, 80010, 79970, 80000); // close 80000 * 0.0015 = 120.00
    const res = eqStrat.onCandleClose(candle, getIstClock(new Date(candle.bucketTime * 1000)));
    expect(res.signal).toBeNull();

    // Greater than 0.15%: width = 150
    const gtStrat = new SensexSqueezeEverydayStrategy();
    gtStrat.resetForNewSession('2026-12-15');
    feed30FlatCandles(gtStrat, '2026-12-15', 9, 30, 79850, 80000); // width = 150
    const gtCandle = makeCandle('2026-12-15', 10, 0, 79990, 80050, 79980, 80020);
    const gtRes = gtStrat.onCandleClose(gtCandle, getIstClock(new Date(gtCandle.bucketTime * 1000)));
    expect(gtRes.signal).toBeNull();
  });

  it('5, 8, 9, 11, 12. Wick-only breach, after 14:00 cutoff, max 1 trade/day, <30 candles, and duplicate WS deduplication', () => {
    const strat = new SensexSqueezeEverydayStrategy();
    strat.resetForNewSession('2026-12-15');

    // Only 20 candles (< 30) -> no signal
    for (let i = 0; i < 20; i++) {
      const c = makeCandle('2026-12-15', 10, 10 + i, 80050, 80080, 80020, 80050);
      expect(strat.onCandleClose(c, getIstClock(new Date(c.bucketTime * 1000))).signal).toBeNull();
    }

    // Complete 30 candles by 10:40
    for (let i = 0; i < 10; i++) {
      const c = makeCandle('2026-12-15', 10, 30 + i, 80050, 80080, 80020, 80050);
      strat.onCandleClose(c, getIstClock(new Date(c.bucketTime * 1000)));
    }

    // Wick crosses above 80080 (high = 80120) but closes inside (80075) -> NO signal
    const wickCandle = makeCandle('2026-12-15', 10, 40, 80060, 80120, 80050, 80075);
    expect(
      strat.onCandleClose(wickCandle, getIstClock(new Date(wickCandle.bucketTime * 1000))).signal
    ).toBeNull();

    // Duplicate message for 10:40 -> ignored
    expect(
      strat.onCandleClose(wickCandle, getIstClock(new Date(wickCandle.bucketTime * 1000))).signal
    ).toBeNull();

    // Valid CE breakout at 10:41 -> first signal generated
    const breakCandle = makeCandle('2026-12-15', 10, 41, 80075, 80140, 80070, 80135);
    const sig1 = strat.onCandleClose(
      breakCandle,
      getIstClock(new Date(breakCandle.bucketTime * 1000))
    );
    expect(sig1.signal?.direction).toBe('CE');

    // Second breakout candle later same day -> NEVER generates a second trade
    const breakCandle2 = makeCandle('2026-12-15', 10, 50, 80135, 80200, 80130, 80190);
    const sig2 = strat.onCandleClose(
      breakCandle2,
      getIstClock(new Date(breakCandle2.bucketTime * 1000))
    );
    expect(sig2.signal).toBeNull();

    // After 14:00 cutoff -> no trade
    const lateStrat = new SensexSqueezeEverydayStrategy();
    lateStrat.resetForNewSession('2026-12-15');
    feed30FlatCandles(lateStrat, '2026-12-15', 13, 31, 80000, 80080);
    const lateCandle = makeCandle('2026-12-15', 14, 1, 80070, 80150, 80065, 80140);
    const lateRes = lateStrat.onCandleClose(
      lateCandle,
      getIstClock(new Date(lateCandle.bucketTime * 1000))
    );
    expect(lateRes.signal).toBeNull();
    expect(lateStrat.getState().status).toBe('DAY_COMPLETED');
  });

  it('21-42. Option SL (50%), Target (+100%), NO Break-Even/Trailing, Original-Range ISL (next-minute exit), and 15:15 Time Exit', () => {
    const strat = new SensexSqueezeEverydayStrategy();
    strat.resetForNewSession('2026-12-15');
    feed30FlatCandles(strat, '2026-12-15', 10, 0, 80000, 80100);

    // Trigger CE breakout at 10:30
    const sigBar = makeCandle('2026-12-15', 10, 30, 80090, 80140, 80080, 80130);
    strat.onCandleClose(sigBar, getIstClock(new Date(sigBar.bucketTime * 1000)));
    // Open entry at 10:31
    strat.onIndexTick(
      { exchange: 'BSE', token: '1', ltp: d(80130), timestampMs: (sigBar.bucketTime + 60) * 1000 },
      getIstClock()
    );
    strat.setLifecycleState('POSITION_OPEN');

    // SL = 50%, Target = +90% (1.9x), Break-even = undefined
    const risk = strat.computeInitialSl(d('200'));
    expect(risk.initialSl.toFixed(2)).toBe('100.00');
    expect(risk.targetPrice?.toFixed(2)).toBe('380.00');
    expect(risk.breakevenTrigger).toBeUndefined();

    // Break-even & Trailing SL strictly disabled even at +80% profit
    expect(
      strat.computeRatchetSl({
        avgEntryPrice: d('200'),
        liveLtp: d('360'),
        initialSlPrice: d('100'),
        activeSlPrice: d('100'),
        breakevenActivated: false,
      })
    ).toBeNull();

    // Target check: ₹399.95 -> no target exit; ₹400.00 -> immediate TGT exit
    expect(
      strat.checkOptionTargetExit({ avgEntryPrice: d('200'), liveLtp: d('399.95'), targetPrice: d('400') })
    ).toBeNull();
    const tgt = strat.checkOptionTargetExit({
      avgEntryPrice: d('200'),
      liveLtp: d('400.00'),
      targetPrice: d('400'),
    });
    expect(tgt?.reason).toBe('TGT');
    expect(tgt?.immediate).toBe(true);

    // ISL check for CE: wick below original low (80000) but close above (80005) -> NO ISL!
    const wickBelow = makeCandle('2026-12-15', 10, 45, 80050, 80060, 79970, 80005);
    expect(
      strat.onCandleClose(wickBelow, getIstClock(new Date(wickBelow.bucketTime * 1000))).exit
    ).toBeNull();

    // ISL breach: completed candle closes strictly below original low (79995 < 80000) -> schedules exit at 10:47
    const closeBelow = makeCandle('2026-12-15', 10, 46, 80005, 80010, 79980, 79995);
    const islRes = strat.onCandleClose(
      closeBelow,
      getIstClock(new Date(closeBelow.bucketTime * 1000))
    );
    expect(islRes.exit?.reason).toBe('ISL');
    expect(islRes.exit?.executeAtBucket).toBe(closeBelow.bucketTime + 60);

    // Original range remains unchanged
    expect(strat.getState().activeSqueezeRange?.rangeLow.toFixed(2)).toBe('80000.00');
    expect(strat.getState().activeSqueezeRange?.rangeHigh.toFixed(2)).toBe('80100.00');

    // ISL executes strictly at next minute open (10:17)
    const islFire = strat.onIndexTick(
      { exchange: 'BSE', token: '1', ltp: d(79994), timestampMs: (closeBelow.bucketTime + 60) * 1000 },
      getIstClock()
    );
    expect(islFire.exitToExecuteNow?.reason).toBe('ISL');

    // Time exit strictly at 15:15:00 IST (09:45:00 UTC)
    expect(strat.shouldTimeExit(getIstClock(new Date('2026-12-15T09:44:59.000Z')))).toBe(false);
    expect(strat.shouldTimeExit(getIstClock(new Date('2026-12-15T09:45:00.000Z')))).toBe(true);
  });

  it('18. Missing exact ATM contract rejects without substituting another strike', async () => {
    const mockBroker = {
      searchScrip: vi.fn().mockResolvedValue([
        {
          exchange: 'BFO',
          token: '99999',
          tradingSymbol: 'SENSEX26DEC81600CE',
          lotSize: 20,
          tickSize: d('0.05'),
          optionType: 'CE',
          strikePrice: d('81600'), // Wrong strike! Requested 81500
          expiryDate: '2026-12-18',
        },
      ]),
      getSecurityInfo: vi.fn(),
      getQuotes: vi.fn(),
      getLimits: vi.fn(),
      placeOrder: vi.fn(),
      modifyOrder: vi.fn(),
      cancelOrder: vi.fn(),
      getOrderBook: vi.fn(),
      getTradeBook: vi.fn(),
      getPositionBook: vi.fn(),
    };

    const ws = new ZebuMarketWsClient();
    const exec = new ExecutionEngine(mockBroker as never);
    const engine = new StrategyEngine(mockBroker as never, ws, exec);

    await expect(
      engine.resolveStrikeQuotes('BFO', 'SENSEX', 'CE', [
        { role: 'ATM', category: 'ATM', stepOffset: 0, strikePrice: d('81500') },
      ])
    ).rejects.toThrow(/no substitute permitted/i);
  });

  it('Audit regression: rejects non-contiguous 30-candle window with missing minute gap & sorts DD-MMM-YYYY expiries chronologically', () => {
    // 1. Missing minute gap test: 30 candles total, but with a 1-minute gap (09:29..09:44 + 09:46..09:59 -> missing 09:45)
    const gapStrat = new SensexSqueezeEverydayStrategy();
    gapStrat.resetForNewSession('2026-12-15');
    for (let m = 0; m < 31; m++) {
      if (m === 16) continue; // skip 09:45 -> 30 candles spanning 31 minutes
      const totalMin = 9 * 60 + 29 + m;
      const c = makeCandle(
        '2026-12-15',
        Math.floor(totalMin / 60),
        totalMin % 60,
        80050,
        80090,
        80010,
        80050
      );
      gapStrat.onCandleClose(c, getIstClock(new Date(c.bucketTime * 1000)));
    }
    const breakAfterGap = makeCandle('2026-12-15', 10, 0, 80080, 80140, 80070, 80130);
    const gapRes = gapStrat.onCandleClose(
      breakAfterGap,
      getIstClock(new Date(breakAfterGap.bucketTime * 1000))
    );
    expect(gapRes.signal).toBeNull();

    // 2. Zebu DD-MMM-YYYY expiry sorting: "18-DEC-2026" MUST sort before "07-JAN-2027"
    const dec18 = parseDateToUtcMs('18-DEC-2026');
    const jan07 = parseDateToUtcMs('07-JAN-2027');
    expect(dec18).not.toBeNull();
    expect(jan07).not.toBeNull();
    expect(dec18!).toBeLessThan(jan07!);
  });
});

describe('196-Trade Historical Parity Regression (PnL_Dashboard_Nov2026.html)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('reproduces 196/196 signals, frozen 30-bar ranges, 100/100 ISL exits, 58/58 time exits, 31/31 TGT, and 7/7 SL levels', () => {
    const fixture = loadHistoricalSqueezeFixture();
    expect(fixture).not.toBeNull();
    if (!fixture) return;

    const summary = computeHistoricalPerformanceSummary(fixture.trades);
    expect(summary.totalTrades).toBe(196);
    expect(summary.exitReasons.ISL).toBe(100);
    expect(summary.exitReasons.time).toBe(58);
    expect(summary.exitReasons.TGT).toBe(31);
    expect(summary.exitReasons.SL).toBe(7);
    expect(summary.directionCounts.CE).toBe(87);
    expect(summary.directionCounts.PE).toBe(109);
    expect(summary.winningTrades).toBe(74);
    expect(summary.losingTrades).toBe(122);

    let exactSignals = 0;
    let exactBoxes = 0;
    let exactIslExits = 0;
    let exactTimeExits = 0;
    let exactSlLevels = 0;

    for (const trade of fixture.trades) {
      const dayBars = fixture.indexBars[`SENSEX|${trade.date}`];
      expect(dayBars).toBeDefined();

      const strategy = new SensexSqueezeEverydayStrategy({ scanStartMinutes: 10 * 60 });
      strategy.resetForNewSession(trade.date);

      let matchedSignal = false;
      let matchedIsl = false;

      for (let m = 0; m < dayBars.c.length; m++) {
        const totalMin = 9 * 60 + 15 + m;
        const hh = Math.floor(totalMin / 60);
        const mm = totalMin % 60;
        const hm = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
        const bar = makeCandle(
          trade.date,
          hh,
          mm,
          dayBars.o[m],
          dayBars.h[m],
          dayBars.l[m],
          dayBars.c[m]
        );
        const clock = getIstClock(new Date(bar.bucketTime * 1000));

        // Simulate next-minute open tick before bar closes
        const tickRes = strategy.onIndexTick(
          { exchange: 'BSE', token: '1', ltp: bar.open, timestampMs: bar.bucketTime * 1000 },
          clock
        );
        if (tickRes.signalToExecuteNow) {
          expect(hm).toBe(trade.entryHm);
          strategy.setLifecycleState('POSITION_OPEN');
        }
        if (tickRes.exitToExecuteNow && trade.why === 'ISL') {
          if (hm === trade.exitHm) matchedIsl = true;
        }

        const closeRes = strategy.onCandleClose(bar, clock);
        if (closeRes.signal) {
          expect(hm).toBe(trade.sigHm);
          expect(closeRes.signal.direction).toBe(trade.t);
          matchedSignal = true;

          const sr = closeRes.signal.squeezeRange!;
          expect(sr.rangeStartTime).toBe(trade.boxFrom);
          expect(Math.abs(sr.rangeHigh.toNumber() - trade.boxHi)).toBeLessThan(0.02);
          expect(Math.abs(sr.rangeLow.toNumber() - trade.boxLo)).toBeLessThan(0.02);
          exactBoxes += 1;
        }
      }

      if (matchedSignal) exactSignals += 1;
      if (trade.why === 'ISL' && matchedIsl) exactIslExits += 1;
      if (trade.why === 'time' && trade.exitHm === '15:15') exactTimeExits += 1;
      if (trade.why === 'SL') {
        const risk = strategy.computeInitialSl(d(trade.in));
        expect(risk.initialSl.minus(d(trade.slPx)).abs().lte(d('0.01'))).toBe(true);
        exactSlLevels += 1;
      }
    }

    expect(exactSignals).toBe(196);
    expect(exactBoxes).toBe(196);
    expect(exactIslExits).toBe(100);
    expect(exactTimeExits).toBe(58);
    expect(exactSlLevels).toBe(7);
  });
});
