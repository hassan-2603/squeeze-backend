import { TradingConfig } from '@prisma/client';
import { ALLOWED_STRIKE_COUNTS, StrikeCount } from '../allocation/capitalAllocator.js';

export type ManagedStrategyId = 'SENSEX_SQUEEZE' | 'SENSEX_EXPIRY' | 'NIFTY_INTRADAY';

export interface PerStrategyConfig {
  enabled: boolean;
  allocationMode: 'FIXED_PREMIUM' | 'FIXED_LOTS';
  fixedLots: number;
  capitalPercent: number;
  strikeCount: StrikeCount;
}

export interface AllStrategyConfigs {
  SENSEX_SQUEEZE: PerStrategyConfig;
  SENSEX_EXPIRY: PerStrategyConfig;
  NIFTY_INTRADAY: PerStrategyConfig;
}

export interface StrategyInstrumentMeta {
  strategyId: ManagedStrategyId;
  name: string;
  shortName: string;
  subtitle: string;
  exchange: 'BFO' | 'NFO';
  underlyingExchange: 'BSE' | 'NSE';
  underlyingSymbol: 'SENSEX' | 'NIFTY';
  underlyingToken: '1' | '26000';
  strikeStep: 100 | 50;
}

export const STRATEGY_META: Record<ManagedStrategyId, StrategyInstrumentMeta> = {
  SENSEX_SQUEEZE: {
    strategyId: 'SENSEX_SQUEEZE',
    name: 'SENSEX Squeeze Everyday',
    shortName: 'SENSEX Squeeze',
    subtitle: '30-bar <0.15% squeeze breakout (10:00–14:00) • 50% SL • +100% Target • ISL • 15:15 Exit',
    exchange: 'BFO',
    underlyingExchange: 'BSE',
    underlyingSymbol: 'SENSEX',
    underlyingToken: '1',
    strikeStep: 100,
  },
  SENSEX_EXPIRY: {
    strategyId: 'SENSEX_EXPIRY',
    name: 'SENSEX Intraday (Expiry Days Only)',
    shortName: 'SENSEX Expiry',
    subtitle: 'Expiry days only • Prev High/Low breakout (09:16–14:00) • 20% SL • +50% Breakeven • 15:15 Exit',
    exchange: 'BFO',
    underlyingExchange: 'BSE',
    underlyingSymbol: 'SENSEX',
    underlyingToken: '1',
    strikeStep: 100,
  },
  NIFTY_INTRADAY: {
    strategyId: 'NIFTY_INTRADAY',
    name: 'NIFTY Intraday (Every Day)',
    shortName: 'NIFTY Intraday',
    subtitle: '11:30 IST ±0.2% vs 09:15 Open • 20% SL • +50% Breakeven • +200% Target • 15:15 Exit',
    exchange: 'NFO',
    underlyingExchange: 'NSE',
    underlyingSymbol: 'NIFTY',
    underlyingToken: '26000',
    strikeStep: 50,
  },
};

function sanitizeStrikeCount(val: unknown, fallback: StrikeCount = 1): StrikeCount {
  const n = Number(val);
  return ALLOWED_STRIKE_COUNTS.includes(n as StrikeCount) ? (n as StrikeCount) : fallback;
}

function sanitizePerStrategy(
  raw: Record<string, unknown> | undefined,
  defaults: PerStrategyConfig
): PerStrategyConfig {
  if (!raw || typeof raw !== 'object') return { ...defaults };
  const pct = Number(raw.capitalPercent);
  const lots = Number(raw.fixedLots);
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    allocationMode: raw.allocationMode === 'FIXED_LOTS' ? 'FIXED_LOTS' : 'FIXED_PREMIUM',
    fixedLots: Number.isFinite(lots) && lots >= 1 ? Math.floor(lots) : defaults.fixedLots,
    capitalPercent: Number.isFinite(pct) && pct > 0 && pct <= 100 ? pct : defaults.capitalPercent,
    strikeCount: sanitizeStrikeCount(raw.strikeCount, defaults.strikeCount),
  };
}

export function extractStrategyConfigs(config: TradingConfig): AllStrategyConfigs {
  const raw =
    config.strategyConfigs && typeof config.strategyConfigs === 'object'
      ? (config.strategyConfigs as Record<string, Record<string, unknown>>)
      : {};

  return {
    SENSEX_SQUEEZE: {
      enabled:
        typeof raw.SENSEX_SQUEEZE?.enabled === 'boolean'
          ? (raw.SENSEX_SQUEEZE.enabled as boolean)
          : true,
      allocationMode: config.allocationMode === 'FIXED_LOTS' ? 'FIXED_LOTS' : 'FIXED_PREMIUM',
      fixedLots: Math.max(1, config.fixedLots),
      capitalPercent: Number(config.capitalPercent),
      strikeCount: sanitizeStrikeCount(config.multiStrikeEnabled ? config.strikeCount : 1, 1),
    },
    SENSEX_EXPIRY: sanitizePerStrategy(raw.SENSEX_EXPIRY, {
      enabled: false,
      allocationMode: 'FIXED_PREMIUM',
      fixedLots: 1,
      capitalPercent: 10,
      strikeCount: 1,
    }),
    NIFTY_INTRADAY: sanitizePerStrategy(raw.NIFTY_INTRADAY, {
      enabled: false,
      allocationMode: 'FIXED_PREMIUM',
      fixedLots: 1,
      capitalPercent: 10,
      strikeCount: 1,
    }),
  };
}
