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
  DedicatedStrategyId,
  StrategyBrokerAuthService,
} from './services/broker/strategyBrokerAuthService.js';
import { ExecutionEngine } from './services/execution/executionEngine.js';
import { ReconciliationService } from './services/execution/reconciliationService.js';
import { StrategyEngine } from './services/strategy/strategyEngine.js';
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

// Completely isolated Zebu QuickAuth + ExecutionEngine instances ONLY for SENSEX_EXPIRY and NIFTY_INTRADAY
const expiryBrokerAuth = new StrategyBrokerAuthService('SENSEX_EXPIRY');
const niftyBrokerAuth = new StrategyBrokerAuthService('NIFTY_INTRADAY');
const expiryExecutionEngine = new ExecutionEngine(
  expiryBrokerAuth.getClient(),
  broadcastOrderPositionCallbacks
);
const niftyExecutionEngine = new ExecutionEngine(
  niftyBrokerAuth.getClient(),
  broadcastOrderPositionCallbacks
);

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
  dedicatedBackends
);

const onAtmBrokerSlCascade = (
  strategyId: string,
  exitKind: 'SL_HIT' | 'BREAKEVEN_EXIT',
  atmSymbol: string
) => {
  void strategyEngine.executeAtomicStrategyExit(
    {
      reason: 'SL',
      label: `ATM_EXCHANGE_${exitKind}_CASCADE [${strategyId}] (${atmSymbol} closed on MYNT — exiting remaining sibling strikes at live price)`,
      immediate: true,
    },
    strategyId as 'SENSEX_SQUEEZE' | 'SENSEX_EXPIRY' | 'NIFTY_INTRADAY'
  );
};

// Main ReconciliationService strictly scoped to SENSEX_SQUEEZE & main website Zebu account
const reconciliationService = new ReconciliationService(
  zebuClient,
  zebuWsClient,
  executionEngine,
  (strategyId) => strategyEngine.getStrategy(strategyId),
  { strategyId: 'SENSEX_SQUEEZE', onAtmBrokerSlTriggered: onAtmBrokerSlCascade }
);

// Dedicated isolated ReconciliationServices for SENSEX_EXPIRY and NIFTY_INTRADAY (never fall back to main!)
const expiryReconciliationService = new ReconciliationService(
  expiryBrokerAuth.getClient(),
  zebuWsClient,
  expiryExecutionEngine,
  (strategyId) => strategyEngine.getStrategy(strategyId),
  {
    strategyId: 'SENSEX_EXPIRY',
    ensureActiveSession: async () => Boolean(await expiryBrokerAuth.getActiveSession()),
    onAtmBrokerSlTriggered: onAtmBrokerSlCascade,
  }
);
const niftyReconciliationService = new ReconciliationService(
  niftyBrokerAuth.getClient(),
  zebuWsClient,
  niftyExecutionEngine,
  (strategyId) => strategyEngine.getStrategy(strategyId),
  {
    strategyId: 'NIFTY_INTRADAY',
    ensureActiveSession: async () => Boolean(await niftyBrokerAuth.getActiveSession()),
    onAtmBrokerSlTriggered: onAtmBrokerSlCascade,
  }
);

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
expiryReconciliationService.setOnReconciled(onAnyReconciled);
niftyReconciliationService.setOnReconciled(onAnyReconciled);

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
  void strategyEngine.onCandleClose(candle);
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
const autoLoginPendingForDate: Record<string, string | null> = {
  MAIN: null,
  SENSEX_EXPIRY: null,
  NIFTY_INTRADAY: null,
};
let lastMarginRefreshSlotKey = '';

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

  // 1. Automatic QuickAuth login at 08:45 AM IST sharp for each account that has saved encrypted credentials.
  //    Each account tracks its own retry state independently so one account failing NEVER affects another.
  const autoLoginTargets: Array<{
    key: 'MAIN' | 'SENSEX_EXPIRY' | 'NIFTY_INTRADAY';
    label: string;
    isAuthenticated: () => boolean;
    runAutoLogin: (triggerLabel: string) => Promise<boolean>;
    onSuccess?: () => void;
  }> = [
    {
      key: 'MAIN',
      label: 'Main Zebu MYNT (SENSEX_SQUEEZE)',
      isAuthenticated: () => zebuClient.isAuthenticated(),
      runAutoLogin: (t) => brokerSessionService.autoLoginFromSavedCredentials(t),
      onSuccess: () => {
        void backfillTodayIndexCandles();
      },
    },
    {
      key: 'SENSEX_EXPIRY',
      label: 'Dedicated Zebu MYNT (SENSEX_EXPIRY)',
      isAuthenticated: () => expiryBrokerAuth.getClient().isAuthenticated(),
      runAutoLogin: (t) => expiryBrokerAuth.autoLoginFromSavedCredentials(t),
    },
    {
      key: 'NIFTY_INTRADAY',
      label: 'Dedicated Zebu MYNT (NIFTY_INTRADAY)',
      isAuthenticated: () => niftyBrokerAuth.getClient().isAuthenticated(),
      runAutoLogin: (t) => niftyBrokerAuth.autoLoginFromSavedCredentials(t),
    },
  ];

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
            // Clear pending flag if login succeeded OR if this account has no saved encrypted credentials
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

  // 2. Auto-refresh live margin (/Limits) & push fresh state to dashboard every 5 min (08:50–15:25 IST)
  //    for all authenticated accounts independently so late-arriving BOD margin/funds update on their own.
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
    if (expiryBrokerAuth.getClient().isAuthenticated()) {
      refreshTasks.push(expiryBrokerAuth.testAndRefreshMargin().catch(() => null));
    }
    if (niftyBrokerAuth.getClient().isAuthenticated()) {
      refreshTasks.push(niftyBrokerAuth.testAndRefreshMargin().catch(() => null));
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
    dedicatedAuths: [expiryBrokerAuth, niftyBrokerAuth],
    dedicatedReconcilers: [expiryReconciliationService, niftyReconciliationService],
  }).catch((err) => {
    console.error('[Startup Recovery] Non-fatal error (verify PostgreSQL DATABASE_URL):', err);
  });
});
