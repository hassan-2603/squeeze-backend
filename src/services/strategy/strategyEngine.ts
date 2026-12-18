import { Position, TradingConfig } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { getIstClock, getIstDateString } from '../../utils/clock.js';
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
import { executionLogger } from '../logging/executionLogger.js';
import { IStrategy, StrategyExitInstruction, StrategySignal } from './strategyInterface.js';
import { SensexSqueezeEverydayStrategy } from './sensexSqueezeEverydayStrategy.js';

export class StrategyEngine {
  private strategy: IStrategy;
  private clockTimer: NodeJS.Timeout | null = null;
  private isProcessingSignal = false;
  private isExitingPositions = false;
  private onStateChanged?: () => void;

  // Sub-millisecond in-memory hot-path caches (zero DB roundtrips per tick!)
  private cachedConfig: TradingConfig | null = null;
  private configCachedAtMs = 0;
  private openPositionsByKey = new Map<string, Position[]>();
  private lastPositionDbFlushMs = new Map<string, number>();

  constructor(
    private readonly broker: IBrokerClient,
    private readonly wsClient: ZebuMarketWsClient,
    private readonly executionEngine: ExecutionEngine,
    strategy?: IStrategy
  ) {
    this.strategy = strategy ?? new SensexSqueezeEverydayStrategy();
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

  getStrategy(): IStrategy {
    return this.strategy;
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
    const outcome = this.strategy.onCandleClose(candle, clock);

    // Sync official BSE exchange open price (GetQuotes.open) into TradingSession.openingReference once market opens
    if (clock.minutesFromMidnight >= 9 * 60 + 15) {
      try {
        const session = await prisma.tradingSession.findUnique({
          where: { tradingDate: candle.tradingDate },
          select: { id: true, openingReference: true },
        });
        if (session && (!session.openingReference || d(session.openingReference).lte(0))) {
          const q = await this.broker.getQuotes(candle.exchange, candle.token).catch(() => null);
          if (q?.open && q.open.gt(0)) {
            await prisma.tradingSession.update({
              where: { id: session.id },
              data: { openingReference: q.open.toFixed(4) },
            });
          }
        }
      } catch {
        // Non-fatal display sync
      }
    }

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

    this.onStateChanged?.();
  }

  async onTick(tick: MarketTick): Promise<void> {
    const clock = getIstClock();
    const config = await this.getOrCreateConfig();

    // Index tick: sub-millisecond in-memory check for next-minute open entry OR next-minute ISL exit
    if (tick.exchange === config.underlyingExchange && tick.token === config.underlyingToken) {
      const tickAction = this.strategy.onIndexTick(tick, clock);
      if (tickAction.signalToExecuteNow) {
        await this.handleSignal(tickAction.signalToExecuteNow);
      }
      if (tickAction.exitToExecuteNow) {
        await this.executeAtomicStrategyExit(tickAction.exitToExecuteNow);
      }
      return;
    }

    // Option tick: ZERO DB queries on hot path! Check SL & +100% Target in-memory (< 0.1ms)
    const key = `${tick.exchange}|${tick.token}`;
    const openPositions = this.openPositionsByKey.get(key);
    if (!openPositions || openPositions.length === 0) return;

    const nowMs = Date.now();
    for (const pos of openPositions) {
      const avgEntry = d(pos.avgEntryPrice);
      const unrealized = tick.ltp.minus(avgEntry).mul(pos.quantity).toDecimalPlaces(4);

      // 1. Backup Option Stop-Loss check (immediate exit before any DB write)
      // Strict rule: SL does NOT apply while any pending BUY quantity for this contract is still unbought
      const hasPendingBuy = this.executionEngine.hasPendingBuyForContract(
        pos.exchange,
        pos.tradingSymbol
      );
      const activeSl = d(pos.activeSlPrice);
      if (!hasPendingBuy && activeSl.gt(0) && tick.ltp.lte(activeSl)) {
        await this.executeAtomicPositionExit(pos.id, {
          reason: 'SL',
          label: `OPTION_SL_50PCT_TRIGGERED (LTP ₹${tick.ltp.toFixed(2)} ≤ SL ₹${activeSl.toFixed(2)})`,
          immediate: true,
        });
        continue;
      }

      // 2. Option Target (+100% profit) check (immediate exit before any DB write)
      if (this.strategy.checkOptionTargetExit) {
        const tgtExit = this.strategy.checkOptionTargetExit({
          avgEntryPrice: avgEntry,
          liveLtp: tick.ltp,
          targetPrice: pos.targetPrice ? d(pos.targetPrice) : null,
        });
        if (tgtExit) {
          await this.executeAtomicPositionExit(pos.id, tgtExit);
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

      // 4. Break-even / trailing ratchet (returns null for Sensex Squeeze everyday)
      const ratchet = this.strategy.computeRatchetSl({
        avgEntryPrice: avgEntry,
        liveLtp: tick.ltp,
        initialSlPrice: d(pos.initialSlPrice),
        activeSlPrice: d(pos.activeSlPrice),
        breakevenActivated: pos.breakevenActivated,
      });

      if (ratchet) {
        await this.executionEngine.ratchetExchangeSl({
          position: pos,
          newExactSl: ratchet.newSl,
          isBreakeven: ratchet.isBreakeven,
        });
      }
    }
  }

  /**
   * Executes a scheduled next-minute entry signal with strict contract verification,
   * live Zebu balance allocation, and one-trade-per-day enforcement.
   */
  async handleSignal(signal: StrategySignal): Promise<void> {
    if (this.isProcessingSignal) return;
    this.isProcessingSignal = true;

    try {
      const config = await this.getOrCreateConfig();
      const session = await this.ensureTodaySession();

      if (!config.entriesEnabled) {
        this.strategy.markDayCompleted?.(
          `Signal ${signal.direction} skipped — Entries DISABLED.`
        );
        await executionLogger.strategy(
          'SIGNAL_SKIPPED',
          `Signal ${signal.direction} (${signal.reason}) ignored because Entries are DISABLED.`
        );
        return;
      }

      if (config.tradingMode === 'LIVE_MANUAL') {
        await executionLogger.strategy(
          'MANUAL_SIGNAL',
          `LIVE MANUAL MODE: Signal ${signal.direction} generated (${signal.reason}). Awaiting operator confirmation.`
        );
        return;
      }

      // Guard: Never allow stale feed entries
      if (this.wsClient.getFeedHealth() === 'STALE') {
        await executionLogger.risk(
          'STALE_FEED_BLOCK',
          `Skipped entry for ${signal.signalId}: Market data feed is STALE.`
        );
        return;
      }

      // Guard: Enforce max 1 trade per day even across restarts
      const existingOrdersToday = await prisma.orderSlice.count({
        where: {
          sessionId: session.id,
          purpose: 'ENTRY',
          status: { notIn: ['REJECTED', 'FAILED', 'CANCELLED'] },
        },
      });
      if (existingOrdersToday > 0) {
        await executionLogger.risk(
          'MAX_TRADES_GUARD',
          `Blocked duplicate entry ${signal.signalId}: 1 trade already taken today.`
        );
        return;
      }

      // Always read live Zebu available margin at execution time (ZERO hardcoded capital)
      const limits = await this.broker.getLimits();
      const availableBalance = limits.availableMargin;

      const strikeCount = (config.multiStrikeEnabled ? config.strikeCount : 1) as StrikeCount;
      const atmStrike = computeAtmStrike(signal.triggerPrice, config.strikeStep);
      const slots = buildStrikePattern({
        atmStrike,
        strikeStep: config.strikeStep,
        optionType: signal.direction,
        strikeCount,
      });

      // Strict contract resolution — NEVER substitutes another strike or expiry
      let quotes: StrikeQuoteInput[];
      try {
        quotes = await this.resolveStrikeQuotes(
          config.exchange,
          config.underlyingSymbol,
          signal.direction,
          slots
        );
      } catch (contractErr) {
        const msg = contractErr instanceof Error ? contractErr.message : String(contractErr);
        await prisma.tradingSession.update({
          where: { id: session.id },
          data: {
            dayStatus: 'BLOCKED',
            strategyStatus: 'DAY_COMPLETED',
            notes: `Skipped: ${msg}`,
          },
        });
        this.strategy.markDayCompleted?.(`Skipped: ${msg}`);
        await executionLogger.warn('CONTRACT_SKIPPED', `No trade today: ${msg}`);
        this.onStateChanged?.();
        return;
      }

      const plan = calculateCapitalAllocation({
        availableBalance,
        capitalPercent: d(config.capitalPercent),
        allocationMode: config.allocationMode,
        fixedLots: config.fixedLots,
        multiStrikeEnabled: config.multiStrikeEnabled,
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
        await prisma.tradingSession.update({
          where: { id: session.id },
          data: {
            dayStatus: 'BLOCKED',
            strategyStatus: 'DAY_COMPLETED',
            notes: `Allocation blocked: ${reasons}`,
          },
        });
        this.strategy.markDayCompleted?.(`Allocation skipped: ${reasons}`);
        await executionLogger.risk('ALLOCATION_BLOCKED', `Entry skipped: ${reasons}`);
        this.onStateChanged?.();
        return;
      }

      await prisma.tradingSession.update({
        where: { id: session.id },
        data: {
          startingCapital: d(session.startingCapital).gt(0)
            ? session.startingCapital
            : availableBalance.toFixed(4),
          allocationMode: config.allocationMode,
          allocatedCapital: plan.availableTradeCapital.toFixed(4),
          usedCapital: plan.totalExecutableCapital.toFixed(4),
          strategyStatus: 'POSITION_OPEN',
          signalSummary: `${signal.direction} @ ${signal.triggerPrice.toFixed(2)} (${signal.reason})`,
        },
      });

      const result = await this.executionEngine.executeMultiStrikeEntry({
        sessionId: session.id,
        signalId: signal.signalId,
        legs: plan.legs,
        computeInitialSl: (avgEntry) => this.strategy.computeInitialSl(avgEntry),
      });

      if (result.positionsCreated.length > 0) {
        this.strategy.setLifecycleState?.('POSITION_OPEN');
        this.wsClient.subscribe(
          result.positionsCreated.map((p) => ({ exchange: p.exchange, token: p.token }))
        );
      }

      await this.refreshOpenPositionsCache();
      this.onStateChanged?.();
    } catch (err) {
      await executionLogger.error(
        'STRATEGY_EXECUTION',
        `Failed to execute signal ${signal.signalId}: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      this.isProcessingSignal = false;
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
        const exactMatches = searchResults.filter((r) => {
          const matchesUnderlying = r.displayName
            ? r.displayName.trim().toUpperCase().startsWith(`${targetUnderlying} `)
            : r.tradingSymbol.toUpperCase().startsWith(targetUnderlying) &&
              !/^SENSEX50/i.test(r.tradingSymbol);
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
    positionId: string;
    tradingSymbol: string;
    purpose: 'TIME_EXIT' | 'STRATEGY_EXIT' | 'EMERGENCY_EXIT';
    reason: string;
    maxAttempts?: number;
  }): Promise<void> {
    const maxAttempts = params.maxAttempts ?? 3;
    // Hold exit lock across all retry attempts (including sleep) so reconciliation never re-places SL mid-retry
    await this.executionEngine.withExitLock(async () => {
      let lastErr: unknown = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await this.executionEngine.exitPositionSafely({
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
              `Retrying exit (${attempt}/${maxAttempts}) for ${params.tradingSymbol}: ${err instanceof Error ? err.message : String(err)}`
            );
            await new Promise((r) => setTimeout(r, 1_000));
          }
        }
      }
      if (lastErr) throw lastErr;
    });
  }

  /**
   * Atomic exit for all open positions (ISL or TIME exit) — prevents duplicate sell orders
   * if multiple conditions trigger simultaneously.
   */
  async executeAtomicStrategyExit(instruction: StrategyExitInstruction): Promise<void> {
    if (this.isExitingPositions) return;
    this.isExitingPositions = true;
    try {
      const openPositions = await prisma.position.findMany({ where: { status: 'OPEN' } });
      if (openPositions.length === 0) return;

      const purpose = instruction.reason === 'TIME' ? 'TIME_EXIT' : 'STRATEGY_EXIT';
      for (const pos of openPositions) {
        await this.exitPositionWithRetry({
          positionId: pos.id,
          tradingSymbol: pos.tradingSymbol,
          purpose,
          reason: instruction.label,
        });
      }

      this.strategy.markDayCompleted?.(`Day completed via ${instruction.reason}`);
      await this.refreshOpenPositionsCache();
      this.onStateChanged?.();
    } catch (err) {
      await executionLogger.error(
        'STRATEGY_EXIT',
        `Strategy exit (${instruction.reason}) error: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      this.isExitingPositions = false;
    }
  }

  /**
   * Atomic single-position exit (e.g., +100% Option Target reached on an individual leg).
   */
  async executeAtomicPositionExit(
    positionId: string,
    instruction: StrategyExitInstruction
  ): Promise<void> {
    if (this.isExitingPositions) return;
    this.isExitingPositions = true;
    try {
      const pos = await prisma.position.findUnique({ where: { id: positionId } });
      await this.exitPositionWithRetry({
        positionId,
        tradingSymbol: pos?.tradingSymbol ?? positionId,
        purpose: 'STRATEGY_EXIT',
        reason: instruction.label,
      });

      const remainingOpen = await prisma.position.count({ where: { status: 'OPEN' } });
      if (remainingOpen === 0) {
        this.strategy.markDayCompleted?.(`Day completed via ${instruction.reason}`);
      }
      await this.refreshOpenPositionsCache();
      this.onStateChanged?.();
    } catch (err) {
      await executionLogger.error(
        'TARGET_EXIT',
        `Target exit error: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      this.isExitingPositions = false;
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

    let closedCount = 0;
    for (const pos of openPositions) {
      await this.exitPositionWithRetry({
        positionId: pos.id,
        tradingSymbol: pos.tradingSymbol,
        purpose: 'EMERGENCY_EXIT',
        reason: 'EMERGENCY_STOP_TRIGGERED',
      });
      closedCount += 1;
    }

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

    // Authoritative server-clock trigger for next-minute open entry (even if index tick is slightly delayed)
    if (
      state.pendingEntrySignal &&
      currentBucket >= state.pendingEntrySignal.executeAtBucket &&
      !this.isProcessingSignal
    ) {
      const syntheticTick: MarketTick = {
        exchange: 'BSE',
        token: '1',
        ltp: state.pendingEntrySignal.triggerPrice,
        timestampMs: clock.epochMs,
      };
      const action = this.strategy.onIndexTick(syntheticTick, clock);
      if (action.signalToExecuteNow) {
        await this.handleSignal(action.signalToExecuteNow);
      }
    }

    // Authoritative server-clock trigger for next-minute ISL exit
    if (
      state.pendingIslExit &&
      state.pendingIslExit.executeAtBucket !== undefined &&
      currentBucket >= state.pendingIslExit.executeAtBucket &&
      !this.isExitingPositions
    ) {
      const syntheticTick: MarketTick = {
        exchange: 'BSE',
        token: '1',
        ltp: d(0),
        timestampMs: clock.epochMs,
      };
      const action = this.strategy.onIndexTick(syntheticTick, clock);
      if (action.exitToExecuteNow) {
        await this.executeAtomicStrategyExit(action.exitToExecuteNow);
      }
    }

    // Mandatory 15:15:00 IST Final Time Exit
    if (!this.strategy.shouldTimeExit(clock) || this.isExitingPositions) {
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
