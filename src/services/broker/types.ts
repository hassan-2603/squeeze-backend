import { Decimal } from 'decimal.js';

export interface ZebuSessionBundle {
  uid: string;
  actid: string;
  susertoken: string;
}

export interface ZebuQuickAuthParams {
  clientId: string;
  password: string;
  totpOrSecret: string;
  vendorCode: string;
  baseKey: string;
  imei?: string;
}

export interface ZebuQuickAuthResult {
  uid: string;
  actid: string;
  susertoken: string;
  uname?: string;
  exarr: string[];
  prarr: string[];
  raw: Record<string, unknown>;
}

export interface ZebuLimitsSnapshot {
  cash: Decimal;
  payin: Decimal;
  brkcollamt: Decimal;
  marginused: Decimal;
  availableMargin: Decimal;
  raw: Record<string, unknown>;
}

export interface ZebuSecurityInfo {
  exchange: string;
  token: string;
  tradingSymbol: string;
  lotSize: number;
  tickSize: Decimal;
  freezeQty: number;
  expiryDate?: string;
  strikePrice?: Decimal;
  optionType?: 'CE' | 'PE';
}

export interface ZebuQuote {
  exchange: string;
  token: string;
  tradingSymbol?: string;
  ltp: Decimal;
  open?: Decimal;
  high?: Decimal;
  low?: Decimal;
  close?: Decimal;
  bid?: Decimal;
  ask?: Decimal;
  volume?: number;
}

export interface ZebuPlaceOrderRequest {
  exchange: string;
  tradingSymbol: string;
  quantity: number;
  price: string; // "0" for MKT
  triggerPrice?: string;
  productType: string; // "M" | "I"
  side: 'B' | 'S';
  orderType: 'LMT' | 'SL-LMT' | 'MKT';
  retention?: 'DAY' | 'IOC';
  remarks?: string;
}

export interface ZebuModifyOrderRequest {
  orderNumber: string;
  exchange: string;
  tradingSymbol: string;
  quantity: number;
  orderType: 'LMT' | 'SL-LMT' | 'MKT';
  price: string;
  triggerPrice?: string;
}

export interface ZebuOrderResponse {
  stat: 'Ok' | 'Not_Ok';
  norenordno?: string;
  emsg?: string;
  raw: Record<string, unknown>;
}

export interface ZebuOrderBookEntry {
  norenordno: string;
  exch: string;
  tsym: string;
  token?: string;
  trantype: 'B' | 'S';
  prctyp: string;
  prd: string;
  qty: number;
  fillshares: number;
  prc: Decimal;
  trgprc?: Decimal;
  avgprc: Decimal;
  status: string;
  rejreason?: string;
  remarks?: string;
  norentm?: string;
}

export interface ZebuTradeBookEntry {
  norenordno: string;
  flid?: string;
  exch: string;
  tsym: string;
  trantype: 'B' | 'S';
  fillshares: number;
  flprc: Decimal;
  fltm?: string;
}

export interface ZebuPositionBookEntry {
  exch: string;
  tsym: string;
  token: string;
  prd: string;
  netqty: number;
  daybuyqty: number;
  daysellqty: number;
  daybuyavgprc: Decimal;
  daysellavgprc: Decimal;
  lp: Decimal;
  rpnl: Decimal;
  urmtom: Decimal;
  ls?: number;
}

export interface MarketTick {
  exchange: string;
  token: string;
  ltp: Decimal;
  volume?: number;
  timestampMs: number;
}

export interface CandleBar {
  exchange: string;
  token: string;
  symbol: string;
  tradingDate: string;
  bucketTime: number; // Unix seconds
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  volume: number;
}

export interface IBrokerClient {
  isAuthenticated?(): boolean;
  getSession?(): ZebuSessionBundle | null;
  getTimePriceSeries?(params: {
    exchange: string;
    token: string;
    startEpochSec: number;
    endEpochSec: number;
    intervalMinutes?: number;
  }): Promise<
    Array<{
      bucketTime: number;
      open: Decimal;
      high: Decimal;
      low: Decimal;
      close: Decimal;
      volume: number;
    }>
  >;
  getLimits(): Promise<ZebuLimitsSnapshot>;
  getSecurityInfo(exchange: string, token: string): Promise<ZebuSecurityInfo>;
  getQuotes(exchange: string, token: string): Promise<ZebuQuote>;
  searchScrip(exchange: string, searchText: string): Promise<Array<{ exchange: string; token: string; tradingSymbol: string; symbolName?: string; displayName?: string; lotSize: number; tickSize: Decimal; optionType?: 'CE' | 'PE'; strikePrice?: Decimal; expiryDate?: string }>>;
  placeOrder(req: ZebuPlaceOrderRequest): Promise<ZebuOrderResponse>;
  modifyOrder(req: ZebuModifyOrderRequest): Promise<ZebuOrderResponse>;
  cancelOrder(orderNumber: string): Promise<ZebuOrderResponse>;
  getOrderBook(): Promise<ZebuOrderBookEntry[]>;
  getTradeBook(): Promise<ZebuTradeBookEntry[]>;
  getPositionBook(): Promise<ZebuPositionBookEntry[]>;
}
