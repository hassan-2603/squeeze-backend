import { BrokerAccount } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import {
  computeNextSixAmIstUtc,
  decryptSecret,
  encryptSecret,
  maskSecret,
} from '../../utils/crypto.js';
import { ZebuMyntClient } from './zebuClient.js';
import { ZebuMarketWsClient } from './zebuWsClient.js';
import { ZebuSessionBundle } from './types.js';
import { executionLogger } from '../logging/executionLogger.js';

export interface BrokerStatusDto {
  broker_name: string;
  client_id: string | null;
  user_id_masked: string | null;
  vendor_code: string | null;
  masked_base_key: string | null;
  is_connected: boolean;
  ws_connected: boolean;
  last_login_at: string | null;
  expires_at: string | null;
}

export class BrokerSessionService {
  constructor(
    private readonly zebuClient: ZebuMyntClient,
    private readonly wsClient: ZebuMarketWsClient
  ) {}

  /**
   * Always selects the most recently updated main website broker_accounts row
   * (strictly brokerName = 'Zebu MYNT', never touching dedicated strategy accounts).
   */
  async getLatestAccount(): Promise<BrokerAccount | null> {
    return prisma.brokerAccount.findFirst({
      where: { brokerName: 'Zebu MYNT' },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    });
  }

  /**
   * Returns active decrypted session bundle if connected and `now_utc < expires_at`.
   * Automatically marks the DB row disconnected when `now_utc >= expires_at`.
   */
  async getActiveSession(): Promise<{ account: BrokerAccount; bundle: ZebuSessionBundle } | null> {
    const account = await this.getLatestAccount();
    if (!account || !account.isConnected || !account.encryptedSessionBundle) {
      return null;
    }

    const nowUtc = new Date();
    if (!account.expiresAt || nowUtc >= account.expiresAt) {
      await prisma.brokerAccount.update({
        where: { id: account.id },
        data: {
          isConnected: false,
          status: 'DISCONNECTED',
        },
      });
      this.zebuClient.setSession(null);
      this.wsClient.disconnect();
      return null;
    }

    const decryptedJson = decryptSecret(account.encryptedSessionBundle);
    const bundle = JSON.parse(decryptedJson) as ZebuSessionBundle;
    if (!bundle.uid || !bundle.susertoken) {
      return null;
    }

    return { account, bundle };
  }

  async getStatus(): Promise<BrokerStatusDto> {
    // Enforce expiry check automatically
    const active = await this.getActiveSession();
    const account = active?.account ?? (await this.getLatestAccount());

    if (!account) {
      return {
        broker_name: 'Zebu MYNT',
        client_id: null,
        user_id_masked: null,
        vendor_code: null,
        masked_base_key: null,
        is_connected: false,
        ws_connected: false,
        last_login_at: null,
        expires_at: null,
      };
    }

    const isConnected = Boolean(active && account.isConnected);

    return {
      broker_name: account.brokerName || 'Zebu MYNT',
      client_id: account.clientId,
      user_id_masked: maskSecret(account.clientId),
      vendor_code: account.vendorCode,
      masked_base_key: account.maskedBaseKey || null,
      is_connected: isConnected,
      ws_connected: isConnected && this.wsClient.isConnected(),
      last_login_at: account.lastLoginAt?.toISOString() ?? null,
      expires_at: account.expiresAt?.toISOString() ?? null,
    };
  }

  /**
   * Automatically logs in the main website Zebu MYNT account (`brokerName = 'Zebu MYNT'`)
   * using Fernet-encrypted credentials (including Base32 TOTP secret) already stored in PostgreSQL.
   * Never logs or hardcodes any secrets.
   */
  async autoLoginFromSavedCredentials(triggerLabel = 'SCHEDULED'): Promise<boolean> {
    const account = await this.getLatestAccount();
    if (
      !account ||
      !account.encryptedPassword ||
      !account.encryptedApiSecret ||
      !account.encryptedTotpSecret
    ) {
      return false;
    }

    await this.connect({ clientId: account.clientId });
    await executionLogger.info(
      'AUTO_LOGIN',
      `Main Zebu MYNT account (${maskSecret(account.clientId)}) auto-logged in (${triggerLabel}).`
    );
    return true;
  }

