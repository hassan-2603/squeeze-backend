import { Position, TradingConfig } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { getIstClock, getIstDateString } from '../../utils/clock.js';
import { Decimal } from 'decimal.js';
import { d } from '../../utils/decimal.js';
import { CandleBar, IBrokerClient, MarketTick } from '../broker/types.js';
import { ZebuMarketWsClient } from '../broker/zebuWsClient.js';
import {
  buildStrikePattern,
  calculateCapitalAllocation,
  computeAtmStrike,
  OptionDirection,
  StrikeCount,
  StrikeQuoteInput,
} from '../allocation/capitalAllocator.js';
import { ExecutionEngine } from '../execution/executionEngine.js';
import {
  AccountSlot,
  DedicatedStrategyId,
  StrategyBrokerAuthService,
} from '../broker/strategyBrokerAuthService.js';

export interface AccountExecutionBackend {
  accountSlot: AccountSlot;
  auth?: StrategyBrokerAuthService;
  broker: IBrokerClient;
  executionEngine: ExecutionEngine;
}
import { executionLogger } from '../logging/executionLogger.js';
import { IStrategy, StrategyExitInstruction, StrategySignal } from './strategyInterface.js';
import { SensexSqueezeEverydayStrategy } from './sensexSqueezeEverydayStrategy.js';
import { SensexExpiryIntradayStrategy } from './sensexExpiryIntradayStrategy.js';
import { NiftyIntradayStrategy } from './niftyIntradayStrategy.js';
import {
  extractStrategyConfigs,
  ManagedStrategyId,
  STRATEGY_META,
} from './strategyConfigHelper.js';

export class StrategyEngine {
  private strategy: IStrategy;
  private expiryStrategy: SensexExpiryIntradayStrategy;
  private niftyStrategy: NiftyIntradayStrategy;
  private clockTimer: NodeJS.Timeout | null = null;
  private processingSignals = new Set<ManagedStrategyId>();
  private exitingStrategies = new Set<string>();
  private onStateChanged?: () => void;

  // Sub-millisecond in-memory hot-path caches (zero DB roundtrips per tick!)
  private cachedConfig: TradingConfig | null = null;
  private configCachedAtMs = 0;
  private openPositionsByKey = new Map<string, Position[]>();
  private lastOptionLtpByKey = new Map<string, Decimal>();
  private lastPositionDbFlushMs = new Map<string, number>();

  private dedicatedBackends?: Record<
    DedicatedStrategyId,
    { auth: StrategyBrokerAuthService; executionEngine: ExecutionEngine }
  >;
  private multiAccountBackends?: Partial<Record<ManagedStrategyId, AccountExecutionBackend[]>>;

  constructor(
    private readonly broker: IBrokerClient,
    private readonly wsClient: ZebuMarketWsClient,
    private readonly executionEngine: ExecutionEngine,
    strategy?: IStrategy,
    dedicatedBackends?: Record<
      DedicatedStrategyId,
      { auth: StrategyBrokerAuthService; executionEngine: ExecutionEngine }
    >,
    multiAccountBackends?: Partial<Record<ManagedStrategyId, AccountExecutionBackend[]>>
  ) {
    this.strategy = strategy ?? new SensexSqueezeEverydayStrategy();
    this.expiryStrategy = new SensexExpiryIntradayStrategy();
    this.niftyStrategy = new NiftyIntradayStrategy();
    this.dedicatedBackends = dedicatedBackends;
    this.multiAccountBackends = multiAccountBackends;
  }

  getDedicatedAuth(strategyId: DedicatedStrategyId, accountSlot: AccountSlot = 1): StrategyBrokerAuthService | null {
    const multi = this.multiAccountBackends?.[strategyId]?.find((b) => b.accountSlot === accountSlot);
    if (multi?.auth) return multi.auth;
    return accountSlot === 1 ? this.dedicatedBackends?.[strategyId]?.auth ?? null : null;
  }

  getAccountBackendsForStrategy(strategyId: ManagedStrategyId): AccountExecutionBackend[] {
    const multi = this.multiAccountBackends?.[strategyId];
    if (multi && multi.length > 0) return multi;

    // Backward-compatible single-account fallback (Slot 1)
    if (strategyId === 'SENSEX_EXPIRY' || strategyId === 'NIFTY_INTRADAY') {
      const ded = this.dedicatedBackends?.[strategyId];
      if (!ded) return [];
      return [
        {
          accountSlot: 1,
          auth: ded.auth,
          broker: ded.auth.getClient(),
          executionEngine: ded.executionEngine,
        },
      ];
    }
    return [
      {
        accountSlot: 1,
        broker: this.broker,
        executionEngine: this.executionEngine,
      },
    ];
  }

  getExecutionEngineForStrategy(strategyId: string, accountSlot = 1): ExecutionEngine {
    const sid = strategyId as ManagedStrategyId;
    const multi = this.multiAccountBackends?.[sid]?.find((b) => b.accountSlot === accountSlot);
    if (multi) return multi.executionEngine;

    if (strategyId === 'SENSEX_EXPIRY' || strategyId === 'NIFTY_INTRADAY') {
      const dedicated = this.dedicatedBackends?.[strategyId];
      if (!dedicated) {
        throw new Error(`Dedicated execution engine is not configured for ${strategyId}.`);
      }
      return dedicated.executionEngine;
    }
    return this.executionEngine;
  }

  private async resolveAuthorizedBackend(
    strategyId: ManagedStrategyId,
    backend: AccountExecutionBackend
  ): Promise<{ broker: IBrokerClient; clientId: string | null } | null> {
    if (backend.auth) {
      const active = await backend.auth.getActiveSession();
      if (!active) return null;
      return { broker: backend.auth.getClient(), clientId: active.bundle.uid };
    }
    if (backend.broker.isAuthenticated && !backend.broker.isAuthenticated()) return null;
    return { broker: backend.broker, clientId: backend.broker.getSession?.()?.uid ?? null };
  }

  invalidateConfigCache(): void {
    this.cachedConfig = null;
    this.configCachedAtMs = 0;
  }

  async refreshOpenPositionsCache(): Promise<void> {
    const open = await prisma.position.findMany({ where: { status: 'OPEN' } });
    const nextMap = new Map<string, Position[]>();
    for (const pos of open) {
      const key = `${pos.exchange}|${pos.token}`;
      const list = nextMap.get(key) ?? [];
      list.push(pos);
      nextMap.set(key, list);
    }
    this.openPositionsByKey = nextMap;
  }

  setStrategy(strategy: IStrategy): void {
    this.strategy = strategy;
    this.onStateChanged?.();
  }

