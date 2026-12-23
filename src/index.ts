import http from 'node:http';
import express from 'express';
import cors from 'cors';
import { env } from './config/env.js';
import { getIstClock, getIstDateString } from './utils/clock.js';
import { prisma } from './db/prisma.js';
import { SensexSqueezeEverydayStrategy } from './services/strategy/sensexSqueezeEverydayStrategy.js';
import { zebuClient } from './services/broker/zebuClient.js';
import { zebuWsClient } from './services/broker/zebuWsClient.js';
import { BrokerSessionService } from './services/broker/brokerSessionService.js';
import {
  ACCOUNT_SLOTS,
  AccountSlot,
  DedicatedStrategyId,
  MultiAccountStrategyId,
  StrategyBrokerAuthService,
} from './services/broker/strategyBrokerAuthService.js';
import { ExecutionEngine } from './services/execution/executionEngine.js';
import { ReconciliationService } from './services/execution/reconciliationService.js';
import { AccountExecutionBackend, StrategyEngine } from './services/strategy/strategyEngine.js';
import { realtimeWsHub } from './services/realtime/wsHub.js';
import { executionLogger } from './services/logging/executionLogger.js';
import { runStartupRecovery } from './services/recovery/startupRecovery.js';
import { createApiRouter } from './routes/api.js';
import { CandleBar, MarketTick } from './services/broker/types.js';

const app = express();
const allowedOrigins = env.CORS_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean);
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
        cb(null, true);
      } else {
        cb(new Error(`Origin ${origin} not allowed by CORS`));
      }
    },
    credentials: true,
  })
);
app.use(express.json({ limit: '1mb' }));

const server = http.createServer(app);
realtimeWsHub.attach(server);

const brokerSessionService = new BrokerSessionService(zebuClient, zebuWsClient);

const broadcastOrderPositionCallbacks = {
  onOrderUpdated: () => realtimeWsHub.broadcast({ type: 'ORDERS_UPDATE', payload: { ts: Date.now() } }),
  onPositionUpdated: () =>
    realtimeWsHub.broadcast({ type: 'POSITIONS_UPDATE', payload: { ts: Date.now() } }),
};

const executionEngine = new ExecutionEngine(zebuClient, broadcastOrderPositionCallbacks);

// Build 4 completely isolated Zebu account slots (Account 1..4) for EVERY strategy:
// - SENSEX_SQUEEZE Slot 1 = existing main Zebu MYNT account (drives shared NorenWSTP market feed)
// - SENSEX_SQUEEZE Slots 2..4 = dedicated isolated Zebu MYNT accounts
// - SENSEX_EXPIRY  Slots 1..4 = dedicated isolated Zebu MYNT accounts
// - NIFTY_INTRADAY Slots 1..4 = dedicated isolated Zebu MYNT accounts
// Every slot owns its own ZebuMyntClient, <10 orders/sec GlobalOrderRateLimiter, ExecutionEngine & ReconciliationService.
const multiAccountAuths: Record<
  MultiAccountStrategyId,
  Partial<Record<AccountSlot, StrategyBrokerAuthService>>
> = {
  SENSEX_SQUEEZE: {},
  SENSEX_EXPIRY: {},
  NIFTY_INTRADAY: {},
};

const hasOtherConnectedSlotFor = (
  sid: MultiAccountStrategyId,
  excludeSlot: AccountSlot
) => async (): Promise<boolean> => {
  for (const s of ACCOUNT_SLOTS) {
    if (s === excludeSlot) continue;
    if (sid === 'SENSEX_SQUEEZE' && s === 1) {
      if (await brokerSessionService.getActiveSession()) return true;
    } else {
      const auth = multiAccountAuths[sid][s];
      if (auth && (await auth.getActiveSession())) return true;
    }
  }
  return false;
};

const multiAccountBackends: Record<MultiAccountStrategyId, AccountExecutionBackend[]> = {
  SENSEX_SQUEEZE: [
    { accountSlot: 1, broker: zebuClient, executionEngine },
  ],
  SENSEX_EXPIRY: [],
  NIFTY_INTRADAY: [],
};

