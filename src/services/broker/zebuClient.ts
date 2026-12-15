import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { d } from '../../utils/decimal.js';
import { GlobalOrderRateLimiter, globalOrderRateLimiter } from '../execution/rateLimiter.js';
import {
  IBrokerClient,
  ZebuCredentials,
  ZebuLimitsSnapshot,
  ZebuModifyOrderRequest,
  ZebuOrderBookEntry,
  ZebuOrderResponse,
  ZebuPlaceOrderRequest,
  ZebuPositionBookEntry,
  ZebuQuote,
  ZebuSecurityInfo,
  ZebuTradeBookEntry,
  ZebuUserDetails,
} from './types.js';

export const DEFAULT_FREEZE_QTY: Record<string, number> = {
  BFO: 1000,
  NFO: 1800,
  MCX: 100,
};

export interface ZebuOAuthExchangeParams {
  code: string;
  appKey: string;
  secretKey: string;
  clientId?: string;
}

export interface ZebuOAuthTokenResult {
  accessToken: string;
  refreshToken?: string;
  clientId: string;
  accountId: string;
  clientName?: string;
}

export class ZebuMyntClient implements IBrokerClient {
  private credentials: ZebuCredentials | null = null;
  private readonly apiBaseUrl: string;
  private readonly oauthTokenUrl: string;
  private readonly rateLimiter: GlobalOrderRateLimiter;

  constructor(options?: {
    apiBaseUrl?: string;
    oauthTokenUrl?: string;
    rateLimiter?: GlobalOrderRateLimiter;
  }) {
    this.apiBaseUrl = (options?.apiBaseUrl ?? env.ZEBU_API_BASE_URL).replace(/\/$/, '');
    this.oauthTokenUrl = options?.oauthTokenUrl ?? env.ZEBU_OAUTH_TOKEN_URL;
    this.rateLimiter = options?.rateLimiter ?? globalOrderRateLimiter;
  }

  setCredentials(creds: ZebuCredentials | null): void {
    this.credentials = creds;
  }

  getCredentials(): ZebuCredentials | null {
    return this.credentials ? { ...this.credentials } : null;
  }

  isAuthenticated(): boolean {
    return Boolean(this.credentials?.accessToken && this.credentials?.clientId);
  }

  /**
   * Zebu MYNT OAuth 2.0 Token Exchange via GenAcsTok.
   * checksum = sha256(appKey + secretKey + code)
   */
  async exchangeOAuthCode(params: ZebuOAuthExchangeParams): Promise<ZebuOAuthTokenResult> {
    const checksum = crypto
      .createHash('sha256')
      .update(`${params.appKey}${params.secretKey}${params.code}`)
      .digest('hex');

    const jData = JSON.stringify({
      code: params.code,
      checksum,
      uid: params.clientId ?? '',
    });

    const response = await fetch(this.oauthTokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: `jData=${encodeURIComponent(jData)}`,
    });

    const data = (await response.json()) as Record<string, unknown>;
    if (!response.ok || data.stat === 'Not_Ok' || !data.access_token) {
      throw new Error(
        String(data.emsg ?? `Zebu MYNT GenAcsTok failed with HTTP ${response.status}`)
      );
    }

    const accessToken = String(data.access_token);
    const clientId = String(data.USERID ?? data.uid ?? params.clientId ?? '');
    const accountId = String(data.actid ?? clientId);