  getStrategy(strategyId?: string): IStrategy {
    if (strategyId === 'SENSEX_EXPIRY') return this.expiryStrategy;
    if (strategyId === 'NIFTY_INTRADAY') return this.niftyStrategy;
    return this.strategy;
  }

  getExpiryStrategy(): SensexExpiryIntradayStrategy {
    return this.expiryStrategy;
  }

  getNiftyStrategy(): NiftyIntradayStrategy {
    return this.niftyStrategy;
  }

  /**
   * Dynamically determines:
   * 1. Whether today is a SENSEX weekly expiry day (via Zebu BFO instrument master).
   * 2. Yesterday's SENSEX High & Low (from PostgreSQL Candle history, with Zebu TPSeries fallback).
   */
  async refreshExpiryAndPrevDayContext(): Promise<void> {
    const today = getIstDateString();
    const todayStartMs = parseDateToUtcMs(today);

    let isExpiryDay = false;
    let nearestExpiryDate: string | null = null;

    if (this.broker.isAuthenticated?.()) {
      try {
        const indexTick = this.wsClient.getLatestTick('BSE', '1');
        let refPrice = indexTick?.ltp ?? d(0);
        if (refPrice.lte(0)) {
          const q = await this.broker.getQuotes('BSE', '1').catch(() => null);
          if (q?.ltp.gt(0)) refPrice = q.ltp;
        }
        const atm = refPrice.gt(0) ? computeAtmStrike(refPrice, 100).toFixed(0) : '83500';
        const results = await this.broker.searchScrip('BFO', `SENSEX ${atm} CE`);
        const validExpiries = results
          .filter(
            (r) =>
              (r.displayName
                ? r.displayName.trim().toUpperCase().startsWith('SENSEX ')
                : r.tradingSymbol.toUpperCase().startsWith('SENSEX') &&
                  !/^SENSEX50/i.test(r.tradingSymbol)) && r.expiryDate
          )
          .map((r) => ({ expiryDate: r.expiryDate!, expMs: parseDateToUtcMs(r.expiryDate) }))
          .filter((x) => x.expMs !== null && (todayStartMs === null || x.expMs >= todayStartMs))
          .sort((a, b) => (a.expMs ?? Number.MAX_SAFE_INTEGER) - (b.expMs ?? Number.MAX_SAFE_INTEGER));

        if (validExpiries.length > 0) {
          nearestExpiryDate = validExpiries[0].expiryDate;
          isExpiryDay = todayStartMs !== null && validExpiries[0].expMs === todayStartMs;
        }
      } catch {
        // Non-fatal if broker search temporarily unavailable
      }
    }

    // Fetch yesterday's SENSEX High & Low from PostgreSQL Candle table first
    let prevDayHigh: ReturnType<typeof d> | null = null;
    let prevDayLow: ReturnType<typeof d> | null = null;
    let prevTradingDate: string | null = null;

    try {
      const prevRow = await prisma.candle.findFirst({
        where: { exchange: 'BSE', token: '1', tradingDate: { lt: today } },
        orderBy: { tradingDate: 'desc' },
        select: { tradingDate: true },
      });
      if (prevRow) {
        prevTradingDate = prevRow.tradingDate;
        const agg = await prisma.candle.aggregate({
          where: { exchange: 'BSE', token: '1', tradingDate: prevTradingDate },
          _max: { high: true },
          _min: { low: true },
        });
        if (agg._max.high && agg._min.low) {
          prevDayHigh = d(agg._max.high);
          prevDayLow = d(agg._min.low);
        }
      }
    } catch {
      // Fall back to TPSeries
    }

    // Fallback to Zebu TPSeries (last 6 calendar days) if DB doesn't have yesterday's SENSEX candles
    if ((!prevDayHigh || !prevDayLow) && this.broker.isAuthenticated?.() && this.broker.getTimePriceSeries) {
      try {
        const [y, m, day] = today.split('-').map(Number);
        const todayMidnightUtc = Math.floor(Date.UTC(y, m - 1, day, 0, 0, 0) / 1000);
        const startSec = todayMidnightUtc - 6 * 86_400;
        const bars = await this.broker.getTimePriceSeries({
          exchange: 'BSE',
          token: '1',
          startEpochSec: startSec,
          endEpochSec: todayMidnightUtc,
          intervalMinutes: 1,
        });
        const byDate = new Map<string, { high: ReturnType<typeof d>; low: ReturnType<typeof d> }>();
        for (const b of bars) {
          const bDate = getIstDateString(new Date(b.bucketTime * 1000));
          if (bDate >= today) continue;
          const cur = byDate.get(bDate);
          if (!cur) {
            byDate.set(bDate, { high: b.high, low: b.low });
          } else {
            if (b.high.gt(cur.high)) cur.high = b.high;
            if (b.low.lt(cur.low)) cur.low = b.low;
          }
        }
        const dates = Array.from(byDate.keys()).sort();
        if (dates.length > 0) {
          prevTradingDate = dates[dates.length - 1];
          prevDayHigh = byDate.get(prevTradingDate)!.high;
          prevDayLow = byDate.get(prevTradingDate)!.low;
        }
      } catch {
        // Non-fatal
      }
    }

    this.expiryStrategy.setExpiryContext({
      isExpiryDay,
      nearestExpiryDate,
      prevDayHigh,
      prevDayLow,
      prevTradingDate,
    });
  }

  setOnStateChanged(cb: () => void): void {
    this.onStateChanged = cb;
  }

  /**
   * Starts the authoritative Asia/Kolkata (IST) server-clock loop (1s interval).
   * Runs independently on the backend regardless of whether any browser is open.
   */
  startServerLoop(): void {
    if (this.clockTimer) return;
    this.clockTimer = setInterval(() => {
      void this.onServerClockTick();
    }, 1000);
  }

  stopServerLoop(): void {
    if (this.clockTimer) {
      clearInterval(this.clockTimer);
      this.clockTimer = null;
    }
  }

  async ensureTodaySession() {
    const tradingDate = getIstDateString();
    const config = await this.getOrCreateConfig();

    let session = await prisma.tradingSession.findUnique({ where: { tradingDate } });
    if (!session) {
      let startingCapital = d(0);
      try {
        const limits = await this.broker.getLimits();
        startingCapital = limits.availableMargin;
      } catch {
        // Broker might not be connected yet; startingCapital stays 0 until connected
      }

      session = await prisma.tradingSession.create({
        data: {
          tradingDate,
          startingCapital: startingCapital.toFixed(4),
          allocationMode: config.allocationMode,
          strategyStatus: this.strategy.getState().status,
        },
      });
    } else if (d(session.startingCapital).lte(0)) {
      // Check 7: Refresh earlier ₹0 morning BOD snapshot from live Zebu Limits
      try {
        const limits = await this.broker.getLimits();
        if (limits.availableMargin.gt(0)) {
          session = await prisma.tradingSession.update({
            where: { id: session.id },
            data: { startingCapital: limits.availableMargin.toFixed(4) },
          });
        }
      } catch {
        // Broker may not be connected yet
      }
    }
    return session;
  }

