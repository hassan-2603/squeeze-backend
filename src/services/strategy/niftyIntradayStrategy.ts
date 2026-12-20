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

export const NIFTY_INTRADAY_STRATEGY_ID = 'NIFTY_INTRADAY';

function bucketToIstMinutes(bucketSec: number): number {
  const ist = getIstClock(new Date(bucketSec * 1000));
  return ist.hour * 60 + ist.minute;
}

/**
 * NIFTY Intraday — Every Day
 *
 * Exact Rules:
 * - Active every trading day on NSE NIFTY 50 spot (NSE|26000 → NFO nearest weekly options, 50-pt strike step).
 * - Reference price: Official 09:15 IST open of NIFTY.
 * - At 11:30 IST:
 *   - If NIFTY is strictly > +0.2% above 09:15 open (price > open * 1.002) -> buy ATM CE.
 *   - If NIFTY is strictly > 0.2% below 09:15 open (price < open * 0.998) -> buy ATM PE.
 *   - In between -> no trade today.
 * - Option SL: 20% below actual average buy price (avgEntry * 0.80).
 * - Breakeven SL: Once option LTP is up +50% (avgEntry * 1.50), SL moves to buy price (avgEntry).
 * - Option Target: +200% profit (avgEntry * 3.00).
 * - Final Exit: 15:15 IST mandatory exit.
 * - Max 1 trade per day.
 */
export class NiftyIntradayStrategy implements IStrategy {
  private tradingDate = '';
  private status: StrategyLifecycleState = 'STOPPED';
  private openingReference: Decimal | null = null;
  private triggerSummary = 'Awaiting NIFTY 09:15 IST open & 11:30 IST check';
  private activeSignal: StrategySignal | null = null;
  private tradesTakenToday = 0;
  private evaluatedAt1130 = false;
  private markers: StrategyTriggerMarker[] = [];
  private processedBuckets = new Set<number>();

