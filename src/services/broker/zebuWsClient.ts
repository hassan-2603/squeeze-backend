import EventEmitter from 'node:events';
import WebSocket from 'ws';
import { env } from '../../config/env.js';
import { d } from '../../utils/decimal.js';
import { getIstDateString } from '../../utils/clock.js';
import { CandleBar, MarketTick, ZebuCredentials } from './types.js';

export type FeedHealth = 'LIVE' | 'STALE';

/**
 * Zebu MYNT Market Data WebSocket Client (`wss://go.mynt.in/NorenWSAPI/`).
 * Maintains live tick subscriptions, auto-reconnect, LIVE/STALE feed health,
 * and real-time 1-minute candle aggregation for the active underlying index.
 */
export class ZebuMarketWsClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private credentials: ZebuCredentials | null = null;
  private subscribedKeys = new Set<string>(); // "EXCH|TOKEN"
  private latestTicks = new Map<string, MarketTick>();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private connected = false;
  private authenticated = false;
  private lastTickAtMs = 0;
  private intentionalClose = false;

  // 1-minute candle aggregator for index token
  private trackedIndexKey: string | null = null;
  private trackedIndexSymbol = 'SENSEX';
  private activeCandle: CandleBar | null = null;

  constructor(private readonly wsUrl: string = env.ZEBU_WS_URL) {
    super();
  }

  setTrackedIndex(exchange: string, token: string, symbol: string): void {
    this.trackedIndexKey = `${exchange}|${token}`;
    this.trackedIndexSymbol = symbol;
    this.subscribe([{ exchange, token }]);
  }

  connect(credentials: ZebuCredentials): void {
    this.credentials = credentials;
    this.intentionalClose = false;
    this.cleanupSocket();

    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.on('open', () => {
      this.connected = true;
      const authPayload = {
        t: 'c',
        uid: credentials.clientId,
        actid: credentials.accountId,
        susertoken: credentials.accessToken,
        source: 'API',
      };
      ws.send(JSON.stringify(authPayload));
      this.startHeartbeat();
      this.emit('status', { connected: true, authenticated: false });
    });

    ws.on('message', (rawData) => {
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
      this.stopHeartbeat();
      this.emit('status', { connected: false, authenticated: false });
      if (!this.intentionalClose && this.credentials) {
        this.scheduleReconnect();
      }
    });

    ws.on('error', (err) => {
      this.emit('error_log', err instanceof Error ? err.message : String(err));
    });
  }

  disconnect(): void {
    this.intentionalClose = true;
    this.credentials = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cleanupSocket();
    this.connected = false;
    this.authenticated = false;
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
      this.ws.send(JSON.stringify({ t: 't', k: newKeys.join('#') }));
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

  getActiveCandle(): CandleBar | null {
    return this.activeCandle;
  }

  /**
   * Public ingestion entry point (also useful for deterministic testing or quote fallback).
   */
  ingestTick(tick: MarketTick): void {
    const key = `${tick.exchange}|${tick.token}`;
    this.latestTicks.set(key, tick);
    this.lastTickAtMs = tick.timestampMs;
    this.emit('tick', tick);

    if (this.trackedIndexKey && key === this.trackedIndexKey) {
      this.updateIndexCandle(tick);
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const type = String(msg.t ?? '');
    if (type === 'ck') {
      if (String(msg.s ?? '') === 'OK') {
        this.authenticated = true;
        this.emit('status', { connected: true, authenticated: true });
        if (this.subscribedKeys.size > 0 && this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(
            JSON.stringify({ t: 't', k: Array.from(this.subscribedKeys).join('#') })
          );
        }
      } else {
        this.authenticated = false;
        this.emit('error_log', `Zebu WS auth rejected: ${JSON.stringify(msg)}`);
      }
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

  private updateIndexCandle(tick: MarketTick): void {
    const bucketTime = Math.floor(tick.timestampMs / 60_000) * 60;
    const tradingDate = getIstDateString(new Date(tick.timestampMs));

    if (!this.activeCandle) {
      this.activeCandle = {
        exchange: tick.exchange,
        token: tick.token,
        symbol: this.trackedIndexSymbol,
        tradingDate,
        bucketTime,
        open: tick.ltp,
        high: tick.ltp,
        low: tick.ltp,
        close: tick.ltp,
        volume: tick.volume ?? 0,
      };
      this.emit('candle_update', this.activeCandle);
      return;
    }

    if (bucketTime > this.activeCandle.bucketTime) {
      const closed = { ...this.activeCandle };
      this.emit('candle_close', closed);

      this.activeCandle = {
        exchange: tick.exchange,
        token: tick.token,
        symbol: this.trackedIndexSymbol,
        tradingDate,
        bucketTime,
        open: tick.ltp,
        high: tick.ltp,
        low: tick.ltp,
        close: tick.ltp,
        volume: tick.volume ?? 0,
      };
      this.emit('candle_update', this.activeCandle);
      return;
    }

    if (tick.ltp.gt(this.activeCandle.high)) this.activeCandle.high = tick.ltp;
    if (tick.ltp.lt(this.activeCandle.low)) this.activeCandle.low = tick.ltp;
    this.activeCandle.close = tick.ltp;
    if (tick.volume !== undefined) this.activeCandle.volume = tick.volume;
    this.emit('candle_update', this.activeCandle);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ t: 'h' }));
      }
    }, 25_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.credentials && !this.intentionalClose) {
        this.connect(this.credentials);
      }
    }, 3_000);
  }

  private cleanupSocket(): void {
    this.stopHeartbeat();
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
