import { Decimal } from 'decimal.js';
import { d } from '../../utils/decimal.js';
import { getIstClock, IstClockSnapshot, isTimeAtOrAfter } from '../../utils/clock.js';
import { CandleBar, MarketTick } from '../broker/types.js';
import {
  IStrategy,
  PositionRiskLevels,
  StrategyExitInstruction,
  StrategyLifecycleState,
  StrategyRuntimeState,
  StrategySignal,
  StrategySpecification,
  StrategyTriggerMarker,
} from './strategyInterface.js';

export const SENSEX_EXPIRY_STRATEGY_ID = 'SENSEX_EXPIRY';

function bucketToIstMinutes(bucketSec: number): number {
  const ist = getIstClock(new Date(bucketSec * 1000));
  return ist.hour * 60 + ist.minute;
}

function bucketToIstHm(bucketSec: number): string {
  const ist = getIstClock(new Date(bucketSec * 1000));
  return `${String(ist.hour).padStart(2, '0')}:${String(ist.minute).padStart(2, '0')}`;
}

/**
 * SENSEX Intraday — Expiry Days Only
 *
 * Exact Rules:
 * - Active ONLY on SENSEX weekly expiry days (dynamically verified against Zebu BFO instrument master).
 * - Scan window: 09:16 to 14:00 IST on completed 1-minute SENSEX index candles (BSE|1).
 * - First 1-min candle that closes strictly ABOVE yesterday's SENSEX high -> buy ATM CE (today's expiry).
 * - First 1-min candle that closes strictly BELOW yesterday's SENSEX low  -> buy ATM PE (today's expiry).
 * - Entry at the OPEN of the next 1-minute candle after the signal candle closes.
 * - Option SL: 20% below actual average buy price (avgEntry * 0.80).
 * - Breakeven SL: Once option LTP is up +50% (avgEntry * 1.50), SL moves to buy price (avgEntry).
 * - Target: None.
 * - Final Exit: 15:15 IST mandatory exit.
 * - Max 1 trade per day.
 */
export class SensexExpiryIntradayStrategy implements IStrategy {
  private tradingDate = '';
  private status: StrategyLifecycleState = 'STOPPED';
  private openingReference: Decimal | null = null;
  private triggerSummary = 'Awaiting expiry-day check & previous day High/Low';
  private activeSignal: StrategySignal | null = null;
  private pendingEntrySignal: StrategySignal | null = null;
  private tradesTakenToday = 0;
  private markers: StrategyTriggerMarker[] = [];
  private processedBuckets = new Set<number>();

  private isExpiryDay = false;
  private nearestExpiryDate: string | null = null;
  private prevDayHigh: Decimal | null = null;
  private prevDayLow: Decimal | null = null;
  private prevTradingDate: string | null = null;

  getSpecification(): StrategySpecification {
    return {
      id: SENSEX_EXPIRY_STRATEGY_ID,
      name: 'SENSEX Intraday (Expiry Days Only)',
      version: '1.0.0',
      status: 'ACTIVE',
      summary:
        'SENSEX weekly expiry-day breakout: from 09:16 to 14:00 IST, first 1-min SENSEX close above yesterday High buys ATM CE, or below yesterday Low buys ATM PE at next minute open. 20% SL, breakeven at +50%, no target, 15:15 exit.',
      underlying: 'SENSEX (BSE|1 → BFO weekly options)',
      timeframe: '1-minute completed candles (Asia/Kolkata)',
      timings: {
        marketOpenIst: '09:15 IST',
        entryWindowStartIst: '09:16 IST',
        entryWindowEndIst: '14:00 IST',
        mandatoryExitIst: '15:15 IST',
      },
      rules: [
        {
          title: 'Expiry Days Only',
          description:
            'Trades strictly on SENSEX weekly expiry days (verified dynamically via Zebu BFO instrument master). Inactive on non-expiry days.',
        },
        {
          title: 'Previous Day High / Low Breakout (09:16 – 14:00 IST)',
          description:
            'First completed 1-minute SENSEX candle closing strictly above yesterday High generates CE; first closing strictly below yesterday Low generates PE. Wicks do not qualify. Max 1 trade/day.',
        },
        {
          title: 'Next-Minute Open Entry',
          description:
            'Enters at the open of the next 1-minute candle after the signal candle closes, using today’s expiry ATM strike (and configured multi-strike pattern).',
        },
        {
          title: '20% Option SL & +50% Breakeven Ratchet',
          description:
            'Initial MYNT SL-LMT placed at 20% below actual average entry (avgEntry × 0.80). Once option rises +50% (avgEntry × 1.50), MYNT SL-LMT ratchets to cost (avgEntry).',
        },
        {
          title: 'No Target & Mandatory 15:15 IST Exit',
          description:
            'No fixed profit target. Any open position is exited automatically at 15:15 IST.',
        },
      ],
      riskParameters: [
        { label: 'Active Days', value: 'SENSEX Weekly Expiry Days Only' },
        { label: 'Scan Window', value: '09:16 – 14:00 IST' },
        { label: 'Initial Option SL', value: '20% below avg entry (MYNT SL-LMT)' },
        { label: 'Breakeven Trigger', value: '+50% profit → SL moves to buy price' },
        { label: 'Option Target', value: 'None' },
        { label: 'Mandatory Exit', value: '15:15 IST' },
      ],
    };
  }

