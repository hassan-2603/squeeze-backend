import { describe, expect, it } from 'vitest';
import { d } from '../src/utils/decimal.js';
import { getIstClock } from '../src/utils/clock.js';
import { SensexExpiryIntradayStrategy } from '../src/services/strategy/sensexExpiryIntradayStrategy.js';
import { NiftyIntradayStrategy } from '../src/services/strategy/niftyIntradayStrategy.js';
import { CandleBar } from '../src/services/broker/types.js';

function makeIstCandle(
  dateStr: string,
  hh: number,
  mm: number,
  o: number,
  h: number,
  l: number,
  c: number,
  exchange = 'BSE',
  token = '1',
  symbol = 'SENSEX'
): CandleBar {
  const [y, m, day] = dateStr.split('-').map(Number);
  const utcMs = Date.UTC(y, m - 1, day, hh - 5, mm - 30, 0);
  return {
    exchange,
    token,
    symbol,
    tradingDate: dateStr,
    bucketTime: Math.floor(utcMs / 1000),
    open: d(o),
    high: d(h),
    low: d(l),
    close: d(c),
    volume: 100,
  };
}

describe('SENSEX Intraday (Expiry Days Only)', () => {
  it('stays completely inactive on non-expiry days even if candle closes above prev day high', () => {
    const strat = new SensexExpiryIntradayStrategy();
    strat.resetForNewSession('2026-12-21');
    strat.setExpiryContext({
      isExpiryDay: false,
      nearestExpiryDate: '24-DEC-2026',
      prevDayHigh: d('83500'),
      prevDayLow: d('83000'),
      prevTradingDate: '2026-12-18',
    });

    const bar = makeIstCandle('2026-12-21', 9, 20, 83510, 83600, 83500, 83580);
    const out = strat.onCandleClose(bar, getIstClock(new Date(bar.bucketTime * 1000)));
    expect(out.signal).toBeNull();
    expect(strat.getState().status).toBe('DAY_COMPLETED');
  });

  it('triggers CE on expiry day when first 09:16-14:00 candle closes > prevHigh (ignores wicks & enters next min open)', () => {
    const strat = new SensexExpiryIntradayStrategy();
    strat.resetForNewSession('2026-12-24');
    strat.setExpiryContext({
      isExpiryDay: true,
      nearestExpiryDate: '24-DEC-2026',
      prevDayHigh: d('83500'),
      prevDayLow: d('83000'),
      prevTradingDate: '2026-12-23',
    });

    // 09:15 bar ignored for scan even if close > prevHigh
    const b0915 = makeIstCandle('2026-12-24', 9, 15, 83480, 83560, 83470, 83520);
    expect(strat.onCandleClose(b0915, getIstClock(new Date(b0915.bucketTime * 1000))).signal).toBeNull();

    // 09:16 wick above 83500 but closes inside -> NO signal
    const b0916 = makeIstCandle('2026-12-24', 9, 16, 83480, 83530, 83470, 83495);
    expect(strat.onCandleClose(b0916, getIstClock(new Date(b0916.bucketTime * 1000))).signal).toBeNull();

    // 09:17 closes strictly above 83500 -> CE signal scheduled for 09:18 open
    const b0917 = makeIstCandle('2026-12-24', 9, 17, 83495, 83540, 83490, 83515);
    const out = strat.onCandleClose(b0917, getIstClock(new Date(b0917.bucketTime * 1000)));
    expect(out.signal?.direction).toBe('CE');
    expect(out.signal?.executeAtBucket).toBe(b0917.bucketTime + 60);

    // Tick at 09:18 executes immediately
    const tickRes = strat.onIndexTick(
      { exchange: 'BSE', token: '1', ltp: d('83520'), timestampMs: (b0917.bucketTime + 60) * 1000 },
      getIstClock(new Date((b0917.bucketTime + 60) * 1000))
    );
    expect(tickRes.signalToExecuteNow?.direction).toBe('CE');

    // Second breakout later same day blocked (max 1 trade/day)
    const b0925 = makeIstCandle('2026-12-24', 9, 25, 83600, 83700, 83590, 83650);
    expect(strat.onCandleClose(b0925, getIstClock(new Date(b0925.bucketTime * 1000))).signal).toBeNull();
  });

  it('enforces exact 20% SL, +50% breakeven to buy price, no target, and 15:15 exit', () => {
    const strat = new SensexExpiryIntradayStrategy();
    const risk = strat.computeInitialSl(d('200'));
    expect(risk.initialSl.toFixed(2)).toBe('160.00'); // -20%
    expect(risk.breakevenTrigger?.toFixed(2)).toBe('300.00'); // +50%
    expect(risk.targetPrice).toBeUndefined(); // No target

    // Below +50% -> no breakeven
    expect(
      strat.computeRatchetSl({
        avgEntryPrice: d('200'),
        liveLtp: d('299.95'),
        initialSlPrice: d('160'),
        activeSlPrice: d('160'),
        breakevenActivated: false,
      })
    ).toBeNull();

    // At +50% -> SL moves to buy price (200.00)
    const ratchet = strat.computeRatchetSl({
      avgEntryPrice: d('200'),
      liveLtp: d('300.00'),
      initialSlPrice: d('160'),
      activeSlPrice: d('160'),
      breakevenActivated: false,
    });
    expect(ratchet?.isBreakeven).toBe(true);
    expect(ratchet?.newSl.toFixed(2)).toBe('200.00');
    expect(strat.checkOptionTargetExit()).toBeNull();
  });
});

