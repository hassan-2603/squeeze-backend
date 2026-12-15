import { Decimal } from 'decimal.js';
import { d } from '../../utils/decimal.js';
import { IstClockSnapshot, isTimeAtOrAfter } from '../../utils/clock.js';
import { CandleBar, MarketTick } from '../broker/types.js';
import {
  IStrategy,
  PositionRiskLevels,
  StrategyRuntimeState,
  StrategySignal,
  StrategySpecification,
} from './strategyInterface.js';

/**
 * Pluggable Baseline Strategy Module.
 *
 * Strictly isolated inside `src/services/strategy/`.
 * Replace or configure this module with your exact entry/exit rules without
 * touching broker auth, capital allocation, order execution, or UI pages.
 */
export class PluggableStrategy implements IStrategy {
  private tradingDate = '';
  private openingReference: Decimal | null = null;
  private status: 'READY' | 'STOPPED' | 'SCANNING' = 'STOPPED';
  private triggerSummary = 'Awaiting strategy configuration';
  private activeSignal: StrategySignal | null = null;
  private markers: StrategyRuntimeState['markers'] = [];

  // Default configurable parameters (overridable when user plugs in custom strategy)
  private readonly initialSlPercent = d('20'); // 20% below avg entry
  private readonly breakevenTriggerPercent = d('20'); // move SL to breakeven at +20%
  private readonly mandatoryExitHour = 15;
  private readonly mandatoryExitMinute = 20;

  getSpecification(): StrategySpecification {
    return {
      id: 'pluggable-core-v1',
      name: 'Pluggable Options Strategy Engine (Ready for Rules)',
      version: '1.0.0',
      status: 'PLUGGABLE_TEMPLATE',
      summary:
        'Isolated strategy module connected to the Zebu MYNT live execution, multi-strike allocator, and exchange-side SL-LMT engine. Ready for custom entry/exit rules to be plugged in.',
      underlying: 'SENSEX (BFO) / NIFTY (NFO)',
      timeframe: '1-Minute Candlesticks (IST)',
      timings: {
        marketOpenIst: '09:15:00 IST',
        entryWindowStartIst: '09:16:00 IST',
        entryWindowEndIst: '15:00:00 IST',
        mandatoryExitIst: '15:20:00 IST',
      },
      rules: [
        {
          title: '1. Opening Reference Capture',
          description:
            'Captures the first valid 1-minute market candle open/close in Asia/Kolkata (IST) time as the session Opening Reference.',
        },
        {
          title: '2. Pluggable Signal Evaluation',
          description:
            'Evaluates every closed 1-minute candle and live index tick inside `src/services/strategy/` to emit CE or PE directional signals.',
        },
        {
          title: '3. Multi-Strike Equal-Capital Execution',
          description:
            'Passes directional signals to the Capital Allocator (Fixed Lots or Fixed Premium across 1–11 strikes) and executes budget-safe marketable LMT BUY slices.',
        },
        {
          title: '4. Exchange-Side SL-LMT & Breakeven Ratchet',
          description:
            'Immediately places resting SL-LMT SELL orders on Zebu MYNT (inner ₹5 offset) and ratchets to Breakeven (outer ₹5 offset) automatically.',
        },
        {
          title: '5. Mandatory Intraday Time Exit',
          description:
            'At 15:20:00 IST, cancels all resting MYNT SL-LMT orders, verifies live PositionBook netqty, and closes remaining quantity with zero double-sell.',
        },
      ],
      riskParameters: [
        {
          label: 'Initial Stop-Loss',
          value: '20% below avg entry (Exchange SL-LMT)',
          notes: 'Trigger = Exact SL, Limit = Trigger - ₹5.00',
        },
        {
          label: 'Breakeven Activation',
          value: '+20% favorable move from avg entry',
          notes: 'Modifies resting MYNT SL-LMT to Limit = Entry, Trigger = Entry + ₹5.00',
        },
        {
          label: 'Intraday Square-Off',
          value: '15:20:00 IST (Authoritative Server Clock)',
          notes: 'Runs independently on backend even if browser is closed',
        },
        {
          label: 'Order Rate Limit',
          value: '< 10 orders/sec (115 ms spacing, max 8/sec)',
          notes: 'Global FIFO queue across all legs and SL mutations',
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
      activeSqueezeRange: null,
      pendingEntrySignal: null,
      pendingIslExit: null,
      tradesTakenToday: 0,
      markers: [...this.markers],
    };
  }

  resetForNewSession(tradingDate: string): void {
    this.tradingDate = tradingDate;
    this.openingReference = null;
    this.status = 'READY';
    this.triggerSummary = 'Waiting for 09:15 IST Opening Reference';
    this.activeSignal = null;
    this.markers = [];
  }

  onCandleClose(candle: CandleBar, clock: IstClockSnapshot) {
    if (this.tradingDate !== candle.tradingDate) {
      this.resetForNewSession(candle.tradingDate);
    }

    if (!this.openingReference && isTimeAtOrAfter(clock, 9, 15, 0)) {
      this.openingReference = candle.open;
      this.status = 'SCANNING';
      this.triggerSummary = `Opening Ref ₹${candle.open.toFixed(2)} captured — awaiting strategy rule trigger`;
    }

    return { signal: null, exit: null };
  }

  onIndexTick(_tick: MarketTick, _clock: IstClockSnapshot) {
    return { signalToExecuteNow: null, exitToExecuteNow: null };
  }

  computeInitialSl(avgEntryPrice: Decimal): PositionRiskLevels {
    const entry = d(avgEntryPrice);
    const initialSl = entry.mul(d(1).minus(this.initialSlPercent.div(100))).toDecimalPlaces(2);
    const breakevenTrigger = entry
      .mul(d(1).plus(this.breakevenTriggerPercent.div(100)))
      .toDecimalPlaces(2);
    return {
      initialSl: Decimal.max(d('0.05'), initialSl),
      breakevenTrigger,
    };
  }

  computeRatchetSl(params: {
    avgEntryPrice: Decimal;
    liveLtp: Decimal;
    initialSlPrice: Decimal;
    activeSlPrice: Decimal;
    breakevenActivated: boolean;
  }): { newSl: Decimal; isBreakeven: boolean } | null {
    if (params.breakevenActivated) return null;

    const triggerLevel = params.avgEntryPrice.mul(
      d(1).plus(this.breakevenTriggerPercent.div(100))
    );
    if (params.liveLtp.gte(triggerLevel) && params.avgEntryPrice.gt(params.activeSlPrice)) {
      return {
        newSl: params.avgEntryPrice,
        isBreakeven: true,
      };
    }
    return null;
  }

  shouldTimeExit(clock: IstClockSnapshot): boolean {
    return isTimeAtOrAfter(clock, this.mandatoryExitHour, this.mandatoryExitMinute, 0);
  }
}