  /**
   * Saves/updates Fernet-encrypted credentials in broker_accounts without logging secrets.
   */
  async saveCredentials(params: {
    clientId: string;
    password?: string;
    totpSecret?: string;
    vendorCode: string;
    baseKey?: string;
    imei?: string;
  }): Promise<BrokerAccount> {
    const clientId = params.clientId.trim();
    const vendorCode = params.vendorCode.trim();
    const imei = (params.imei || 'abc1234').trim() || 'abc1234';

    const existing = await prisma.brokerAccount.findUnique({
      where: { brokerName_clientId: { brokerName: 'Zebu MYNT', clientId } },
    });

    const encryptedPassword = params.password
      ? encryptSecret(params.password)
      : existing?.encryptedPassword ?? null;
    const encryptedApiSecret = params.baseKey
      ? encryptSecret(params.baseKey.trim())
      : existing?.encryptedApiSecret ?? null;
    const encryptedTotpSecret =
      params.totpSecret && !/^\d{6}$/.test(params.totpSecret.trim().replace(/\s+/g, ''))
        ? encryptSecret(params.totpSecret.trim().replace(/\s+/g, '').toUpperCase())
        : existing?.encryptedTotpSecret ?? null;
    const maskedBaseKey = params.baseKey
      ? maskSecret(params.baseKey.trim())
      : existing?.maskedBaseKey ?? '';

    return prisma.brokerAccount.upsert({
      where: { brokerName_clientId: { brokerName: 'Zebu MYNT', clientId } },
      update: {
        vendorCode,
        imei,
        maskedBaseKey,
        encryptedPassword,
        encryptedApiSecret,
        encryptedTotpSecret,
      },
      create: {
        brokerName: 'Zebu MYNT',
        clientId,
        accountId: clientId,
        vendorCode,
        imei,
        maskedBaseKey,
        encryptedPassword,
        encryptedApiSecret,
        encryptedTotpSecret,
        isConnected: false,
        status: 'DISCONNECTED',
      },
    });
  }

  /**
   * Runs QuickAuth, persists Fernet-encrypted session bundle until next 06:00:00 AM IST,
   * refreshes live margin, connects NorenWSTP, and subscribes live feeds.
   */
  async connect(params: {
    clientId?: string;
    password?: string;
    totpOrSecret?: string;
    vendorCode?: string;
    baseKey?: string;
    imei?: string;
  }): Promise<BrokerStatusDto> {
    const latest = params.clientId
      ? await prisma.brokerAccount.findUnique({
          where: {
            brokerName_clientId: { brokerName: 'Zebu MYNT', clientId: params.clientId.trim() },
          },
        })
      : await this.getLatestAccount();

    const clientId = (params.clientId ?? latest?.clientId ?? '').trim();
    const vendorCode = (params.vendorCode ?? latest?.vendorCode ?? '').trim();
    const imei = (params.imei ?? latest?.imei ?? 'abc1234').trim() || 'abc1234';
    const password =
      params.password || (latest?.encryptedPassword ? decryptSecret(latest.encryptedPassword) : '');
    const baseKey =
      params.baseKey || (latest?.encryptedApiSecret ? decryptSecret(latest.encryptedApiSecret) : '');
    const totpOrSecret =
      params.totpOrSecret ||
      (latest?.encryptedTotpSecret ? decryptSecret(latest.encryptedTotpSecret) : '');

    if (!clientId || !password || !totpOrSecret || !vendorCode || !baseKey) {
      throw new Error(
        'User ID, Password, 2FA / TOTP, Vendor Code, and API Secret are required for QuickAuth.'
      );
    }

    // 1. Save encrypted credentials first
    await this.saveCredentials({
      clientId,
      password,
      totpSecret: totpOrSecret,
      vendorCode,
      baseKey,
      imei,
    });

    // 2. Execute Zebu MYNT QuickAuth
    const authRes = await this.zebuClient.quickAuth({
      clientId,
      password,
      totpOrSecret,
      vendorCode,
      baseKey,
      imei,
    });

    const bundle: ZebuSessionBundle = {
      uid: authRes.uid,
      actid: authRes.actid,
      susertoken: authRes.susertoken,
    };

    this.zebuClient.setSession(bundle);

    // 3. Fetch live limits right after QuickAuth
    const limits = await this.zebuClient.getLimits().catch(() => null);
    const nowUtc = new Date();
    const expiresAt = computeNextSixAmIstUtc(nowUtc);

    await prisma.brokerAccount.update({
      where: { brokerName_clientId: { brokerName: 'Zebu MYNT', clientId } },
      data: {
        accountId: authRes.actid,
        clientName: authRes.uname ?? undefined,
        exchanges: authRes.exarr,
        productTypes: authRes.prarr,
        encryptedSessionBundle: encryptSecret(JSON.stringify(bundle)),
        isConnected: true,
        status: 'CONNECTED',
        lastLoginAt: nowUtc,
        expiresAt,
        ...(limits
          ? {
              cash: limits.cash.toFixed(4),
              payin: limits.payin.toFixed(4),
              brkcollamt: limits.brkcollamt.toFixed(4),
              marginused: limits.marginused.toFixed(4),
              availableMargin: limits.availableMargin.toFixed(4),
              lastMarginSyncAt: nowUtc,
            }
          : {}),
      },
    });

    // 4. Start NorenWSTP WebSocket and subscribe open legs
    this.wsClient.connect(bundle);
    const openPositions = await prisma.position.findMany({ where: { status: 'OPEN' } });
    if (openPositions.length > 0) {
      this.wsClient.subscribe(openPositions.map((p) => ({ exchange: p.exchange, token: p.token })));
    }

    await executionLogger.info(
      'ZEBU_AUTH',
      `Zebu MYNT QuickAuth connected (${maskSecret(clientId)}). Session valid until ${expiresAt.toISOString()}.`
    );

    return this.getStatus();
  }

