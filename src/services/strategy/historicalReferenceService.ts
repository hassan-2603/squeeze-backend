import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

export interface HistoricalSqueezeTrade {
  index: string;
  expiry: string;
  date: string;
  t: 'CE' | 'PE';
  K: number;
  entryHm: string;
  spot: number;
  in: number;
  out: number;
  why: 'ISL' | 'TGT' | 'time' | 'SL';
  pnl: number;
  maxUp: number;
  maxUpHm: string;
  maxDn: number;
  maxDnHm: string;
  sigHm: string;
  exitHm: string;
  beHm: string | null;
  slPx: number;
  prem: number;
  risk: number;
  R: number;
  lvl: number;
  boxLo: number;
  boxHi: number;
  boxFrom: string;
}

export interface HistoricalSkippedDay {
  index: string;
  date: string;
  want: string;
  have: number;
  exp: boolean;
}

export interface HistoricalIndexDay {
  src: string;
  o: number[];
  h: number[];
  l: number[];
  c: number[];
}

export interface HistoricalSqueezeFixture {
  params: Record<string, unknown>;
  trades: HistoricalSqueezeTrade[];
  skipped: HistoricalSkippedDay[];
  indexBars: Record<string, HistoricalIndexDay>;
}

let cachedFixture: HistoricalSqueezeFixture | null = null;

function resolveHtmlPath(customPath?: string): string | null {
  const candidates = [
    customPath,
    path.resolve(process.cwd(), 'PnL_Dashboard_Nov2026.html'),
    path.resolve(process.cwd(), '..', 'PnL_Dashboard_Nov2026.html'),
  ].filter(Boolean) as string[];

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Loads the read-only 196-trade SENSEX Squeeze everyday historical reference fixture
 * from `PnL_Dashboard_Nov2026.html` for audit, validation, and historical ledger viewing.
 * Never used to hardcode live capital or live trading decisions.
 */
export function loadHistoricalSqueezeFixture(customPath?: string): HistoricalSqueezeFixture | null {
  if (cachedFixture && !customPath) return cachedFixture;

  const htmlPath = resolveHtmlPath(customPath);
  if (!htmlPath) return null;

  const html = fs.readFileSync(htmlPath, 'utf8');
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  const rawScript = scripts.find((s) => s.includes('window.__RAW'));
  if (!rawScript) return null;

  const sandbox: { window: Record<string, unknown> } = { window: {} };
  vm.runInNewContext(rawScript, sandbox);
  const raw = sandbox.window.__RAW as Record<string, unknown> | undefined;
  if (!raw?.sqd) return null;

  const sqd = raw.sqd as {
    P: Record<string, unknown>;
    trades: HistoricalSqueezeTrade[];
    skipped?: HistoricalSkippedDay[];
  };

  const fixture: HistoricalSqueezeFixture = {
    params: sqd.P,
    trades: sqd.trades ?? [],
    skipped: sqd.skipped ?? [],
    indexBars: (raw.sqdIdx as Record<string, HistoricalIndexDay>) ?? {},
  };

  if (!customPath) cachedFixture = fixture;
  return fixture;
}

export function computeHistoricalPerformanceSummary(trades: HistoricalSqueezeTrade[]) {
  const totalTrades = trades.length;
  const winningTrades = trades.filter((t) => t.pnl > 0);
  const losingTrades = trades.filter((t) => t.pnl <= 0);
  const totalNetProfit = winningTrades.reduce((s, t) => s + t.pnl, 0);
  const totalNetLoss = losingTrades.reduce((s, t) => s + t.pnl, 0);
  const combinedNetPnl = totalNetProfit + totalNetLoss;

  let peak = 0;
  let equity = 0;
  let maxDrawdown = 0;
  const exitReasons: Record<string, number> = { ISL: 0, time: 0, TGT: 0, SL: 0 };
  const directionCounts = { CE: 0, PE: 0 };

  for (const t of trades) {
    equity += t.pnl;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDrawdown) maxDrawdown = dd;
    exitReasons[t.why] = (exitReasons[t.why] ?? 0) + 1;
    directionCounts[t.t] += 1;
  }

  const bestTrade = trades.reduce((m, t) => Math.max(m, t.pnl), 0);
  const worstTrade = trades.reduce((m, t) => Math.min(m, t.pnl), 0);

  return {
    totalTrades,
    winningTrades: winningTrades.length,
    losingTrades: losingTrades.length,
    winRatePercent: totalTrades > 0 ? Number(((winningTrades.length / totalTrades) * 100).toFixed(2)) : 0,
    totalNetProfit,
    totalNetLoss,
    combinedNetPnl,
    avgWin: winningTrades.length > 0 ? Math.round(totalNetProfit / winningTrades.length) : 0,
    avgLoss: losingTrades.length > 0 ? Math.round(totalNetLoss / losingTrades.length) : 0,
    maxDrawdown,
    bestTrade,
    worstTrade,
    exitReasons,
    directionCounts,
  };
}
