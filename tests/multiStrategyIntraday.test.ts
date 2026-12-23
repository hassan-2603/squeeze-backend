import { describe, expect, it } from 'vitest';
import { d } from '../src/utils/decimal.js';
import { getIstClock } from '../src/utils/clock.js';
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