  async getOrCreateConfig(forceFresh = false) {
    if (!forceFresh && this.cachedConfig && Date.now() - this.configCachedAtMs < 15_000) {
      return this.cachedConfig;
    }
    let config = await prisma.tradingConfig.findUnique({ where: { id: 1 } });
    if (!config) {
      config = await prisma.tradingConfig.create({
        data: { id: 1 },
      });
    }
    this.cachedConfig = config;
    this.configCachedAtMs = Date.now();
    return config;
  }

  async onCandleClose(candle: CandleBar): Promise<void> {
    // Persist 1-min SENSEX candle to PostgreSQL
    try {
      await prisma.candle.upsert({
        where: {
          exchange_token_bucketTime: {
            exchange: candle.exchange,
            token: candle.token,
            bucketTime: candle.bucketTime,
          },
        },
        update: {
          open: candle.open.toFixed(4),
          high: candle.high.toFixed(4),
          low: candle.low.toFixed(4),
          close: candle.close.toFixed(4),
          volume: BigInt(Math.max(0, Math.floor(candle.volume))),
        },
        create: {
          exchange: candle.exchange,
          token: candle.token,
          symbol: candle.symbol,
          tradingDate: candle.tradingDate,
          bucketTime: candle.bucketTime,
          open: candle.open.toFixed(4),
          high: candle.high.toFixed(4),
          low: candle.low.toFixed(4),
          close: candle.close.toFixed(4),
          volume: BigInt(Math.max(0, Math.floor(candle.volume))),
        },
      });
    } catch {
      // Non-fatal if DB temporarily busy
    }

    const clock = getIstClock();

    // Route BSE|1 (SENSEX) candles to SENSEX_SQUEEZE and SENSEX_EXPIRY
    if (candle.exchange === 'BSE' && candle.token === '1') {
      const outcome = this.strategy.onCandleClose(candle, clock);

      // Persist signal & frozen squeeze range BEFORE submitting any broker order!
      if (outcome.signal) {
        const session = await this.ensureTodaySession();
        const sr = outcome.signal.squeezeRange;
        await prisma.tradingSession.update({
          where: { id: session.id },
          data: {
            strategyStatus: 'SIGNAL_GENERATED',
            signalSummary: outcome.signal.reason,
            triggerSummary: outcome.signal.reason,
            squeezeRange: sr
              ? {
                  rangeStartTime: sr.rangeStartTime,
                  rangeStartBucket: sr.rangeStartBucket,
                  rangeEndTime: sr.rangeEndTime,
                  rangeHigh: sr.rangeHigh.toFixed(4),
                  rangeLow: sr.rangeLow.toFixed(4),
                  rangeWidth: sr.rangeWidth.toFixed(4),
                  referenceLevel: sr.referenceLevel.toFixed(4),
                  squeezeThreshold: sr.squeezeThreshold.toFixed(4),
                  signalCandleTime: sr.signalCandleTime,
                  signalCandleBucket: sr.signalCandleBucket,
                  entryTargetTime: sr.entryTargetTime,
                  entryTargetBucket: sr.entryTargetBucket,
                  direction: outcome.signal.direction,
                  signalId: outcome.signal.signalId,
                  triggerPrice: outcome.signal.triggerPrice.toFixed(4),
                }
              : undefined,
          },
        });
        await executionLogger.strategy(
          'SQUEEZE_SIGNAL',
          `Persisted ${outcome.signal.direction} signal (${outcome.signal.signalId}). Scheduled entry at next minute open (${sr?.entryTargetTime ?? 'next bar'}).`
        );
      }

      if (outcome.exit) {
        await executionLogger.risk('ISL_DETECTED', outcome.exit.label);
      }

      // Also evaluate SENSEX Intraday (Expiry Days Only)
      const expiryOutcome = this.expiryStrategy.onCandleClose(candle, clock);
      if (expiryOutcome.signal) {
        await executionLogger.strategy(
          'SENSEX_EXPIRY_SIGNAL',
          `[SENSEX Expiry] ${expiryOutcome.signal.reason}`
        );
      }
    }

    // Route NSE|26000 (NIFTY) candles to NIFTY_INTRADAY
    if (candle.exchange === 'NSE' && candle.token === '26000') {
      this.niftyStrategy.onCandleClose(candle, clock);
    }

    this.onStateChanged?.();
  }

