import { describe, it, expect, vi, beforeEach } from 'vitest';
import { d } from '../src/utils/decimal.js';
import { getIstClock } from '../src/utils/clock.js';
import { PluggableStrategy } from '../src/services/strategy/placeholderStrategy.js';
import { CalendarService } from '../src/services/calendar/calendarService.js';
import { prisma } from '../src/db/prisma.js';

describe('Pluggable Strategy Engine & Trade Calendar Persistence', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('captures Opening Reference, computes Initial SL & Breakeven ratchet, and enforces 15:20 IST time exit', () => {
    const strategy = new PluggableStrategy();
    strategy.resetForNewSession('2026-12-15');

    // 09:16:00 IST = 03:46:00 UTC
    const openClock = getIstClock(new Date('2026-12-15T03:46:00.000Z'));
    strategy.onCandleClose(
      {
        exchange: 'BSE',
        token: '1',
        symbol: 'SENSEX',
        tradingDate: '2026-12-15',
        bucketTime: 1797306300,
        open: d('81500'),
        high: d('81560'),
        low: d('81480'),
        close: d('81540'),
        volume: 1000,
      },
      openClock
    );

    expect(strategy.getState().openingReference?.toFixed(2)).toBe('81500.00');

    // Initial SL (-20%) and Breakeven trigger (+20%)
    const levels = strategy.computeInitialSl(d('250'));
    expect(levels.initialSl.toFixed(2)).toBe('200.00');
    expect(levels.breakevenTrigger?.toFixed(2)).toBe('300.00');

    // Before +20%, no ratchet
    expect(
      strategy.computeRatchetSl({
        avgEntryPrice: d('250'),
        liveLtp: d('295'),
        initialSlPrice: d('200'),
        activeSlPrice: d('200'),
        breakevenActivated: false,
      })
    ).toBeNull();

    // At +20% (₹300), ratchets SL to Breakeven (₹250)
    const ratchet = strategy.computeRatchetSl({
      avgEntryPrice: d('250'),
      liveLtp: d('300'),
      initialSlPrice: d('200'),
      activeSlPrice: d('200'),
      breakevenActivated: false,
    });
    expect(ratchet).not.toBeNull();
    expect(ratchet?.isBreakeven).toBe(true);
    expect(ratchet?.newSl.toFixed(2)).toBe('250.00');

    // Time exit checks in IST
    const beforeExit = getIstClock(new Date('2026-12-15T09:49:59.000Z')); // 15:19:59 IST
    const atExit = getIstClock(new Date('2026-12-15T09:50:00.000Z')); // 15:20:00 IST
    expect(strategy.shouldTimeExit(beforeExit)).toBe(false);
    expect(strategy.shouldTimeExit(atExit)).toBe(true);
  });

  it('aggregates Combined Net P&L and Profit/Loss/No-Trade/Blocked day counts accurately from PostgreSQL', async () => {
    vi.spyOn(prisma.tradingSession, 'findMany').mockResolvedValue([
      { dayStatus: 'PROFIT', netPnl: d('4250.50') },
      { dayStatus: 'LOSS', netPnl: d('-1120.25') },
      { dayStatus: 'PROFIT', netPnl: d('2800.00') },
      { dayStatus: 'NO_TRADE', netPnl: d('0') },
      { dayStatus: 'BLOCKED', netPnl: d('0') },
    ] as never);

    const cal = new CalendarService();
    const summary = await cal.getAllTimeSummary();

    expect(summary.combinedNetPnl).toBe('5930.25');
    expect(summary.totalDays).toBe(5);
    expect(summary.profitDays).toBe(2);
    expect(summary.lossDays).toBe(1);
    expect(summary.noTradeDays).toBe(1);
    expect(summary.blockedDays).toBe(1);
  });
});
