import { BrokerAccount } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import {
  computeNextSixAmIstUtc,
  decryptSecret,
  encryptSecret,
  maskSecret,
} from '../../utils/crypto.js';
import { d } from '../../utils/decimal.js';
import { ZebuMyntClient } from './zebuClient.js';
import { GlobalOrderRateLimiter } from '../execution/rateLimiter.js';
import { ZebuSessionBundle } from './types.js';
import { executionLogger } from '../logging/executionLogger.js';
import { extractStrategyConfigs } from '../strategy/strategyConfigHelper.js';

export type DedicatedStrategyId = 'SENSEX_EXPIRY' | 'NIFTY_INTRADAY';

export const DEDICATED_BROKER_NAMES: Record<DedicatedStrategyId, string> = {
  SENSEX_EXPIRY: 'zebu_strategy_sensex_expiry',
  NIFTY_INTRADAY: 'zebu_strategy_nifty_intraday',
};

export interface DedicatedBrokerStatusDto {
  strategyId: DedicatedStrategyId;
  broker_name: string;
  broker_connected: boolean;
  broker_user_id_masked: string | null;
  available_margin: string;
  expires_at: string | null;
}

/**
 * Completely isolated Zebu MYNT QuickAuth session manager for a single strategy
 * (`SENSEX_EXPIRY` or `NIFTY_INTRADAY`).
 *
 * - Owns its own ZebuMyntClient instance and its own `broker_accounts` row keyed by unique `brokerName`.
 * - NEVER reads or falls back to the main website Zebu account (`brokerName = 'Zebu MYNT'`).
 * - Auto-expires at 06:00 AM IST (normalized to UTC).
 * - On disconnect, disables this strategy's automation WITHOUT closing any open positions on Zebu.
 */
export class StrategyBrokerAuthService {
  public readonly brokerName: string;
  private readonly client: ZebuMyntClient;

  constructor(public readonly strategyId: DedicatedStrategyId, client?: ZebuMyntClient) {
    this.brokerName = DEDICATED_BROKER_NAMES[strategyId];
    // Each dedicated Zebu account gets its OWN strict <10 orders/sec FIFO rate limiter
    // so orders on one account NEVER queue behind or delay another strategy's account.
    this.client = client ?? new ZebuMyntClient({ rateLimiter: new GlobalOrderRateLimiter() });
  }

  getClient(): ZebuMyntClient {
    return this.client;
  }

  async getLatestAccount(): Promise<BrokerAccount | null> {
    return prisma.brokerAccount.findFirst({
      where: { brokerName: this.brokerName },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    });
  }

  /**
   * Returns active decrypted session bundle for THIS strategy only if connected and `now < expiresAt`.
   * Automatically marks DB disconnected and clears in-memory session when `now >= expiresAt` (06:00 AM IST).
   */
  async getActiveSession(): Promise<{ account: BrokerAccount; bundle: ZebuSessionBundle } | null> {
    const account = await this.getLatestAccount();
    if (!account || !account.isConnected || !account.encryptedSessionBundle) {
      this.client.setSession(null);
      return null;
    }

    const nowUtc = new Date();
    if (!account.expiresAt || nowUtc >= account.expiresAt) {
      await prisma.brokerAccount.update({
        where: { id: account.id },
        data: {
          isConnected: false,
          status: 'DISCONNECTED',
          encryptedSessionBundle: null,
        },
      });
      this.client.setSession(null);
      return null;
    }

    try {
      const decryptedJson = decryptSecret(account.encryptedSessionBundle);
      const bundle = JSON.parse(decryptedJson) as ZebuSessionBundle;
      if (!bundle.uid || !bundle.susertoken) {
        this.client.setSession(null);
        return null;
      }
      this.client.setSession(bundle);
      return { account, bundle };
    } catch {
      this.client.setSession(null);
      return null;
    }
  }

  async getStatus(): Promise<DedicatedBrokerStatusDto> {
    const active = await this.getActiveSession();
    const account = active?.account ?? (await this.getLatestAccount());
    const connected = Boolean(active && account?.isConnected);

    return {
      strategyId: this.strategyId,
      broker_name: this.brokerName,
      broker_connected: connected,
      broker_user_id_masked: connected && account ? maskSecret(account.clientId) : null,
      available_margin:
        connected && account ? d(account.availableMargin).toFixed(2) : '0.00',
      expires_at: connected && account?.expiresAt ? account.expiresAt.toISOString() : null,
    };
  }