  async onTick(tick: MarketTick): Promise<void> {
    const clock = getIstClock();
    const config = await this.getOrCreateConfig();

    // SENSEX Index tick (BSE|1): sub-millisecond check for SENSEX_SQUEEZE & SENSEX_EXPIRY
    if (tick.exchange === config.underlyingExchange && tick.token === config.underlyingToken) {
      const tickAction = this.strategy.onIndexTick(tick, clock);
      if (tickAction.signalToExecuteNow) {
        await this.handleSignalForStrategy('SENSEX_SQUEEZE', tickAction.signalToExecuteNow);
      }
      if (tickAction.exitToExecuteNow) {
        await this.executeAtomicStrategyExit(tickAction.exitToExecuteNow, 'SENSEX_SQUEEZE');
      }

      const expiryAction = this.expiryStrategy.onIndexTick(tick, clock);
      if (expiryAction.signalToExecuteNow) {
        await this.handleSignalForStrategy('SENSEX_EXPIRY', expiryAction.signalToExecuteNow);
      }
      return;
    }

    // NIFTY Index tick (NSE|26000): 11:30 IST ±0.2% check for NIFTY_INTRADAY
    if (tick.exchange === 'NSE' && tick.token === '26000') {
      const niftyAction = this.niftyStrategy.onIndexTick(tick, clock);
      if (niftyAction.signalToExecuteNow) {
        await this.handleSignalForStrategy('NIFTY_INTRADAY', niftyAction.signalToExecuteNow);
      }
      return;
    }

    // Option tick: ZERO DB queries on hot path! Check SL, Target & Breakeven in-memory (< 0.1ms)
    const key = `${tick.exchange}|${tick.token}`;
    this.lastOptionLtpByKey.set(key, tick.ltp);
    const openPositions = this.openPositionsByKey.get(key);
    if (!openPositions || openPositions.length === 0) return;

    const nowMs = Date.now();
    for (const pos of openPositions) {
      const posSlot = (pos.accountSlot ?? 1) as AccountSlot;
      const strat = this.getStrategy(pos.strategyId);
      const posExecEngine = this.getExecutionEngineForStrategy(pos.strategyId, posSlot);
      const avgEntry = d(pos.avgEntryPrice);
      const unrealized = tick.ltp.minus(avgEntry).mul(pos.quantity).toDecimalPlaces(4);

      // 1. Backup Option Stop-Loss / Breakeven Exit check (immediate exit before any DB write)
      // Strict rule: SL does NOT apply while any pending BUY quantity for this contract is still unbought
      const hasPendingBuy = posExecEngine.hasPendingBuyForContract(
        pos.exchange,
        pos.tradingSymbol
      );
      const activeSl = d(pos.activeSlPrice);
      if (!hasPendingBuy && activeSl.gt(0) && tick.ltp.lte(activeSl)) {
        const exitKind = pos.breakevenActivated ? 'BREAKEVEN_EXIT' : 'SL';
        if (pos.strikeRole === 'ATM') {
          // ATM rule: if ATM hits SL or Breakeven Exit first, immediately exit ATM + all remaining open sibling strikes in THIS (strategyId, accountSlot) ONLY
          await this.executeAtomicStrategyExit(
            {
              reason: 'SL',
              label: `ATM_${exitKind}_CASCADE [${pos.strategyId} · Acct ${posSlot}] (${pos.tradingSymbol} LTP ₹${tick.ltp.toFixed(2)} ≤ SL ₹${activeSl.toFixed(2)})`,
              immediate: true,
            },
            pos.strategyId as ManagedStrategyId,
            posSlot
          );
        } else {
          // Non-ATM rule: ONLY this non-ATM strike exits; ATM and all other strikes remain completely unaffected
          await this.executeAtomicPositionExit(pos.id, {
            reason: 'SL',
            label: `OPTION_${exitKind}_TRIGGERED [${pos.strategyId} · Acct ${posSlot}] (${pos.strikeRole} ${pos.tradingSymbol} LTP ₹${tick.ltp.toFixed(2)} ≤ SL ₹${activeSl.toFixed(2)})`,
            immediate: true,
          });
        }
        continue;
      }

      // 2. Option Target check (+100% Squeeze, none Expiry, +200% NIFTY)
      if (strat.checkOptionTargetExit) {
        const tgtExit = strat.checkOptionTargetExit({
          avgEntryPrice: avgEntry,
          liveLtp: tick.ltp,
          targetPrice: pos.targetPrice ? d(pos.targetPrice) : null,
        });
        if (tgtExit) {
          if (pos.strikeRole === 'ATM') {
            // ATM rule: if ATM hits Target (+100% Squeeze / +200% NIFTY) first, immediately exit ATM + all remaining open sibling strikes in THIS (strategyId, accountSlot) ONLY
            await this.executeAtomicStrategyExit(
              {
                ...tgtExit,
                label: `ATM_TARGET_CASCADE [${pos.strategyId} · Acct ${posSlot}] (${pos.tradingSymbol} ${tgtExit.label})`,
              },
              pos.strategyId as ManagedStrategyId,
              posSlot
            );
          } else {
            // Non-ATM rule: ONLY this non-ATM strike exits; ATM and all other strikes remain completely unaffected
            await this.executeAtomicPositionExit(pos.id, tgtExit);
          }
          continue;
        }
      }

      // 3. Throttled async PostgreSQL LTP/P&L persistence (every 2s) — never blocks tick processing
      const lastFlush = this.lastPositionDbFlushMs.get(pos.id) ?? 0;
      if (nowMs - lastFlush >= 2_000) {
        this.lastPositionDbFlushMs.set(pos.id, nowMs);
        void prisma.position
          .update({
            where: { id: pos.id },
            data: {
              liveLtp: tick.ltp.toFixed(4),
              unrealizedPnl: unrealized.toFixed(4),
            },
          })
          .catch(() => null);
      }

      // 4. Break-even / trailing ratchet (+50% -> cost on SENSEX_EXPIRY & NIFTY_INTRADAY; null on SENSEX_SQUEEZE)
      if (!hasPendingBuy) {
        const ratchet = strat.computeRatchetSl({
          avgEntryPrice: avgEntry,
          liveLtp: tick.ltp,
          initialSlPrice: d(pos.initialSlPrice),
          activeSlPrice: d(pos.activeSlPrice),
          breakevenActivated: pos.breakevenActivated,
        });

        if (ratchet) {
          // Immediately mark in-memory before awaiting so rapid ticks can NEVER trigger duplicate breakeven calls
          if (ratchet.isBreakeven) {
            pos.breakevenActivated = true;
          }
          pos.activeSlPrice = ratchet.newSl.toFixed(4) as unknown as typeof pos.activeSlPrice;

          await posExecEngine.ratchetExchangeSl({
            position: pos,
            newExactSl: ratchet.newSl,
            isBreakeven: ratchet.isBreakeven,
          });

          // ATM rule: if ATM hits Breakeven first, immediately apply Breakeven to all other open sibling strikes in THIS (strategyId, accountSlot) ONLY
          // (Non-ATM hitting Breakeven first NEVER affects ATM or other strikes.)
          if (ratchet.isBreakeven && pos.strikeRole === 'ATM') {
            const openSiblings = await prisma.position.findMany({
              where: {
                status: 'OPEN',
                strategyId: pos.strategyId,
                accountSlot: posSlot,
                id: { not: pos.id },
                breakevenActivated: false,
              },
            });
            for (const sib of openSiblings) {
              if (posExecEngine.hasPendingBuyForContract(sib.exchange, sib.tradingSymbol)) continue;
              const sibEntry = d(sib.avgEntryPrice);
              const sibLtp =
                this.lastOptionLtpByKey.get(`${sib.exchange}|${sib.token}`) ?? d(sib.liveLtp);
              if (sibLtp.gt(sibEntry)) {
                await posExecEngine.ratchetExchangeSl({
                  position: sib,
                  newExactSl: sibEntry,
                  isBreakeven: true,
                });
                await executionLogger.risk(
                  'ATM_BREAKEVEN_CASCADE',
                  `[${pos.strategyId} · Acct ${posSlot}] ATM breakeven cascaded to ${sib.strikeRole} ${sib.tradingSymbol}: SL moved to own entry ₹${sibEntry.toFixed(2)}.`
                );
              } else {
                // Sibling is already at or below its own entry price when ATM hit breakeven -> exit sibling at live price
                await this.executeAtomicPositionExit(sib.id, {
                  reason: 'SL',
                  label: `ATM_BREAKEVEN_CASCADE_LIVE_EXIT [${pos.strategyId} · Acct ${posSlot}] (${sib.tradingSymbol} LTP ₹${sibLtp.toFixed(2)} ≤ own entry ₹${sibEntry.toFixed(2)})`,
                  immediate: true,
                });
              }
            }
          }

          await this.refreshOpenPositionsCache();
        }
      }
    }
  }

