import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../db/prisma.js';
import { d } from '../utils/decimal.js';
import { getIstClock } from '../utils/clock.js';
import { ZebuMyntClient } from '../services/broker/zebuClient.js';
import { ZebuMarketWsClient } from '../services/broker/zebuWsClient.js';
import { BrokerSessionService } from '../services/broker/brokerSessionService.js';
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
  brokerSessionService: BrokerSessionService;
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

const brokerCredentialsSchema = z.object({
  client_id: z.string().trim().min(1, 'User ID / Client ID is required'),
  password: z.string().optional(),
  totp_secret: z.string().optional(),
  vendor_code: z.string().trim().min(1, 'Vendor Code is required'),
  base_key: z.string().optional(),
  imei: z.string().optional(),
});

const brokerConnectSchema = z.object({
  client_id: z.string().trim().optional(),
  password: z.string().optional(),
  totp: z.string().optional(),
  totp_secret: z.string().optional(),
  vendor_code: z.string().trim().optional(),
  base_key: z.string().optional(),
  imei: z.string().optional(),
});

export function createApiRouter(deps: ApiDependencies): Router {
  const router = Router();
  const {
    zebuClient,
    wsClient,
    brokerSessionService,
    executionEngine,
    reconciliationService,
    strategyEngine,
    broadcastState,
  } = deps;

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
      const [config, brokerAccount, todaySession, openPositions, candles, logs] = await Promise.all([
        strategyEngine.getOrCreateConfig(),
        brokerSessionService.getLatestAccount(),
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
        zebuStatus: brokerAccount?.isConnected ? 'CONNECTED' : 'DISCONNECTED',
        availableMargin: brokerAccount ? d(brokerAccount.availableMargin).toFixed(2) : '0.00',
        marketFeed: wsClient.getFeedHealth(),
        underlying: {
          exchange: config.underlyingExchange,
          symbol: config.underlyingSymbol,
          token: config.underlyingToken,
          ltp: indexTick ? indexTick.ltp.toFixed(2) : null,
        },
        kpis: {
          indexLtp: indexTick ? indexTick.ltp.toFixed(2) : null,
          openingReference:
            todaySession?.openingReference && d(todaySession.openingReference).gt(0)
              ? d(todaySession.openingReference).toFixed(2)
              : strategyState.openingReference
                ? strategyState.openingReference.toFixed(2)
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
      // Check 7: Refresh live Zebu margin before locking session & reject ₹0 morning BOD margin snapshot
      if (zebuClient.isAuthenticated()) {
        const testRes = await brokerSessionService.testSession();
        if (d(testRes.available_margin).lte(0)) {
          res.status(400).json({
            error:
              'Cannot lock session with ₹0.00 available margin. Wait for Zebu BOD margin sync or click Test on Zebu Account.',
          });
          return;
        }
        const session = await strategyEngine.ensureTodaySession();
        if (d(session.startingCapital).lte(0)) {
          await prisma.tradingSession.update({
            where: { id: session.id },
            data: { startingCapital: d(testRes.available_margin).toFixed(4) },
          });
        }
      }

      const updated = await prisma.tradingConfig.upsert({
        where: { id: 1 },
        update: { entriesEnabled: true, sessionLocked: true },
        create: { id: 1, entriesEnabled: true, sessionLocked: true },
      });
      strategyEngine.invalidateConfigCache();
      await executionLogger.strategy(
        'CONTROLS',
        'Entries ENABLED. Session Trade Allocation Mode and % Cap are now LOCKED.'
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
      strategyEngine.invalidateConfigCache();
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
      await strategyEngine.refreshOpenPositionsCache();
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
      const [config, brokerAccount] = await Promise.all([
        strategyEngine.getOrCreateConfig(),
        brokerSessionService.getLatestAccount(),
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
          status: brokerAccount?.isConnected ? 'CONNECTED' : 'DISCONNECTED',
          availableMargin: brokerAccount ? d(brokerAccount.availableMargin).toFixed(2) : '0.00',
          lastMarginSyncAt: brokerAccount?.lastMarginSyncAt?.toISOString() ?? null,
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
      strategyEngine.invalidateConfigCache();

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
      const targetUnderlying = config.underlyingSymbol.trim().toUpperCase();

      // Use live underlying index LTP rounded to strikeStep so SearchScrip returns exact SENSEX options (not SENSEX50)
      let searchHint = `${targetUnderlying} CE`;
      try {
        const idxQuote = await zebuClient.getQuotes(config.underlyingExchange, config.underlyingToken);
        if (idxQuote.ltp.gt(0)) {
          const atm = computeAtmStrike(idxQuote.ltp, config.strikeStep).toFixed(0);
          searchHint = `${targetUnderlying} ${atm} CE`;
        }
      } catch {
        // Fallback if index quote unavailable
      }

      const scrips = await zebuClient.searchScrip(config.exchange, searchHint);
      const exactUnderlyingOptions = scrips.filter((s) => {
        const isOption = s.optionType === 'CE' || s.optionType === 'PE';
        if (!isOption) return false;
        if (s.displayName) {
          return s.displayName.trim().toUpperCase().startsWith(`${targetUnderlying} `);
        }
        return (
          s.tradingSymbol.toUpperCase().startsWith(targetUnderlying) &&
          !/^SENSEX50/i.test(s.tradingSymbol)
        );
      });
      const optionContract = exactUnderlyingOptions[0];
      if (!optionContract) {
        res.status(404).json({
          error: `No exact ${config.exchange} ${targetUnderlying} option contracts found (query: "${searchHint}").`,
        });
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
  // 7. ZEBU MYNT QUICKAUTH + NORENWSTP BROKER ENDPOINTS (Zero OAuth)
  router.get('/broker/status', async (_req: Request, res: Response) => {
    try {
      const status = await brokerSessionService.getStatus();
      res.json(status);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch broker status' });
    }
  });

  router.post('/broker/credentials', async (req: Request, res: Response) => {
    try {
      const parsed = brokerCredentialsSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });
        return;
      }

      await brokerSessionService.saveCredentials({
        clientId: parsed.data.client_id,
        password: parsed.data.password,
        totpSecret: parsed.data.totp_secret,
        vendorCode: parsed.data.vendor_code,
        baseKey: parsed.data.base_key,
        imei: parsed.data.imei,
      });

      const status = await brokerSessionService.getStatus();
      res.json({ ok: true, status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save credentials' });
    }
  });

  router.post('/broker/connect', async (req: Request, res: Response) => {
    try {
      const parsed = brokerConnectSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });
        return;
      }

      const status = await brokerSessionService.connect({
        clientId: parsed.data.client_id,
        password: parsed.data.password,
        totpOrSecret: parsed.data.totp || parsed.data.totp_secret,
        vendorCode: parsed.data.vendor_code,
        baseKey: parsed.data.base_key,
        imei: parsed.data.imei,
      });

      await reconciliationService.reconcileNow().catch(() => null);
      broadcastState();
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'QuickAuth connection failed' });
    }
  });

  router.post('/broker/disconnect', async (_req: Request, res: Response) => {
    try {
      const status = await brokerSessionService.disconnect();
      broadcastState();
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Disconnect failed' });
    }
  });

  router.post('/broker/test', async (_req: Request, res: Response) => {
    try {
      const result = await brokerSessionService.testSession();
      broadcastState();
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Session test failed' });
    }
  });

  router.get('/broker/live-state', async (_req: Request, res: Response) => {
    try {
      const liveState = await brokerSessionService.getLiveState();
      res.json(liveState);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Live state fetch failed' });
    }
  });

  return router;
}

function configExchangeFallback(_wsClient: ZebuMarketWsClient): string | undefined {
  return undefined;
}
