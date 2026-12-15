import { describe, it, expect } from 'vitest';
import { GlobalOrderRateLimiter } from '../src/services/execution/rateLimiter.js';

describe('GlobalOrderRateLimiter (< 10 orders/sec)', () => {
  it('enforces FIFO ordering, >= 115ms spacing, and <= 8 calls per rolling 1000ms under concurrent bursts', async () => {
    let virtualNow = 10_000;
    const timestamps: number[] = [];
    const orderExecuted: number[] = [];

    const limiter = new GlobalOrderRateLimiter({
      minSpacingMs: 115,
      maxPerWindow: 8,
      windowMs: 1000,
      nowFn: () => virtualNow,
      sleepFn: async (ms: number) => {
        virtualNow += ms;
      },
    });

    // Fire 20 concurrent order mutations simultaneously
    const tasks = Array.from({ length: 20 }, (_, i) =>
      limiter.enqueue(`order-${i}`, async () => {
        timestamps.push(virtualNow);
        orderExecuted.push(i);
        return i;
      })
    );

    const results = await Promise.all(tasks);

    // 1. Strict FIFO order
    expect(results).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(orderExecuted).toEqual(Array.from({ length: 20 }, (_, i) => i));

    // 2. Minimum 115ms spacing between every consecutive dispatch
    for (let i = 1; i < timestamps.length; i++) {
      expect(timestamps[i] - timestamps[i - 1]).toBeGreaterThanOrEqual(115);
    }

    // 3. Never more than 8 order calls in any rolling 1,000ms window
    for (let i = 0; i < timestamps.length; i++) {
      const windowEnd = timestamps[i] + 1000;
      const countInWindow = timestamps.filter(
        (t) => t >= timestamps[i] && t < windowEnd
      ).length;
      expect(countInWindow).toBeLessThanOrEqual(8);
    }
  });
});