  async handleSignal(signal: StrategySignal): Promise<void> {
    return this.handleSignalForStrategy('SENSEX_SQUEEZE', signal);
  }

  /**
   * Executes a scheduled entry signal for any of the 3 managed strategies with strict
   * contract verification, live Zebu balance allocation, per-strategy % & strike count,
   * and one-trade-per-day enforcement per strategy.
   */
  async handleSignalForStrategy(
    strategyId: ManagedStrategyId,
    signal: StrategySignal
  ): Promise<void> {
    if (this.processingSignals.has(strategyId)) return;
    this.processingSignals.add(strategyId);

    const strat = this.getStrategy(strategyId);
    const meta = STRATEGY_META[strategyId];

    try {
      const config = await this.getOrCreateConfig();
      const allConfigs = extractStrategyConfigs(config);
      const stratCfg = allConfigs[strategyId];
      const session = await this.ensureTodaySession();

      if (!config.entriesEnabled || !stratCfg.enabled) {
        const why = !config.entriesEnabled ? 'Master Entries DISABLED' : `${meta.shortName} disabled in Settings`;
        strat.markDayCompleted?.(`Signal ${signal.direction} skipped — ${why}.`);
        await executionLogger.strategy(
          'SIGNAL_SKIPPED',
          `[${meta.shortName}] Signal ${signal.direction} (${signal.reason}) ignored (${why}).`
        );
        return;
      }

      if (config.tradingMode === 'LIVE_MANUAL') {
        await executionLogger.strategy(
          'MANUAL_SIGNAL',
          `[${meta.shortName}] LIVE MANUAL MODE: Signal ${signal.direction} generated (${signal.reason}).`
        );
        return;
      }

      // Guard: Never allow stale feed entries
      if (this.wsClient.getFeedHealth() === 'STALE') {
        await executionLogger.risk(
          'STALE_FEED_BLOCK',
          `[${meta.shortName}] Skipped entry for ${signal.signalId}: Market data feed is STALE.`
        );
        return;
      }

      const accountBackends = this.getAccountBackendsForStrategy(strategyId);
      if (accountBackends.length === 0) {
        await executionLogger.error(
          'STRATEGY_EXECUTION',
          `[${meta.shortName}] No Zebu accounts configured for ${strategyId}.`
        );
        return;
      }

      // Resolve contracts ONCE for the master signal — NEVER substitutes another strike or expiry
      const strikeCount = stratCfg.strikeCount as StrikeCount;
      const atmStrike = computeAtmStrike(signal.triggerPrice, meta.strikeStep);
      const slots = buildStrikePattern({
        atmStrike,
        strikeStep: meta.strikeStep,
        optionType: signal.direction,
        strikeCount,
      });

      let quotes: StrikeQuoteInput[];
      try {
        quotes = await this.resolveStrikeQuotes(
          meta.exchange,
          meta.underlyingSymbol,
          signal.direction,
          slots
        );
      } catch (contractErr) {
        const msg = contractErr instanceof Error ? contractErr.message : String(contractErr);
        if (strategyId === 'SENSEX_SQUEEZE') {
          await prisma.tradingSession.update({
            where: { id: session.id },
            data: {
              dayStatus: 'BLOCKED',
              strategyStatus: 'DAY_COMPLETED',
              notes: `Skipped: ${msg}`,
            },
          });
        }
        strat.markDayCompleted?.(`Skipped: ${msg}`);
        await executionLogger.warn('CONTRACT_SKIPPED', `[${meta.shortName}] No trade today: ${msg}`);
        this.onStateChanged?.();
        return;
      }

      // Distribute the single strategy signal to ALL configured Zebu accounts (1..4) IN PARALLEL!
      // Each account independently verifies its own session, reads its own live margin, calculates
      // its own quantity using the exact existing sizing rules, and executes via its own ExecutionEngine.
      // Failure or disconnect in one account NEVER blocks or corrupts the other accounts.
      let totalAllocatedCapital = d(0);
      let totalExecutableCapital = d(0);
      let totalStartingCapital = d(0);
      const allCreatedPositions: Position[] = [];
      let anyAccountExecuted = false;
      let anyAccountAuthorized = false;

      await Promise.allSettled(
        accountBackends.map(async (acct) => {
          const acctTag = `[${meta.shortName} · Acct ${acct.accountSlot}]`;
          try {
            // 1. Per-account duplicate / 1-trade-per-day guard
            const existingForAccount = await prisma.orderSlice.count({
              where: {
                sessionId: session.id,
                strategyId,
                accountSlot: acct.accountSlot,
                purpose: 'ENTRY',
                status: { notIn: ['REJECTED', 'FAILED', 'CANCELLED'] },
              },
            });
            if (existingForAccount > 0) {
              await executionLogger.risk(
                'MAX_TRADES_GUARD',
                `${acctTag} Blocked duplicate entry ${signal.signalId}: 1 trade already taken today.`
              );
              return;
            }

            // 2. Verify THIS account's own Zebu session (never falls back to another account)
            const authResolved = await this.resolveAuthorizedBackend(strategyId, acct);
            if (!authResolved) {
              return;
            }
            anyAccountAuthorized = true;

            // 3. Read THIS account's own live Zebu available margin
            const limits = await authResolved.broker.getLimits();
            const availableBalance = limits.availableMargin;

            // 4. Calculate THIS account's own quantity using the exact existing sizing rules (never divides by 4)
            const plan = calculateCapitalAllocation({
              availableBalance,
              capitalPercent: d(stratCfg.capitalPercent),
              allocationMode: stratCfg.allocationMode,
              fixedLots: stratCfg.fixedLots,
              multiStrikeEnabled: strikeCount > 1,
              strikeCount,
              optionType: signal.direction,
              entryBufferPercent: d(config.entryBufferPercent),
              quotes,
            });

            if (!plan.allAffordable) {
              const reasons = plan.legs
                .filter((l) => !l.affordable)
                .map((l) => `${l.role}: ${l.rejectionReason}`)
                .join('; ');
              await executionLogger.risk(
                'ALLOCATION_BLOCKED',
                `${acctTag} Entry skipped: ${reasons}`
              );
              return;
            }

            totalStartingCapital = totalStartingCapital.plus(availableBalance);
            totalAllocatedCapital = totalAllocatedCapital.plus(plan.availableTradeCapital);
            totalExecutableCapital = totalExecutableCapital.plus(plan.totalExecutableCapital);

            // 5. Execute entry concurrently through THIS account's own ExecutionEngine
            const result = await acct.executionEngine.executeMultiStrikeEntry({
              strategyId,
              accountSlot: acct.accountSlot,
              brokerClientId: authResolved.clientId,
              sessionId: session.id,
              signalId: signal.signalId,
              legs: plan.legs,
              computeInitialSl: (avgEntry) => strat.computeInitialSl(avgEntry),
            });

            if (result.submittedSlices > 0 || result.positionsCreated.length > 0) {
              anyAccountExecuted = true;
            }
            allCreatedPositions.push(...result.positionsCreated);
          } catch (acctErr) {
            await executionLogger.error(
              'STRATEGY_EXECUTION',
              `${acctTag} Parallel entry failed (other accounts unaffected): ${acctErr instanceof Error ? acctErr.message : String(acctErr)}`
            );
          }
        })
      );

      if (!anyAccountAuthorized) {
        await executionLogger.error(
          'STRATEGY_EXECUTION',
          `[${meta.shortName}] Entry skipped for ${signal.signalId}: no connected Zebu account available.`
        );
        return;
      }

      if (strategyId === 'SENSEX_SQUEEZE' && anyAccountExecuted) {
        await prisma.tradingSession.update({
          where: { id: session.id },
          data: {
            startingCapital: d(session.startingCapital).gt(0)
              ? session.startingCapital
              : totalStartingCapital.toFixed(4),
            allocationMode: stratCfg.allocationMode,
            allocatedCapital: totalAllocatedCapital.toFixed(4),
            usedCapital: totalExecutableCapital.toFixed(4),
            strategyStatus: 'POSITION_OPEN',
            signalSummary: `${signal.direction} @ ${signal.triggerPrice.toFixed(2)} (${signal.reason})`,
          },
        });
      }

      if (allCreatedPositions.length > 0) {
        strat.setLifecycleState?.('POSITION_OPEN');
        const uniqueTokens = new Map<string, { exchange: string; token: string }>();
        for (const p of allCreatedPositions) {
          uniqueTokens.set(`${p.exchange}|${p.token}`, { exchange: p.exchange, token: p.token });
        }
        this.wsClient.subscribe(Array.from(uniqueTokens.values()));
      }

      await this.refreshOpenPositionsCache();
      this.onStateChanged?.();
    } catch (err) {
      await executionLogger.error(
        'STRATEGY_EXECUTION',
        `[${meta.shortName}] Failed to execute signal ${signal.signalId}: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      this.processingSignals.delete(strategyId);
    }
  }

  /**
   * Resolves exact required SENSEX weekly option contracts from live Zebu MYNT instrument master.
   * Strict validation:
   * - Exact strike match (NEVER substitutes another strike)
   * - Exact CE/PE match
   * - Nearest weekly expiry (sorted chronologically)
   * - Valid lot size (> 0), valid tick size (> 0), and live LTP (> 0)
   */
  async resolveStrikeQuotes(
    exchange: string,
    underlyingSymbol: string,
    optionType: OptionDirection,
    slots: ReturnType<typeof buildStrikePattern>
  ): Promise<StrikeQuoteInput[]> {
    return Promise.all(
      slots.map(async (slot) => {
        const strikeStr = slot.strikePrice.toFixed(0);
        const searchResults = await this.broker.searchScrip(
          exchange,
          `${underlyingSymbol} ${strikeStr} ${optionType}`
        );

        const targetUnderlying = underlyingSymbol.trim().toUpperCase();
        const strictSymbolRe = new RegExp(`^${targetUnderlying}\\d`, 'i');
        const exactMatches = searchResults.filter((r) => {
          const matchesUnderlying = r.displayName
            ? r.displayName.trim().toUpperCase().startsWith(`${targetUnderlying} `)
            : strictSymbolRe.test(r.tradingSymbol);
          return (
            matchesUnderlying &&
            r.optionType === optionType &&
            r.strikePrice !== undefined &&
            r.strikePrice.eq(slot.strikePrice)
          );
        });

        if (exactMatches.length === 0) {
          throw new Error(
            `Exact required contract ${exchange}:${underlyingSymbol} ${strikeStr}${optionType} unavailable (no substitute permitted).`
          );
        }

        // Select nearest non-expired weekly expiry dynamically (handles both DD-MMM-YYYY and YYYY-MM-DD)
        const todayStartMs = parseDateToUtcMs(getIstDateString());
        const withParsedExpiry = exactMatches
          .map((m) => ({ match: m, expMs: parseDateToUtcMs(m.expiryDate) }))
          .filter((item) => item.expMs === null || todayStartMs === null || item.expMs >= todayStartMs)
          .sort((a, b) => (a.expMs ?? Number.MAX_SAFE_INTEGER) - (b.expMs ?? Number.MAX_SAFE_INTEGER));

        if (withParsedExpiry.length === 0) {
          throw new Error(
            `No active non-expired contract found for ${exchange}:${underlyingSymbol} ${strikeStr}${optionType}.`
          );
        }
        const match = withParsedExpiry[0].match;

        const [secInfo, quote] = await Promise.all([
          this.broker.getSecurityInfo(match.exchange, match.token),
          this.broker.getQuotes(match.exchange, match.token),
        ]);

        if (!secInfo.lotSize || secInfo.lotSize <= 0) {
          throw new Error(`Invalid broker lot size (${secInfo.lotSize}) for ${match.tradingSymbol}.`);
        }
        if (!secInfo.tickSize || secInfo.tickSize.lte(0)) {
          throw new Error(`Invalid broker tick size for ${match.tradingSymbol}.`);
        }
        if (!quote.ltp || quote.ltp.lte(0)) {
          throw new Error(`Unavailable market data (LTP <= 0) for ${match.tradingSymbol}.`);
        }

        return {
          slot,
          tradingSymbol: secInfo.tradingSymbol || match.tradingSymbol,
          exchange: match.exchange,
          token: match.token,
          expiryDate: secInfo.expiryDate ?? match.expiryDate ?? '',
          ltp: quote.ltp,
          lotSize: secInfo.lotSize,
          tickSize: secInfo.tickSize,
          freezeQty: secInfo.freezeQty,
        };
      })
    );
  }

  private async exitPositionWithRetry(params: {
    strategyId: string;
    accountSlot?: number;
    positionId: string;
    tradingSymbol: string;
    purpose: 'TIME_EXIT' | 'STRATEGY_EXIT' | 'EMERGENCY_EXIT';
    reason: string;
    maxAttempts?: number;
  }): Promise<void> {
    const maxAttempts = params.maxAttempts ?? 3;
    const accountSlot = (params.accountSlot ?? 1) as AccountSlot;
    const execEngine = this.getExecutionEngineForStrategy(params.strategyId, accountSlot);
    const sid = params.strategyId as ManagedStrategyId;
    const multiBackend = this.multiAccountBackends?.[sid]?.find((b) => b.accountSlot === accountSlot);
    if (multiBackend) {
      if (multiBackend.auth) {
        const active = await multiBackend.auth.getActiveSession();
        if (!active) {
          throw new Error(
            `Cannot exit ${params.tradingSymbol}: Zebu Account ${accountSlot} for ${params.strategyId} is disconnected.`
          );
        }
      }
    } else if (
      accountSlot === 1 &&
      (params.strategyId === 'SENSEX_EXPIRY' || params.strategyId === 'NIFTY_INTRADAY')
    ) {
      const active = await this.dedicatedBackends?.[params.strategyId]?.auth.getActiveSession();
      if (!active) {
        throw new Error(
          `Cannot exit ${params.tradingSymbol}: dedicated Zebu account for ${params.strategyId} is disconnected.`
        );
      }
    }
    // Hold exit lock across all retry attempts (including sleep) so reconciliation never re-places SL mid-retry
    await execEngine.withExitLock(async () => {
      let lastErr: unknown = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await execEngine.exitPositionSafely({
            positionId: params.positionId,
            purpose: params.purpose,
            reason: params.reason,
          });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < maxAttempts) {
            await executionLogger.warn(
              'STRATEGY_EXIT_RETRY',
              `Retrying exit (${attempt}/${maxAttempts}) for ${params.tradingSymbol} [Acct ${accountSlot}]: ${err instanceof Error ? err.message : String(err)}`
            );
            await new Promise((r) => setTimeout(r, 1_000));
          }
        }
      }
      if (lastErr) throw lastErr;
    });
  }

  /**
   * Atomic parallel exit for open positions (ISL, TIME exit, or ATM SL/Target cascade).
   * - If `accountSlot` is provided: exits ONLY open legs inside that specific `(strategyId, accountSlot)`.
   * - If `accountSlot` is omitted: exits ALL accounts (1..4) of `strategyId` IN PARALLEL independently!
   * - If `strategyId` is omitted: exits ALL 3 strategies × ALL 4 accounts IN PARALLEL!
   */
  async executeAtomicStrategyExit(
    instruction: StrategyExitInstruction,
    strategyId?: ManagedStrategyId,
    accountSlot?: AccountSlot
  ): Promise<void> {
    if (!strategyId) {
      await Promise.allSettled(
        (['SENSEX_SQUEEZE', 'SENSEX_EXPIRY', 'NIFTY_INTRADAY'] as const).map((sid) =>
          this.executeAtomicStrategyExit(instruction, sid)
        )
      );
      return;
    }

    // Fan out across all open account slots of this strategy in parallel when no single slot is specified
    if (accountSlot === undefined) {
      const openPositions = await prisma.position.findMany({
        where: { status: 'OPEN', strategyId },
        select: { accountSlot: true },
      });
      const distinctSlots = Array.from(
        new Set(openPositions.map((p) => (p.accountSlot ?? 1) as AccountSlot))
      );
      if (distinctSlots.length === 0) return;

      await Promise.allSettled(
        distinctSlots.map((slot) => this.executeAtomicStrategyExit(instruction, strategyId, slot))
      );

      const remainingAny = await prisma.position.count({
        where: { status: 'OPEN', strategyId },
      });
      if (remainingAny === 0) {
        this.getStrategy(strategyId).markDayCompleted?.(`Day completed via ${instruction.reason}`);
      }
      await this.refreshOpenPositionsCache();
      this.onStateChanged?.();
      return;
    }

    const lockKey = `${strategyId}:${accountSlot}`;
    if (this.exitingStrategies.has(lockKey)) return;
    this.exitingStrategies.add(lockKey);
    try {
      const openPositions = await prisma.position.findMany({
        where: { status: 'OPEN', strategyId, accountSlot },
      });
      if (openPositions.length === 0) return;

      const purpose = instruction.reason === 'TIME' ? 'TIME_EXIT' : 'STRATEGY_EXIT';
      for (const pos of openPositions) {
        await this.exitPositionWithRetry({
          strategyId: pos.strategyId,
          accountSlot: pos.accountSlot ?? 1,
          positionId: pos.id,
          tradingSymbol: pos.tradingSymbol,
          purpose,
          reason: instruction.label,
        });
      }

      const remainingForStrat = await prisma.position.count({
        where: { status: 'OPEN', strategyId },
      });
      if (remainingForStrat === 0) {
        this.getStrategy(strategyId).markDayCompleted?.(`Day completed via ${instruction.reason}`);
      }
      await this.refreshOpenPositionsCache();
      this.onStateChanged?.();
    } catch (err) {
      await executionLogger.error(
        'STRATEGY_EXIT',
        `[${strategyId} · Acct ${accountSlot}] Strategy exit (${instruction.reason}) error: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      this.exitingStrategies.delete(lockKey);
    }
  }

  /**
   * Atomic single-position exit (e.g., Target or Backup SL reached on an individual leg).
   * Scoped strictly to THAT position's `(strategyId, accountSlot)` so other accounts & strategies are NEVER blocked!
   */
  async executeAtomicPositionExit(
    positionId: string,
    instruction: StrategyExitInstruction
  ): Promise<void> {
    const pos = await prisma.position.findUnique({ where: { id: positionId } });
    if (!pos) return;
    const stratKey = pos.strategyId || 'SENSEX_SQUEEZE';
    const posSlot = (pos.accountSlot ?? 1) as AccountSlot;
    const lockKey = `${stratKey}:${posSlot}`;
    if (this.exitingStrategies.has(lockKey)) return;
    this.exitingStrategies.add(lockKey);
    try {
      await this.exitPositionWithRetry({
        strategyId: stratKey,
        accountSlot: posSlot,
        positionId,
        tradingSymbol: pos.tradingSymbol,
        purpose: 'STRATEGY_EXIT',
        reason: instruction.label,
      });

      const remainingForStrat = await prisma.position.count({
        where: { status: 'OPEN', strategyId: stratKey },
      });
      if (remainingForStrat === 0) {
        this.getStrategy(stratKey).markDayCompleted?.(
          `Day completed via ${instruction.reason}`
        );
      }
      await this.refreshOpenPositionsCache();
      this.onStateChanged?.();
    } catch (err) {
      await executionLogger.error(
        'TARGET_EXIT',
        `[${stratKey} · Acct ${posSlot}] Position exit error: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      this.exitingStrategies.delete(lockKey);
    }
  }

  async emergencyStopAll(): Promise<{ closedCount: number }> {
    await prisma.tradingConfig.upsert({
      where: { id: 1 },
      update: { entriesEnabled: false, sessionLocked: false },
      create: { id: 1, entriesEnabled: false, sessionLocked: false },
    });

    const openPositions = await prisma.position.findMany({
      where: { status: { in: ['OPEN', 'CLOSING'] } },
    });

    // Group by (strategyId, accountSlot) so all 4 accounts across all strategies square off IN PARALLEL!
    const grouped = new Map<string, Position[]>();
    for (const pos of openPositions) {
      const key = `${pos.strategyId}:${pos.accountSlot ?? 1}`;
      const list = grouped.get(key) ?? [];
      list.push(pos);
      grouped.set(key, list);
    }

    let closedCount = 0;
    await Promise.allSettled(
      Array.from(grouped.values()).map(async (group) => {
        for (const pos of group) {
          try {
            await this.exitPositionWithRetry({
              strategyId: pos.strategyId,
              accountSlot: pos.accountSlot ?? 1,
              positionId: pos.id,
              tradingSymbol: pos.tradingSymbol,
              purpose: 'EMERGENCY_EXIT',
              reason: 'EMERGENCY_STOP_TRIGGERED',
            });
            closedCount += 1;
          } catch (err) {
            await executionLogger.error(
              'EMERGENCY_STOP',
              `[${pos.strategyId} · Acct ${pos.accountSlot ?? 1}] Emergency exit failed for ${pos.tradingSymbol}: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
      })
    );

    this.strategy.setLifecycleState?.('STOPPED');
    this.invalidateConfigCache();
    await this.refreshOpenPositionsCache();
    await executionLogger.risk(
      'EMERGENCY_STOP',
      `EMERGENCY STOP executed: entries disabled and ${closedCount} open position(s) safely closed.`
    );
    this.onStateChanged?.();
    return { closedCount };
  }

