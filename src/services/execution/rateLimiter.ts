/**
 * Strict Global < 10 Orders/Second Rate Limiter.
 *
 * Single FIFO async queue wrapping EVERY broker order mutation
 * (PlaceOrder, ModifyOrder, CancelOrder).
 * Enforces:
 *   1. Minimum 115 ms spacing between consecutive order dispatches.
 *   2. Maximum 8 order calls per rolling 1,000 ms window.
 */
export interface RateLimiterOptions {
  minSpacingMs?: number;
  maxPerWindow?: number;
  windowMs?: number;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}

interface QueueItem<T> {
  label: string;
  task: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

export class GlobalOrderRateLimiter {
  private readonly minSpacingMs: number;
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private queue: QueueItem<unknown>[] = [];
  private processing = false;
  private dispatchTimestamps: number[] = [];
  private lastDispatchAt = 0;

  constructor(options: RateLimiterOptions = {}) {
    this.minSpacingMs = options.minSpacingMs ?? 115;
    this.maxPerWindow = options.maxPerWindow ?? 8;
    this.windowMs = options.windowMs ?? 1000;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  enqueue<T>(label: string, task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        label,
        task: task as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      if (!this.processing) {
        void this.drain();
      }
    });
  }

  getQueueDepth(): number {
    return this.queue.length;
  }

  getRecentDispatchCount(): number {
    const cutoff = this.nowFn() - this.windowMs;
    this.dispatchTimestamps = this.dispatchTimestamps.filter((t) => t > cutoff);
    return this.dispatchTimestamps.length;
  }

  private async drain(): Promise<void> {
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        await this.waitForSlot();
        const item = this.queue.shift();
        if (!item) break;

        const dispatchTime = this.nowFn();
        this.lastDispatchAt = dispatchTime;
        this.dispatchTimestamps.push(dispatchTime);

        try {
          const result = await item.task();
          item.resolve(result);
        } catch (err) {
          item.reject(err);
        }
      }
    } finally {
      this.processing = false;
    }
  }

  private async waitForSlot(): Promise<void> {
    while (true) {
      const now = this.nowFn();
      const cutoff = now - this.windowMs;
      this.dispatchTimestamps = this.dispatchTimestamps.filter((t) => t > cutoff);

      let waitMs = 0;

      if (this.lastDispatchAt > 0) {
        const sinceLast = now - this.lastDispatchAt;
        if (sinceLast < this.minSpacingMs) {
          waitMs = Math.max(waitMs, this.minSpacingMs - sinceLast);
        }
      }

      if (this.dispatchTimestamps.length >= this.maxPerWindow) {
        const oldest = this.dispatchTimestamps[0];
        const untilWindowFree = oldest + this.windowMs - now + 1;
        if (untilWindowFree > 0) {
          waitMs = Math.max(waitMs, untilWindowFree);
        }
      }

      if (waitMs <= 0) {
        return;
      }

      await this.sleepFn(waitMs);
    }
  }
}

export const globalOrderRateLimiter = new GlobalOrderRateLimiter({
  minSpacingMs: 115,
  maxPerWindow: 8,
  windowMs: 1000,
});
