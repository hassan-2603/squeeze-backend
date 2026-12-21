import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { resolveTotp } from '../../utils/crypto.js';
import { d } from '../../utils/decimal.js';
import { GlobalOrderRateLimiter, globalOrderRateLimiter } from '../execution/rateLimiter.js';
import {
  IBrokerClient,
  ZebuLimitsSnapshot,
  ZebuModifyOrderRequest,
  ZebuOrderBookEntry,
  ZebuOrderResponse,
  ZebuPlaceOrderRequest,
  ZebuPositionBookEntry,
  ZebuQuickAuthParams,
  ZebuQuickAuthResult,
  ZebuQuote,
  ZebuSecurityInfo,
  ZebuSessionBundle,
  ZebuTradeBookEntry,
} from './types.js';

export const DEFAULT_FREEZE_QTY: Record<string, number> = {
  BFO: 1000,
  NFO: 1755,
  MCX: 100,
};

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Zebu MYNT QuickAuth + NorenWClientTP REST Client.
 *
 * - REST Base URL: https://go.mynt.in/NorenWClientTP
 * - Content-Type: application/x-www-form-urlencoded
 * - Raw UTF-8 body (DO NOT URL-encode JSON):
 *     QuickAuth: jData=<compact JSON>
 *     Authenticated calls: jData=<compact JSON>&jKey=<susertoken>
 * - Always parses resp.json() BEFORE throwing on HTTP >= 400 so NorenOMS `emsg` is surfaced.
 */
export class ZebuMyntClient implements IBrokerClient {
  private session: ZebuSessionBundle | null = null;
  private readonly apiBaseUrl: string;
  private readonly rateLimiter: GlobalOrderRateLimiter;

  constructor(options?: {
    apiBaseUrl?: string;
    rateLimiter?: GlobalOrderRateLimiter;
  }) {
    this.apiBaseUrl = (options?.apiBaseUrl ?? env.ZEBU_API_BASE_URL).replace(/\/$/, '');
    this.rateLimiter = options?.rateLimiter ?? globalOrderRateLimiter;
  }

  setSession(bundle: ZebuSessionBundle | null): void {
    this.session = bundle ? { ...bundle } : null;
  }

  getSession(): ZebuSessionBundle | null {
    return this.session ? { ...this.session } : null;
  }

  isAuthenticated(): boolean {
    return Boolean(this.session?.susertoken && this.session?.uid);
  }

  /**
   * Builds the exact QuickAuth payload:
   *   pwd = sha256(password)
   *   factor2 = resolveTotp(totpOrSecret)
   *   appkey = sha256(`${uid}|${apiSecret}`)  (ALWAYS uid|api_secret, NEVER vc|api_secret)
   */
  buildQuickAuthPayload(params: ZebuQuickAuthParams): Record<string, string> {
    const uid = params.clientId.trim();
    const vc = params.vendorCode.trim();
    const apiSecret = params.baseKey.trim();
    const imei = (params.imei || 'abc1234').trim() || 'abc1234';

    return {
      apkversion: '1.0.0',
      uid,
      pwd: sha256Hex(params.password),
      factor2: resolveTotp(params.totpOrSecret),
      vc,
      appkey: sha256Hex(`${uid}|${apiSecret}`),
      imei,
      source: 'API',
    };
  }

  /**
   * POST /QuickAuth with raw body: jData=<compact JSON>
   */
  async quickAuth(params: ZebuQuickAuthParams): Promise<ZebuQuickAuthResult> {
    const payload = this.buildQuickAuthPayload(params);
    const raw = await this.postNoren<Record<string, unknown>>('QuickAuth', payload, false);

    const stat = String(raw.stat ?? '');
    const susertoken = String(raw.susertoken ?? '').trim();
    if (stat !== 'Ok' || !susertoken) {
      throw new Error(String(raw.emsg ?? 'Zebu MYNT QuickAuth failed.'));
    }

    const uid = params.clientId.trim();
    const actid = String(raw.actid || uid).trim();
    const exarr = Array.isArray(raw.exarr) ? raw.exarr.map(String) : [];
    const prarr = Array.isArray(raw.prarr)
      ? raw.prarr
          .map((p: unknown) =>
            typeof p === 'object' && p !== null
              ? String((p as Record<string, unknown>).s_prdt_ali ?? (p as Record<string, unknown>).prd ?? '')
              : String(p)
          )
          .filter(Boolean)
      : [];

    return {
      uid,
      actid,
      susertoken,
      uname: raw.uname ? String(raw.uname) : undefined,
      exarr,
      prarr,
      raw,
    };
  }