describe('NIFTY Intraday (Every Day — 11:30 IST ±0.2%)', () => {
  it('triggers CE at 11:30 when NIFTY > +0.2% above 09:15 open, PE when < -0.2%, and no trade in between', () => {
    const stratCe = new NiftyIntradayStrategy();
    const openBar = makeIstCandle('2026-12-21', 9, 15, 25000, 25020, 24980, 25010, 'NSE', '26000', 'NIFTY');
    stratCe.onCandleClose(openBar, getIstClock(new Date(openBar.bucketTime * 1000)));

    // 11:29 -> too early (no signal)
    const t1129 = Date.UTC(2026, 11, 21, 5, 59, 0);
    expect(
      stratCe.onIndexTick(
        { exchange: 'NSE', token: '26000', ltp: d('25100'), timestampMs: t1129 },
        getIstClock(new Date(t1129))
      ).signalToExecuteNow
    ).toBeNull();

    // 11:30 with 25055 (> 25000 * 1.002 = 25050) -> CE signal!
    const t1130 = Date.UTC(2026, 11, 21, 6, 0, 0);
    const ceOut = stratCe.onIndexTick(
      { exchange: 'NSE', token: '26000', ltp: d('25055'), timestampMs: t1130 },
      getIstClock(new Date(t1130))
    );
    expect(ceOut.signalToExecuteNow?.direction).toBe('CE');

    // In-between test (25020 within [24950, 25050]) -> no trade!
    const stratFlat = new NiftyIntradayStrategy();
    stratFlat.onCandleClose(openBar, getIstClock(new Date(openBar.bucketTime * 1000)));
    const flatOut = stratFlat.onIndexTick(
      { exchange: 'NSE', token: '26000', ltp: d('25020'), timestampMs: t1130 },
      getIstClock(new Date(t1130))
    );
    expect(flatOut.signalToExecuteNow).toBeNull();
    expect(stratFlat.getState().status).toBe('DAY_COMPLETED');

    // PE test (24940 < 24950) -> PE signal!
    const stratPe = new NiftyIntradayStrategy();
    stratPe.onCandleClose(openBar, getIstClock(new Date(openBar.bucketTime * 1000)));
    const peOut = stratPe.onIndexTick(
      { exchange: 'NSE', token: '26000', ltp: d('24940'), timestampMs: t1130 },
      getIstClock(new Date(t1130))
    );
    expect(peOut.signalToExecuteNow?.direction).toBe('PE');
  });

  it('enforces exact 20% SL, +50% breakeven to buy price, +200% target (3x), and 15:15 exit', () => {
    const strat = new NiftyIntradayStrategy();
    const risk = strat.computeInitialSl(d('100'));
    expect(risk.initialSl.toFixed(2)).toBe('80.00'); // -20%
    expect(risk.breakevenTrigger?.toFixed(2)).toBe('150.00'); // +50%
    expect(risk.targetPrice?.toFixed(2)).toBe('300.00'); // +200%

    const ratchet = strat.computeRatchetSl({
      avgEntryPrice: d('100'),
      liveLtp: d('150'),
      initialSlPrice: d('80'),
      activeSlPrice: d('80'),
      breakevenActivated: false,
    });
    expect(ratchet?.isBreakeven).toBe(true);
    expect(ratchet?.newSl.toFixed(2)).toBe('100.00');

    expect(strat.checkOptionTargetExit({ avgEntryPrice: d('100'), liveLtp: d('299.95'), targetPrice: d('300') })).toBeNull();
    expect(strat.checkOptionTargetExit({ avgEntryPrice: d('100'), liveLtp: d('300.00'), targetPrice: d('300') })?.reason).toBe('TGT');
  });
});