for (const sid of ['SENSEX_SQUEEZE', 'SENSEX_EXPIRY', 'NIFTY_INTRADAY'] as const) {
  for (const slot of ACCOUNT_SLOTS) {
    if (sid === 'SENSEX_SQUEEZE' && slot === 1) continue;
    const auth = new StrategyBrokerAuthService(sid, undefined, slot, {
      hasOtherConnectedSlots: hasOtherConnectedSlotFor(sid, slot),
    });
    const eng = new ExecutionEngine(auth.getClient(), broadcastOrderPositionCallbacks);
    multiAccountAuths[sid][slot] = auth;
    multiAccountBackends[sid].push({
      accountSlot: slot,
      auth,
      broker: auth.getClient(),
      executionEngine: eng,
    });
  }
}

const expiryBrokerAuth = multiAccountAuths.SENSEX_EXPIRY[1]!;
const niftyBrokerAuth = multiAccountAuths.NIFTY_INTRADAY[1]!;
const expiryExecutionEngine = multiAccountBackends.SENSEX_EXPIRY[0].executionEngine;
const niftyExecutionEngine = multiAccountBackends.NIFTY_INTRADAY[0].executionEngine;

const dedicatedBackends: Record<
  DedicatedStrategyId,
  { auth: StrategyBrokerAuthService; executionEngine: ExecutionEngine }
> = {
  SENSEX_EXPIRY: { auth: expiryBrokerAuth, executionEngine: expiryExecutionEngine },
  NIFTY_INTRADAY: { auth: niftyBrokerAuth, executionEngine: niftyExecutionEngine },
};

const strategyEngine = new StrategyEngine(
  zebuClient,
  zebuWsClient,
  executionEngine,
  undefined,
  dedicatedBackends,
  multiAccountBackends
);

const onAtmBrokerSlCascade = (
  strategyId: string,
  accountSlot: number,
  exitKind: 'SL_HIT' | 'BREAKEVEN_EXIT',
  atmSymbol: string
) => {
  void strategyEngine.executeAtomicStrategyExit(
    {
      reason: 'SL',
      label: `ATM_EXCHANGE_${exitKind}_CASCADE [${strategyId} · Acct ${accountSlot}] (${atmSymbol} closed on MYNT — exiting remaining sibling strikes in Acct ${accountSlot} at live price)`,
      immediate: true,
    },
    strategyId as 'SENSEX_SQUEEZE' | 'SENSEX_EXPIRY' | 'NIFTY_INTRADAY',
    accountSlot as AccountSlot
  );
};

// Main ReconciliationService strictly scoped to SENSEX_SQUEEZE Slot 1 & main website Zebu account
const reconciliationService = new ReconciliationService(
  zebuClient,
  zebuWsClient,
  executionEngine,
  (strategyId) => strategyEngine.getStrategy(strategyId),
  { strategyId: 'SENSEX_SQUEEZE', accountSlot: 1, onAtmBrokerSlTriggered: onAtmBrokerSlCascade }
);

// Dedicated isolated ReconciliationServices for every additional slot (11 dedicated slots total)
const allDedicatedAuths: StrategyBrokerAuthService[] = [];
const allDedicatedReconcilers: ReconciliationService[] = [];
const dedicatedSlotReconcilers: Record<
  MultiAccountStrategyId,
  Partial<Record<AccountSlot, ReconciliationService>>
> = {
  SENSEX_SQUEEZE: { 1: reconciliationService },
  SENSEX_EXPIRY: {},
  NIFTY_INTRADAY: {},
};

for (const sid of ['SENSEX_SQUEEZE', 'SENSEX_EXPIRY', 'NIFTY_INTRADAY'] as const) {
  for (const backend of multiAccountBackends[sid]) {
    if (!backend.auth) continue;
    const slotAuth = backend.auth;
    allDedicatedAuths.push(slotAuth);
    const rec = new ReconciliationService(
      slotAuth.getClient(),
      zebuWsClient,
      backend.executionEngine,
      (strategyId) => strategyEngine.getStrategy(strategyId),
      {
        strategyId: sid,
        accountSlot: backend.accountSlot,
        ensureActiveSession: async () => Boolean(await slotAuth.getActiveSession()),
        onAtmBrokerSlTriggered: onAtmBrokerSlCascade,
      }
    );
    allDedicatedReconcilers.push(rec);
    dedicatedSlotReconcilers[sid][backend.accountSlot] = rec;
  }
}

const expiryReconciliationService = dedicatedSlotReconcilers.SENSEX_EXPIRY[1]!;
const niftyReconciliationService = dedicatedSlotReconcilers.NIFTY_INTRADAY[1]!;

