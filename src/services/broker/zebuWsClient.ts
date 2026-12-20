import EventEmitter from 'node:events';
import WebSocket from 'ws';
import { env } from '../../config/env.js';
import { d } from '../../utils/decimal.js';
import { getIstClock, getIstDateString } from '../../utils/clock.js';
import { CandleBar, MarketTick, ZebuSessionBundle } from './types.js';

export type FeedHealth = 'LIVE' | 'STALE';

const PING_INTERVAL_MS = 20_000;
const PING_TIMEOUT_MS = 10_000;
const HEARTBEAT_INACTIVITY_MS = 15_000;
const MAX_TOKENS_PER_CHUNK = 50;
const CHUNK_SPACING_MS = 50;

/**
 * Zebu MYNT NorenWSTP Live WebSocket Client (`wss://go.mynt.in/NorenWSTP/`).
 *
 * - Sends exact handshake: {"t":"c","uid":"<uid>","actid":"<actid>","susertoken":"<susertoken>","source":"API"}
 * - Explicitly waits for {"t":"ck","s":"OK"} before marking wsConnected = true.
 * - Subscribes to order updates ({"t":"o","actid":"<actid>"}) and market tokens in chunks of max 50 with 50ms spacing.
 * - Ping every 20s (10s timeout), heartbeat {"t":"h"} every 15s of inactivity,
 *   and exponential backoff auto-reconnect (1s -> 2s -> ... -> 30s).
 */