  getState(): StrategyRuntimeState {
    return {
      status: this.status,
      openingReference: this.openingReference,
      triggerSummary: this.triggerSummary,
      activeSignal: this.activeSignal,
      activeSqueezeRange: null,
      pendingEntrySignal: this.pendingEntrySignal,
      pendingIslExit: null,
      tradesTakenToday: this.tradesTakenToday,
      markers: [...this.markers],
    };
  }

  getLevels() {
    return {
      isExpiryDay: this.isExpiryDay,
      nearestExpiryDate: this.nearestExpiryDate,
      prevDayHigh: this.prevDayHigh ? this.prevDayHigh.toFixed(2) : null,
      prevDayLow: this.prevDayLow ? this.prevDayLow.toFixed(2) : null,
      prevTradingDate: this.prevTradingDate,
    };
  }

  setExpiryContext(params: {
    isExpiryDay: boolean;
    nearestExpiryDate: string | null;
    prevDayHigh: Decimal | null;
    prevDayLow: Decimal | null;
    prevTradingDate: string | null;
  }): void {
    this.isExpiryDay = params.isExpiryDay;
    this.nearestExpiryDate = params.nearestExpiryDate;
    this.prevDayHigh = params.prevDayHigh;
    this.prevDayLow = params.prevDayLow;
    this.prevTradingDate = params.prevTradingDate;

    if (this.tradesTakenToday === 0 && this.status !== 'POSITION_OPEN') {
      if (!this.isExpiryDay) {
        this.status = 'DAY_COMPLETED';
        this.triggerSummary = `Non-expiry day (inactive — next SENSEX expiry: ${this.nearestExpiryDate ?? 'TBD'})`;
      } else if (this.prevDayHigh && this.prevDayLow) {
        this.status = 'SCANNING';
        this.triggerSummary = `EXPIRY DAY | Prev High ${this.prevDayHigh.toFixed(2)} / Prev Low ${this.prevDayLow.toFixed(2)} (09:16–14:00)`;
      } else {
        this.status = 'READY';
        this.triggerSummary = 'EXPIRY DAY | Awaiting previous day SENSEX High/Low';
      }
    }
  }

  setLifecycleState(state: StrategyLifecycleState): void {
    this.status = state;
  }

  markDayCompleted(reason?: string): void {
    this.status = 'DAY_COMPLETED';
    this.pendingEntrySignal = null;
    if (reason) this.triggerSummary = reason;
  }

  recordMarker(marker: StrategyTriggerMarker): void {
    this.markers.push(marker);
  }

  restoreOpenPosition(tradingDate: string, direction: 'CE' | 'PE', summary?: string): void {
    this.tradingDate = tradingDate;
    this.tradesTakenToday = 1;
    this.status = 'POSITION_OPEN';
    this.triggerSummary =
      summary ??
      `Restored ${direction} Expiry position | Prev High ${this.prevDayHigh?.toFixed(2) ?? '—'} / Low ${this.prevDayLow?.toFixed(2) ?? '—'}`;
  }

  resetForNewSession(tradingDate: string): void {
    this.tradingDate = tradingDate;
    this.openingReference = null;
    this.activeSignal = null;
    this.pendingEntrySignal = null;
    this.tradesTakenToday = 0;
    this.markers = [];
    this.processedBuckets.clear();
    if (!this.isExpiryDay) {
      this.status = 'DAY_COMPLETED';
      this.triggerSummary = `Non-expiry day (inactive — next SENSEX expiry: ${this.nearestExpiryDate ?? 'TBD'})`;
    } else if (this.prevDayHigh && this.prevDayLow) {
      this.status = 'READY';
      this.triggerSummary = `EXPIRY DAY | Prev High ${this.prevDayHigh.toFixed(2)} / Prev Low ${this.prevDayLow.toFixed(2)} (09:16–14:00)`;
    } else {
      this.status = 'READY';
      this.triggerSummary = 'EXPIRY DAY | Awaiting previous day SENSEX High/Low';
    }
  }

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

    if (this.processedBuckets.has(candle.bucketTime)) {
      return { signal: null, exit: null };
    }
    this.processedBuckets.add(candle.bucketTime);

