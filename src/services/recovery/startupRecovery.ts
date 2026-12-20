import { prisma } from '../../db/prisma.js';
import { maskSecret } from '../../utils/crypto.js';
import { d } from '../../utils/decimal.js';
import { getIstDateString } from '../../utils/clock.js';
import { ZebuMyntClient } from '../broker/zebuClient.js';
import { ZebuMarketWsClient } from '../broker/zebuWsClient.js';
import { BrokerSessionService } from '../broker/brokerSessionService.js';
import { StrategyBrokerAuthService } from '../broker/strategyBrokerAuthService.js';
import { ReconciliationService } from '../execution/reconciliationService.js';
import { StrategyEngine } from '../strategy/strategyEngine.js';
import { SensexSqueezeEverydayStrategy } from '../strategy/sensexSqueezeEverydayStrategy.js';
import { executionLogger } from '../logging/executionLogger.js';

/**
 * Restart & Disconnect Recovery:
 * On backend startup, automatically:
 *   1. Restores today's persisted 1-min candles & frozen squeeze range into SensexSqueezeEverydayStrategy.
 *   2. Loads the most recently updated connected `broker_accounts` row (`ORDER BY updated_at DESC, id DESC LIMIT 1`).
 *   3. Decrypts the Fernet session bundle if `now_utc < expires_at`, restores active session WITHOUT re-calling QuickAuth,
 *      reconnects `NorenWSTP`, and re-subscribes active instruments & open option legs.
 *   4. Reconciles Zebu OrderBook/TradeBook/PositionBook against PostgreSQL.
 *   5. Resumes the authoritative Asia/Kolkata server-clock loop and 5-second reconciliation loop.
 */
