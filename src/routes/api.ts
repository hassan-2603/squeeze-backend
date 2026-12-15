import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { prisma } from '../db/prisma.js';
import { encryptSecret } from '../utils/crypto.js';
import { d } from '../utils/decimal.js';
import { getIstClock, getIstDateString } from '../utils/clock.js';
import { ZebuMyntClient } from '../services/broker/zebuClient.js';
import { ZebuMarketWsClient } from '../services/broker/zebuWsClient.js';
import {
  ALLOWED_STRIKE_COUNTS,
  buildStrikePattern,
  calculateCapitalAllocation,
  computeAtmStrike,
  StrikeCount,
} from '../services/allocation/capitalAllocator.js';
import { ExecutionEngine } from '../services/execution/executionEngine.js';
import { ReconciliationService } from '../services/execution/reconciliationService.js';
import { StrategyEngine } from '../services/strategy/strategyEngine.js';
import {
  computeHistoricalPerformanceSummary,
  loadHistoricalSqueezeFixture,
} from '../services/strategy/historicalReferenceService.js';
import { calendarService } from '../services/calendar/calendarService.js';
import { executionLogger } from '../services/logging/executionLogger.js';

export interface ApiDependencies {
  zebuClient: ZebuMyntClient;
  wsClient: ZebuMarketWsClient;
  executionEngine: ExecutionEngine;
  reconciliationService: ReconciliationService;
  strategyEngine: StrategyEngine;
  broadcastState: () => void;
}

const updateSettingsSchema = z.object({
  allocationMode: z.enum(['FIXED_LOTS', 'FIXED_PREMIUM']).optional(),
  fixedLots: z.number().int().min(1).max(500).optional(),
  capitalPercent: z.number().min(0.1).max(100).optional(),
  multiStrikeEnabled: z.boolean().optional(),
  strikeCount: z
    .number()
    .int()
    .refine((v) => (ALLOWED_STRIKE_COUNTS as readonly number[]).includes(v), {
      message: 'Strike count must be one of 1, 2, 3, 5, 7, 9, 11',
    })
    .optional(),
  tradingMode: z.enum(['LIVE_AUTO', 'LIVE_MANUAL']).optional(),
  exchange: z.enum(['BFO', 'NFO', 'MCX']).optional(),
  underlyingExchange: z.string().min(2).max(10).optional(),
  underlyingSymbol: z.string().min(2).max(20).optional(),
  underlyingToken: z.string().min(1).max(20).optional(),
  strikeStep: z.number().int().min(10).max(500).optional(),
  confirmedLotSize: z.number().int().min(1).max(1000).optional(),
  entryBufferPercent: z.number().min(0).max(10).optional(),
  strategyConfirmations: z.record(z.unknown()).optional(),
});

const oauthConnectSchema = z.object({
  clientId: z.string().trim().min(1, 'Client ID / User ID is required'),
  oauthClientId: z.string().trim().optional(),
  apiSecret: z.string().trim().min(1).optional(),
  secretKey: z.string().trim().min(1).optional(),
  appKey: z.string().trim().optional(),
  code: z.string().trim().min(1, 'Authorization Code is required'),
});