    const candleMin = bucketToIstMinutes(candle.bucketTime);
    if (!this.openingReference && candleMin === 9 * 60 + 15) {
      this.openingReference = candle.open;
    }

    if (!this.isExpiryDay || this.tradesTakenToday >= 1 || this.status === 'POSITION_OPEN' || this.status === 'DAY_COMPLETED') {
      return { signal: null, exit: null };
    }

    if (!this.prevDayHigh || !this.prevDayLow) {
      return { signal: null, exit: null };
    }

    // Scan window: strictly 09:16 to 14:00 IST inclusive
    if (candleMin < 9 * 60 + 16) {
      this.status = 'READY';
      return { signal: null, exit: null };
    }
    if (candleMin > 14 * 60) {
      this.status = 'DAY_COMPLETED';
      this.triggerSummary = `No breakout by 14:00 IST (Prev High ${this.prevDayHigh.toFixed(2)} / Low ${this.prevDayLow.toFixed(2)})`;
      return { signal: null, exit: null };
    }

    this.status = 'SCANNING';

    const brokeAbove = candle.close.gt(this.prevDayHigh);
    const brokeBelow = candle.close.lt(this.prevDayLow);

    if (brokeAbove || brokeBelow) {
      const direction = brokeAbove ? 'CE' : 'PE';
      const entryBucket = candle.bucketTime + 60;
      const sigTime = bucketToIstHm(candle.bucketTime);
      const entryTime = bucketToIstHm(entryBucket);

      const signal: StrategySignal = {
        signalId: `SEXP:${candle.tradingDate}:${direction}:${candle.bucketTime}`,
        direction,
        triggerPrice: candle.close,
        reason: brokeAbove
          ? `Expiry breakout ABOVE prev high ${this.prevDayHigh.toFixed(2)} @ ${sigTime} (close ${candle.close.toFixed(2)}) → Enter ${entryTime}`
          : `Expiry breakout BELOW prev low ${this.prevDayLow.toFixed(2)} @ ${sigTime} (close ${candle.close.toFixed(2)}) → Enter ${entryTime}`,
        timestampMs: Date.now(),
        signalCandleBucket: candle.bucketTime,
        executeAtBucket: entryBucket,
      };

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
        text: `${direction} EXPIRY SIG (${sigTime})`,
      });

      return { signal, exit: null };
    }

    this.triggerSummary = `Scanning (09:16–14:00) | Close ${candle.close.toFixed(2)} inside Prev [${this.prevDayLow.toFixed(2)} – ${this.prevDayHigh.toFixed(2)}]`;
    return { signal: null, exit: null };
  }

  onIndexTick(
    tick: MarketTick,
    _clock: IstClockSnapshot
  ): {
    signalToExecuteNow?: StrategySignal | null;
    exitToExecuteNow?: StrategyExitInstruction | null;
  } {
    const currentBucket = Math.floor(tick.timestampMs / 60_000) * 60;
    if (this.pendingEntrySignal && currentBucket >= this.pendingEntrySignal.executeAtBucket) {
      const sig = this.pendingEntrySignal;
      this.pendingEntrySignal = null;
      this.status = 'ENTRY_PENDING';
      return { signalToExecuteNow: sig, exitToExecuteNow: null };
    }
    return { signalToExecuteNow: null, exitToExecuteNow: null };
  }

  /**
   * SL = 20% below buy price (avgEntry * 0.80)
   * Breakeven Trigger = +50% profit (avgEntry * 1.50)
   * Target = None
   */
  computeInitialSl(avgEntryPrice: Decimal): PositionRiskLevels {
    return {
      initialSl: avgEntryPrice.mul('0.80').toDecimalPlaces(4),
      targetPrice: undefined,
      breakevenTrigger: avgEntryPrice.mul('1.50').toDecimalPlaces(4),
    };
  }

  /**
   * Once option is up +50% (liveLtp >= avgEntry * 1.50), move SL to buy price (avgEntry).
   */
  computeRatchetSl(params: {
    avgEntryPrice: Decimal;
    liveLtp: Decimal;
    initialSlPrice: Decimal;
    activeSlPrice: Decimal;
    breakevenActivated: boolean;
  }): { newSl: Decimal; isBreakeven: boolean } | null {
    if (params.breakevenActivated) return null;
    const trigger = params.avgEntryPrice.mul('1.50');
    if (params.liveLtp.gte(trigger) && params.avgEntryPrice.gt(params.activeSlPrice)) {
      return {
        newSl: params.avgEntryPrice.toDecimalPlaces(4),
        isBreakeven: true,
      };
    }
    return null;
  }

  checkOptionTargetExit(): StrategyExitInstruction | null {
    // Target: None
    return null;
  }

  shouldTimeExit(clock: IstClockSnapshot): boolean {
    return isTimeAtOrAfter(clock, 15, 15, 0);
  }
}