export class ZebuMarketWsClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private session: ZebuSessionBundle | null = null;
  private subscribedKeys = new Set<string>(); // "EXCH|TOKEN"
  private latestTicks = new Map<string, MarketTick>();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private pongTimeoutTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 1_000;

  private connected = false;
  private authenticated = false;
  private lastActivityMs = 0;
  private lastTickAtMs = 0;
  private intentionalClose = false;

  // Multi-index 1-minute candle aggregators (e.g. BSE|1 SENSEX and NSE|26000 NIFTY)
  private trackedIndices = new Map<string, { symbol: string; activeCandle: CandleBar | null }>();
  private primaryIndexKey: string | null = null;

  constructor(private readonly wsUrl: string = env.ZEBU_WS_URL) {
    super();
  }

  setTrackedIndex(exchange: string, token: string, symbol: string): void {
    this.primaryIndexKey = `${exchange}|${token}`;
    this.addTrackedIndex(exchange, token, symbol);
  }

  addTrackedIndex(exchange: string, token: string, symbol: string): void {
    const key = `${exchange}|${token}`;
    if (!this.trackedIndices.has(key)) {
      this.trackedIndices.set(key, { symbol, activeCandle: null });
    } else {
      this.trackedIndices.get(key)!.symbol = symbol;
    }
    this.subscribe([{ exchange, token }]);
  }

  connect(bundle: ZebuSessionBundle): void {
    this.session = { ...bundle };
    this.intentionalClose = false;
    this.cleanupSocket();

    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.on('open', () => {
      this.connected = true;
      this.authenticated = false;
      this.lastActivityMs = Date.now();
      this.reconnectDelayMs = 1_000;

      const handshake = {
        t: 'c',
        uid: bundle.uid,
        actid: bundle.actid,
        susertoken: bundle.susertoken,
        source: 'API',
      };
      ws.send(JSON.stringify(handshake));
      this.startKeepAlive();
      this.emit('status', { connected: true, authenticated: false });
    });

    ws.on('pong', () => {
      this.lastActivityMs = Date.now();
      if (this.pongTimeoutTimer) {
        clearTimeout(this.pongTimeoutTimer);
        this.pongTimeoutTimer = null;
      }
    });

    ws.on('message', (rawData) => {
      this.lastActivityMs = Date.now();
      try {
        const msg = JSON.parse(rawData.toString()) as Record<string, unknown>;
        this.handleMessage(msg);
      } catch {
        // Ignore malformed frame
      }
    });

    ws.on('close', () => {
      this.connected = false;
      this.authenticated = false;
      this.stopKeepAlive();
      this.emit('status', { connected: false, authenticated: false });
      if (!this.intentionalClose && this.session) {
        this.scheduleReconnect();
      }
    });

    ws.on('error', (err) => {
      this.emit('error_log', err instanceof Error ? err.message : String(err));
    });
  }

  disconnect(): void {
    this.intentionalClose = true;
    this.session = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cleanupSocket();
    this.connected = false;
    this.authenticated = false;
    this.emit('status', { connected: false, authenticated: false });
  }

  subscribe(instruments: Array<{ exchange: string; token: string }>): void {
    const newKeys: string[] = [];
    for (const inst of instruments) {
      const key = `${inst.exchange}|${inst.token}`;
      if (!this.subscribedKeys.has(key)) {
        this.subscribedKeys.add(key);
        newKeys.push(key);
      }
    }
    if (newKeys.length > 0 && this.authenticated && this.ws?.readyState === WebSocket.OPEN) {
      void this.sendChunkedSubscriptions(newKeys);
    }
  }

  unsubscribe(instruments: Array<{ exchange: string; token: string }>): void {
    const removed: string[] = [];
    for (const inst of instruments) {
      const key = `${inst.exchange}|${inst.token}`;
      if (this.subscribedKeys.delete(key)) {
        removed.push(key);
      }
    }
    if (removed.length > 0 && this.authenticated && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ t: 'u', k: removed.join('#') }));
    }
  }

  getLatestTick(exchange: string, token: string): MarketTick | undefined {
    return this.latestTicks.get(`${exchange}|${token}`);
  }

  getFeedHealth(nowMs: number = Date.now()): FeedHealth {
    if (!this.authenticated) return 'STALE';
    if (this.lastTickAtMs === 0) return 'STALE';
    return nowMs - this.lastTickAtMs <= 10_000 ? 'LIVE' : 'STALE';
  }

  isConnected(): boolean {
    return this.connected && this.authenticated;
  }

  getActiveCandle(exchange?: string, token?: string): CandleBar | null {
    const key = exchange && token ? `${exchange}|${token}` : this.primaryIndexKey;
    if (!key) return null;
    return this.trackedIndices.get(key)?.activeCandle ?? null;
  }

  ingestTick(tick: MarketTick): void {
    const key = `${tick.exchange}|${tick.token}`;
    this.latestTicks.set(key, tick);
    this.lastTickAtMs = tick.timestampMs;

    // Close any completed minute candle BEFORE emitting the new minute's tick
    // so next-minute open entries & ISL exits fire immediately on the first tick of the new minute.
    if (this.trackedIndices.has(key)) {
      this.updateIndexCandle(key, tick);
    }

    this.emit('tick', tick);
  }

  /**
   * Called by the 1-second authoritative server clock so completed 1-minute candles
   * for ALL tracked indices (SENSEX + NIFTY) close promptly at :00 even if ticks pause briefly.
   */
  flushCompletedCandleIfMinuteRolled(nowMs: number = Date.now()): void {
    const currentBucket = Math.floor(nowMs / 60_000) * 60;
    for (const tracker of this.trackedIndices.values()) {
      if (!tracker.activeCandle) continue;
      if (currentBucket > tracker.activeCandle.bucketTime) {
        const closed = { ...tracker.activeCandle };
        tracker.activeCandle = null;
        this.emit('candle_close', closed);
      }
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const type = String(msg.t ?? '');

    if (type === 'ck') {
      if (String(msg.s ?? '') === 'OK') {
        this.authenticated = true;
        this.emit('status', { connected: true, authenticated: true });

        // Subscribe to live order updates for account
        if (this.session?.actid && this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ t: 'o', actid: this.session.actid }));
        }

        // Subscribe to all tracked market tokens in chunks of max 50 with 50ms spacing
        if (this.subscribedKeys.size > 0) {
          void this.sendChunkedSubscriptions(Array.from(this.subscribedKeys));
        }
      } else {
        this.authenticated = false;
        this.emit('error_log', `NorenWSTP handshake rejected: ${JSON.stringify(msg)}`);
      }
      return;
    }

    if (type === 'om') {
      this.emit('order_update', msg);
      return;
    }

    if ((type === 'tk' || type === 'tf') && msg.e && msg.tk && msg.lp !== undefined) {
      const tick: MarketTick = {
        exchange: String(msg.e),
        token: String(msg.tk),
        ltp: d(msg.lp as string | number),
        volume: msg.v ? Number(msg.v) : undefined,
        timestampMs: Date.now(),
      };
      this.ingestTick(tick);
    }
  }

  private async sendChunkedSubscriptions(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += MAX_TOKENS_PER_CHUNK) {
      if (!this.authenticated || this.ws?.readyState !== WebSocket.OPEN) return;
      const chunk = keys.slice(i, i + MAX_TOKENS_PER_CHUNK);
      this.ws.send(JSON.stringify({ t: 't', k: chunk.join('#') }));
      if (i + MAX_TOKENS_PER_CHUNK < keys.length) {
        await new Promise((r) => setTimeout(r, CHUNK_SPACING_MS));
      }
    }
  }

  private updateIndexCandle(key: string, tick: MarketTick): void {
    // Only build 1-minute index candles during official Indian market hours (09:15–15:30 IST)
    const ist = getIstClock(new Date(tick.timestampMs));
    if (ist.minutesFromMidnight < 9 * 60 + 15 || ist.minutesFromMidnight > 15 * 60 + 30) {
      return;
    }

    const tracker = this.trackedIndices.get(key);
    if (!tracker) return;

    const bucketTime = Math.floor(tick.timestampMs / 60_000) * 60;
    const tradingDate = getIstDateString(new Date(tick.timestampMs));

    if (!tracker.activeCandle) {
      tracker.activeCandle = {
        exchange: tick.exchange,
        token: tick.token,
        symbol: tracker.symbol,
        tradingDate,
        bucketTime,
        open: tick.ltp,
        high: tick.ltp,
        low: tick.ltp,
        close: tick.ltp,
        volume: tick.volume ?? 0,
      };
      this.emit('candle_update', tracker.activeCandle);
      return;
    }

    if (bucketTime > tracker.activeCandle.bucketTime) {
      const closed = { ...tracker.activeCandle };
      this.emit('candle_close', closed);

      tracker.activeCandle = {
        exchange: tick.exchange,
        token: tick.token,
        symbol: tracker.symbol,
        tradingDate,
        bucketTime,
        open: tick.ltp,
        high: tick.ltp,
        low: tick.ltp,
        close: tick.ltp,
        volume: tick.volume ?? 0,
      };
      this.emit('candle_update', tracker.activeCandle);
      return;
    }

    if (tick.ltp.gt(tracker.activeCandle.high)) tracker.activeCandle.high = tick.ltp;
    if (tick.ltp.lt(tracker.activeCandle.low)) tracker.activeCandle.low = tick.ltp;
    tracker.activeCandle.close = tick.ltp;
    if (tick.volume !== undefined) tracker.activeCandle.volume = tick.volume;
    this.emit('candle_update', tracker.activeCandle);
  }

  private startKeepAlive(): void {
    this.stopKeepAlive();

    // WebSocket ping every 20s with 10s pong timeout
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.ping();
        this.pongTimeoutTimer = setTimeout(() => {
          this.ws?.terminate();
        }, PING_TIMEOUT_MS);
      }
    }, PING_INTERVAL_MS);

    // Send NorenWSTP heartbeat {"t":"h"} every 15s of inactivity
    this.heartbeatTimer = setInterval(() => {
      if (
        this.authenticated &&
        this.ws?.readyState === WebSocket.OPEN &&
        Date.now() - this.lastActivityMs >= HEARTBEAT_INACTIVITY_MS
      ) {
        this.ws.send(JSON.stringify({ t: 'h' }));
        this.lastActivityMs = Date.now();
      }
    }, 5_000);
  }

  private stopKeepAlive(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimeoutTimer) {
      clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(30_000, this.reconnectDelayMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.session && !this.intentionalClose) {
        this.connect(this.session);
      }
    }, delay);
  }

  private cleanupSocket(): void {
    this.stopKeepAlive();
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {
        // Ignore close error
      }
      this.ws = null;
    }
  }
}

export const zebuWsClient = new ZebuMarketWsClient();
