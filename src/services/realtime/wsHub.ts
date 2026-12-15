import { Server as HttpServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

export interface WsBroadcastEvent {
  type:
    | 'CLOCK'
    | 'TICK'
    | 'CANDLE_UPDATE'
    | 'CANDLE_CLOSE'
    | 'POSITIONS_UPDATE'
    | 'ORDERS_UPDATE'
    | 'LOG'
    | 'STATUS_UPDATE';
  payload: unknown;
}

/**
 * Low-latency WebSocket broadcast hub pushing live market ticks, P&L updates (<200ms),
 * candles, order slices, and execution logs to all connected browser tabs.
 */
export class RealtimeWsHub {
  private wss: WebSocketServer | null = null;
  private clients = new Set<WebSocket>();

  attach(server: HttpServer): void {
    this.wss = new WebSocketServer({ server, path: '/ws' });

    this.wss.on('connection', (ws) => {
      this.clients.add(ws);
      ws.send(
        JSON.stringify({
          type: 'STATUS_UPDATE',
          payload: { wsConnected: true, timestampMs: Date.now() },
        })
      );

      ws.on('close', () => {
        this.clients.delete(ws);
      });
      ws.on('error', () => {
        this.clients.delete(ws);
      });
    });
  }

  broadcast(event: WsBroadcastEvent): void {
    if (this.clients.size === 0) return;
    const serialized = JSON.stringify(event);
    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  getClientCount(): number {
    return this.clients.size;
  }
}

export const realtimeWsHub = new RealtimeWsHub();