  async logout(): Promise<void> {
    if (!this.session?.susertoken) return;
    try {
      await this.postNoren<Record<string, unknown>>('Logout', { uid: this.session.uid }, true);
    } catch {
      // Ignore broker logout error during local disconnect cleanup
    } finally {
      this.session = null;
    }
  }

  private async postNoren<T>(
    endpoint: string,
    payload: Record<string, unknown>,
    authenticated: boolean
  ): Promise<T> {
    if (authenticated && !this.session?.susertoken) {
      throw new Error('Zebu MYNT session is not connected.');
    }

    // Compact JSON (no spaces — equivalent to Python separators=(',', ':')), raw UTF-8 bytes
    const compactJson = JSON.stringify(payload);
    const rawBody = authenticated
      ? `jData=${compactJson}&jKey=${this.session!.susertoken}`
      : `jData=${compactJson}`;

    const fetchOptions: RequestInit & { dispatcher?: unknown } = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: Buffer.from(rawBody, 'utf8'),
    };

    // Optional static-IP HTTP/HTTPS proxy support
    if (env.ZEBU_PROXY_URL) {
      try {
        const undiciMod = (await import('node:module'))
          .createRequire(import.meta.url)('undici') as { ProxyAgent?: new (url: string) => unknown };
        if (undiciMod.ProxyAgent) {
          fetchOptions.dispatcher = new undiciMod.ProxyAgent(env.ZEBU_PROXY_URL);
        }
      } catch {
        // Proceed with direct connection if undici ProxyAgent is unavailable
      }
    }

    const res = await fetch(`${this.apiBaseUrl}/${endpoint}`, fetchOptions);
    const text = await res.text();

