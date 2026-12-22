import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../db/prisma.js';
import { d } from '../utils/decimal.js';
import { maskSecret } from '../utils/crypto.js';
import { getIstClock } from '../utils/clock.js';
import { ZebuMyntClient } from '../services/broker/zebuClient.js';
import { ZebuMarketWsClient } from '../services/broker/zebuWsClient.js';
import { BrokerSessionService } from '../services/broker/brokerSessionService.js';
import {
  ACCOUNT_SLOTS,
  AccountSlot,
  DedicatedBrokerStatusDto,
  DedicatedStrategyId,
  MultiAccountStrategyId,
  parseAccountSlot,
  StrategyBrokerAuthService,
} from '../services/broker/strategyBrokerAuthService.js';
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
  extractStrategyConfigs,
  ManagedStrategyId,
  STRATEGY_META,
} from '../services/strategy/strategyConfigHelper.js';
import {
  computeHistoricalPerformanceSummary,
  loadHistoricalSqueezeFixture,
  loadUniqueSystemLedger,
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
  dedicatedAuths?: Record<DedicatedStrategyId, StrategyBrokerAuthService>;
  dedicatedReconcilers?: Record<DedicatedStrategyId, ReconciliationService>;
  multiAccountAuths?: Record<
    MultiAccountStrategyId,
    Partial<Record<AccountSlot, StrategyBrokerAuthService>>
  >;
  allReconcilers?: ReconciliationService[];
}

const strategyBrokerConnectSchema = z.object({
  user_id: z.string().trim().min(1, 'User ID / Client ID is required'),
  password: z.string().min(1, 'Password is required'),
  factor2: z.string().trim().optional(),
  totp_secret: z.string().trim().optional(),
  vendor_code: z.string().trim().min(1, 'Vendor Code is required'),
  api_secret: z.string().trim().min(1, 'API Secret is required'),
  imei: z.string().trim().optional(),
});

const perStrategyConfigSchema = z.object({
  enabled: z.boolean().optional(),
  allocationMode: z.enum(['FIXED_LOTS', 'FIXED_PREMIUM']).optional(),
  fixedLots: z.number().int().min(1).max(500).optional(),
  capitalPercent: z.number().min(0.01).max(100).optional(),
  strikeCount: z
    .number()
    .int()
    .refine((v) => (ALLOWED_STRIKE_COUNTS as readonly number[]).includes(v), {
      message: 'Strike count must be one of 1, 2, 3, 5, 7, 9, 11',
    })
    .optional(),
});