const onAnyReconciled = () => {
  void strategyEngine.refreshOpenPositionsCache();
  realtimeWsHub.broadcast({ type: 'ORDERS_UPDATE', payload: { ts: Date.now() } });
  realtimeWsHub.broadcast({ type: 'POSITIONS_UPDATE', payload: { ts: Date.now() } });
};

const broadcastState = () => {
  realtimeWsHub.broadcast({
    type: 'STATUS_UPDATE',
    payload: {
      zebuAuthenticated: zebuClient.isAuthenticated(),
      marketFeed: zebuWsClient.getFeedHealth(),
      clock: getIstClock(),
    },
  });
};

strategyEngine.setOnStateChanged(broadcastState);
reconciliationService.setOnReconciled(onAnyReconciled);
for (const dr of allDedicatedReconcilers) {
  dr.setOnReconciled(onAnyReconciled);
}

// Self-healing 1-minute SENSEX (BSE|1) & NIFTY (NSE|26000) candle backfill from Zebu TPSeries on NorenWSTP connect/reconnect
async function backfillTodayIndexCandles(): Promise<void> {
  if (!zebuClient.isAuthenticated()) return;
  try {
    const config = await strategyEngine.getOrCreateConfig();
    const today = getIstDateString();
    // 09:15 IST = 03:45 UTC on tradingDate
    const [y, m, day] = today.split('-').map(Number);
    const startSec = Math.floor(Date.UTC(y, m - 1, day, 3, 45, 0) / 1000);
    const endSec = Math.floor(Date.now() / 1000);

    const targets = [
      { exchange: config.underlyingExchange, token: config.underlyingToken, symbol: config.underlyingSymbol },
      { exchange: 'NSE', token: '26000', symbol: 'NIFTY' },
    ];

    if (endSec > startSec) {
      const completedCutoff = Math.floor(Date.now() / 60_000) * 60;
      for (const tgt of targets) {
        try {
          const bars = await zebuClient.getTimePriceSeries({
            exchange: tgt.exchange,
            token: tgt.token,
            startEpochSec: startSec,
            endEpochSec: endSec,
            intervalMinutes: 1,
          });
          if (bars.length === 0) continue;

          const completedBars = bars.filter((b) => b.bucketTime < completedCutoff);
          for (const b of completedBars) {
            await prisma.candle
              .upsert({
                where: {
                  exchange_token_bucketTime: {
                    exchange: tgt.exchange,
                    token: tgt.token,
                    bucketTime: b.bucketTime,
                  },
                },
                update: {
                  open: b.open.toFixed(4),
                  high: b.high.toFixed(4),
                  low: b.low.toFixed(4),
                  close: b.close.toFixed(4),
                  volume: BigInt(Math.max(0, Math.floor(b.volume))),
                },
                create: {
                  exchange: tgt.exchange,
                  token: tgt.token,
                  symbol: tgt.symbol,
                  tradingDate: today,
                  bucketTime: b.bucketTime,
                  open: b.open.toFixed(4),
                  high: b.high.toFixed(4),
                  low: b.low.toFixed(4),
                  close: b.close.toFixed(4),
                  volume: BigInt(Math.max(0, Math.floor(b.volume))),
                },
              })
              .catch(() => null);
          }

          if (completedBars.length > 0) {
            const mapped = completedBars.map((b) => ({
              exchange: tgt.exchange,
              token: tgt.token,
              symbol: tgt.symbol,
              tradingDate: today,
              bucketTime: b.bucketTime,
              open: b.open,
              high: b.high,
              low: b.low,
              close: b.close,
              volume: b.volume,
            }));
            if (tgt.exchange === 'BSE' && tgt.token === '1') {
              const activeStrat = strategyEngine.getStrategy();
              if (activeStrat instanceof SensexSqueezeEverydayStrategy) {
                activeStrat.hydrateHistoricalCandles(today, mapped);
              }
            } else if (tgt.exchange === 'NSE' && tgt.token === '26000') {
              strategyEngine.getNiftyStrategy().hydrateHistoricalCandles(today, mapped);
            }
          }
        } catch {
          // Non-fatal per-index backfill
        }
      }
    }

    // Refresh SENSEX expiry-day status and yesterday's High/Low for SENSEX_EXPIRY
    await strategyEngine.refreshExpiryAndPrevDayContext();
  } catch {
    // Non-fatal if outside market hours or TPSeries unavailable
  }
}