  private async onServerClockTick(): Promise<void> {
    const clock = getIstClock();
    // Flush any completed 1-minute SENSEX candle promptly at :00 even if next tick is delayed
    this.wsClient.flushCompletedCandleIfMinuteRolled(clock.epochMs);

    const currentBucket = Math.floor(clock.epochMs / 60_000) * 60;
    const state = this.strategy.getState();

    // Authoritative server-clock trigger for next-minute open entry (SENSEX_SQUEEZE)
    if (
      state.pendingEntrySignal &&
      currentBucket >= state.pendingEntrySignal.executeAtBucket &&
      !this.processingSignals.has('SENSEX_SQUEEZE')
    ) {
      const syntheticTick: MarketTick = {
        exchange: 'BSE',
        token: '1',
        ltp: state.pendingEntrySignal.triggerPrice,
        timestampMs: clock.epochMs,
      };
      const action = this.strategy.onIndexTick(syntheticTick, clock);
      if (action.signalToExecuteNow) {
        await this.handleSignalForStrategy('SENSEX_SQUEEZE', action.signalToExecuteNow);
      }
    }

    // Authoritative server-clock trigger for next-minute open entry (SENSEX_EXPIRY)
    const expState = this.expiryStrategy.getState();
    if (
      expState.pendingEntrySignal &&
      currentBucket >= expState.pendingEntrySignal.executeAtBucket &&
      !this.processingSignals.has('SENSEX_EXPIRY')
    ) {
      const syntheticTick: MarketTick = {
        exchange: 'BSE',
        token: '1',
        ltp: expState.pendingEntrySignal.triggerPrice,
        timestampMs: clock.epochMs,
      };
      const action = this.expiryStrategy.onIndexTick(syntheticTick, clock);
      if (action.signalToExecuteNow) {
        await this.handleSignalForStrategy('SENSEX_EXPIRY', action.signalToExecuteNow);
      }
    }

    // Authoritative server-clock trigger at 11:30 IST for NIFTY_INTRADAY
    if (
      clock.minutesFromMidnight >= 11 * 60 + 30 &&
      clock.minutesFromMidnight <= 11 * 60 + 31 &&
      !this.processingSignals.has('NIFTY_INTRADAY')
    ) {
      const niftyTick = this.wsClient.getLatestTick('NSE', '26000');
      if (niftyTick && niftyTick.ltp.gt(0)) {
        const action = this.niftyStrategy.onIndexTick(
          { ...niftyTick, timestampMs: clock.epochMs },
          clock
        );
        if (action.signalToExecuteNow) {
          await this.handleSignalForStrategy('NIFTY_INTRADAY', action.signalToExecuteNow);
        }
      }
    }

    // Authoritative server-clock trigger for next-minute ISL exit (SENSEX_SQUEEZE)
    if (
      state.pendingIslExit &&
      state.pendingIslExit.executeAtBucket !== undefined &&
      currentBucket >= state.pendingIslExit.executeAtBucket &&
      !this.exitingStrategies.has('SENSEX_SQUEEZE')
    ) {
      const syntheticTick: MarketTick = {
        exchange: 'BSE',
        token: '1',
        ltp: d(0),
        timestampMs: clock.epochMs,
      };
      const action = this.strategy.onIndexTick(syntheticTick, clock);
      if (action.exitToExecuteNow) {
        await this.executeAtomicStrategyExit(action.exitToExecuteNow, 'SENSEX_SQUEEZE');
      }
    }

    // Mandatory 15:15:00 IST Final Time Exit (runs independently in parallel per strategy/account)
    if (!this.strategy.shouldTimeExit(clock)) {
      return;
    }

    const openPositions = await prisma.position.findMany({
      where: { status: 'OPEN', tradingDate: clock.tradingDate },
    });
    if (openPositions.length === 0) return;

    await this.executeAtomicStrategyExit({
      reason: 'TIME',
      label: `MANDATORY_TIME_EXIT_${clock.timeString}_IST`,
      immediate: true,
    });
  }
}

const MONTH_MAP: Record<string, number> = {
  JAN: 0,
  FEB: 1,
  MAR: 2,
  APR: 3,
  MAY: 4,
  JUN: 5,
  JUL: 6,
  AUG: 7,
  SEP: 8,
  OCT: 9,
  NOV: 10,
  DEC: 11,
};

/**
 * Parses both Zebu MYNT expiry format ("18-DEC-2026") and ISO format ("2026-12-18")
 * into a UTC midnight timestamp so nearest weekly expiry sorting is always chronologically exact.
 */
export function parseDateToUtcMs(dateStr?: string | null): number | null {
  if (!dateStr) return null;
  const trimmed = dateStr.trim().toUpperCase();

  // YYYY-MM-DD
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (iso) {
    return Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  }

  // DD-MMM-YYYY (Zebu MYNT NorenWClientTP SearchScrip format)
  const dmy = /^(\d{1,2})-([A-Z]{3})-(\d{4})$/.exec(trimmed);
  if (dmy && dmy[2] in MONTH_MAP) {
    return Date.UTC(Number(dmy[3]), MONTH_MAP[dmy[2]], Number(dmy[1]));
  }

  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}