export async function runStartupRecovery(deps: {
  zebuClient: ZebuMyntClient;
  wsClient: ZebuMarketWsClient;
  brokerSessionService: BrokerSessionService;
  reconciliationService: ReconciliationService;
  strategyEngine: StrategyEngine;
  dedicatedAuths?: StrategyBrokerAuthService[];
  dedicatedReconcilers?: ReconciliationService[];
}): Promise<void> {
  const {
    zebuClient,
    wsClient,
    brokerSessionService,
    reconciliationService,
    strategyEngine,
    dedicatedAuths = [],
    dedicatedReconcilers = [],
  } = deps;

  const config = await strategyEngine.getOrCreateConfig();
  wsClient.setTrackedIndex(
    config.underlyingExchange,
    config.underlyingToken,
    config.underlyingSymbol
  );
  // Also track NIFTY 50 spot (NSE|26000) for NIFTY Intraday strategy & Dashboard market card
  wsClient.addTrackedIndex('NSE', '26000', 'NIFTY');

  // Restore today's completed 1-min candles & frozen squeeze state into SensexSqueezeEverydayStrategy
  const today = getIstDateString();
  const activeStrategy = strategyEngine.getStrategy();
  if (activeStrategy instanceof SensexSqueezeEverydayStrategy) {
    const [todayCandles, todaySession, todaySqueezeTradesCount] = await Promise.all([
      prisma.candle.findMany({
        where: {
          tradingDate: today,
          exchange: config.underlyingExchange,
          token: config.underlyingToken,
        },
        orderBy: { bucketTime: 'asc' },
      }),
      prisma.tradingSession.findUnique({ where: { tradingDate: today } }),
      prisma.tradeRecord.count({ where: { tradingDate: today, strategyId: 'SENSEX_SQUEEZE' } }),
    ]);

    if (todayCandles.length > 0) {
      activeStrategy.hydrateHistoricalCandles(
        today,
        todayCandles.map((c) => ({
          exchange: c.exchange,
          token: c.token,
          symbol: c.symbol,
          tradingDate: c.tradingDate,
          bucketTime: c.bucketTime,
          open: d(c.open),
          high: d(c.high),
          low: d(c.low),
          close: d(c.close),
          volume: Number(c.volume),
        }))
      );
    }

    if (todaySqueezeTradesCount > 0) {
      activeStrategy.markDayCompleted('Day already completed (restored from PostgreSQL)');
    } else if (todaySession?.squeezeRange && typeof todaySession.squeezeRange === 'object') {
      const sr = todaySession.squeezeRange as Record<string, unknown>;
      if (sr.rangeHigh && sr.rangeLow && sr.direction) {
        activeStrategy.restoreOpenTradeState({
          tradingDate: today,
          signal: {
            signalId: String(sr.signalId ?? `SQD:${today}:RESTORED`),
            direction: sr.direction === 'PE' ? 'PE' : 'CE',
            triggerPrice: d(sr.triggerPrice as string | number),
            reason: todaySession.signalSummary ?? 'Restored open squeeze position',
            timestampMs: Date.now(),
            signalCandleBucket: Number(sr.signalCandleBucket ?? 0),
            executeAtBucket: Number(sr.entryTargetBucket ?? 0),
          },
          squeezeRange: {
            rangeStartTime: String(sr.rangeStartTime ?? ''),
            rangeStartBucket: Number(sr.rangeStartBucket ?? 0),
            rangeEndTime: String(sr.rangeEndTime ?? ''),
            rangeHigh: d(sr.rangeHigh as string | number),
            rangeLow: d(sr.rangeLow as string | number),
            rangeWidth: d(sr.rangeWidth as string | number),
            referenceLevel: d(sr.referenceLevel as string | number),
            squeezeThreshold: d(sr.squeezeThreshold as string | number),
            signalCandleTime: String(sr.signalCandleTime ?? ''),
            signalCandleBucket: Number(sr.signalCandleBucket ?? 0),
            entryTargetTime: String(sr.entryTargetTime ?? ''),
            entryTargetBucket: Number(sr.entryTargetBucket ?? 0),
          },
        });
      }
    }
  }

  // Restore today's NIFTY candles & open/completed state for SENSEX_EXPIRY and NIFTY_INTRADAY
  const [niftyCandlesToday, openExpiryPos, openNiftyPos, expiryTradesCount, niftyTradesCount] =
    await Promise.all([
      prisma.candle.findMany({
        where: { tradingDate: today, exchange: 'NSE', token: '26000' },
        orderBy: { bucketTime: 'asc' },
      }),
      prisma.position.findFirst({
        where: { tradingDate: today, strategyId: 'SENSEX_EXPIRY', status: 'OPEN' },
      }),
      prisma.position.findFirst({
        where: { tradingDate: today, strategyId: 'NIFTY_INTRADAY', status: 'OPEN' },
      }),
      prisma.tradeRecord.count({ where: { tradingDate: today, strategyId: 'SENSEX_EXPIRY' } }),
      prisma.tradeRecord.count({ where: { tradingDate: today, strategyId: 'NIFTY_INTRADAY' } }),
    ]);

  if (niftyCandlesToday.length > 0) {
    strategyEngine.getNiftyStrategy().hydrateHistoricalCandles(
      today,
      niftyCandlesToday.map((c) => ({
        exchange: c.exchange,
        token: c.token,
        symbol: c.symbol,
        tradingDate: c.tradingDate,
        bucketTime: c.bucketTime,
        open: d(c.open),
        high: d(c.high),
        low: d(c.low),
        close: d(c.close),
        volume: Number(c.volume),
      }))
    );
  }
  if (openExpiryPos) {
    strategyEngine
      .getExpiryStrategy()
      .restoreOpenPosition(today, openExpiryPos.optionType === 'PE' ? 'PE' : 'CE');
  } else if (expiryTradesCount > 0) {
    strategyEngine.getExpiryStrategy().markDayCompleted('Day already completed (restored from PostgreSQL)');
  }
  if (openNiftyPos) {
    strategyEngine
      .getNiftyStrategy()
      .restoreOpenPosition(today, openNiftyPos.optionType === 'PE' ? 'PE' : 'CE');
  } else if (niftyTradesCount > 0) {
    strategyEngine.getNiftyStrategy().markDayCompleted('Day already completed (restored from PostgreSQL)');
  }

  // Always start authoritative IST server clock & reconciliation loops
  await strategyEngine.refreshOpenPositionsCache();
  strategyEngine.startServerLoop();
  reconciliationService.startLoop();
  for (const dr of dedicatedReconcilers) {
    dr.startLoop();
  }

  // Auto-restore dedicated strategy Zebu QuickAuth sessions (if unexpired) without touching main account
  for (const auth of dedicatedAuths) {
    try {
      const restored = await auth.getActiveSession();
      if (restored) {
        await auth.testAndRefreshMargin().catch(() => null);
        await executionLogger.info(
          'RECOVERY',
          `[${auth.strategyId}] Auto-restored dedicated Zebu MYNT session (${maskSecret(restored.bundle.uid)}).`
        );
      }
    } catch {
      // Non-fatal
    }
  }

  // Auto-restore active Fernet-encrypted QuickAuth session if now_utc < expires_at
  const active = await brokerSessionService.getActiveSession();
  if (!active) {
    await executionLogger.info(
      'RECOVERY',
      'Backend started. No active unexpired Zebu MYNT QuickAuth session — awaiting login.'
    );
    return;
  }

  try {
    zebuClient.setSession(active.bundle);
    wsClient.connect(active.bundle);

    // Re-subscribe all open option legs
    const openPositions = await prisma.position.findMany({ where: { status: 'OPEN' } });
    if (openPositions.length > 0) {
      wsClient.subscribe(openPositions.map((p) => ({ exchange: p.exchange, token: p.token })));
    }

    // Refresh live margin & reconcile broker books
    const limits = await zebuClient.getLimits().catch(() => null);
    if (limits) {
      await prisma.brokerAccount.update({
        where: { id: active.account.id },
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

    const recon = await reconciliationService.reconcileNow();
    await strategyEngine.refreshExpiryAndPrevDayContext();
    await executionLogger.info(
      'RECOVERY',
      `Auto-restored Zebu MYNT session (${maskSecret(active.account.clientId)}), reconnected NorenWSTP, reconciled ${recon.ordersSynced} order(s) and ${openPositions.length} open leg(s).`
    );
  } catch (err) {
    await executionLogger.warn(
      'RECOVERY',
      `Session auto-restore encountered error: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