    return {
      accessToken,
      refreshToken: data.refresh_token ? String(data.refresh_token) : undefined,
      clientId,
      accountId,
      clientName: data.uname ? String(data.uname) : undefined,
    };
  }

  private async postNoren<T>(endpoint: string, payload: Record<string, unknown>): Promise<T> {
    if (!this.credentials?.accessToken) {
      throw new Error('Zebu MYNT session is not authenticated.');
    }

    const body = `jData=${encodeURIComponent(JSON.stringify(payload))}`;
    const res = await fetch(`${this.apiBaseUrl}/${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Bearer ${this.credentials.accessToken}`,
      },
      body,
    });

    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`Zebu MYNT ${endpoint} returned non-JSON response (HTTP ${res.status})`);
    }

    if (!res.ok) {
      const emsg =
        typeof parsed === 'object' && parsed !== null && 'emsg' in parsed
          ? String((parsed as Record<string, unknown>).emsg)
          : `HTTP ${res.status}`;
      throw new Error(`Zebu MYNT ${endpoint} failed: ${emsg}`);
    }

    return parsed as T;
  }

  async getUserDetails(): Promise<ZebuUserDetails> {
    if (!this.credentials) throw new Error('Zebu MYNT session is not authenticated.');
    const raw = await this.postNoren<Record<string, unknown>>('UserDetails', {
      uid: this.credentials.clientId,
    });

    if (raw.stat === 'Not_Ok') {
      throw new Error(String(raw.emsg ?? 'UserDetails failed'));
    }

    return {
      uid: String(raw.uid ?? this.credentials.clientId),
      actid: String(raw.actid ?? this.credentials.accountId),
      uname: raw.uname ? String(raw.uname) : undefined,
      exarr: Array.isArray(raw.exarr) ? raw.exarr.map(String) : [],
      prarr: Array.isArray(raw.prarr)
        ? (raw.prarr as Array<{ prd?: string; s_prdt_ali?: string }>)
        : [],
      stat: String(raw.stat ?? 'Ok'),
    };
  }

  /**
   * Computes Live Available Margin strictly via Decimal:
   * availableMargin = cash + payin + brkcollamt - marginused
   */
  async getLimits(): Promise<ZebuLimitsSnapshot> {
    if (!this.credentials) throw new Error('Zebu MYNT session is not authenticated.');
    const raw = await this.postNoren<Record<string, unknown>>('Limits', {
      uid: this.credentials.clientId,
      actid: this.credentials.accountId,
    });

    if (raw.stat === 'Not_Ok') {
      throw new Error(String(raw.emsg ?? 'Limits query failed'));
    }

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
      lotSize: number;
      tickSize: ReturnType<typeof d>;
      optionType?: 'CE' | 'PE';
      strikePrice?: ReturnType<typeof d>;
      expiryDate?: string;
    }>
  > {
    if (!this.credentials) throw new Error('Zebu MYNT session is not authenticated.');
    const raw = await this.postNoren<Record<string, unknown>>('SearchScrip', {
      uid: this.credentials.clientId,
      exch: exchange,
      stext: searchText,
    });

    const values = Array.isArray(raw.values) ? (raw.values as Array<Record<string, unknown>>) : [];
    return values.map((v) => ({
      exchange: String(v.exch ?? exchange),
      token: String(v.token ?? ''),
      tradingSymbol: String(v.tsym ?? ''),
      lotSize: Math.max(1, Number(v.ls ?? 1)),
      tickSize: d(v.ti as string | undefined, '0.05'),
      optionType: v.optt === 'CE' || v.optt === 'PE' ? v.optt : undefined,
      strikePrice: v.strprc ? d(v.strprc as string) : undefined,
      expiryDate: v.exd ? String(v.exd) : undefined,
    }));
  }

  async getSecurityInfo(exchange: string, token: string): Promise<ZebuSecurityInfo> {
    if (!this.credentials) throw new Error('Zebu MYNT session is not authenticated.');
    const raw = await this.postNoren<Record<string, unknown>>('GetSecurityInfo', {
      uid: this.credentials.clientId,
      exch: exchange,
      token,
    });

    if (raw.stat === 'Not_Ok') {
      throw new Error(String(raw.emsg ?? 'GetSecurityInfo failed'));
    }

    const parsedFreeze = Number(raw.frzqty ?? 0);
    const freezeQty =
      Number.isFinite(parsedFreeze) && parsedFreeze > 0
        ? Math.floor(parsedFreeze)
        : DEFAULT_FREEZE_QTY[exchange] ?? 1000;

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
    if (!this.credentials) throw new Error('Zebu MYNT session is not authenticated.');
    const raw = await this.postNoren<Record<string, unknown>>('GetQuotes', {
      uid: this.credentials.clientId,
      exch: exchange,
      token,
    });

    if (raw.stat === 'Not_Ok') {
      throw new Error(String(raw.emsg ?? 'GetQuotes failed'));
    }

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

  async getTimePriceSeries(params: {
    exchange: string;
    token: string;
    startEpochSec: number;
    endEpochSec: number;
    intervalMinutes?: number;
  }): Promise<Array<{ time: number; open: ReturnType<typeof d>; high: ReturnType<typeof d>; low: ReturnType<typeof d>; close: ReturnType<typeof d>; volume: number }>> {
    if (!this.credentials) throw new Error('Zebu MYNT session is not authenticated.');
    const raw = await this.postNoren<unknown>('TPSeries', {
      uid: this.credentials.clientId,
      exch: params.exchange,
      token: params.token,
      st: String(params.startEpochSec),
      et: String(params.endEpochSec),
      intrv: String(params.intervalMinutes ?? 1),
    });

    if (!Array.isArray(raw)) return [];
    return raw
      .map((item: Record<string, unknown>) => ({
        time: Number(item.ssboe ?? 0),
        open: d(item.into as string | undefined, 0),
        high: d(item.inth as string | undefined, 0),
        low: d(item.intl as string | undefined, 0),
        close: d(item.intc as string | undefined, 0),
        volume: Number(item.intv ?? 0),
      }))
      .filter((c) => c.time > 0)
      .sort((a, b) => a.time - b.time);
  }

  /**
   * PlaceOrder — strictly gated through GlobalOrderRateLimiter (< 10 orders/sec).
   */
  placeOrder(req: ZebuPlaceOrderRequest): Promise<ZebuOrderResponse> {
    return this.rateLimiter.enqueue(`PlaceOrder:${req.tradingSymbol}`, async () => {
      if (!this.credentials) throw new Error('Zebu MYNT session is not authenticated.');
      const payload: Record<string, unknown> = {
        uid: this.credentials.clientId,
        actid: this.credentials.accountId,
        exch: req.exchange,
        tsym: req.tradingSymbol,
        qty: String(req.quantity),
        prc: req.price,
        prd: req.productType,
        trantype: req.side,
        prctyp: req.orderType,
        ret: req.retention ?? 'DAY',
      };
      if (req.triggerPrice !== undefined) {
        payload.trgprc = req.triggerPrice;
      }
      if (req.remarks) {
        payload.remarks = req.remarks;
      }

      const raw = await this.postNoren<Record<string, unknown>>('PlaceOrder', payload);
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
      if (!this.credentials) throw new Error('Zebu MYNT session is not authenticated.');
      const payload: Record<string, unknown> = {
        uid: this.credentials.clientId,
        norenordno: req.orderNumber,
        exch: req.exchange,
        tsym: req.tradingSymbol,
        qty: String(req.quantity),
        prctyp: req.orderType,
        prc: req.price,
      };
      if (req.triggerPrice !== undefined) {
        payload.trgprc = req.triggerPrice;
      }

      const raw = await this.postNoren<Record<string, unknown>>('ModifyOrder', payload);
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
      if (!this.credentials) throw new Error('Zebu MYNT session is not authenticated.');
      const raw = await this.postNoren<Record<string, unknown>>('CancelOrder', {
        uid: this.credentials.clientId,
        norenordno: orderNumber,
      });
      return {
        stat: raw.stat === 'Ok' ? 'Ok' : 'Not_Ok',
        norenordno: orderNumber,
        emsg: raw.emsg ? String(raw.emsg) : undefined,
        raw,
      };
    });
  }

  async getOrderBook(): Promise<ZebuOrderBookEntry[]> {
    if (!this.credentials) throw new Error('Zebu MYNT session is not authenticated.');
    const raw = await this.postNoren<unknown>('OrderBook', {
      uid: this.credentials.clientId,
    });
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
    if (!this.credentials) throw new Error('Zebu MYNT session is not authenticated.');
    const raw = await this.postNoren<unknown>('TradeBook', {
      uid: this.credentials.clientId,
      actid: this.credentials.accountId,
    });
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
    if (!this.credentials) throw new Error('Zebu MYNT session is not authenticated.');
    const raw = await this.postNoren<unknown>('PositionBook', {
      uid: this.credentials.clientId,
      actid: this.credentials.accountId,
    });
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
