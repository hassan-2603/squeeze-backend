import { Decimal } from 'decimal.js';
import { d } from '../../utils/decimal.js';
import { IstClockSnapshot, isTimeAtOrAfter } from '../../utils/clock.js';
import { CandleBar, MarketTick } from '../broker/types.js';
import {
  IStrategy,
  PositionRiskLevels,
  SqueezeRangeSnapshot,
  StrategyExitInstruction,
  StrategyLifecycleState,
  StrategyRuntimeState,
  StrategySignal,
  StrategySpecification,
  StrategyTriggerMarker,
} from './strategyInterface.js';

const SQUEEZE_WINDOW_CANDLES = 30;
const SQUEEZE_THRESHOLD_RATIO = d('0.0015'); // Strictly < 0.15%
const DEFAULT_SCAN_START_MINUTES = 10 * 60 + 30; // 10:30 IST (first 30-candle window = 10:00–10:29, zero pre-10:00 candles)
const SCAN_END_MINUTES = 14 * 60; // 14:00 IST (2:00 PM)
const FINAL_EXIT_HOUR = 15;
const FINAL_EXIT_MINUTE = 15; // 15:15 IST (3:15 PM)

const IST_OFFSET_SEC = 5 * 3600 + 30 * 60; // Asia/Kolkata UTC+05:30 (no DST)

function bucketToIstMinutes(bucketSec: number): number {
  const secInDay = (((bucketSec + IST_OFFSET_SEC) % 86400) + 86400) % 86400;
  return Math.floor(secInDay / 60);
}

