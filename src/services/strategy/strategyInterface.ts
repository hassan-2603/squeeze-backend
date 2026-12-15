import { Decimal } from 'decimal.js';
import { CandleBar, MarketTick } from '../broker/types.js';
import { OptionDirection } from '../allocation/capitalAllocator.js';
import { IstClockSnapshot } from '../../utils/clock.js';

export type StrategyLifecycleState =
  | 'STOPPED'
  | 'READY'
  | 'SCANNING'
  | 'SQUEEZE_DETECTED'
  | 'SIGNAL_GENERATED'
  | 'ENTRY_PENDING'
  | 'POSITION_OPEN'
  | 'EXIT_PENDING'
  | 'POSITION_CLOSED'
  | 'DAY_COMPLETED'
  | 'ERROR'
  | 'RECONCILIATION_REQUIRED';

export interface StrategyTriggerMarker {
  time: number; // Unix seconds
  position: 'aboveBar' | 'belowBar';
  color: string;
  shape: 'arrowUp' | 'arrowDown' | 'circle';
  text: string;
}

export interface SqueezeRangeSnapshot {
  rangeStartTime: string; // HH:mm IST
  rangeStartBucket: number; // Unix seconds
  rangeEndTime: string; // HH:mm IST
  rangeHigh: Decimal;
  rangeLow: Decimal;
  rangeWidth: Decimal;
  referenceLevel: Decimal;
  squeezeThreshold: Decimal;
  signalCandleTime: string; // HH:mm IST
  signalCandleBucket: number; // Unix seconds
  entryTargetTime: string; // HH:mm IST (next minute open)
  entryTargetBucket: number; // Unix seconds (signalCandleBucket + 60)
}

export interface StrategySignal {
  signalId: string;
  direction: OptionDirection;
  triggerPrice: Decimal; // Signal candle close (used for ATM strike rounding)
  reason: string;
  timestampMs: number;
  signalCandleBucket: number;
  executeAtBucket: number; // Next 1-minute candle open (signalCandleBucket + 60)
  squeezeRange?: SqueezeRangeSnapshot;
}

export interface StrategyExitInstruction {
  reason: 'SL' | 'ISL' | 'TGT' | 'TIME';
  label: string;
  executeAtBucket?: number; // For ISL next-minute exit
  immediate: boolean;
}

export interface StrategySpecification {
  id: string;
  name: string;
  version: string;
  status: 'PLUGGABLE_TEMPLATE' | 'ACTIVE';
  summary: string;
  underlying: string;
  timeframe: string;
  timings: {
    marketOpenIst: string;
    entryWindowStartIst: string;
    entryWindowEndIst: string;
    mandatoryExitIst: string;
  };
  rules: Array<{ title: string; description: string }>;
  riskParameters: Array<{ label: string; value: string; notes?: string }>;
}

export interface StrategyRuntimeState {
  status: StrategyLifecycleState;
  openingReference: Decimal | null;
  triggerSummary: string;
  activeSignal: StrategySignal | null;
  activeSqueezeRange: SqueezeRangeSnapshot | null;
  pendingEntrySignal: StrategySignal | null;
  pendingIslExit: StrategyExitInstruction | null;
  tradesTakenToday: number;
  markers: StrategyTriggerMarker[];
}

export interface PositionRiskLevels {
  initialSl: Decimal;
  targetPrice?: Decimal;
  breakevenTrigger?: Decimal;
}

/**
 * Strictly isolated Strategy Interface.
 * Any trading strategy can be plugged into StrategyEngine by implementing IStrategy
 * without modifying broker auth, capital allocation, order execution, or UI pages.
 */
export interface IStrategy {
  getSpecification(): StrategySpecification;
  getState(): StrategyRuntimeState;
  resetForNewSession(tradingDate: string): void;
  setLifecycleState?(state: StrategyLifecycleState): void;
  markDayCompleted?(reason?: string): void;
  recordMarker?(marker: StrategyTriggerMarker): void;
  onCandleClose(candle: CandleBar, clock: IstClockSnapshot): {
    signal?: StrategySignal | null;
    exit?: StrategyExitInstruction | null;
  };
  onIndexTick(tick: MarketTick, clock: IstClockSnapshot): {
    signalToExecuteNow?: StrategySignal | null;
    exitToExecuteNow?: StrategyExitInstruction | null;
  };
  computeInitialSl(avgEntryPrice: Decimal): PositionRiskLevels;
  computeRatchetSl(params: {
    avgEntryPrice: Decimal;
    liveLtp: Decimal;
    initialSlPrice: Decimal;
    activeSlPrice: Decimal;
    breakevenActivated: boolean;
  }): { newSl: Decimal; isBreakeven: boolean } | null;
  checkOptionTargetExit?(params: {
    avgEntryPrice: Decimal;
    liveLtp: Decimal;
    targetPrice?: Decimal | null;
  }): StrategyExitInstruction | null;
  shouldTimeExit(clock: IstClockSnapshot): boolean;
}
