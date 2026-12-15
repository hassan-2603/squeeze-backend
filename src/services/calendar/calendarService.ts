import { prisma } from '../../db/prisma.js';
import { d } from '../../utils/decimal.js';

export interface CalendarAllTimeSummary {
  combinedNetPnl: string;
  totalDays: number;
  profitDays: number;
  lossDays: number;
  noTradeDays: number;
  blockedDays: number;
}

export interface CalendarDayTile {
  tradingDate: string;
  dayStatus: string;
  netPnl: string;
  grossPnl: string;
  totalCharges: string;
  roiPercent: string;
  tradeCount: number;
}

export class CalendarService {
  /**
   * Computes all-time Combined Net P&L and day counts across EVERY recorded trading day
   * in PostgreSQL (permanently preserved across restarts & future config changes).
   */
  async getAllTimeSummary(): Promise<CalendarAllTimeSummary> {
    const sessions = await prisma.tradingSession.findMany({
      select: {
        dayStatus: true,
        netPnl: true,
      },
    });

    let combinedNet = d(0);
    let profitDays = 0;
    let lossDays = 0;
    let noTradeDays = 0;
    let blockedDays = 0;

    for (const s of sessions) {
      combinedNet = combinedNet.plus(d(s.netPnl));
      if (s.dayStatus === 'PROFIT') profitDays += 1;
      else if (s.dayStatus === 'LOSS') lossDays += 1;
      else if (s.dayStatus === 'BLOCKED') blockedDays += 1;
      else noTradeDays += 1;
    }

    return {
      combinedNetPnl: combinedNet.toFixed(2),
      totalDays: sessions.length,
      profitDays,
      lossDays,
      noTradeDays,
      blockedDays,
    };
  }

  /**
   * Returns all calendar day tiles for a given YYYY-MM month.
   */
  async getMonthCalendar(year: number, month: number): Promise<{
    summary: CalendarAllTimeSummary;
    year: number;
    month: number;
    days: CalendarDayTile[];
  }> {
    const mm = String(month).padStart(2, '0');
    const prefix = `${year}-${mm}-`;

    const [summary, sessions] = await Promise.all([
      this.getAllTimeSummary(),
      prisma.tradingSession.findMany({
        where: {
          tradingDate: { startsWith: prefix },
        },
        include: {
          _count: { select: { trades: true } },
        },
        orderBy: { tradingDate: 'asc' },
      }),
    ]);

    return {
      summary,
      year,
      month,
      days: sessions.map((s) => ({
        tradingDate: s.tradingDate,
        dayStatus: s.dayStatus,
        netPnl: d(s.netPnl).toFixed(2),
        grossPnl: d(s.grossPnl).toFixed(2),
        totalCharges: d(s.totalCharges).toFixed(2),
        roiPercent: d(s.roiPercent).toFixed(2),
        tradeCount: s._count.trades,
      })),
    };
  }

  /**
   * Full Daily Trade Details for any selected trading date (YYYY-MM-DD).
   */
  async getDailyDetails(tradingDate: string) {
    const session = await prisma.tradingSession.findUnique({
      where: { tradingDate },
      include: {
        trades: { orderBy: { entryTime: 'asc' } },
        orders: { orderBy: { createdAt: 'asc' } },
        positions: { orderBy: { entryTime: 'asc' } },
      },
    });

    if (!session) return null;

    return {
      tradingDate: session.tradingDate,
      dayStatus: session.dayStatus,
      accountSnapshot: {
        startingCapital: d(session.startingCapital).toFixed(2),
        allocationMode: session.allocationMode,
        allocatedCapital: d(session.allocatedCapital).toFixed(2),
        usedCapital: d(session.usedCapital).toFixed(2),
      },
      strategyAndSignal: {
        openingReference: session.openingReference ? d(session.openingReference).toFixed(2) : null,
        strategyStatus: session.strategyStatus,
        signalSummary: session.signalSummary,
        triggerSummary: session.triggerSummary,
        notes: session.notes,
      },
      financialResults: {
        grossPnl: d(session.grossPnl).toFixed(2),
        brokerage: d(session.brokerage).toFixed(2),
        exchangeCharges: d(session.exchangeCharges).toFixed(2),
        taxes: d(session.taxes).toFixed(2),
        totalCharges: d(session.totalCharges).toFixed(2),
        netPnl: d(session.netPnl).toFixed(2),
        roiPercent: d(session.roiPercent).toFixed(2),
      },
      trades: session.trades.map((t) => ({
        id: t.id,
        tradingSymbol: t.tradingSymbol,
        exchange: t.exchange,
        direction: t.direction,
        strikeRole: t.strikeRole,
        lotSize: t.lotSize,
        requestedLots: t.requestedLots,
        filledLots: t.filledLots,
        quantity: t.quantity,
        entryOrderIds: t.entryOrderIds,
        exitOrderIds: t.exitOrderIds,
        avgEntryPrice: d(t.avgEntryPrice).toFixed(2),
        avgExitPrice: d(t.avgExitPrice).toFixed(2),
        initialSl: d(t.initialSl).toFixed(2),
        breakevenPrice: t.breakevenPrice ? d(t.breakevenPrice).toFixed(2) : null,
        finalSl: d(t.finalSl).toFixed(2),
        entryTime: t.entryTime.toISOString(),
        exitTime: t.exitTime.toISOString(),
        exitReason: t.exitReason,
        grossPnl: d(t.grossPnl).toFixed(2),
        brokerage: d(t.brokerage).toFixed(2),
        exchangeCharges: d(t.exchangeCharges).toFixed(2),
        taxes: d(t.taxes).toFixed(2),
        totalCharges: d(t.totalCharges).toFixed(2),
        netPnl: d(t.netPnl).toFixed(2),
      })),
    };
  }
}

export const calendarService = new CalendarService();