  async disconnect(): Promise<BrokerStatusDto> {
    this.wsClient.disconnect();
    await this.zebuClient.logout();

    const latest = await this.getLatestAccount();
    if (latest) {
      await prisma.brokerAccount.update({
        where: { id: latest.id },
        data: {
          isConnected: false,
          status: 'DISCONNECTED',
          encryptedSessionBundle: null,
        },
      });
    }

    await executionLogger.warn('ZEBU_AUTH', 'Zebu MYNT session disconnected and logged out.');
    return this.getStatus();
  }

  /**
   * Verifies active session via /Limits and syncs live available margin to PostgreSQL.
   */
  async testSession() {
    const active = await this.getActiveSession();
    if (!active) {
      throw new Error('No active Zebu MYNT session. Connect via QuickAuth first.');
    }
    this.zebuClient.setSession(active.bundle);
    const limits = await this.zebuClient.getLimits();

    await prisma.brokerAccount.update({
      where: { id: active.account.id },
      data: {
        cash: limits.cash.toFixed(4),
        payin: limits.payin.toFixed(4),
        brkcollamt: limits.brkcollamt.toFixed(4),
        marginused: limits.marginused.toFixed(4),
        availableMargin: limits.availableMargin.toFixed(4),
        lastMarginSyncAt: new Date(),
      },
    });

    return {
      ok: true,
      available_margin: limits.availableMargin.toFixed(2),
      cash: limits.cash.toFixed(2),
      payin: limits.payin.toFixed(2),
      brkcollamt: limits.brkcollamt.toFixed(2),
      marginused: limits.marginused.toFixed(2),
    };
  }

  async getLiveState() {
    const active = await this.getActiveSession();
    if (!active) {
      return { connected: false, orders: [], positions: [] };
    }
    this.zebuClient.setSession(active.bundle);
    const [orders, positions] = await Promise.all([
      this.zebuClient.getOrderBook(),
      this.zebuClient.getPositionBook(),
    ]);
    return {
      connected: true,
      orders: orders.map((o) => ({
        ...o,
        prc: o.prc.toFixed(2),
        trgprc: o.trgprc?.toFixed(2) ?? null,
        avgprc: o.avgprc.toFixed(2),
      })),
      positions: positions.map((p) => ({
        ...p,
        daybuyavgprc: p.daybuyavgprc.toFixed(2),
        daysellavgprc: p.daysellavgprc.toFixed(2),
        lp: p.lp.toFixed(2),
        rpnl: p.rpnl.toFixed(2),
        urmtom: p.urmtom.toFixed(2),
      })),
    };
  }
}