// Wire Zebu Market WS events to StrategyEngine & Frontend WS Hub (< 200ms latency)
zebuWsClient.on('tick', (tick: MarketTick) => {
  realtimeWsHub.broadcast({
    type: 'TICK',
    payload: {
      exchange: tick.exchange,
      token: tick.token,
      ltp: tick.ltp.toFixed(2),
      timestampMs: tick.timestampMs,
    },
  });
  void strategyEngine.onTick(tick);
});

zebuWsClient.on('candle_update', (candle: CandleBar) => {
  realtimeWsHub.broadcast({
    type: 'CANDLE_UPDATE',
    payload: {
      exchange: candle.exchange,
      token: candle.token,
      symbol: candle.symbol,
      time: candle.bucketTime,
      open: Number(candle.open.toFixed(2)),
      high: Number(candle.high.toFixed(2)),
      low: Number(candle.low.toFixed(2)),
      close: Number(candle.close.toFixed(2)),
      volume: candle.volume,
    },
  });
});

let lastGapSelfHealMs = 0;
zebuWsClient.on('candle_close', (candle: CandleBar) => {
  realtimeWsHub.broadcast({
    type: 'CANDLE_CLOSE',
    payload: {
      exchange: candle.exchange,
      token: candle.token,
      symbol: candle.symbol,
      time: candle.bucketTime,
      open: Number(candle.open.toFixed(2)),
      high: Number(candle.high.toFixed(2)),
      low: Number(candle.low.toFixed(2)),
      close: Number(candle.close.toFixed(2)),
      volume: candle.volume,
    },
  });
  void strategyEngine.onCandleClose(candle).then(() => {
    // Auto-self-heal: if a restart or WS hiccup left a 1-min gap in the 30-bar window,
    // immediately backfill from Zebu TPSeries (max once per 60s) so scanning resumes on the very next bar!
    const summary = strategyEngine.getStrategy().getState().triggerSummary;
    if (
      summary.includes('Missing minute candle') &&
      Date.now() - lastGapSelfHealMs >= 60_000
    ) {
      lastGapSelfHealMs = Date.now();
      void backfillTodayIndexCandles();
    }
  });
});

zebuWsClient.on('status', (st: { connected: boolean; authenticated: boolean }) => {
  broadcastState();
  if (st.authenticated) {
    // Self-heal any missed 1-min candles immediately after NorenWSTP connects/reconnects
    void backfillTodayIndexCandles();
  }
});

// Instant order-fill & SL-trigger reaction from NorenWSTP order stream ("t": "om") — debounced 1s to coalesce bursts
let orderUpdateReconcileTimer: NodeJS.Timeout | null = null;
zebuWsClient.on('order_update', () => {
  if (orderUpdateReconcileTimer) return;
  orderUpdateReconcileTimer = setTimeout(() => {
    orderUpdateReconcileTimer = null;
    void reconciliationService.reconcileNow();
  }, 1_000);
});

// Stream live execution logs to frontend
executionLogger.subscribe((entry) => {
  realtimeWsHub.broadcast({ type: 'LOG', payload: entry });
});

// Broadcast authoritative IST server clock every 1 second + Multi-Account Auto-Login & Data Refresh Scheduler
const lastAutoLoginSlotKeys: Record<string, string> = {};
const autoLoginPendingForDate: Record<string, string | null> = {};
let lastMarginRefreshSlotKey = '';

const autoLoginTargets: Array<{
  key: string;
  label: string;
  isAuthenticated: () => boolean;
  runAutoLogin: (triggerLabel: string) => Promise<boolean>;
  onSuccess?: () => void;
}> = [
  {
    key: 'SENSEX_SQUEEZE:1',
    label: 'Main Zebu MYNT (SENSEX_SQUEEZE · Acct 1)',
    isAuthenticated: () => zebuClient.isAuthenticated(),
    runAutoLogin: (t) => brokerSessionService.autoLoginFromSavedCredentials(t),
    onSuccess: () => {
      void backfillTodayIndexCandles();
    },
  },
  ...allDedicatedAuths.map((auth) => ({
    key: `${auth.strategyId}:${auth.accountSlot}`,
    label: `Dedicated Zebu MYNT (${auth.strategyId} · Acct ${auth.accountSlot})`,
    isAuthenticated: () => auth.getClient().isAuthenticated(),
    runAutoLogin: (t: string) => auth.autoLoginFromSavedCredentials(t),
  })),
];