const updateSettingsSchema = z.object({
  allocationMode: z.enum(['FIXED_LOTS', 'FIXED_PREMIUM']).optional(),
  fixedLots: z.number().int().min(1).max(500).optional(),
  capitalPercent: z.number().min(0.01).max(100).optional(),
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
  strategyConfigs: z
    .object({
      SENSEX_SQUEEZE: perStrategyConfigSchema.optional(),
      SENSEX_EXPIRY: perStrategyConfigSchema.optional(),
      NIFTY_INTRADAY: perStrategyConfigSchema.optional(),
    })
    .optional(),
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
    dedicatedAuths,
    dedicatedReconcilers,
    multiAccountAuths,
    allReconcilers,
  } = deps;

  const parseDedicatedStrategyId = (raw: string): DedicatedStrategyId | null => {
    const up = raw.trim().toUpperCase();
    if (up === 'SENSEX_EXPIRY' || up === 'NIFTY_INTRADAY') return up;
    return null;
  };

  const parseMultiStrategyId = (raw: string): MultiAccountStrategyId | null => {
    const up = raw.trim().toUpperCase();
    if (up === 'SENSEX_SQUEEZE' || up === 'SENSEX_EXPIRY' || up === 'NIFTY_INTRADAY') return up;
    return null;
  };

  const getSlotAuth = (
    sid: MultiAccountStrategyId,
    slot: AccountSlot
  ): StrategyBrokerAuthService | null => {
    const fromMulti = multiAccountAuths?.[sid]?.[slot];
    if (fromMulti) return fromMulti;
    if (slot === 1 && (sid === 'SENSEX_EXPIRY' || sid === 'NIFTY_INTRADAY')) {
      return dedicatedAuths?.[sid] ?? null;
    }
    return null;
  };

  /**
   * Returns all 4 account slot statuses (Account 1..4) for a given strategy.
   * For SENSEX_SQUEEZE Slot 1, reflects the main website Zebu MYNT account seamlessly.
   */
  const getMultiAccountStatuses = async (
    mainBrokerAccount?: Awaited<ReturnType<BrokerSessionService['getLatestAccount']>>
  ): Promise<Record<MultiAccountStrategyId, DedicatedBrokerStatusDto[]>> => {
    const mainAcct = mainBrokerAccount ?? (await brokerSessionService.getLatestAccount());
    const mainActive = await brokerSessionService.getActiveSession();
    const mainConnected = Boolean(mainActive && mainAcct?.isConnected);

    const buildForStrategy = async (
      sid: MultiAccountStrategyId
    ): Promise<DedicatedBrokerStatusDto[]> => {
      return Promise.all(
        ACCOUNT_SLOTS.map(async (slot): Promise<DedicatedBrokerStatusDto> => {
          if (sid === 'SENSEX_SQUEEZE' && slot === 1) {
            return {
              strategyId: 'SENSEX_SQUEEZE',
              accountSlot: 1,
              broker_name: 'Zebu MYNT',
              broker_connected: mainConnected,
              broker_user_id_masked: mainConnected && mainAcct ? maskSecret(mainAcct.clientId) : null,
              available_margin:
                mainConnected && mainAcct ? d(mainAcct.availableMargin).toFixed(2) : '0.00',
              expires_at:
                mainConnected && mainAcct?.expiresAt ? mainAcct.expiresAt.toISOString() : null,
            };
          }
          const auth = getSlotAuth(sid, slot);
          if (auth) return auth.getStatus();
          return {
            strategyId: sid,
            accountSlot: slot,
            broker_name: `zebu_strategy_${sid.toLowerCase()}${slot === 1 ? '' : `_${slot}`}`,
            broker_connected: false,
            broker_user_id_masked: null,
            available_margin: '0.00',
            expires_at: null,
          };
        })
      );
    };

    const [sq, sx, nf] = await Promise.all([
      buildForStrategy('SENSEX_SQUEEZE'),
      buildForStrategy('SENSEX_EXPIRY'),
      buildForStrategy('NIFTY_INTRADAY'),
    ]);
    return {
      SENSEX_SQUEEZE: sq,
      SENSEX_EXPIRY: sx,
      NIFTY_INTRADAY: nf,
    };
  };

  /**
   * Mandatory LIVE Safety Guards for dedicated-account strategies (`SENSEX_EXPIRY`, `NIFTY_INTRADAY`):
   * 1. Requires at least ONE active dedicated Zebu MYNT QuickAuth session across Accounts 1..4.
   * 2. Same-Account Block: prevents two active strategies (or two slots of the same strategy)
   *    from using the exact same Zebu Client ID simultaneously.
   */
  const validateDedicatedStrategyForLive = async (
    sid: DedicatedStrategyId,
    mainSqueezeEnabled: boolean
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }> => {
    const label = STRATEGY_META[sid].shortName;
    const activeSessions: Array<{ slot: AccountSlot; uid: string }> = [];
    for (const slot of ACCOUNT_SLOTS) {
      const auth = getSlotAuth(sid, slot);
      if (!auth) continue;
      const active = await auth.getActiveSession();
      if (active) {
        activeSessions.push({ slot, uid: active.bundle.uid.trim().toUpperCase() });
      }
    }

    if (activeSessions.length === 0) {
      return {
        ok: false,
        status: 400,
        error: `Connect at least one dedicated Zebu MYNT account inside ${label} before starting LIVE mode.`,
      };
    }

    if (mainSqueezeEnabled) {
      const mainActive = await brokerSessionService.getActiveSession();
      const mainUid = mainActive?.bundle.uid.trim().toUpperCase();
      if (mainUid && activeSessions.some((s) => s.uid === mainUid)) {
        return {
          ok: false,
          status: 409,
          error: `${label} cannot use the same Zebu account (${mainActive!.bundle.uid}) as the main website while SENSEX Squeeze is active. Connect a different Zebu MYNT account inside ${label}.`,
        };
      }
    }

    const otherSid: DedicatedStrategyId =
      sid === 'SENSEX_EXPIRY' ? 'NIFTY_INTRADAY' : 'SENSEX_EXPIRY';
    const currentCfg = await strategyEngine.getOrCreateConfig();
    const otherEnabled = extractStrategyConfigs(currentCfg)[otherSid].enabled;
    if (otherEnabled) {
      for (const slot of ACCOUNT_SLOTS) {
        const otherAuth = getSlotAuth(otherSid, slot);
        if (!otherAuth) continue;
        const otherActive = await otherAuth.getActiveSession();
        const otherUid = otherActive?.bundle.uid.trim().toUpperCase();
        if (otherUid && activeSessions.some((s) => s.uid === otherUid)) {
          return {
            ok: false,
            status: 409,
            error: `${label} cannot use the same Zebu account (${otherActive!.bundle.uid}) as ${STRATEGY_META[otherSid].shortName}. Use separate Zebu MYNT accounts for independent strategies.`,
          };
        }
      }
    }

    return { ok: true };
  };

  const getDedicatedStatuses = async (): Promise<
    Record<DedicatedStrategyId, DedicatedBrokerStatusDto>
  > => {
    const multi = await getMultiAccountStatuses();
    return {
      SENSEX_EXPIRY: multi.SENSEX_EXPIRY[0],
      NIFTY_INTRADAY: multi.NIFTY_INTRADAY[0],
    };
  };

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
      const [
        config,
        brokerAccount,
        todaySession,
        openPositions,
        sensexCandlesRaw,
        niftyCandlesRaw,
        todayTrades,
        logs,
        dedicatedStatuses,
      ] = await Promise.all([
        strategyEngine.getOrCreateConfig(),
        brokerSessionService.getLatestAccount(),
        prisma.tradingSession.findUnique({ where: { tradingDate: clock.tradingDate } }),
        prisma.position.findMany({
          where: { status: { in: ['OPEN', 'CLOSING'] } },
          orderBy: { entryTime: 'asc' },
        }),
        prisma.candle
          .findMany({
            where: { tradingDate: clock.tradingDate, exchange: 'BSE', token: '1' },
            orderBy: { bucketTime: 'asc' },
            take: 450,
          })
          .catch(() => []),
        prisma.candle
          .findMany({
            where: { tradingDate: clock.tradingDate, exchange: 'NSE', token: '26000' },
            orderBy: { bucketTime: 'asc' },
            take: 450,
          })
          .catch(() => []),
        prisma.tradeRecord
          .findMany({ where: { tradingDate: clock.tradingDate } })
          .catch(() => []),
        prisma.executionLog.findMany({
          orderBy: { createdAt: 'desc' },
          take: 80,
        }),
        getDedicatedStatuses(),
      ]);

      const sensexTick = wsClient.getLatestTick(config.underlyingExchange, config.underlyingToken);
      const niftyTick = wsClient.getLatestTick('NSE', '26000');

      const squeezeState = strategyEngine.getStrategy('SENSEX_SQUEEZE').getState();
      const expiryStrat = strategyEngine.getExpiryStrategy();
      const expiryState = expiryStrat.getState();
      const expiryLevels = expiryStrat.getLevels();
      const niftyStrat = strategyEngine.getNiftyStrategy();
      const niftyState = niftyStrat.getState();
      const niftyLevels = niftyStrat.getLevels();

      const allConfigs = extractStrategyConfigs(config);

      const serializedPositions = openPositions.map((p) => {
        const liveTick = wsClient.getLatestTick(p.exchange, p.token);
        const ltp = liveTick ? liveTick.ltp : d(p.liveLtp);
        const avgEntry = d(p.avgEntryPrice);
        const unrealized = ltp.minus(avgEntry).mul(p.quantity);
        return {
          id: p.id,
          strategyId: p.strategyId || 'SENSEX_SQUEEZE',
          accountSlot: p.accountSlot ?? 1,
          brokerClientIdMasked: p.brokerClientId ? maskSecret(p.brokerClientId) : null,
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

      const formatCandles = (rows: typeof sensexCandlesRaw) =>
        rows.map((c) => ({
          time: c.bucketTime,
          open: Number(d(c.open).toFixed(2)),
          high: Number(d(c.high).toFixed(2)),
          low: Number(d(c.low).toFixed(2)),
          close: Number(d(c.close).toFixed(2)),
          volume: Number(c.volume),
        }));

      const sensexCandles = formatCandles(sensexCandlesRaw);
      const niftyCandles = formatCandles(niftyCandlesRaw);

      const multiStatuses = await getMultiAccountStatuses(brokerAccount);

      const buildStrategyDashboard = (sid: ManagedStrategyId) => {
        const meta = STRATEGY_META[sid];
        const stCfg = allConfigs[sid];
        const stState =
          sid === 'SENSEX_SQUEEZE'
            ? squeezeState
            : sid === 'SENSEX_EXPIRY'
              ? expiryState
              : niftyState;
        const stPositions = serializedPositions.filter((p) => p.strategyId === sid);
        const stUnrealized = stPositions.reduce((acc, p) => acc.plus(d(p.unrealizedPnl)), d(0));
        const stRealized = todayTrades
          .filter((t) => (t.strategyId || 'SENSEX_SQUEEZE') === sid)
          .reduce((acc, t) => acc.plus(d(t.netPnl)), d(0));
        const stPrimary = stPositions[0] ?? null;
        const idxTick = sid === 'NIFTY_INTRADAY' ? niftyTick : sensexTick;

        const stAccounts = multiStatuses[sid];
        const connectedAccounts = stAccounts.filter((a) => a.broker_connected);
        const combinedAvailableMargin = connectedAccounts.reduce(
          (acc, a) => acc.plus(d(a.available_margin)),
          d(0)
        );
        const primaryAcct = connectedAccounts[0] ?? stAccounts[0];

        return {
          id: sid,
          name: meta.name,
          shortName: meta.shortName,
          subtitle: meta.subtitle,
          exchange: meta.exchange,
          underlyingExchange: meta.underlyingExchange,
          underlyingSymbol: meta.underlyingSymbol,
          underlyingToken: meta.underlyingToken,
          enabled: stCfg.enabled,
          config: stCfg,
          requiresDedicatedAccount: sid === 'SENSEX_EXPIRY' || sid === 'NIFTY_INTRADAY',
          broker_connected: connectedAccounts.length > 0,
          broker_user_id_masked: primaryAcct?.broker_user_id_masked ?? null,
          broker_available_margin: combinedAvailableMargin.toFixed(2),
          broker_expires_at: primaryAcct?.expires_at ?? null,
          connectedAccountsCount: connectedAccounts.length,
          accounts: stAccounts,
          kpis: {
            indexLtp: idxTick ? idxTick.ltp.toFixed(2) : null,
            openingReference: stState.openingReference
              ? stState.openingReference.toFixed(2)
              : sid === 'SENSEX_SQUEEZE' && todaySession?.openingReference
                ? d(todaySession.openingReference).toFixed(2)
                : null,
            strategyTriggers: stState.triggerSummary,
            strategyStatus: stState.status,
            positionCount: stPositions.length,
            optionEntry: stPrimary ? stPrimary.avgEntryPrice : null,
            optionLtp: stPrimary ? stPrimary.liveLtp : null,
            initialSl: stPrimary ? stPrimary.initialSlPrice : null,
            activeSl: stPrimary ? stPrimary.activeSlPrice : null,
            targetPrice: stPrimary ? stPrimary.targetPrice : null,
            breakevenTrigger: stPrimary ? stPrimary.breakevenTriggerPrice : null,
            breakevenActivated: stPrimary ? stPrimary.breakevenActivated : false,
            combinedUnrealizedPnl: stUnrealized.toFixed(2),
            realizedDailyPnl: stRealized.toFixed(2),
          },
          squeezeRange:
            sid === 'SENSEX_SQUEEZE' && squeezeState.activeSqueezeRange
              ? {
                  rangeStartTime: squeezeState.activeSqueezeRange.rangeStartTime,
                  rangeEndTime: squeezeState.activeSqueezeRange.rangeEndTime,
                  rangeHigh: Number(squeezeState.activeSqueezeRange.rangeHigh.toFixed(2)),
                  rangeLow: Number(squeezeState.activeSqueezeRange.rangeLow.toFixed(2)),
                  rangeWidth: squeezeState.activeSqueezeRange.rangeWidth.toFixed(2),
                  referenceLevel: squeezeState.activeSqueezeRange.referenceLevel.toFixed(2),
                  squeezeThreshold: squeezeState.activeSqueezeRange.squeezeThreshold.toFixed(2),
                  signalCandleTime: squeezeState.activeSqueezeRange.signalCandleTime,
                  entryTargetTime: squeezeState.activeSqueezeRange.entryTargetTime,
                }
              : null,
          levels:
            sid === 'SENSEX_EXPIRY'
              ? expiryLevels
              : sid === 'NIFTY_INTRADAY'
                ? niftyLevels
                : null,
          positions: stPositions,
          candles: sid === 'NIFTY_INTRADAY' ? niftyCandles : sensexCandles,
          markers: stState.markers,
        };
      };

      const strategies = [
        buildStrategyDashboard('SENSEX_SQUEEZE'),
        buildStrategyDashboard('SENSEX_EXPIRY'),
        buildStrategyDashboard('NIFTY_INTRADAY'),
      ];

      const combinedUnrealized = serializedPositions.reduce(
        (acc, p) => acc.plus(d(p.unrealizedPnl)),
        d(0)
      );
      const totalRealizedDaily = todayTrades.reduce((acc, t) => acc.plus(d(t.netPnl)), d(0));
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
          ltp: sensexTick ? sensexTick.ltp.toFixed(2) : null,
        },
        markets: {
          sensex: {
            exchange: 'BSE',
            token: '1',
            symbol: 'SENSEX',
            ltp: sensexTick ? sensexTick.ltp.toFixed(2) : null,
            open: squeezeState.openingReference
              ? squeezeState.openingReference.toFixed(2)
              : todaySession?.openingReference
                ? d(todaySession.openingReference).toFixed(2)
                : null,
            prevDayHigh: expiryLevels.prevDayHigh,
            prevDayLow: expiryLevels.prevDayLow,
            isExpiryDay: expiryLevels.isExpiryDay,
            nearestExpiryDate: expiryLevels.nearestExpiryDate,
          },
          nifty: {
            exchange: 'NSE',
            token: '26000',
            symbol: 'NIFTY 50',
            ltp: niftyTick ? niftyTick.ltp.toFixed(2) : null,
            open: niftyLevels.open0915,
            ceTrigger: niftyLevels.ceTrigger,
            peTrigger: niftyLevels.peTrigger,
          },
        },
        kpis: {
          indexLtp: sensexTick ? sensexTick.ltp.toFixed(2) : null,
          openingReference: squeezeState.openingReference
            ? squeezeState.openingReference.toFixed(2)
            : todaySession?.openingReference
              ? d(todaySession.openingReference).toFixed(2)
              : null,
          strategyTriggers: squeezeState.triggerSummary,
          strategyStatus: squeezeState.status,
          positionCount: serializedPositions.length,
          optionEntry: primaryPos ? primaryPos.avgEntryPrice : null,
          optionLtp: primaryPos ? primaryPos.liveLtp : null,
          initialSl: primaryPos ? primaryPos.initialSlPrice : null,
          activeSl: primaryPos ? primaryPos.activeSlPrice : null,
          targetPrice: primaryPos ? primaryPos.targetPrice : null,
          combinedUnrealizedPnl: combinedUnrealized.toFixed(2),
          realizedDailyPnl: todaySession
            ? d(todaySession.netPnl).toFixed(2)
            : totalRealizedDaily.toFixed(2),
        },
        squeezeRange: strategies[0].squeezeRange,
        strategies,
        positions: serializedPositions,
        candles: sensexCandles,
        markers: squeezeState.markers,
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

  // Multi-Account Zebu MYNT QuickAuth endpoints (Account 1..4 per strategy)
  router.post('/strategies/:strategyId/accounts/:slot/connect', async (req: Request, res: Response) => {
    try {
      const sid = parseMultiStrategyId(String(req.params.strategyId));
      const slot = parseAccountSlot(req.params.slot);
      if (!sid || !slot) {
        res.status(400).json({ error: 'Invalid strategyId or account slot (must be 1, 2, 3, or 4).' });
        return;
      }
      if (sid === 'SENSEX_SQUEEZE' && slot === 1) {
        res.status(400).json({
          error: 'SENSEX Squeeze Account 1 is the main website Zebu account — connect it on the Zebu Account page.',
        });
        return;
      }
      const auth = getSlotAuth(sid, slot);
      if (!auth) {
        res.status(404).json({ error: `Account slot ${slot} is not configured for ${sid}.` });
        return;
      }

      const parsed = strategyBrokerConnectSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });
        return;
      }

      // Prevent connecting the exact same Zebu Client ID to two different slots of the SAME strategy
      const incomingUid = parsed.data.user_id.trim().toUpperCase();
      for (const otherSlot of ACCOUNT_SLOTS) {
        if (otherSlot === slot) continue;
        if (sid === 'SENSEX_SQUEEZE' && otherSlot === 1) {
          const mainActive = await brokerSessionService.getActiveSession();
          if (mainActive && mainActive.bundle.uid.trim().toUpperCase() === incomingUid) {
            res.status(409).json({
              error: `Client ID ${parsed.data.user_id} is already connected as Account 1 of ${STRATEGY_META[sid].shortName}. Connect a different Zebu account to Account ${slot}.`,
            });
            return;
          }
        } else {
          const otherAuth = getSlotAuth(sid, otherSlot);
          const otherActive = otherAuth ? await otherAuth.getActiveSession() : null;
          if (otherActive && otherActive.bundle.uid.trim().toUpperCase() === incomingUid) {
            res.status(409).json({
              error: `Client ID ${parsed.data.user_id} is already connected as Account ${otherSlot} of ${STRATEGY_META[sid].shortName}. Connect a different Zebu account to Account ${slot}.`,
            });
            return;
          }
        }
      }

      const status = await auth.connect(parsed.data);
      broadcastState();
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Dedicated Zebu login failed' });
    }
  });

  router.post('/strategies/:strategyId/accounts/:slot/disconnect', async (req: Request, res: Response) => {
    try {
      const sid = parseMultiStrategyId(String(req.params.strategyId));
      const slot = parseAccountSlot(req.params.slot);
      if (!sid || !slot) {
        res.status(400).json({ error: 'Invalid strategyId or account slot (must be 1, 2, 3, or 4).' });
        return;
      }
      const auth = getSlotAuth(sid, slot);
      if (!auth) {
        res.status(404).json({ error: `Account slot ${slot} is not configured for ${sid}.` });
        return;
      }

      const status = await auth.disconnect();
      strategyEngine.invalidateConfigCache();
      broadcastState();
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Dedicated Zebu disconnect failed' });
    }
  });

  router.post('/strategies/:strategyId/accounts/:slot/test', async (req: Request, res: Response) => {
    try {
      const sid = parseMultiStrategyId(String(req.params.strategyId));
      const slot = parseAccountSlot(req.params.slot);
      if (!sid || !slot) {
        res.status(400).json({ error: 'Invalid strategyId or account slot (must be 1, 2, 3, or 4).' });
        return;
      }
      const auth = getSlotAuth(sid, slot);
      if (!auth) {
        res.status(404).json({ error: `Account slot ${slot} is not configured for ${sid}.` });
        return;
      }

      const status = await auth.testAndRefreshMargin();
      broadcastState();
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Dedicated Zebu test failed' });
    }
  });

  // Backward-compatible Slot 1 Zebu MYNT QuickAuth endpoints for SENSEX_EXPIRY and NIFTY_INTRADAY
  router.post('/strategies/:strategyId/account/connect', async (req: Request, res: Response) => {
    try {
      const sid = parseDedicatedStrategyId(String(req.params.strategyId));
      if (!sid || !dedicatedAuths?.[sid]) {
        res.status(404).json({ error: 'Dedicated account is only supported for SENSEX_EXPIRY and NIFTY_INTRADAY.' });
        return;
      }

      const parsed = strategyBrokerConnectSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });
        return;
      }

      const status = await dedicatedAuths[sid].connect(parsed.data);
      broadcastState();
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Dedicated Zebu login failed' });
    }
  });

  router.post('/strategies/:strategyId/account/disconnect', async (req: Request, res: Response) => {
    try {
      const sid = parseDedicatedStrategyId(String(req.params.strategyId));
      if (!sid || !dedicatedAuths?.[sid]) {
        res.status(404).json({ error: 'Dedicated account is only supported for SENSEX_EXPIRY and NIFTY_INTRADAY.' });
        return;
      }

      const status = await dedicatedAuths[sid].disconnect();
      strategyEngine.invalidateConfigCache();
      broadcastState();
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Dedicated Zebu disconnect failed' });
    }
  });

  router.post('/strategies/:strategyId/account/test', async (req: Request, res: Response) => {
    try {
      const sid = parseDedicatedStrategyId(String(req.params.strategyId));
      if (!sid || !dedicatedAuths?.[sid]) {
        res.status(404).json({ error: 'Dedicated account is only supported for SENSEX_EXPIRY and NIFTY_INTRADAY.' });
        return;
      }

      const status = await dedicatedAuths[sid].testAndRefreshMargin();
      broadcastState();
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Dedicated Zebu test failed' });
    }
  });

  // Strategy Controls
  router.post('/controls/enable-entries', async (_req: Request, res: Response) => {
    try {
      const currentConfig = await strategyEngine.getOrCreateConfig(true);
      const allConfigs = extractStrategyConfigs(currentConfig);

      // Safety Guards: if SENSEX_EXPIRY or NIFTY_INTRADAY is enabled, require its own dedicated Zebu account & block same-account conflict
      for (const sid of ['SENSEX_EXPIRY', 'NIFTY_INTRADAY'] as const) {
        if (allConfigs[sid].enabled) {
          const check = await validateDedicatedStrategyForLive(sid, allConfigs.SENSEX_SQUEEZE.enabled);
          if (!check.ok) {
            res.status(check.status).json({ error: check.error });
            return;
          }
        }
      }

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
      if (allReconcilers && allReconcilers.length > 0) {
        await Promise.allSettled(
          allReconcilers
            .filter((r) => r !== reconciliationService)
            .map((r) => r.reconcileNow().catch(() => null))
        );
      } else if (dedicatedReconcilers) {
        await Promise.all([
          dedicatedReconcilers.SENSEX_EXPIRY.reconcileNow().catch(() => null),
          dedicatedReconcilers.NIFTY_INTRADAY.reconcileNow().catch(() => null),
        ]);
      }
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

  // Close individual open strike leg safely (strictly routed to its own strategy ExecutionEngine)
  router.post('/positions/:id/close', async (req: Request, res: Response) => {
    try {
      const pos = await prisma.position.findUnique({ where: { id: String(req.params.id) } });
      if (!pos) {
        res.status(404).json({ error: 'Position not found.' });
        return;
      }
      const targetEngine = strategyEngine.getExecutionEngineForStrategy(
        pos.strategyId,
        pos.accountSlot ?? 1
      );
      const result = await targetEngine.exitPositionSafely({
        positionId: pos.id,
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
  router.get('/strategy', (req: Request, res: Response) => {
    const rawId = String(req.query.strategyId ?? 'SENSEX_SQUEEZE').toUpperCase();
    const strategyId: ManagedStrategyId =
      rawId === 'SENSEX_EXPIRY' || rawId === 'NIFTY_INTRADAY'
        ? (rawId as ManagedStrategyId)
        : 'SENSEX_SQUEEZE';

    const strategy = strategyEngine.getStrategy(strategyId);
    const state = strategy.getState();
    res.json({
      strategyId,
      availableStrategies: (['SENSEX_SQUEEZE', 'SENSEX_EXPIRY', 'NIFTY_INTRADAY'] as const).map(
        (id) => ({
          id,
          shortName: STRATEGY_META[id].shortName,
          name: STRATEGY_META[id].name,
          subtitle: STRATEGY_META[id].subtitle,
        })
      ),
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

  // Read-only Historical Reference Ledgers for all 3 strategies:
  // - SENSEX_SQUEEZE: 196 trades from PnL_Dashboard_Nov2026.html
  // - SENSEX_EXPIRY: 127 trades from Strategy_Report (1).html (Unique System -> SX)
  // - NIFTY_INTRADAY: 444 trades from Strategy_Report (1).html (Unique System -> NF)
  router.get('/strategy/historical-ledger', (req: Request, res: Response) => {
    const rawId = String(req.query.strategyId ?? 'SENSEX_SQUEEZE').toUpperCase();
    const strategyId: ManagedStrategyId =
      rawId === 'SENSEX_EXPIRY' || rawId === 'NIFTY_INTRADAY'
        ? (rawId as ManagedStrategyId)
        : 'SENSEX_SQUEEZE';

    if (strategyId === 'SENSEX_EXPIRY' || strategyId === 'NIFTY_INTRADAY') {
      const uniqueLedger = loadUniqueSystemLedger(strategyId);
      if (!uniqueLedger) {
        res.json({ available: false, strategyId, summary: null, trades: [], skipped: [] });
        return;
      }
      res.json({
        available: true,
        strategyId,
        params: uniqueLedger.params,
        summary: computeHistoricalPerformanceSummary(uniqueLedger.trades),
        trades: uniqueLedger.trades,
        skipped: [],
      });
      return;
    }

    const fixture = loadHistoricalSqueezeFixture();
    if (!fixture) {
      res.json({
        available: false,
        strategyId,
        summary: null,
        trades: [],
        skipped: [],
      });
      return;
    }
    res.json({
      available: true,
      strategyId,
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
          strategyId: t.strategyId || 'SENSEX_SQUEEZE',
          accountSlot: t.accountSlot ?? 1,
          brokerClientIdMasked: t.brokerClientId ? maskSecret(t.brokerClientId) : null,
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
          strategyId: o.strategyId || 'SENSEX_SQUEEZE',
          accountSlot: o.accountSlot ?? 1,
          brokerClientIdMasked: o.brokerClientId ? maskSecret(o.brokerClientId) : null,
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
      const [config, brokerAccount, dedicatedBrokers, multiAccountBrokers] = await Promise.all([
        strategyEngine.getOrCreateConfig(),
        brokerSessionService.getLatestAccount(),
        getDedicatedStatuses(),
        getMultiAccountStatuses(),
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
          strategyConfigs: extractStrategyConfigs(config),
        },
        broker: {
          status: brokerAccount?.isConnected ? 'CONNECTED' : 'DISCONNECTED',
          availableMargin: brokerAccount ? d(brokerAccount.availableMargin).toFixed(2) : '0.00',
          lastMarginSyncAt: brokerAccount?.lastMarginSyncAt?.toISOString() ?? null,
        },
        dedicatedBrokers,
        multiAccountBrokers,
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

      const existingStratConfigs = extractStrategyConfigs(current);
      const mergedStratConfigs = input.strategyConfigs
        ? {
            SENSEX_SQUEEZE: {
              ...existingStratConfigs.SENSEX_SQUEEZE,
              ...(input.strategyConfigs.SENSEX_SQUEEZE ?? {}),
            },
            SENSEX_EXPIRY: {
              ...existingStratConfigs.SENSEX_EXPIRY,
              ...(input.strategyConfigs.SENSEX_EXPIRY ?? {}),
            },
            NIFTY_INTRADAY: {
              ...existingStratConfigs.NIFTY_INTRADAY,
              ...(input.strategyConfigs.NIFTY_INTRADAY ?? {}),
            },
          }
        : existingStratConfigs;

      // Safety Guards: block enabling SENSEX_EXPIRY or NIFTY_INTRADAY without its own dedicated Zebu account (or if same Client ID as main)
      for (const sid of ['SENSEX_EXPIRY', 'NIFTY_INTRADAY'] as const) {
        if (mergedStratConfigs[sid].enabled) {
          const check = await validateDedicatedStrategyForLive(
            sid,
            mergedStratConfigs.SENSEX_SQUEEZE.enabled
          );
          if (!check.ok) {
            res.status(check.status).json({ error: check.error });
            return;
          }
        }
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
          strategyConfigs: mergedStratConfigs as object,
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
      const rawStrat = String(req.query.strategyId ?? 'SENSEX_SQUEEZE').toUpperCase();
      const strategyId: ManagedStrategyId =
        rawStrat === 'SENSEX_EXPIRY' || rawStrat === 'NIFTY_INTRADAY'
          ? (rawStrat as ManagedStrategyId)
          : 'SENSEX_SQUEEZE';
      const config = await strategyEngine.getOrCreateConfig();
      const meta = STRATEGY_META[strategyId];
      const stratCfg = extractStrategyConfigs(config)[strategyId];

      let limitsBroker = zebuClient;
      if (strategyId === 'SENSEX_EXPIRY' || strategyId === 'NIFTY_INTRADAY') {
        const auth = dedicatedAuths?.[strategyId];
        const active = auth ? await auth.getActiveSession() : null;
        if (!active || !auth) {
          res.status(400).json({
            error: `Connect a dedicated Zebu MYNT account inside ${meta.shortName} to preview its live capital allocation.`,
          });
          return;
        }
        limitsBroker = auth.getClient();
      }

      const [limits, indexQuote] = await Promise.all([
        limitsBroker.getLimits(),
        zebuClient.getQuotes(meta.underlyingExchange, meta.underlyingToken),
      ]);

      const strikeCount = stratCfg.strikeCount as StrikeCount;
      const atmStrike = computeAtmStrike(indexQuote.ltp, meta.strikeStep);
      const slots = buildStrikePattern({
        atmStrike,
        strikeStep: meta.strikeStep,
        optionType: direction,
        strikeCount,
      });

      const quotes = await strategyEngine.resolveStrikeQuotes(
        meta.exchange,
        meta.underlyingSymbol,
        direction,
        slots
      );

      const plan = calculateCapitalAllocation({
        availableBalance: limits.availableMargin,
        capitalPercent: d(stratCfg.capitalPercent),
        allocationMode: stratCfg.allocationMode,
        fixedLots: stratCfg.fixedLots,
        multiStrikeEnabled: strikeCount > 1,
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