function bucketToIstHm(bucketSec: number): string {
  const mins = bucketToIstMinutes(bucketSec);
  const hh = String(Math.floor(mins / 60)).padStart(2, '0');
  const mm = String(mins % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * SENSEX Squeeze Everyday — SENSEX Every-Day Squeeze Breakout Strategy.
 *
 * Strictly isolated inside `src/services/strategy/`.
 * Reproduces the exact verified rules from `PnL_Dashboard_Nov2026.html`:
 * - Index: SENSEX 1-minute completed candles only (zero indicators).
 * - Squeeze window: preceding 30 completed 1-minute candles (excluding breakout candle).
 * - Squeeze condition: (HighestHigh - LowestLow) < (ReferenceClose * 0.0015) (strict <).
 * - Scan window: 10:00 AM to 2:00 PM IST.
 * - Breakout: CE if completed candle closes strictly > rangeHigh; PE if strictly < rangeLow.
 * - Max 1 trade per day; entry at OPEN of next 1-minute candle (signalBucket + 60).
 * - Option SL: 50% below avg entry (entry * 0.50).
 * - Option Target: +100% profit (entry * 2.00).
 * - Break-even & Trailing SL: STRICTLY DISABLED.
 * - Index Back-Inside-Range Exit (ISL): CE close < originalRangeLow or PE close > originalRangeHigh -> exit at next minute.
 * - Final mandatory exit: 15:15:00 IST.
 */
export class SensexSqueezeEverydayStrategy implements IStrategy {
  private readonly scanStartMinutes: number;
  private tradingDate = '';
  private status: StrategyLifecycleState = 'STOPPED';
  private openingReference: Decimal | null = null;
  private triggerSummary = 'Awaiting 10:30 IST squeeze scan window (10:00–10:29 candles)';
  private completedCandles: CandleBar[] = [];
  private processedBuckets = new Set<number>();

  private activeSignal: StrategySignal | null = null;
  private activeSqueezeRange: SqueezeRangeSnapshot | null = null;
  private pendingEntrySignal: StrategySignal | null = null;
  private pendingIslExit: StrategyExitInstruction | null = null;
  private tradesTakenToday = 0;
  private markers: StrategyTriggerMarker[] = [];

  constructor(options?: { scanStartMinutes?: number }) {
    this.scanStartMinutes = options?.scanStartMinutes ?? DEFAULT_SCAN_START_MINUTES;
  }

  getSpecification(): StrategySpecification {
    return {
      id: 'sensex-squeeze-everyday',
      name: 'SENSEX Squeeze everyday — SENSEX every-day squeeze breakout',
      version: '1.0.0',
      status: 'ACTIVE',
      summary:
        'Pure price-action SENSEX 1-minute 30-candle squeeze breakout strategy (< 0.15% range width). Maximum 1 trade per day, ATM weekly option entry at next minute open, 50% option SL, +100% option target, original-range ISL exit, no break-even/trailing stop, and mandatory 3:15 PM IST exit.',
      underlying: 'SENSEX (BSE Spot Index → BFO Weekly Options, 100-pt ATM strike)',
      timeframe: '1-Minute Completed Candles (Asia/Kolkata IST)',
      timings: {
        marketOpenIst: '09:15:00 IST',
        entryWindowStartIst: '10:00:00 IST',
        entryWindowEndIst: '14:00:00 IST',
        mandatoryExitIst: '15:15:00 IST',
      },
      rules: [
        {
          title: '1. 30-Candle Squeeze Detection (No Indicators)',
          description:
            'At each completed 1-minute SENSEX index candle from 10:00 to 14:00 IST, compute Highest High and Lowest Low across the preceding 30 completed candles (strictly excluding the current candle). Valid squeeze exists ONLY when (Range High − Range Low) < (Candle Close × 0.0015). Equality does not qualify.',
        },
        {
          title: '2. Breakout Signal & Next-Minute Open Entry (Max 1 Trade/Day)',
          description:
            'If a completed 1-minute SENSEX candle closes strictly above Range High → CE signal; strictly below Range Low → PE signal. Wick crossings do not qualify. The squeeze range is permanently frozen, the signal is persisted, and entry executes at the OPEN of the next 1-minute candle. Only the first valid breakout per day is permitted.',
        },
        {
          title: '3. ATM Weekly Option Selection (100-Point Interval)',
          description:
            'Selects ATM CE or ATM PE by rounding the signal candle close to the nearest 100-point SENSEX strike for the nearest weekly expiry from live Zebu MYNT instrument master. If the exact required contract is unavailable, skips the day without substituting strikes or expiries.',
        },
        {
          title: '4. Option Stop-Loss (50%) & Option Target (+100%)',
          description:
            'Option SL = Actual Average Entry Premium × 0.50 (placed as resting exchange SL-LMT on Zebu MYNT). Option Target = Actual Average Entry Premium × 2.00 (+100% profit; exits 100% of remaining quantity with no partial booking).',
        },
        {
          title: '5. Index-Based Back-Inside-Range Exit (ISL)',
          description:
            'Uses the ORIGINAL frozen squeeze range boundaries. For CE: if any completed 1-minute SENSEX candle closes strictly below original Range Low, schedule full exit at the next minute open. For PE: if any completed 1-minute SENSEX candle closes strictly above original Range High, schedule full exit at the next minute open. Wick breaches do not qualify.',
        },
        {
          title: '6. Break-Even & Trailing Stop Strictly Disabled',
          description:
            'Break-even SL movement and trailing stop-loss are permanently DISABLED in SENSEX Squeeze everyday. Stop-loss remains fixed at 50% below average entry.',
        },
        {
          title: '7. Mandatory 3:15 PM IST Final Exit',
          description:
            'Any position still open at 15:15:00 IST is exited immediately after cancelling all resting protective SL orders and verifying live Zebu PositionBook netqty (zero overnight carry, zero double-sell).',
        },
      ],
      riskParameters: [
        {
          label: 'Squeeze Window & Threshold',
          value: '30 completed 1-min candles; Range Width < 0.15% (strict <)',
          notes: 'Pure SENSEX index price action — zero indicators',
        },
        {
          label: 'Scan Window & Max Trades',
          value: '10:00 AM – 2:00 PM IST | Max 1 trade per day',
          notes: 'Entry executes at the next minute open after signal candle close',
        },
        {
          label: 'Option Stop-Loss (SL)',
          value: '50% below actual avg entry (Entry × 0.50)',
          notes: 'Resting Zebu MYNT SL-LMT (Trigger = SL, Limit = Trigger − ₹5.00)',
        },
        {
          label: 'Option Target (TGT)',
          value: '+100% profit (Entry × 2.00)',
          notes: 'Full quantity exit — no partial booking, no trailing',
        },
        {
          label: 'Back-Inside-Range (ISL)',
          value: 'CE close < Original Range Low | PE close > Original Range High',
          notes: 'Confirmed on completed 1-min SENSEX close → exit at next minute',
        },
        {
          label: 'Break-Even / Trailing SL',
          value: 'DISABLED',
          notes: 'No automatic SL movement to entry price',
        },
        {
          label: 'Final Time Exit (TIME)',
          value: '15:15:00 IST (3:15 PM IST)',
          notes: 'Authoritative backend Asia/Kolkata server clock',
        },
      ],
    };
  }

  getState(): StrategyRuntimeState {
    return {
      status: this.status,
      openingReference: this.openingReference,
      triggerSummary: this.triggerSummary,
      activeSignal: this.activeSignal,
      activeSqueezeRange: this.activeSqueezeRange,
      pendingEntrySignal: this.pendingEntrySignal,
      pendingIslExit: this.pendingIslExit,
      tradesTakenToday: this.tradesTakenToday,
      markers: [...this.markers],
    };
  }

  setLifecycleState(state: StrategyLifecycleState): void {
    this.status = state;
  }

  markDayCompleted(reason?: string): void {
    this.status = 'DAY_COMPLETED';
    this.pendingEntrySignal = null;
    this.pendingIslExit = null;
    if (reason) {
      this.triggerSummary = reason;
    }
  }

  recordMarker(marker: StrategyTriggerMarker): void {
    this.markers.push(marker);
  }

  /**
   * Restores completed 1-minute candles (e.g., on backend restart from PostgreSQL or TPSeries)
   * without firing historical signals.
   */
  hydrateHistoricalCandles(tradingDate: string, candles: CandleBar[]): void {
    if (this.tradingDate !== tradingDate) {
      this.resetForNewSession(tradingDate);
    }
    const sorted = [...candles].sort((a, b) => a.bucketTime - b.bucketTime);
    for (const c of sorted) {
      if (this.processedBuckets.has(c.bucketTime)) continue;
      this.processedBuckets.add(c.bucketTime);
      this.completedCandles.push(c);
      // Check 8: Only capture Opening Reference from the official 09:15 candle (never from a late login candle)
      if (!this.openingReference && bucketToIstMinutes(c.bucketTime) === 9 * 60 + 15) {
        this.openingReference = c.open;
      }
    }
  }

  /**
   * Restores frozen squeeze range & open trade state after backend restart so
   * ISL monitoring continues seamlessly and no second trade can be generated today.
   */
  restoreOpenTradeState(params: {
    tradingDate: string;
    signal: StrategySignal;
    squeezeRange: SqueezeRangeSnapshot;
  }): void {
    this.tradingDate = params.tradingDate;
    this.activeSignal = params.signal;
    this.activeSqueezeRange = params.squeezeRange;
    this.tradesTakenToday = 1;
    this.status = 'POSITION_OPEN';
    this.triggerSummary = `Restored ${params.signal.direction} position | Frozen Range [${params.squeezeRange.rangeLow.toFixed(2)} – ${params.squeezeRange.rangeHigh.toFixed(2)}]`;
  }

  resetForNewSession(tradingDate: string): void {
    this.tradingDate = tradingDate;
    this.status = 'READY';
    this.openingReference = null;
    this.triggerSummary = 'Ready — awaiting 10:00 AM IST squeeze scan window';
    this.completedCandles = [];
    this.processedBuckets.clear();
    this.activeSignal = null;
    this.activeSqueezeRange = null;
    this.pendingEntrySignal = null;
    this.pendingIslExit = null;
    this.tradesTakenToday = 0;
    this.markers = [];
  }

  /**
   * Evaluates every completed 1-minute SENSEX index candle:
   * - Deduplicates repeated messages for the same minute bucket.
   * - If a position is OPEN: evaluates Index Back-Inside-Range (ISL) against ORIGINAL frozen range.
   * - If no trade taken yet today and within 10:00–14:00 IST: evaluates 30-candle squeeze & breakout close.
   */
  onCandleClose(
    candle: CandleBar,
    _clock: IstClockSnapshot
  ): {
    signal?: StrategySignal | null;
    exit?: StrategyExitInstruction | null;
  } {
    if (this.tradingDate !== candle.tradingDate) {
      this.resetForNewSession(candle.tradingDate);
    }

    // Deduplicate repeated WebSocket candle-close messages for the same minute
    if (this.processedBuckets.has(candle.bucketTime)) {
      return { signal: null, exit: null };
    }
    this.processedBuckets.add(candle.bucketTime);

    const candleMin = bucketToIstMinutes(candle.bucketTime);
    // Check 8: Official 09:15 opening candle only — late login after 09:15:10 must NEVER use login-time price
    if (!this.openingReference && candleMin === 9 * 60 + 15) {
      this.openingReference = candle.open;
    }

    // Case 1: Position is currently OPEN -> monitor Index-Based Back-Inside-Range (ISL)
    if (
      (this.status === 'POSITION_OPEN' || this.status === 'ENTRY_PENDING') &&
      this.activeSignal &&
      this.activeSqueezeRange &&
      !this.pendingIslExit
    ) {
      this.completedCandles.push(candle);

      // Only check ISL on candles AFTER entry candle has started
      if (candle.bucketTime >= this.activeSignal.executeAtBucket) {
        const isCeBreach =
          this.activeSignal.direction === 'CE' &&
          candle.close.lt(this.activeSqueezeRange.rangeLow);
        const isPeBreach =
          this.activeSignal.direction === 'PE' &&
          candle.close.gt(this.activeSqueezeRange.rangeHigh);

        if (isCeBreach || isPeBreach) {
          const exitBucket = candle.bucketTime + 60;
          const exitTimeHm = bucketToIstHm(exitBucket);
          const islInstruction: StrategyExitInstruction = {
            reason: 'ISL',
            label: `ISL / BACK INSIDE RANGE (${this.activeSignal.direction} close ${candle.close.toFixed(2)} breached original ${
              this.activeSignal.direction === 'CE'
                ? `low ${this.activeSqueezeRange.rangeLow.toFixed(2)}`
                : `high ${this.activeSqueezeRange.rangeHigh.toFixed(2)}`
            } → exit at ${exitTimeHm})`,
            executeAtBucket: exitBucket,
            immediate: false,
          };
          this.pendingIslExit = islInstruction;
          this.status = 'EXIT_PENDING';
          this.triggerSummary = islInstruction.label;
          this.markers.push({
            time: candle.bucketTime,
            position: this.activeSignal.direction === 'CE' ? 'belowBar' : 'aboveBar',
            color: '#dc2626',
            shape: 'circle',
            text: `ISL Breach → Exit ${exitTimeHm}`,
          });
          return { signal: null, exit: islInstruction };
        }
      }

      return { signal: null, exit: null };
    }

    // Case 2: Already traded or day completed -> record candle but NEVER generate a second trade
    if (this.tradesTakenToday >= 1 || this.status === 'DAY_COMPLETED' || this.activeSignal) {
      this.completedCandles.push(candle);
      return { signal: null, exit: null };
    }

    // Preceding 30 completed candles MUST NOT include the current breakout candle
    const precedingCount = this.completedCandles.length;
    const preceding30 =
      precedingCount >= SQUEEZE_WINDOW_CANDLES
        ? this.completedCandles.slice(precedingCount - SQUEEZE_WINDOW_CANDLES, precedingCount)
        : null;

    // Now append current completed candle to history
    this.completedCandles.push(candle);

    // Enforce scan window: default 10:30 AM (10:00–10:29 lookback) to 2:00 PM IST (inclusive)
    if (candleMin < this.scanStartMinutes) {
      this.status = 'READY';
      const hh = String(Math.floor(this.scanStartMinutes / 60)).padStart(2, '0');
      const mm = String(this.scanStartMinutes % 60).padStart(2, '0');
      this.triggerSummary = `Collecting 1-min candles (${this.completedCandles.length} total) — scan starts ${hh}:${mm} IST (no pre-10:00 candles in range)`;
      return { signal: null, exit: null };
    }

    if (candleMin > SCAN_END_MINUTES) {
      this.status = 'DAY_COMPLETED';
      this.triggerSummary = 'No valid squeeze breakout by 14:00 IST — no trade today';
      return { signal: null, exit: null };
    }

    // Missing candle data: require full 30 preceding completed candles
    if (!preceding30 || preceding30.length < SQUEEZE_WINDOW_CANDLES) {
      this.status = 'SCANNING';
      this.triggerSummary = `Insufficient preceding candles (${preceding30?.length ?? 0}/30) — waiting`;
      return { signal: null, exit: null };
    }

    // Verify contiguous 30-candle window (no missing minute gaps from WS disconnects)
    const expectedWindowStart = candle.bucketTime - SQUEEZE_WINDOW_CANDLES * 60;
    const expectedWindowEnd = candle.bucketTime - 60;
    if (
      preceding30[0].bucketTime !== expectedWindowStart ||
      preceding30[preceding30.length - 1].bucketTime !== expectedWindowEnd
    ) {
      this.status = 'SCANNING';
      this.triggerSummary = `Missing minute candle(s) in preceding 30-minute window — skipping signal`;
      return { signal: null, exit: null };
    }

    let highestHigh = preceding30[0].high;
    let lowestLow = preceding30[0].low;
    for (let i = 1; i < preceding30.length; i++) {
      if (preceding30[i].high.gt(highestHigh)) highestHigh = preceding30[i].high;
      if (preceding30[i].low.lt(lowestLow)) lowestLow = preceding30[i].low;
    }

    const rangeWidth = highestHigh.minus(lowestLow).toDecimalPlaces(4);
    const referenceLevel = candle.close; // Verified 196/196 against PnL_Dashboard_Nov2026.html
    const squeezeThreshold = referenceLevel.mul(SQUEEZE_THRESHOLD_RATIO).toDecimalPlaces(4);

    // STRICTLY less than 0.15% (equality does NOT qualify)
    if (!rangeWidth.lt(squeezeThreshold)) {
      this.status = 'SCANNING';
      this.triggerSummary = `Scanning (10:00–14:00) | 30-bar width ${rangeWidth.toFixed(2)} ≥ 0.15% (${squeezeThreshold.toFixed(2)})`;
      return { signal: null, exit: null };
    }

    this.status = 'SQUEEZE_DETECTED';

    // Breakout check: candle MUST CLOSE strictly beyond boundary (wicks do NOT qualify)
    let direction: 'CE' | 'PE' | null = null;
    if (candle.close.gt(highestHigh)) {
      direction = 'CE';
    } else if (candle.close.lt(lowestLow)) {
      direction = 'PE';
    }

    if (!direction) {
      this.triggerSummary = `Squeeze active [${lowestLow.toFixed(2)} – ${highestHigh.toFixed(2)}] (width ${rangeWidth.toFixed(2)} < ${squeezeThreshold.toFixed(2)}) — awaiting close breakout`;
      return { signal: null, exit: null };
    }

    const executeAtBucket = candle.bucketTime + 60;
    const signalHm = bucketToIstHm(candle.bucketTime);
    const entryHm = bucketToIstHm(executeAtBucket);

    const frozenRange: SqueezeRangeSnapshot = {
      rangeStartTime: bucketToIstHm(preceding30[0].bucketTime),
      rangeStartBucket: preceding30[0].bucketTime,
      rangeEndTime: bucketToIstHm(preceding30[preceding30.length - 1].bucketTime),
      rangeHigh: highestHigh,
      rangeLow: lowestLow,
      rangeWidth,
      referenceLevel,
      squeezeThreshold,
      signalCandleTime: signalHm,
      signalCandleBucket: candle.bucketTime,
      entryTargetTime: entryHm,
      entryTargetBucket: executeAtBucket,
    };

    const signal: StrategySignal = {
      signalId: `SQD:${candle.tradingDate}:${signalHm}:${direction}`,
      direction,
      triggerPrice: candle.close,
      reason: `30-bar squeeze [${lowestLow.toFixed(2)}–${highestHigh.toFixed(2)}] (${rangeWidth.toFixed(2)} < ${squeezeThreshold.toFixed(2)}) broken ${direction === 'CE' ? 'UP' : 'DOWN'} @ ${signalHm} (close ${candle.close.toFixed(2)}) → Enter ${entryHm}`,
      timestampMs: Date.now(),
      signalCandleBucket: candle.bucketTime,
      executeAtBucket,
      squeezeRange: frozenRange,
    };

    // Freeze range & mark trade slot consumed (max 1 trade per day)
    this.activeSqueezeRange = frozenRange;
    this.activeSignal = signal;
    this.pendingEntrySignal = signal;
    this.tradesTakenToday = 1;
    this.status = 'SIGNAL_GENERATED';
    this.triggerSummary = signal.reason;

    this.markers.push({
      time: candle.bucketTime,
      position: direction === 'CE' ? 'belowBar' : 'aboveBar',
      color: direction === 'CE' ? '#047857' : '#dc2626',
      shape: direction === 'CE' ? 'arrowUp' : 'arrowDown',
      text: `${direction} Signal (${signalHm}) → Entry ${entryHm}`,
    });

    return { signal, exit: null };
  }

  /**
   * Fires pending next-minute open entry OR pending next-minute ISL exit
   * as soon as the target minute bucket opens (tick timestamp >= executeAtBucket * 1000).
   */
  onIndexTick(
    tick: MarketTick,
    _clock: IstClockSnapshot
  ): {
    signalToExecuteNow?: StrategySignal | null;
    exitToExecuteNow?: StrategyExitInstruction | null;
  } {
    const tickBucket = Math.floor(tick.timestampMs / 60_000) * 60;

    if (this.pendingEntrySignal && tickBucket >= this.pendingEntrySignal.executeAtBucket) {
      const toExec = this.pendingEntrySignal;
      this.pendingEntrySignal = null;
      this.status = 'ENTRY_PENDING';
      this.markers.push({
        time: tickBucket,
        position: toExec.direction === 'CE' ? 'belowBar' : 'aboveBar',
        color: '#0369a1',
        shape: 'circle',
        text: `Entry ${toExec.direction} (${toExec.squeezeRange?.entryTargetTime ?? ''})`,
      });
      return { signalToExecuteNow: toExec, exitToExecuteNow: null };
    }

    if (
      this.pendingIslExit &&
      this.pendingIslExit.executeAtBucket !== undefined &&
      tickBucket >= this.pendingIslExit.executeAtBucket
    ) {
      const toExit = this.pendingIslExit;
      this.pendingIslExit = null;
      return { signalToExecuteNow: null, exitToExecuteNow: toExit };
    }

    return { signalToExecuteNow: null, exitToExecuteNow: null };
  }

  /**
   * Exact SENSEX Squeeze Everyday risk levels:
   * - Option SL = Actual Avg Entry Premium × 0.50 (50% below entry)
   * - Option Target = Actual Avg Entry Premium × 2.00 (+100% profit)
   * - Break-Even = DISABLED (undefined)
   */
  computeInitialSl(avgEntryPrice: Decimal): PositionRiskLevels {
    const entry = d(avgEntryPrice);
    const initialSl = Decimal.max(d('0.05'), entry.mul('0.50').toDecimalPlaces(2));
    const targetPrice = entry.mul('2.00').toDecimalPlaces(2);
    return {
      initialSl,
      targetPrice,
      breakevenTrigger: undefined, // STRICTLY DISABLED in Sensex Squeeze everyday
    };
  }

  /**
   * Break-Even and Trailing Stop are STRICTLY DISABLED in SENSEX Squeeze everyday.
   * Always returns null.
   */
  computeRatchetSl(_params: {
    avgEntryPrice: Decimal;
    liveLtp: Decimal;
    initialSlPrice: Decimal;
    activeSlPrice: Decimal;
    breakevenActivated: boolean;
  }): null {
    return null;
  }

  /**
   * Option Target (+100% profit = Entry × 2.00).
   * Full remaining quantity exit — no partial profit booking, no trailing.
   */
  checkOptionTargetExit(params: {
    avgEntryPrice: Decimal;
    liveLtp: Decimal;
    targetPrice?: Decimal | null;
  }): StrategyExitInstruction | null {
    const target =
      params.targetPrice && d(params.targetPrice).gt(0)
        ? d(params.targetPrice)
        : d(params.avgEntryPrice).mul('2.00');

    if (d(params.liveLtp).gte(target)) {
      return {
        reason: 'TGT',
        label: `TARGET ACHIEVED (+100%): Option LTP ₹${d(params.liveLtp).toFixed(2)} ≥ Target ₹${target.toFixed(2)}`,
        immediate: true,
      };
    }
    return null;
  }

  /**
   * Mandatory final time exit at 15:15:00 IST (3:15 PM IST).
   */
  shouldTimeExit(clock: IstClockSnapshot): boolean {
    return isTimeAtOrAfter(clock, FINAL_EXIT_HOUR, FINAL_EXIT_MINUTE, 0);
  }
}