  /**
   * Authenticates THIS strategy's dedicated Zebu MYNT account via QuickAuth,
   * encrypts session bundle with Fernet AES, and persists until next 06:00 AM IST.
   */
  async connect(params: {
    user_id: string;
    password: string;
    factor2?: string;
    totp_secret?: string;
    vendor_code: string;
    api_secret: string;
    imei?: string;
  }): Promise<DedicatedBrokerStatusDto> {
    const clientId = params.user_id.trim();
    const password = params.password;
    const vendorCode = params.vendor_code.trim();
    const apiSecret = params.api_secret.trim();
    const totpOrSecret = (params.factor2?.trim() || params.totp_secret?.trim() || '').trim();
    const imei = (params.imei || 'abc1234').trim() || 'abc1234';

    if (!clientId || !password || !totpOrSecret || !vendorCode || !apiSecret) {
      throw new Error(
        'User ID, Password, 2FA / TOTP (or TOTP Secret), Vendor Code, and API Secret are required.'
      );
    }

    const authRes = await this.client.quickAuth({
      clientId,
      password,
      totpOrSecret,
      vendorCode,
      baseKey: apiSecret,
      imei,
    });

    const bundle: ZebuSessionBundle = {
      uid: authRes.uid,
      actid: authRes.actid,
      susertoken: authRes.susertoken,
    };
    this.client.setSession(bundle);

    const limits = await this.client.getLimits().catch(() => null);
    const nowUtc = new Date();
    const expiresAt = computeNextSixAmIstUtc(nowUtc);

    const encryptedTotpSecret =
      params.totp_secret && !/^\d{6}$/.test(params.totp_secret.trim().replace(/\s+/g, ''))
        ? encryptSecret(params.totp_secret.trim().replace(/\s+/g, '').toUpperCase())
        : null;

    // Disconnect any older rows under this strategy's brokerName if user switched clientId
    await prisma.brokerAccount.updateMany({
      where: { brokerName: this.brokerName, clientId: { not: clientId } },
      data: { isConnected: false, status: 'DISCONNECTED', encryptedSessionBundle: null, expiresAt: null },
    });

    await prisma.brokerAccount.upsert({
      where: { brokerName_clientId: { brokerName: this.brokerName, clientId } },
      update: {
        accountId: authRes.actid,
        clientName: authRes.uname ?? undefined,
        vendorCode,
        imei,
        maskedBaseKey: maskSecret(apiSecret),
        encryptedPassword: encryptSecret(password),
        encryptedApiSecret: encryptSecret(apiSecret),
        encryptedTotpSecret: encryptedTotpSecret ?? undefined,
        encryptedSessionBundle: encryptSecret(JSON.stringify(bundle)),
        exchanges: authRes.exarr,
        productTypes: authRes.prarr,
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
      create: {
        brokerName: this.brokerName,
        clientId,
        accountId: authRes.actid,
        clientName: authRes.uname ?? undefined,
        vendorCode,
        imei,
        maskedBaseKey: maskSecret(apiSecret),
        encryptedPassword: encryptSecret(password),
        encryptedApiSecret: encryptSecret(apiSecret),
        encryptedTotpSecret,
        encryptedSessionBundle: encryptSecret(JSON.stringify(bundle)),
        exchanges: authRes.exarr,
        productTypes: authRes.prarr,
        isConnected: true,
        status: 'CONNECTED',
        lastLoginAt: nowUtc,
        expiresAt,
        cash: limits ? limits.cash.toFixed(4) : '0.0000',
        payin: limits ? limits.payin.toFixed(4) : '0.0000',
        brkcollamt: limits ? limits.brkcollamt.toFixed(4) : '0.0000',
        marginused: limits ? limits.marginused.toFixed(4) : '0.0000',
        availableMargin: limits ? limits.availableMargin.toFixed(4) : '0.0000',
        lastMarginSyncAt: limits ? nowUtc : null,
      },
    });

    await executionLogger.info(
      'STRATEGY_ZEBU_AUTH',
      `[${this.strategyId}] Dedicated Zebu MYNT QuickAuth connected (${maskSecret(clientId)}). Valid until ${expiresAt.toISOString()}.`
    );

    return this.getStatus();
  }

  /**
   * Automatically logs in THIS strategy's dedicated Zebu MYNT account using
   * Fernet-encrypted credentials (including Base32 TOTP secret) already stored in PostgreSQL.
   * Strictly isolated to `this.brokerName` — never touches any other account.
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

    const password = decryptSecret(account.encryptedPassword);
    const apiSecret = decryptSecret(account.encryptedApiSecret);
    const totpSecret = decryptSecret(account.encryptedTotpSecret);

    await this.connect({
      user_id: account.clientId,
      password,
      totp_secret: totpSecret,
      vendor_code: account.vendorCode,
      api_secret: apiSecret,
      imei: account.imei || 'abc1234',
    });

    await executionLogger.info(
      'AUTO_LOGIN',
      `[${this.strategyId}] Dedicated Zebu MYNT account (${maskSecret(account.clientId)}) auto-logged in (${triggerLabel}).`
    );
    return true;
  }

  /**
   * Refreshes live available margin from THIS strategy's dedicated Zebu account via /Limits.
   */
  async testAndRefreshMargin(): Promise<DedicatedBrokerStatusDto> {
    const active = await this.getActiveSession();
    if (!active) {
      throw new Error(`Dedicated Zebu account for ${this.strategyId} is disconnected or expired.`);
    }
    const limits = await this.client.getLimits();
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
    return this.getStatus();
  }

  /**
   * Disconnects THIS strategy's dedicated Zebu account:
   * - Stops THIS strategy's automation (`enabled = false`) WITHOUT exiting any open positions on Zebu.
   * - Clears encrypted token & expiry in DB and logs out of Zebu.
   */
  async disconnect(): Promise<DedicatedBrokerStatusDto> {
    const account = await this.getLatestAccount();
    try {
      if (this.client.isAuthenticated()) {
        await this.client.logout();
      }
    } finally {
      this.client.setSession(null);
    }

    if (account) {
      await prisma.brokerAccount.update({
        where: { id: account.id },
        data: {
          isConnected: false,
          status: 'DISCONNECTED',
          encryptedSessionBundle: null,
          expiresAt: null,
        },
      });
    }

    // Automatically stop this strategy's LIVE automation without closing any open positions on Zebu
    const cfg = await prisma.tradingConfig.findUnique({ where: { id: 1 } });
    if (cfg) {
      const all = extractStrategyConfigs(cfg);
      if (all[this.strategyId].enabled) {
        all[this.strategyId] = { ...all[this.strategyId], enabled: false };
        await prisma.tradingConfig.update({
          where: { id: 1 },
          data: { strategyConfigs: all as object },
        });
      }
    }

    await executionLogger.info(
      'STRATEGY_ZEBU_AUTH',
      `[${this.strategyId}] Dedicated Zebu MYNT account disconnected and strategy automation stopped (open broker positions untouched).`
    );

    return this.getStatus();
  }
}