    // ALWAYS parse JSON before throwing on HTTP >= 400 so NorenOMS `emsg` is surfaced directly
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      if (!res.ok) {
        throw new Error(`Zebu MYNT ${endpoint} failed with HTTP ${res.status}`);
      }
      throw new Error(`Zebu MYNT ${endpoint} returned non-JSON response.`);
    }

    if (!res.ok) {
      const emsg =
        typeof parsed === 'object' && parsed !== null && 'emsg' in parsed
          ? String((parsed as Record<string, unknown>).emsg)
          : `HTTP ${res.status}`;
      throw new Error(emsg);
    }

    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).stat === 'Not_Ok'
    ) {
      const emsg = String((parsed as Record<string, unknown>).emsg ?? `${endpoint} returned Not_Ok`);
      // For order mutations, let caller inspect stat='Not_Ok' & emsg cleanly
      if (endpoint !== 'PlaceOrder' && endpoint !== 'ModifyOrder' && endpoint !== 'CancelOrder') {
        throw new Error(emsg);
      }
    }

    return parsed as T;
  }

  /**
   * Computes Live Available Margin strictly via Decimal:
   * availableMargin = cash + payin + brkcollamt - marginused
   */
  async getLimits(): Promise<ZebuLimitsSnapshot> {
    if (!this.session) throw new Error('Zebu MYNT session is not connected.');
    const raw = await this.postNoren<Record<string, unknown>>(
      'Limits',
      {
        uid: this.session.uid,
        actid: this.session.actid,
      },
      true
    );

    const cash = d(raw.cash as string | number | undefined, 0);
    const payin = d(raw.payin as string | number | undefined, 0);
    const brkcollamt = d(raw.brkcollamt as string | number | undefined, 0);
    const marginused = d(raw.marginused as string | number | undefined, 0);
    const availableMargin = cash.plus(payin).plus(brkcollamt).minus(marginused);

    return {
      cash,
      payin,
      brkcollamt,
      marginused,
      availableMargin: availableMargin.lt(0) ? d(0) : availableMargin,
      raw,
    };
  }

  async searchScrip(
    exchange: string,
    searchText: string
  ): Promise<
    Array<{
      exchange: string;
      token: string;
      tradingSymbol: string;
      symbolName?: string;
      displayName?: string;
      lotSize: number;
      tickSize: ReturnType<typeof d>;
      optionType?: 'CE' | 'PE';
      strikePrice?: ReturnType<typeof d>;
      expiryDate?: string;
    }>
  > {
    if (!this.session) throw new Error('Zebu MYNT session is not connected.');
    const raw = await this.postNoren<Record<string, unknown>>(
      'SearchScrip',
      {
        uid: this.session.uid,
        exch: exchange,
        stext: searchText,
      },
      true
    );

    const values = Array.isArray(raw.values) ? (raw.values as Array<Record<string, unknown>>) : [];
    return values.map((v) => {
      const tsym = String(v.tsym ?? '');
      const dname = v.dname ? String(v.dname) : undefined;
      const optt: 'CE' | 'PE' | undefined = v.optt === 'CE' || v.optt === 'PE' ? v.optt : undefined;

      // Noren SearchScrip often omits `strprc` on BFO — parse from `dname` ("SENSEX 17 DEC 84500 CE") as fallback
      let strikePrice: ReturnType<typeof d> | undefined = v.strprc ? d(v.strprc as string) : undefined;
      if (!strikePrice && dname) {
        const m = /\b(\d+(?:\.\d+)?)\s+(CE|PE)\s*$/i.exec(dname.trim());
        if (m) strikePrice = d(m[1]);
      }

      return {
        exchange: String(v.exch ?? exchange),
        token: String(v.token ?? ''),
        tradingSymbol: tsym,
        symbolName: v.symname ? String(v.symname).toUpperCase() : undefined,
        displayName: dname,
        lotSize: Math.max(1, Number(v.ls ?? 1)),
        tickSize: d(v.ti as string | undefined, '0.05'),
        optionType: optt,
        strikePrice,
        expiryDate: v.exd ? String(v.exd) : undefined,
      };
    });
  }

  async getSecurityInfo(exchange: string, token: string): Promise<ZebuSecurityInfo> {
    if (!this.session) throw new Error('Zebu MYNT session is not connected.');
    const raw = await this.postNoren<Record<string, unknown>>(
      'GetSecurityInfo',
      {
        uid: this.session.uid,
        exch: exchange,
        token,
      },
      true
    );

    const parsedFreeze = Number(raw.frzqty ?? 0);
    const exchangeCap = DEFAULT_FREEZE_QTY[exchange] ?? 1000;
    const freezeQty =
      Number.isFinite(parsedFreeze) && parsedFreeze > 0
        ? Math.min(Math.floor(parsedFreeze), exchangeCap)
        : exchangeCap;

    return {
      exchange: String(raw.exch ?? exchange),
      token: String(raw.token ?? token),
      tradingSymbol: String(raw.tsym ?? ''),
      lotSize: Math.max(1, Number(raw.ls ?? 1)),
      tickSize: d(raw.ti as string | undefined, '0.05'),
      freezeQty,
      expiryDate: raw.exd ? String(raw.exd) : undefined,
      strikePrice: raw.strprc ? d(raw.strprc as string) : undefined,
      optionType: raw.optt === 'CE' || raw.optt === 'PE' ? raw.optt : undefined,
    };
  }

  async getQuotes(exchange: string, token: string): Promise<ZebuQuote> {
    if (!this.session) throw new Error('Zebu MYNT session is not connected.');
    const raw = await this.postNoren<Record<string, unknown>>(
      'GetQuotes',
      {
        uid: this.session.uid,
        exch: exchange,
        token,
      },
      true
    );

    return {
      exchange: String(raw.exch ?? exchange),
      token: String(raw.token ?? token),
      tradingSymbol: raw.tsym ? String(raw.tsym) : undefined,
      ltp: d(raw.lp as string | undefined, 0),
      open: raw.o ? d(raw.o as string) : undefined,
      high: raw.h ? d(raw.h as string) : undefined,
      low: raw.l ? d(raw.l as string) : undefined,
      close: raw.c ? d(raw.c as string) : undefined,
      bid: raw.bp1 ? d(raw.bp1 as string) : undefined,
      ask: raw.sp1 ? d(raw.sp1 as string) : undefined,
      volume: raw.v ? Number(raw.v) : undefined,
    };
  }

  /**
   * Fetches completed 1-minute historical bars from Zebu MYNT TPSeries
   * for self-healing candle backfill on startup or after a brief WS reconnect.
   */
  async getTimePriceSeries(params: {
    exchange: string;
    token: string;
    startEpochSec: number;
    endEpochSec: number;
    intervalMinutes?: number;
  }): Promise<
    Array<{
      bucketTime: number;
      open: ReturnType<typeof d>;
      high: ReturnType<typeof d>;
      low: ReturnType<typeof d>;
      close: ReturnType<typeof d>;
      volume: number;
    }>
  > {
    if (!this.session) throw new Error('Zebu MYNT session is not connected.');
    const raw = await this.postNoren<unknown>(
      'TPSeries',
      {
        uid: this.session.uid,
        exch: params.exchange,
        token: params.token,
        st: String(params.startEpochSec),
        et: String(params.endEpochSec),
        intrv: String(params.intervalMinutes ?? 1),
      },
      true
    );

    if (!Array.isArray(raw)) return [];
    return raw
      .map((row: Record<string, unknown>) => ({
        bucketTime: Number(row.ssboe ?? 0),
        open: d(row.into as string | undefined, 0),
        high: d(row.inth as string | undefined, 0),
        low: d(row.intl as string | undefined, 0),
        close: d(row.intc as string | undefined, 0),
        volume: Number(row.intv ?? 0),
      }))
      .filter((c) => c.bucketTime > 0 && c.close.gt(0))
      .sort((a, b) => a.bucketTime - b.bucketTime);
  }

  async singleOrdHist(orderNumber: string): Promise<Array<Record<string, unknown>>> {
    if (!this.session) throw new Error('Zebu MYNT session is not connected.');
    const raw = await this.postNoren<unknown>(
      'SingleOrdHist',
      {
        uid: this.session.uid,
        norenordno: orderNumber,
      },
      true
    );
    return Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
  }

  /**
   * PlaceOrder — strictly gated through GlobalOrderRateLimiter (< 10 orders/sec).
   */
  placeOrder(req: ZebuPlaceOrderRequest): Promise<ZebuOrderResponse> {
    return this.rateLimiter.enqueue(`PlaceOrder:${req.tradingSymbol}`, async () => {
      if (!this.session) throw new Error('Zebu MYNT session is not connected.');
      const payload: Record<string, unknown> = {
        uid: this.session.uid,
        actid: this.session.actid,
        exch: req.exchange,
        tsym: req.tradingSymbol,
        qty: String(req.quantity),
        dscqty: '0',
        prc: req.price,
        prd: req.productType,
        trantype: req.side,
        prctyp: req.orderType,
        ret: req.retention ?? 'DAY',
        ordersource: 'API',
      };
      if (req.triggerPrice !== undefined) payload.trgprc = req.triggerPrice;
      if (req.remarks) payload.remarks = req.remarks;

      const raw = await this.postNoren<Record<string, unknown>>('PlaceOrder', payload, true);
      return {
        stat: raw.stat === 'Ok' ? 'Ok' : 'Not_Ok',
        norenordno: raw.norenordno ? String(raw.norenordno) : undefined,
        emsg: raw.emsg ? String(raw.emsg) : undefined,
        raw,
      };
    });
  }

  /**
   * ModifyOrder — strictly gated through GlobalOrderRateLimiter (< 10 orders/sec).
   */
  modifyOrder(req: ZebuModifyOrderRequest): Promise<ZebuOrderResponse> {
    return this.rateLimiter.enqueue(`ModifyOrder:${req.orderNumber}`, async () => {
      if (!this.session) throw new Error('Zebu MYNT session is not connected.');
      const payload: Record<string, unknown> = {
        uid: this.session.uid,
        norenordno: req.orderNumber,
        exch: req.exchange,
        tsym: req.tradingSymbol,
        qty: String(req.quantity),
        prctyp: req.orderType,
        prc: req.price,
        ret: 'DAY',
      };
      if (req.triggerPrice !== undefined) payload.trgprc = req.triggerPrice;

      const raw = await this.postNoren<Record<string, unknown>>('ModifyOrder', payload, true);
      return {
        stat: raw.stat === 'Ok' ? 'Ok' : 'Not_Ok',
        norenordno: raw.result ? String(raw.result) : req.orderNumber,
        emsg: raw.emsg ? String(raw.emsg) : undefined,
        raw,
      };
    });
  }

  /**
   * CancelOrder — strictly gated through GlobalOrderRateLimiter (< 10 orders/sec).
   */
  cancelOrder(orderNumber: string): Promise<ZebuOrderResponse> {
    return this.rateLimiter.enqueue(`CancelOrder:${orderNumber}`, async () => {
      if (!this.session) throw new Error('Zebu MYNT session is not connected.');
      const raw = await this.postNoren<Record<string, unknown>>(
        'CancelOrder',
        {
          uid: this.session.uid,
          norenordno: orderNumber,
        },
        true
      );
      return {
        stat: raw.stat === 'Ok' ? 'Ok' : 'Not_Ok',
        norenordno: orderNumber,
        emsg: raw.emsg ? String(raw.emsg) : undefined,
        raw,
      };
    });
  }

  async getOrderBook(): Promise<ZebuOrderBookEntry[]> {
    if (!this.session) throw new Error('Zebu MYNT session is not connected.');
    let raw: unknown;
    try {
      raw = await this.postNoren<unknown>('OrderBook', { uid: this.session.uid }, true);
    } catch (err) {
      if (err instanceof Error && /no data/i.test(err.message)) return [];
      throw err;
    }
    if (!Array.isArray(raw)) return [];
    return raw.map((row: Record<string, unknown>) => ({
      norenordno: String(row.norenordno ?? ''),
      exch: String(row.exch ?? ''),
      tsym: String(row.tsym ?? ''),
      token: row.token ? String(row.token) : undefined,
      trantype: row.trantype === 'S' ? 'S' : 'B',
      prctyp: String(row.prctyp ?? 'LMT'),
      prd: String(row.prd ?? 'M'),
      qty: Number(row.qty ?? 0),
      fillshares: Number(row.fillshares ?? 0),
      prc: d(row.prc as string | undefined, 0),
      trgprc: row.trgprc ? d(row.trgprc as string) : undefined,
      avgprc: d(row.avgprc as string | undefined, 0),
      status: String(row.status ?? '').toUpperCase(),
      rejreason: row.rejreason ? String(row.rejreason) : undefined,
      remarks: row.remarks ? String(row.remarks) : undefined,
      norentm: row.norentm ? String(row.norentm) : undefined,
    }));
  }

  async getTradeBook(): Promise<ZebuTradeBookEntry[]> {
    if (!this.session) throw new Error('Zebu MYNT session is not connected.');
    let raw: unknown;
    try {
      raw = await this.postNoren<unknown>(
        'TradeBook',
        { uid: this.session.uid, actid: this.session.actid },
        true
      );
    } catch (err) {
      if (err instanceof Error && /no data/i.test(err.message)) return [];
      throw err;
    }
    if (!Array.isArray(raw)) return [];
    return raw.map((row: Record<string, unknown>) => ({
      norenordno: String(row.norenordno ?? ''),
      flid: row.flid ? String(row.flid) : undefined,
      exch: String(row.exch ?? ''),
      tsym: String(row.tsym ?? ''),
      trantype: row.trantype === 'S' ? 'S' : 'B',
      fillshares: Number(row.fillshares ?? row.qty ?? 0),
      flprc: d(row.flprc as string | undefined, 0),
      fltm: row.fltm ? String(row.fltm) : undefined,
    }));
  }

  async getPositionBook(): Promise<ZebuPositionBookEntry[]> {
    if (!this.session) throw new Error('Zebu MYNT session is not connected.');
    let raw: unknown;
    try {
      raw = await this.postNoren<unknown>(
        'PositionBook',
        { uid: this.session.uid, actid: this.session.actid },
        true
      );
    } catch (err) {
      if (err instanceof Error && /no data/i.test(err.message)) return [];
      throw err;
    }
    if (!Array.isArray(raw)) return [];
    return raw.map((row: Record<string, unknown>) => ({
      exch: String(row.exch ?? ''),
      tsym: String(row.tsym ?? ''),
      token: String(row.token ?? ''),
      prd: String(row.prd ?? 'M'),
      netqty: Number(row.netqty ?? 0),
      daybuyqty: Number(row.daybuyqty ?? 0),
      daysellqty: Number(row.daysellqty ?? 0),
      daybuyavgprc: d(row.daybuyavgprc as string | undefined, 0),
      daysellavgprc: d(row.daysellavgprc as string | undefined, 0),
      lp: d(row.lp as string | undefined, 0),
      rpnl: d(row.rpnl as string | undefined, 0),
      urmtom: d(row.urmtom as string | undefined, 0),
      ls: row.ls ? Number(row.ls) : undefined,
    }));
  }
}

export const zebuClient = new ZebuMyntClient();