  getSpecification(): StrategySpecification {
    return {
      id: NIFTY_INTRADAY_STRATEGY_ID,
      name: 'NIFTY Intraday (Every Day)',
      version: '1.0.0',
      status: 'ACTIVE',
      summary:
        'At 11:30 IST every trading day, if NIFTY spot is > +0.2% above 09:15 open buy ATM CE, if > 0.2% below buy ATM PE, else no trade. SL 20%, breakeven at +50%, target +200%, mandatory 15:15 exit.',
      underlying: 'NIFTY 50 (NSE|26000 → NFO weekly options)',
      timeframe: '1-minute candles (Asia/Kolkata)',
      timings: {
        marketOpenIst: '09:15 IST',
        entryWindowStartIst: '11:30 IST',
        entryWindowEndIst: '11:30 IST',
        mandatoryExitIst: '15:15 IST',
      },
      rules: [
        {
          title: '09:15 Open Reference (±0.2% Threshold)',
          description:
            'Captures NIFTY 50 official 09:15 IST open price. Computes CE trigger = Open × 1.002 (+0.2%) and PE trigger = Open × 0.998 (−0.2%).',
        },
        {
          title: '11:30 IST Decision Point (Max 1 Trade/Day)',
          description:
            'At 11:30 IST, if NIFTY > +0.2% above 09:15 open → buy ATM CE (nearest weekly expiry, 50-pt strike step). If NIFTY < −0.2% below 09:15 open → buy ATM PE. If in between → no trade.',
        },
        {
          title: '20% Option SL & +50% Breakeven Ratchet',
          description:
            'Initial MYNT SL-LMT placed at 20% below actual average entry (avgEntry × 0.80). Once option rises +50% (avgEntry × 1.50), MYNT SL-LMT moves to buy price (avgEntry).',
        },
        {
          title: '+200% Profit Target & 15:15 IST Mandatory Exit',
          description:
            'Exits full remaining position immediately when option reaches +200% profit (avgEntry × 3.00), or at 15:15 IST if still open.',
        },
      ],
      riskParameters: [
        { label: 'Active Days', value: 'Every trading day' },
        { label: 'Decision Time', value: '11:30 IST (±0.2% vs 09:15 open)' },
        { label: 'Initial Option SL', value: '20% below avg entry (MYNT SL-LMT)' },
        { label: 'Breakeven Trigger', value: '+50% profit → SL moves to buy price' },
        { label: 'Option Target', value: '+200% profit (3× buy price)' },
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
      pendingEntrySignal: null,
      pendingIslExit: null,
      tradesTakenToday: this.tradesTakenToday,
      markers: [...this.markers],
    };
  }

  getLevels() {
    const upper = this.openingReference ? this.openingReference.mul('1.002') : null;
    const lower = this.openingReference ? this.openingReference.mul('0.998') : null;
    return {
      open0915: this.openingReference ? this.openingReference.toFixed(2) : null,
      ceTrigger: upper ? upper.toFixed(2) : null,
      peTrigger: lower ? lower.toFixed(2) : null,
      evaluatedAt1130: this.evaluatedAt1130,
    };
  }

  hydrateHistoricalCandles(tradingDate: string, candles: CandleBar[]): void {
    if (this.tradingDate !== tradingDate) {
      this.resetForNewSession(tradingDate);
    }
    const sorted = [...candles].sort((a, b) => a.bucketTime - b.bucketTime);
    for (const c of sorted) {
      this.processedBuckets.add(c.bucketTime);
      const mins = bucketToIstMinutes(c.bucketTime);
      if (!this.openingReference && mins === 9 * 60 + 15) {
        this.openingReference = c.open;
      }
    }
    if (this.openingReference && this.tradesTakenToday === 0 && !this.evaluatedAt1130) {
      const upper = this.openingReference.mul('1.002');
      const lower = this.openingReference.mul('0.998');
      this.status = 'READY';
      this.triggerSummary = `Awaiting 11:30 IST | CE > ${upper.toFixed(2)} (+0.2%) | PE < ${lower.toFixed(2)} (−0.2%)`;
    }
  }

  setLifecycleState(state: StrategyLifecycleState): void {
    this.status = state;
  }

  markDayCompleted(reason?: string): void {
    this.status = 'DAY_COMPLETED';
    this.evaluatedAt1130 = true;
    if (reason) this.triggerSummary = reason;
  }

  recordMarker(marker: StrategyTriggerMarker): void {
    this.markers.push(marker);
  }

  restoreOpenPosition(tradingDate: string, direction: 'CE' | 'PE', summary?: string): void {
    this.tradingDate = tradingDate;
    this.tradesTakenToday = 1;
    this.evaluatedAt1130 = true;
    this.status = 'POSITION_OPEN';
    this.triggerSummary = summary ?? `Restored NIFTY ${direction} Intraday position`;
  }

  resetForNewSession(tradingDate: string): void {
    this.tradingDate = tradingDate;
    this.status = 'READY';
    this.openingReference = null;
    this.triggerSummary = 'Awaiting NIFTY 09:15 IST open & 11:30 IST check';
    this.activeSignal = null;
    this.tradesTakenToday = 0;
    this.evaluatedAt1130 = false;
    this.markers = [];
    this.processedBuckets.clear();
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
      if (this.tradesTakenToday === 0 && !this.evaluatedAt1130) {
        const upper = this.openingReference.mul('1.002');
        const lower = this.openingReference.mul('0.998');
        this.status = 'READY';
        this.triggerSummary = `Awaiting 11:30 IST | CE > ${upper.toFixed(2)} (+0.2%) | PE < ${lower.toFixed(2)} (−0.2%)`;
      }
    }

    return { signal: null, exit: null };
  }