setInterval(() => {
  const clock = getIstClock();
  realtimeWsHub.broadcast({
    type: 'CLOCK',
    payload: {
      clock,
      marketFeed: zebuWsClient.getFeedHealth(),
    },
  });

  const hh = String(clock.hour).padStart(2, '0');
  const mm = String(clock.minute).padStart(2, '0');
  const slotKey = `${clock.tradingDate}:${hh}:${mm}`;

  const isPrimary0845Slot = clock.hour === 8 && clock.minute === 45;
  const isFiveMinWindow =
    clock.minute % 5 === 0 &&
    (clock.hour > 8 || (clock.hour === 8 && clock.minute >= 50)) &&
    clock.hour < 16;

  // 1. Automatic QuickAuth login at 08:45 AM IST sharp for ALL accounts (1..4 across all strategies)
  //    that have saved encrypted credentials. Each account tracks its own retry state independently.
  for (const target of autoLoginTargets) {
    const isRetrySlot = isFiveMinWindow && autoLoginPendingForDate[target.key] === clock.tradingDate;
    if ((isPrimary0845Slot || isRetrySlot) && lastAutoLoginSlotKeys[target.key] !== slotKey) {
      lastAutoLoginSlotKeys[target.key] = slotKey;

      if (isPrimary0845Slot) {
        autoLoginPendingForDate[target.key] = clock.tradingDate;
      }

      if (isRetrySlot && target.isAuthenticated()) {
        autoLoginPendingForDate[target.key] = null;
      } else {
        const triggerLabel = isPrimary0845Slot ? 'IST_08:45' : `IST_RETRY_${hh}:${mm}`;
        void target
          .runAutoLogin(triggerLabel)
          .then((attemptedAndOk) => {
            autoLoginPendingForDate[target.key] = null;
            if (attemptedAndOk) {
              broadcastState();
              target.onSuccess?.();
            }
          })
          .catch(async (err) => {
            await executionLogger.error(
              'AUTO_LOGIN',
              `${target.label} auto-login (${slotKey}) failed: ${err instanceof Error ? err.message : String(err)} — will retry in 5 minutes.`
            );
          });
      }
    }
  }

  // 2. Auto-refresh live margin (/Limits) & push fresh state every 5 min (08:50–15:25 IST)
  //    for all authenticated accounts (Slots 1..4 across all strategies) independently.
  const isMarginSyncWindow =
    clock.minute % 5 === 0 &&
    clock.second >= 10 &&
    ((clock.hour === 8 && clock.minute >= 50) ||
      (clock.hour >= 9 && clock.hour < 15) ||
      (clock.hour === 15 && clock.minute <= 25));

  if (isMarginSyncWindow && lastMarginRefreshSlotKey !== slotKey) {
    lastMarginRefreshSlotKey = slotKey;
    const refreshTasks: Promise<unknown>[] = [];
    if (zebuClient.isAuthenticated()) {
      refreshTasks.push(brokerSessionService.testSession().catch(() => null));
    }
    for (const auth of allDedicatedAuths) {
      if (auth.getClient().isAuthenticated()) {
        refreshTasks.push(auth.testAndRefreshMargin().catch(() => null));
      }
    }
    if (refreshTasks.length > 0) {
      void Promise.all(refreshTasks).then(() => {
        broadcastState();
      });
    }
  }
}, 1000);

const apiRouter = createApiRouter({
  zebuClient,
  wsClient: zebuWsClient,
  brokerSessionService,
  executionEngine,
  reconciliationService,
  strategyEngine,
  broadcastState,
  dedicatedAuths: {
    SENSEX_EXPIRY: expiryBrokerAuth,
    NIFTY_INTRADAY: niftyBrokerAuth,
  },
  dedicatedReconcilers: {
    SENSEX_EXPIRY: expiryReconciliationService,
    NIFTY_INTRADAY: niftyReconciliationService,
  },
  multiAccountAuths,
  allReconcilers: [reconciliationService, ...allDedicatedReconcilers],
});

app.use('/api', apiRouter);
app.use('/', apiRouter);

server.listen(env.PORT, () => {
  console.log(`[Zebu MYNT Engine] Backend running on http://localhost:${env.PORT}`);
  void runStartupRecovery({
    zebuClient,
    wsClient: zebuWsClient,
    brokerSessionService,
    reconciliationService,
    strategyEngine,
    dedicatedAuths: allDedicatedAuths,
    dedicatedReconcilers: allDedicatedReconcilers,
  }).catch((err) => {
    console.error('[Startup Recovery] Non-fatal error (verify PostgreSQL DATABASE_URL):', err);
  });
});
