import http from 'node:http';
import express from 'express';
import cors from 'cors';
import { env } from './config/env.js';
import { getIstClock } from './utils/clock.js';
import { zebuClient } from './services/broker/zebuClient.js';
import { zebuWsClient } from './services/broker/zebuWsClient.js';
import { BrokerSessionService } from './services/broker/brokerSessionService.js';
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

const executionEngine = new ExecutionEngine(zebuClient, {
  onOrderUpdated: () => realtimeWsHub.broadcast({ type: 'ORDERS_UPDATE', payload: { ts: Date.now() } }),
  onPositionUpdated: () =>
    realtimeWsHub.broadcast({ type: 'POSITIONS_UPDATE', payload: { ts: Date.now() } }),
});

const strategyEngine = new StrategyEngine(zebuClient, zebuWsClient, executionEngine);
const reconciliationService = new ReconciliationService(
  zebuClient,
  zebuWsClient,
  executionEngine,
  () => strategyEngine.getStrategy()
);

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
reconciliationService.setOnReconciled(() => {
  realtimeWsHub.broadcast({ type: 'ORDERS_UPDATE', payload: { ts: Date.now() } });
  realtimeWsHub.broadcast({ type: 'POSITIONS_UPDATE', payload: { ts: Date.now() } });
});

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

zebuWsClient.on('status', () => broadcastState());

// Stream live execution logs to frontend
executionLogger.subscribe((entry) => {
  realtimeWsHub.broadcast({ type: 'LOG', payload: entry });
});

// Broadcast authoritative IST server clock every 1 second
setInterval(() => {
  realtimeWsHub.broadcast({
    type: 'CLOCK',
    payload: {
      clock: getIstClock(),
      marketFeed: zebuWsClient.getFeedHealth(),
    },
  });
}, 1000);

const apiRouter = createApiRouter({
  zebuClient,
  wsClient: zebuWsClient,
  brokerSessionService,
  executionEngine,
  reconciliationService,
  strategyEngine,
  broadcastState,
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
  }).catch((err) => {
    console.error('[Startup Recovery] Non-fatal error (verify PostgreSQL DATABASE_URL):', err);
  });
});