  /**
   * Evaluates strictly at 11:30 IST (window 11:30:00 – 11:31:59 IST so a 1-second tick delay
   * never misses 11:30, while a late afternoon restart never fires a stale entry).
   */
  onIndexTick(
    tick: MarketTick,
    clock: IstClockSnapshot
  ): {
    signalToExecuteNow?: StrategySignal | null;
    exitToExecuteNow?: StrategyExitInstruction | null;
  } {
    if (this.tradingDate !== clock.tradingDate) {
      this.resetForNewSession(clock.tradingDate);
    }

    if (
      this.evaluatedAt1130 ||
      this.tradesTakenToday >= 1 ||
      this.status === 'POSITION_OPEN' ||
      this.status === 'DAY_COMPLETED'
    ) {
      return { signalToExecuteNow: null, exitToExecuteNow: null };
    }

    if (!this.openingReference || tick.ltp.lte(0)) {
      return { signalToExecuteNow: null, exitToExecuteNow: null };
    }

    const mins = clock.minutesFromMidnight;
    if (mins < 11 * 60 + 30) {
      return { signalToExecuteNow: null, exitToExecuteNow: null };
    }

    // Past the 11:30 decision window (e.g. backend started at 12:00) — do not enter late
    if (mins > 11 * 60 + 31) {
      this.evaluatedAt1130 = true;
      this.status = 'DAY_COMPLETED';
      this.triggerSummary = '11:30 IST decision window already passed — no trade today';
      return { signalToExecuteNow: null, exitToExecuteNow: null };
    }

    // Exactly at 11:30 IST
    this.evaluatedAt1130 = true;
    const upper = this.openingReference.mul('1.002');
    const lower = this.openingReference.mul('0.998');
    const bucketTime = Math.floor(tick.timestampMs / 60_000) * 60;

    if (tick.ltp.gt(upper) || tick.ltp.lt(lower)) {
      const direction = tick.ltp.gt(upper) ? 'CE' : 'PE';
      const pctMove = tick.ltp.minus(this.openingReference).div(this.openingReference).mul(100);
      const signal: StrategySignal = {
        signalId: `NIFTY1130:${clock.tradingDate}:${direction}`,
        direction,
        triggerPrice: tick.ltp,
        reason:
          direction === 'CE'
            ? `11:30 IST NIFTY ${tick.ltp.toFixed(2)} > +0.2% (${upper.toFixed(2)}, ${pctMove.toFixed(2)}%) → Buy ATM CE`
            : `11:30 IST NIFTY ${tick.ltp.toFixed(2)} < −0.2% (${lower.toFixed(2)}, ${pctMove.toFixed(2)}%) → Buy ATM PE`,
        timestampMs: tick.timestampMs,
        signalCandleBucket: bucketTime,
        executeAtBucket: bucketTime,
      };

      this.activeSignal = signal;
      this.tradesTakenToday = 1;
      this.status = 'ENTRY_PENDING';
      this.triggerSummary = signal.reason;

      this.markers.push({
        time: bucketTime,
        position: direction === 'CE' ? 'belowBar' : 'aboveBar',
        color: direction === 'CE' ? '#047857' : '#dc2626',
        shape: direction === 'CE' ? 'arrowUp' : 'arrowDown',
        text: `NIFTY ${direction} 11:30`,
      });

      return { signalToExecuteNow: signal, exitToExecuteNow: null };
    }

    const pctMove = tick.ltp.minus(this.openingReference).div(this.openingReference).mul(100);
    this.status = 'DAY_COMPLETED';
    this.triggerSummary = `11:30 IST NIFTY ${tick.ltp.toFixed(2)} (${pctMove.toFixed(2)}%) within ±0.2% [${lower.toFixed(2)} – ${upper.toFixed(2)}] — No trade today`;
    return { signalToExecuteNow: null, exitToExecuteNow: null };
  }

  /**
   * SL = 20% below buy price (avgEntry * 0.80)
   * Breakeven Trigger = +50% profit (avgEntry * 1.50)
   * Target = +200% profit (avgEntry * 3.00)
   */
  computeInitialSl(avgEntryPrice: Decimal): PositionRiskLevels {
    return {
      initialSl: avgEntryPrice.mul('0.80').toDecimalPlaces(4),
      targetPrice: avgEntryPrice.mul('3.00').toDecimalPlaces(4),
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

  /**
   * Target = +200% profit (avgEntry * 3.00)
   */
  checkOptionTargetExit(params: {
    avgEntryPrice: Decimal;
    liveLtp: Decimal;
    targetPrice?: Decimal | null;
  }): StrategyExitInstruction | null {
    const target =
      params.targetPrice && params.targetPrice.gt(0)
        ? params.targetPrice
        : params.avgEntryPrice.mul('3.00');
    if (params.liveLtp.gte(target)) {
      return {
        reason: 'TGT',
        label: `NIFTY_TARGET_200PCT_REACHED (LTP ₹${params.liveLtp.toFixed(2)} ≥ Target ₹${target.toFixed(2)})`,
        immediate: true,
      };
    }
    return null;
  }

  shouldTimeExit(clock: IstClockSnapshot): boolean {
    return isTimeAtOrAfter(clock, 15, 15, 0);
  }
}
