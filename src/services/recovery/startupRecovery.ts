import { prisma } from '../../db/prisma.js';
import { decryptSecret } from '../../utils/crypto.js';
import { d } from '../../utils/decimal.js';
import { getIstDateString } from '../../utils/clock.js';
import { ZebuMyntClient } from '../broker/zebuClient.js';
import { ZebuMarketWsClient } from '../broker/zebuWsClient.js';
import { ReconciliationService } from '../execution/reconciliationService.js';
import { StrategyEngine } from '../strategy/strategyEngine.js';
import { SensexSqueezeEverydayStrategy } from '../strategy/sensexSqueezeEverydayStrategy.js';
import { executionLogger } from '../logging/executionLogger.js';

/**
 * Restart & Disconnect Recovery:
 * On backend startup, automatically:
 *   1. Restores the active Zebu MYNT session from PostgreSQL (AES-256-GCM decrypted).
 *   2. Verifies session & refreshes live available margin.
 *   3. Reconnects Zebu Market WebSocket & subscribes underlying index + all open option legs.
 *   4. Reconciles Zebu OrderBook/TradeBook/PositionBook against PostgreSQL.
 *   5. Resumes the authoritative Asia/Kolkata server-clock loop and 5-second reconciliation loop.
 */
export async function runStartupRecovery(deps: {
  zebuClient: ZebuMyntClient;
  wsClient: ZebuMarketWsClient;
  reconciliationService: ReconciliationService;
  strategyEngine: StrategyEngine;
}): Promise<void> {
  const { zebuClient, wsClient, reconciliationService, strategyEngine } = deps;

  const config = await strategyEngine.getOrCreateConfig();
  wsClient.setTrackedIndex(
    config.underlyingExchange,
    config.underlyingToken,
    config.underlyingSymbol
  );

  // Restore today's completed 1-min candles & frozen squeeze state into SensexSqueezeEverydayStrategy
  const today = getIstDateString();
  const activeStrategy = strategyEngine.getStrategy();
  if (activeStrategy instanceof SensexSqueezeEverydayStrategy) {
    const [todayCandles, todaySession, todayTradesCount] = await Promise.all([
      prisma.candle.findMany({
        where: {
          tradingDate: today,
          exchange: config.underlyingExchange,
          token: config.underlyingToken,
        },
        orderBy: { bucketTime: 'asc' },
      }),
      prisma.tradingSession.findUnique({ where: { tradingDate: today } }),
      prisma.tradeRecord.count({ where: { tradingDate: today } }),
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

    if (todayTradesCount > 0) {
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

  // Always start authoritative IST server clock & reconciliation loop
  strategyEngine.startServerLoop();
  reconciliationService.startLoop();

  const activeSession = await prisma.brokerSession.findFirst({
    where: { isActive: true },
    orderBy: { updatedAt: 'desc' },
  });

  if (!activeSession) {
    await executionLogger.info(
      'RECOVERY',
      'Backend started. No active Zebu MYNT session stored yet — awaiting OAuth sign-in.'
    );
    return;
  }

  try {
    const accessToken = decryptSecret(activeSession.encryptedAccessToken);
    const creds = {
      clientId: activeSession.clientId,
      accountId: activeSession.accountId,
      accessToken,
    };

    zebuClient.setCredentials(creds);

    // Verify token & fetch live margin
    const [userDetails, limits] = await Promise.all([
      zebuClient.getUserDetails(),
      zebuClient.getLimits(),
    ]);

    await prisma.brokerSession.update({
      where: { id: activeSession.id },
      data: {
        status: 'CONNECTED',
        clientName: userDetails.uname ?? activeSession.clientName,
        exchanges: userDetails.exarr.length > 0 ? userDetails.exarr : activeSession.exchanges,
        productTypes:
          userDetails.prarr.length > 0
            ? userDetails.prarr.map((p) => p.s_prdt_ali || p.prd || '').filter(Boolean)
            : activeSession.productTypes,
        cash: limits.cash.toFixed(4),
        payin: limits.payin.toFixed(4),
        brkcollamt: limits.brkcollamt.toFixed(4),
        marginused: limits.marginused.toFixed(4),
        availableMargin: limits.availableMargin.toFixed(4),
        lastVerifiedAt: new Date(),
        lastMarginSyncAt: new Date(),
      },
    });

    // Reconnect market data WebSocket
    wsClient.connect(creds);

    // Subscribe all open option legs
    const openPositions = await prisma.position.findMany({ where: { status: 'OPEN' } });
    if (openPositions.length > 0) {
      wsClient.subscribe(openPositions.map((p) => ({ exchange: p.exchange, token: p.token })));
    }

    // Immediate startup broker reconciliation
    const recon = await reconciliationService.reconcileNow();
    await executionLogger.info(
      'RECOVERY',
      `Restored Zebu MYNT session (${activeSession.clientId}), live margin ₹${limits.availableMargin.toFixed(2)}, reconciled ${recon.ordersSynced} order(s) and ${openPositions.length} open leg(s).`
    );
  } catch (err) {
    zebuClient.setCredentials(null);
    await prisma.brokerSession.update({
      where: { id: activeSession.id },
      data: { status: 'AUTHENTICATION_REQUIRED' },
    });
    await executionLogger.warn(
      'RECOVERY',
      `Stored Zebu MYNT session (${activeSession.clientId}) requires re-authentication: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