export function createApiRouter(deps: ApiDependencies): Router {
  const router = Router();
  const { zebuClient, wsClient, executionEngine, reconciliationService, strategyEngine, broadcastState } = deps;

  // Health check
  router.get('/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      clock: getIstClock(),
      zebuAuthenticated: zebuClient.isAuthenticated(),
      marketFeed: wsClient.getFeedHealth(),
    });
  });

  // 1. DASHBOARD
  router.get('/dashboard', async (_req: Request, res: Response) => {
    try {
      const clock = getIstClock();
      const [config, brokerSession, todaySession, openPositions, candles, logs] = await Promise.all([
        strategyEngine.getOrCreateConfig(),
        prisma.brokerSession.findFirst({ where: { isActive: true }, orderBy: { updatedAt: 'desc' } }),
        prisma.tradingSession.findUnique({ where: { tradingDate: clock.tradingDate } }),
        prisma.position.findMany({
          where: { status: { in: ['OPEN', 'CLOSING'] } },
          orderBy: { entryTime: 'asc' },
        }),
        prisma.candle.findMany({
          where: {
            tradingDate: clock.tradingDate,
            exchange: configExchangeFallback(wsClient),
          },
          orderBy: { bucketTime: 'asc' },
          take: 450,
        }).catch(() => []),
        prisma.executionLog.findMany({
          orderBy: { createdAt: 'desc' },
          take: 80,
        }),
      ]);

      const indexTick = wsClient.getLatestTick(config.underlyingExchange, config.underlyingToken);
      const strategyState = strategyEngine.getStrategy().getState();

      const serializedPositions = openPositions.map((p) => {
        const liveTick = wsClient.getLatestTick(p.exchange, p.token);
        const ltp = liveTick ? liveTick.ltp : d(p.liveLtp);
        const avgEntry = d(p.avgEntryPrice);
        const unrealized = ltp.minus(avgEntry).mul(p.quantity);
        return {
          id: p.id,
          exchange: p.exchange,
          token: p.token,
          tradingSymbol: p.tradingSymbol,
          strikePrice: d(p.strikePrice).toFixed(2),
          optionType: p.optionType,
          expiryDate: p.expiryDate,
          strikeRole: p.strikeRole,
          lotSize: p.lotSize,
          requestedLots: p.requestedLots,
          filledLots: p.filledLots,
          quantity: p.quantity,
          avgEntryPrice: avgEntry.toFixed(2),
          liveLtp: ltp.toFixed(2),
          initialSlPrice: d(p.initialSlPrice).toFixed(2),
          activeSlPrice: d(p.activeSlPrice).toFixed(2),
          targetPrice: p.targetPrice ? d(p.targetPrice).toFixed(2) : null,
          breakevenTriggerPrice: p.breakevenTriggerPrice ? d(p.breakevenTriggerPrice).toFixed(2) : null,
          breakevenActivated: p.breakevenActivated,
          status: p.status,
          unrealizedPnl: unrealized.toFixed(2),
        };
      });

      const combinedUnrealized = serializedPositions.reduce(
        (acc, p) => acc.plus(d(p.unrealizedPnl)),
        d(0)
      );

      const primaryPos = serializedPositions[0] ?? null;

      res.json({
        clock,
        tradingMode: config.tradingMode,
        entriesEnabled: config.entriesEnabled,
        sessionLocked: config.sessionLocked,
        zebuStatus: brokerSession?.status ?? 'DISCONNECTED',
        availableMargin: brokerSession ? d(brokerSession.availableMargin).toFixed(2) : '0.00',
        marketFeed: wsClient.getFeedHealth(),
        underlying: {
          exchange: config.underlyingExchange,
          symbol: config.underlyingSymbol,
          token: config.underlyingToken,
          ltp: indexTick ? indexTick.ltp.toFixed(2) : null,
        },
        kpis: {
          indexLtp: indexTick ? indexTick.ltp.toFixed(2) : null,
          openingReference: strategyState.openingReference
            ? strategyState.openingReference.toFixed(2)
            : todaySession?.openingReference
              ? d(todaySession.openingReference).toFixed(2)
              : null,
          strategyTriggers: strategyState.triggerSummary,
          strategyStatus: strategyState.status,
          positionCount: serializedPositions.length,
          optionEntry: primaryPos ? primaryPos.avgEntryPrice : null,
          optionLtp: primaryPos ? primaryPos.liveLtp : null,
          initialSl: primaryPos ? primaryPos.initialSlPrice : null,
          activeSl: primaryPos ? primaryPos.activeSlPrice : null,
          targetPrice: primaryPos ? primaryPos.targetPrice : null,
          combinedUnrealizedPnl: combinedUnrealized.toFixed(2),
          realizedDailyPnl: todaySession ? d(todaySession.netPnl).toFixed(2) : '0.00',
        },
        squeezeRange: strategyState.activeSqueezeRange
          ? {
              rangeStartTime: strategyState.activeSqueezeRange.rangeStartTime,
              rangeEndTime: strategyState.activeSqueezeRange.rangeEndTime,
              rangeHigh: Number(strategyState.activeSqueezeRange.rangeHigh.toFixed(2)),
              rangeLow: Number(strategyState.activeSqueezeRange.rangeLow.toFixed(2)),
              rangeWidth: strategyState.activeSqueezeRange.rangeWidth.toFixed(2),
              referenceLevel: strategyState.activeSqueezeRange.referenceLevel.toFixed(2),
              squeezeThreshold: strategyState.activeSqueezeRange.squeezeThreshold.toFixed(2),
              signalCandleTime: strategyState.activeSqueezeRange.signalCandleTime,
              entryTargetTime: strategyState.activeSqueezeRange.entryTargetTime,
            }
          : null,
        positions: serializedPositions,
        candles: candles.map((c) => ({
          time: c.bucketTime,
          open: Number(d(c.open).toFixed(2)),
          high: Number(d(c.high).toFixed(2)),
          low: Number(d(c.low).toFixed(2)),
          close: Number(d(c.close).toFixed(2)),
          volume: Number(c.volume),
        })),
        markers: strategyState.markers,
        logs: logs.map((l) => ({
          id: l.id,
          level: l.level,
          category: l.category,
          message: l.message,
          createdAt: l.createdAt.toISOString(),
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load dashboard' });
    }
  });

  // Strategy Controls
  router.post('/controls/enable-entries', async (_req: Request, res: Response) => {
    try {
      const updated = await prisma.tradingConfig.upsert({
        where: { id: 1 },
        update: { entriesEnabled: true, sessionLocked: true },
        create: { id: 1, entriesEnabled: true, sessionLocked: true },
      });
      await executionLogger.strategy(
        'CONTROLS',
        'Entries ENABLED. Session Trade Allocation Mode is now LOCKED.'
      );
      broadcastState();
      res.json({ ok: true, entriesEnabled: updated.entriesEnabled, sessionLocked: updated.sessionLocked });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to enable entries' });
    }
  });

  router.post('/controls/disable-entries', async (_req: Request, res: Response) => {
    try {
      const updated = await prisma.tradingConfig.upsert({
        where: { id: 1 },
        update: { entriesEnabled: false, sessionLocked: false },
        create: { id: 1, entriesEnabled: false, sessionLocked: false },
      });
      await executionLogger.strategy(
        'CONTROLS',
        'New Entries DISABLED. Session config unlocked without closing open positions.'
      );
      broadcastState();
      res.json({ ok: true, entriesEnabled: updated.entriesEnabled, sessionLocked: updated.sessionLocked });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to disable entries' });
    }
  });

  router.post('/controls/reconcile', async (_req: Request, res: Response) => {
    try {
      if (!zebuClient.isAuthenticated()) {
        res.status(400).json({ error: 'Zebu MYNT account is not connected.' });
        return;
      }
      const summary = await reconciliationService.reconcileNow();
      broadcastState();
      res.json({ ok: true, summary });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Reconciliation failed' });
    }
  });

  router.post('/controls/emergency-stop', async (_req: Request, res: Response) => {
    try {
      const result = await strategyEngine.emergencyStopAll();
      broadcastState();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Emergency stop failed' });
    }
  });

  // Close individual open strike leg safely
  router.post('/positions/:id/close', async (req: Request, res: Response) => {
    try {
      const result = await executionEngine.exitPositionSafely({
        positionId: String(req.params.id),
        purpose: 'MANUAL_EXIT',
        reason: 'OPERATOR_MANUAL_CLOSE',
      });
      broadcastState();
      res.json({
        ok: true,
        ...result,
        exitPrice: result.exitPrice.toFixed(2),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Close position failed' });
    }
  });

  // 2. STRATEGY SPECIFICATION (Read-only)
  router.get('/strategy', (_req: Request, res: Response) => {
    const strategy = strategyEngine.getStrategy();
    const state = strategy.getState();
    res.json({
      specification: strategy.getSpecification(),
      runtimeState: {
        status: state.status,
        openingReference: state.openingReference ? state.openingReference.toFixed(2) : null,
        triggerSummary: state.triggerSummary,
        tradesTakenToday: state.tradesTakenToday,
        activeSqueezeRange: state.activeSqueezeRange
          ? {
              rangeStartTime: state.activeSqueezeRange.rangeStartTime,
              rangeEndTime: state.activeSqueezeRange.rangeEndTime,
              rangeHigh: state.activeSqueezeRange.rangeHigh.toFixed(2),
              rangeLow: state.activeSqueezeRange.rangeLow.toFixed(2),
              rangeWidth: state.activeSqueezeRange.rangeWidth.toFixed(2),
              referenceLevel: state.activeSqueezeRange.referenceLevel.toFixed(2),
              squeezeThreshold: state.activeSqueezeRange.squeezeThreshold.toFixed(2),
              signalCandleTime: state.activeSqueezeRange.signalCandleTime,
              entryTargetTime: state.activeSqueezeRange.entryTargetTime,
            }
          : null,
        activeSignal: state.activeSignal
          ? {
              ...state.activeSignal,
              triggerPrice: state.activeSignal.triggerPrice.toFixed(2),
            }
          : null,
      },
    });
  });

  // Read-only Historical Reference Ledger (196 trades from PnL_Dashboard_Nov2026.html)
  router.get('/strategy/historical-ledger', (_req: Request, res: Response) => {
    const fixture = loadHistoricalSqueezeFixture();
    if (!fixture) {
      res.json({
        available: false,
        summary: null,
        trades: [],
        skipped: [],
      });
      return;
    }
    res.json({
      available: true,
      params: fixture.params,
      summary: computeHistoricalPerformanceSummary(fixture.trades),
      trades: fixture.trades,
      skipped: fixture.skipped,
    });
  });

  // 3. TRADE CALENDAR
  router.get('/calendar', async (req: Request, res: Response) => {
    try {
      const now = getIstClock();
      const [defaultYear, defaultMonth] = now.tradingDate.split('-').map(Number);
      const year = Number(req.query.year ?? defaultYear);
      const month = Number(req.query.month ?? defaultMonth);
      const data = await calendarService.getMonthCalendar(year, month);
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Calendar load failed' });
    }
  });

  router.get('/calendar/day/:date', async (req: Request, res: Response) => {
    try {
      const details = await calendarService.getDailyDetails(String(req.params.date));
      if (!details) {
        res.status(404).json({ error: 'No trading session recorded for this date.' });
        return;
      }
      res.json(details);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Daily details load failed' });
    }
  });

  // 4. TRADE HISTORY
  router.get('/trades', async (_req: Request, res: Response) => {
    try {
      const trades = await prisma.tradeRecord.findMany({
        orderBy: { exitTime: 'desc' },
        take: 500,
      });
      res.json({
        trades: trades.map((t) => ({
          id: t.id,
          tradingDate: t.tradingDate,
          exchange: t.exchange,
          tradingSymbol: t.tradingSymbol,
          direction: t.direction,
          strikeRole: t.strikeRole,
          lotSize: t.lotSize,
          requestedLots: t.requestedLots,
          filledLots: t.filledLots,
          quantity: t.quantity,
          avgEntryPrice: d(t.avgEntryPrice).toFixed(2),
          avgExitPrice: d(t.avgExitPrice).toFixed(2),
          exitReason: t.exitReason,
          grossPnl: d(t.grossPnl).toFixed(2),
          totalCharges: d(t.totalCharges).toFixed(2),
          netPnl: d(t.netPnl).toFixed(2),
          entryTime: t.entryTime.toISOString(),
          exitTime: t.exitTime.toISOString(),
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Trade history failed' });
    }
  });

  // 5. ORDER BOOK
  router.get('/orders', async (_req: Request, res: Response) => {
    try {
      const orders = await prisma.orderSlice.findMany({
        orderBy: { createdAt: 'desc' },
        take: 500,
      });
      res.json({
        orders: orders.map((o) => ({
          id: o.id,
          mode: o.mode,
          exchange: o.exchange,
          tradingSymbol: o.tradingSymbol,
          side: o.side,
          purpose: o.purpose,
          orderType: o.orderType,
          filledQty: o.filledQty,
          requestedQty: o.requestedQty,
          limitPrice: o.limitPrice ? d(o.limitPrice).toFixed(2) : null,
          triggerPrice: o.triggerPrice ? d(o.triggerPrice).toFixed(2) : null,
          avgFillPrice: o.avgFillPrice ? d(o.avgFillPrice).toFixed(2) : null,
          status: o.status,
          brokerOrderId: o.brokerOrderId,
          rejectionReason: o.rejectionReason,
          createdAt: o.createdAt.toISOString(),
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Order book failed' });
    }
  });

  // 6. SETTINGS + LIVE ALLOCATION PREVIEW
  router.get('/settings', async (_req: Request, res: Response) => {
    try {
      const [config, brokerSession] = await Promise.all([
        strategyEngine.getOrCreateConfig(),
        prisma.brokerSession.findFirst({ where: { isActive: true }, orderBy: { updatedAt: 'desc' } }),
      ]);

      res.json({
        config: {
          allocationMode: config.allocationMode,
          fixedLots: config.fixedLots,
          capitalPercent: Number(d(config.capitalPercent).toFixed(2)),
          multiStrikeEnabled: config.multiStrikeEnabled,
          strikeCount: config.strikeCount,
          tradingMode: config.tradingMode,
          exchange: config.exchange,
          underlyingExchange: config.underlyingExchange,
          underlyingSymbol: config.underlyingSymbol,
          underlyingToken: config.underlyingToken,
          strikeStep: config.strikeStep,
          confirmedLotSize: config.confirmedLotSize,
          lotSizeVerifiedAt: config.lotSizeVerifiedAt?.toISOString() ?? null,
          entryBufferPercent: Number(d(config.entryBufferPercent).toFixed(2)),
          entriesEnabled: config.entriesEnabled,
          sessionLocked: config.sessionLocked,
          strategyConfirmations: config.strategyConfirmations,
        },
        broker: {
          status: brokerSession?.status ?? 'DISCONNECTED',
          availableMargin: brokerSession ? d(brokerSession.availableMargin).toFixed(2) : '0.00',
          lastMarginSyncAt: brokerSession?.lastMarginSyncAt?.toISOString() ?? null,
        },
        allowedStrikeCounts: ALLOWED_STRIKE_COUNTS,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Settings load failed' });
    }
  });

  router.put('/settings', async (req: Request, res: Response) => {
    try {
      const parsed = updateSettingsSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });
        return;
      }

      const current = await strategyEngine.getOrCreateConfig();
      const input = parsed.data;

      if (
        current.sessionLocked &&
        ((input.allocationMode && input.allocationMode !== current.allocationMode) ||
          (input.capitalPercent !== undefined &&
            !d(input.capitalPercent).eq(d(current.capitalPercent))))
      ) {
        res.status(409).json({
          error:
            'Trade Allocation Mode and % of Fund Cap are locked for the active session. Click "Disable New Entries" to unlock.',
        });
        return;
      }

      const updated = await prisma.tradingConfig.update({
        where: { id: 1 },
        data: {
          allocationMode: input.allocationMode ?? current.allocationMode,
          fixedLots: input.fixedLots ?? current.fixedLots,
          capitalPercent:
            input.capitalPercent !== undefined
              ? d(input.capitalPercent).toFixed(2)
              : current.capitalPercent,
          multiStrikeEnabled: input.multiStrikeEnabled ?? current.multiStrikeEnabled,
          strikeCount: input.strikeCount ?? current.strikeCount,
          tradingMode: input.tradingMode ?? current.tradingMode,
          exchange: input.exchange ?? current.exchange,
          underlyingExchange: input.underlyingExchange ?? current.underlyingExchange,
          underlyingSymbol: input.underlyingSymbol ?? current.underlyingSymbol,
          underlyingToken: input.underlyingToken ?? current.underlyingToken,
          strikeStep: input.strikeStep ?? current.strikeStep,
          confirmedLotSize: input.confirmedLotSize ?? current.confirmedLotSize,
          entryBufferPercent:
            input.entryBufferPercent !== undefined
              ? d(input.entryBufferPercent).toFixed(2)
              : current.entryBufferPercent,
          strategyConfirmations:
            input.strategyConfirmations !== undefined
              ? (input.strategyConfirmations as object)
              : (current.strategyConfirmations as object),
        },
      });

      wsClient.setTrackedIndex(
        updated.underlyingExchange,
        updated.underlyingToken,
        updated.underlyingSymbol
      );

      await executionLogger.info(
        'SETTINGS',
        `Settings saved: mode=${updated.allocationMode}, cap=${d(updated.capitalPercent).toFixed(0)}%, multiStrike=${updated.multiStrikeEnabled ? updated.strikeCount : 1}, tradingMode=${updated.tradingMode}`
      );
      broadcastState();
      res.json({ ok: true, config: updated });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Settings update failed' });
    }
  });

  router.post('/settings/verify-lot-size', async (_req: Request, res: Response) => {
    try {
      if (!zebuClient.isAuthenticated()) {
        res.status(400).json({ error: 'Connect your Zebu MYNT account first to verify live exchange lot size.' });
        return;
      }
      const config = await strategyEngine.getOrCreateConfig();
      const scrips = await zebuClient.searchScrip(config.exchange, config.underlyingSymbol);
      const optionContract = scrips.find((s) => s.optionType === 'CE' || s.optionType === 'PE') ?? scrips[0];
      if (!optionContract) {
        res.status(404).json({ error: `No ${config.exchange} contracts found for ${config.underlyingSymbol}.` });
        return;
      }

      const secInfo = await zebuClient.getSecurityInfo(optionContract.exchange, optionContract.token);
      const updated = await prisma.tradingConfig.update({
        where: { id: 1 },
        data: {
          confirmedLotSize: secInfo.lotSize,
          lotSizeVerifiedAt: new Date(),
        },
      });

      await executionLogger.info(
        'INSTRUMENT_MASTER',
        `Verified live lot size for ${secInfo.tradingSymbol}: lotSize=${secInfo.lotSize}, frzqty=${secInfo.freezeQty}, tick=₹${secInfo.tickSize.toFixed(2)}`
      );

      res.json({
        ok: true,
        confirmedLotSize: updated.confirmedLotSize,
        freezeQty: secInfo.freezeQty,
        sampleSymbol: secInfo.tradingSymbol,
        verifiedAt: updated.lotSizeVerifiedAt?.toISOString(),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Lot size verification failed' });
    }
  });

  router.get('/settings/allocation-preview', async (req: Request, res: Response) => {
    try {
      if (!zebuClient.isAuthenticated()) {
        res.status(400).json({
          error: 'Connect Zebu MYNT account to compute Live Allocation Preview from real balance and live quotes.',
        });
        return;
      }

      const direction = req.query.direction === 'PE' ? 'PE' : 'CE';
      const config = await strategyEngine.getOrCreateConfig();

      const [limits, indexQuote] = await Promise.all([
        zebuClient.getLimits(),
        zebuClient.getQuotes(config.underlyingExchange, config.underlyingToken),
      ]);

      const strikeCount = (config.multiStrikeEnabled ? config.strikeCount : 1) as StrikeCount;
      const atmStrike = computeAtmStrike(indexQuote.ltp, config.strikeStep);
      const slots = buildStrikePattern({
        atmStrike,
        strikeStep: config.strikeStep,
        optionType: direction,
        strikeCount,
      });

      const quotes = await strategyEngine.resolveStrikeQuotes(
        config.exchange,
        config.underlyingSymbol,
        direction,
        slots
      );

      const plan = calculateCapitalAllocation({
        availableBalance: limits.availableMargin,
        capitalPercent: d(config.capitalPercent),
        allocationMode: config.allocationMode,
        fixedLots: config.fixedLots,
        multiStrikeEnabled: config.multiStrikeEnabled,
        strikeCount,
        optionType: direction,
        entryBufferPercent: d(config.entryBufferPercent),
        quotes,
      });

      res.json({
        direction,
        indexLtp: indexQuote.ltp.toFixed(2),
        atmStrike: atmStrike.toFixed(0),
        availableBalance: plan.availableBalance.toFixed(2),
        capitalPercent: plan.capitalPercent.toFixed(2),
        availableTradeCapital: plan.availableTradeCapital.toFixed(2),
        perStrikeIntendedCapital: plan.perStrikeIntendedCapital.toFixed(2),
        totalExecutableCapital: plan.totalExecutableCapital.toFixed(2),
        totalUnusedResidual: plan.totalUnusedResidual.toFixed(2),
        allAffordable: plan.allAffordable,
        legs: plan.legs.map((l) => ({
          role: l.role,
          category: l.category,
          strikePrice: l.strikePrice.toFixed(0),
          tradingSymbol: l.tradingSymbol,
          ltp: l.ltp.toFixed(2),
          intendedCapital: l.intendedCapital.toFixed(2),
          lots: l.lots,
          quantity: l.quantity,
          executableCapital: l.executableCapital.toFixed(2),
          unusedResidual: l.unusedResidual.toFixed(2),
          marketableLimitPrice: l.marketableLimitPrice.toFixed(2),
          affordable: l.affordable,
          rejectionReason: l.rejectionReason,
        })),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Preview failed' });
    }
  });

  // 7. ZEBU ACCOUNT (OAuth 2.0 + AES-256-GCM Encrypted Persistence)
  router.get('/zebu/account', async (_req: Request, res: Response) => {
    try {
      const session = await prisma.brokerSession.findFirst({
        where: { isActive: true },
        orderBy: { updatedAt: 'desc' },
      });

      if (!session) {
        res.json({
          status: 'DISCONNECTED',
          account: null,
        });
        return;
      }

      // Never expose encrypted or decrypted tokens/secrets in API responses
      res.json({
        status: session.status,
        account: {
          clientId: session.clientId,
          accountId: session.accountId,
          clientName: session.clientName,
          exchanges: session.exchanges,
          productTypes: session.productTypes,
          cash: d(session.cash).toFixed(2),
          payin: d(session.payin).toFixed(2),
          brkcollamt: d(session.brkcollamt).toFixed(2),
          marginused: d(session.marginused).toFixed(2),
          availableMargin: d(session.availableMargin).toFixed(2),
          lastVerifiedAt: session.lastVerifiedAt?.toISOString() ?? null,
          lastMarginSyncAt: session.lastMarginSyncAt?.toISOString() ?? null,
        },
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Account fetch failed' });
    }
  });

  // Zebu MYNT OAuth 2.0 Callback -> redirects to <FRONTEND_ORIGIN>/?zebu_code=<code>
  router.get('/zebu/oauth/callback', (req: Request, res: Response) => {
    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    const frontendOrigin = (
      process.env.FRONTEND_ORIGIN ||
      env.CORS_ORIGIN.split(',')[0]?.trim() ||
      'http://localhost:5173'
    ).replace(/\/+$/, '');

    if (!code) {
      res.redirect(`${frontendOrigin}/?zebu_error=missing_code`);
      return;
    }
    res.redirect(`${frontendOrigin}/?zebu_code=${encodeURIComponent(code)}`);
  });

  const handleZebuOAuthConnect = async (req: Request, res: Response) => {
    try {
      const parsed = oauthConnectSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues.map((i) => i.message).join('; '),
        });
        return;
      }

      const clientId = parsed.data.clientId.toUpperCase();
      const oauthClientId = (
        parsed.data.oauthClientId ||
        parsed.data.appKey ||
        `${clientId}_U`
      ).trim();
      const apiSecret = (parsed.data.apiSecret || parsed.data.secretKey || '').trim();
      const authCode = parsed.data.code.trim();

      if (!apiSecret) {
        res.status(400).json({ error: 'API Secret Key is required.' });
        return;
      }

      const tokenRes = await zebuClient.exchangeOAuthCode({
        code: authCode,
        appKey: oauthClientId,
        secretKey: apiSecret,
        clientId,
      });

      const creds = {
        clientId: tokenRes.clientId || clientId,
        accountId: tokenRes.accountId || clientId,
        accessToken: tokenRes.accessToken,
      };
      zebuClient.setCredentials(creds);

      const [userDetails, limits] = await Promise.all([
        zebuClient.getUserDetails(),
        zebuClient.getLimits(),
      ]);

      await prisma.brokerSession.updateMany({
        where: { isActive: true },
        data: { isActive: false },
      });

      const saved = await prisma.brokerSession.upsert({
        where: { clientId: userDetails.uid },
        update: {
          accountId: userDetails.actid,
          clientName: userDetails.uname ?? tokenRes.clientName,
          encryptedAccessToken: encryptSecret(tokenRes.accessToken),
          encryptedRefreshToken: tokenRes.refreshToken ? encryptSecret(tokenRes.refreshToken) : null,
          encryptedAppKey: encryptSecret(oauthClientId),
          encryptedSecretKey: encryptSecret(apiSecret),
          exchanges: userDetails.exarr,
          productTypes: userDetails.prarr.map((p) => p.s_prdt_ali || p.prd || '').filter(Boolean),
          status: 'CONNECTED',
          cash: limits.cash.toFixed(4),
          payin: limits.payin.toFixed(4),
          brkcollamt: limits.brkcollamt.toFixed(4),
          marginused: limits.marginused.toFixed(4),
          availableMargin: limits.availableMargin.toFixed(4),
          lastVerifiedAt: new Date(),
          lastMarginSyncAt: new Date(),
          isActive: true,
        },
        create: {
          clientId: userDetails.uid,
          accountId: userDetails.actid,
          clientName: userDetails.uname ?? tokenRes.clientName,
          encryptedAccessToken: encryptSecret(tokenRes.accessToken),
          encryptedRefreshToken: tokenRes.refreshToken ? encryptSecret(tokenRes.refreshToken) : null,
          encryptedAppKey: encryptSecret(oauthClientId),
          encryptedSecretKey: encryptSecret(apiSecret),
          exchanges: userDetails.exarr,
          productTypes: userDetails.prarr.map((p) => p.s_prdt_ali || p.prd || '').filter(Boolean),
          status: 'CONNECTED',
          cash: limits.cash.toFixed(4),
          payin: limits.payin.toFixed(4),
          brkcollamt: limits.brkcollamt.toFixed(4),
          marginused: limits.marginused.toFixed(4),
          availableMargin: limits.availableMargin.toFixed(4),
          lastVerifiedAt: new Date(),
          lastMarginSyncAt: new Date(),
          isActive: true,
        },
      });

      wsClient.connect(creds);
      await reconciliationService.reconcileNow();

      await executionLogger.info(
        'ZEBU_AUTH',
        `Zebu MYNT connected (${saved.clientId}). Available margin: ₹${limits.availableMargin.toFixed(2)}`
      );
      broadcastState();

      res.json({
        ok: true,
        status: saved.status,
        clientId: saved.clientId,
        accountId: saved.accountId,
        availableMargin: limits.availableMargin.toFixed(2),
      });
    } catch (err) {
      zebuClient.setCredentials(null);
      res.status(400).json({ error: err instanceof Error ? err.message : 'OAuth connection failed' });
    }
  };

  router.post('/zebu/connect-oauth', handleZebuOAuthConnect);
  router.post('/zebu/oauth/connect', handleZebuOAuthConnect);

  router.post('/zebu/refresh-margin', async (_req: Request, res: Response) => {
    try {
      if (!zebuClient.isAuthenticated()) {
        res.status(400).json({ error: 'Zebu MYNT is not connected.' });
        return;
      }
      const limits = await zebuClient.getLimits();
      const active = await prisma.brokerSession.findFirst({ where: { isActive: true } });
      if (active) {
        await prisma.brokerSession.update({
          where: { id: active.id },
          data: {
            cash: limits.cash.toFixed(4),
            payin: limits.payin.toFixed(4),
            brkcollamt: limits.brkcollamt.toFixed(4),
            marginused: limits.marginused.toFixed(4),
            availableMargin: limits.availableMargin.toFixed(4),
            lastMarginSyncAt: new Date(),
          },
        });
      }
      broadcastState();
      res.json({
        ok: true,
        availableMargin: limits.availableMargin.toFixed(2),
        cash: limits.cash.toFixed(2),
        payin: limits.payin.toFixed(2),
        brkcollamt: limits.brkcollamt.toFixed(2),
        marginused: limits.marginused.toFixed(2),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Margin refresh failed' });
    }
  });

  router.post('/zebu/disconnect', async (_req: Request, res: Response) => {
    try {
      wsClient.disconnect();
      zebuClient.setCredentials(null);
      await prisma.brokerSession.updateMany({
        where: { isActive: true },
        data: { status: 'DISCONNECTED' },
      });
      await executionLogger.warn('ZEBU_AUTH', 'Zebu MYNT session disconnected by operator.');
      broadcastState();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Disconnect failed' });
    }
  });

  return router;
}

function configExchangeFallback(_wsClient: ZebuMarketWsClient): string | undefined {
  return undefined;
}
