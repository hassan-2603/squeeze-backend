import { afterEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db/prisma.js';
import { encryptSecret } from '../src/utils/crypto.js';
import { d } from '../src/utils/decimal.js';
import {
  DEDICATED_BROKER_NAMES,
  StrategyBrokerAuthService,
} from '../src/services/broker/strategyBrokerAuthService.js';
import { ZebuMyntClient } from '../src/services/broker/zebuClient.js';

describe('Dedicated Strategy Zebu MYNT QuickAuth Isolation (SENSEX_EXPIRY & NIFTY_INTRADAY)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses completely unique broker_name keys separate from main website Zebu MYNT row', () => {
    expect(DEDICATED_BROKER_NAMES.SENSEX_EXPIRY).toBe('zebu_strategy_sensex_expiry');
    expect(DEDICATED_BROKER_NAMES.NIFTY_INTRADAY).toBe('zebu_strategy_nifty_intraday');
    expect(DEDICATED_BROKER_NAMES.SENSEX_EXPIRY).not.toBe('Zebu MYNT');
    expect(DEDICATED_BROKER_NAMES.NIFTY_INTRADAY).not.toBe('Zebu MYNT');
  });

  it('connects via dedicated QuickAuth, encrypts session under unique brokerName, and never exposes secrets', async () => {
    const fakeClient = new ZebuMyntClient();
    const quickAuthSpy = vi.spyOn(fakeClient, 'quickAuth').mockResolvedValue({
      uid: '47000S99',
      actid: '47000S99',
      susertoken: 'SUPER_SECRET_TOKEN_XYZ',
      uname: 'Test User',
      exarr: ['BFO', 'NFO'],
      prarr: ['M', 'I'],
      raw: { stat: 'Ok' },
    });
    vi.spyOn(fakeClient, 'getLimits').mockResolvedValue({
      cash: d('5000000'),
      payin: d('0'),
      brkcollamt: d('0'),
      marginused: d('0'),
      availableMargin: d('5000000'),
      raw: {},
    });

    vi.spyOn(prisma.brokerAccount, 'updateMany').mockResolvedValue({ count: 0 } as never);
    const upsertSpy = vi.spyOn(prisma.brokerAccount, 'upsert').mockResolvedValue({} as never);
    vi.spyOn(prisma.executionLog, 'create').mockResolvedValue({
      id: 'log-1',
      level: 'INFO',
      category: 'STRATEGY_ZEBU_AUTH',
      message: '',
      metadata: null,
      createdAt: new Date(),
    } as never);

    const futureExpiry = new Date(Date.now() + 6 * 3600 * 1000);
    vi.spyOn(prisma.brokerAccount, 'findFirst').mockResolvedValue({
      id: 'acct-exp-1',
      brokerName: 'zebu_strategy_sensex_expiry',
      clientId: '47000S99',
      accountId: '47000S99',
      isConnected: true,
      encryptedSessionBundle: encryptSecret(
        JSON.stringify({ uid: '47000S99', actid: '47000S99', susertoken: 'SUPER_SECRET_TOKEN_XYZ' })
      ),
      availableMargin: '5000000.0000',
      expiresAt: futureExpiry,
    } as never);

    const auth = new StrategyBrokerAuthService('SENSEX_EXPIRY', fakeClient);
    const status = await auth.connect({
      user_id: '47000S99',
      password: 'MySecretPassword',
      factor2: '123456',
      vendor_code: '47000S99_U',
      api_secret: 'MyApiSecretKey',
    });

    expect(quickAuthSpy).toHaveBeenCalledTimes(1);
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          brokerName_clientId: {
            brokerName: 'zebu_strategy_sensex_expiry',
            clientId: '47000S99',
          },
        },
      })
    );
    expect(status.broker_connected).toBe(true);
    expect(status.broker_user_id_masked).toBe('47****99');
    expect(status.available_margin).toBe('5000000.00');
    // Must NEVER leak raw token/secret in status DTO
    expect(JSON.stringify(status)).not.toContain('SUPER_SECRET_TOKEN_XYZ');
    expect(JSON.stringify(status)).not.toContain('MySecretPassword');
    expect(JSON.stringify(status)).not.toContain('MyApiSecretKey');
  });

  it('auto-expires session when now >= expiresAt (06:00 AM IST) and returns null', async () => {
    const fakeClient = new ZebuMyntClient();
    const pastExpiry = new Date(Date.now() - 60_000);
    vi.spyOn(prisma.brokerAccount, 'findFirst').mockResolvedValue({
      id: 'acct-nif-1',
      brokerName: 'zebu_strategy_nifty_intraday',
      clientId: '47000S88',
      isConnected: true,
      encryptedSessionBundle: encryptSecret(
        JSON.stringify({ uid: '47000S88', actid: '47000S88', susertoken: 'EXPIRED_TOK' })
      ),
      expiresAt: pastExpiry,
    } as never);
    const updateSpy = vi.spyOn(prisma.brokerAccount, 'update').mockResolvedValue({} as never);

    const auth = new StrategyBrokerAuthService('NIFTY_INTRADAY', fakeClient);
    const active = await auth.getActiveSession();

    expect(active).toBeNull();
    expect(fakeClient.isAuthenticated()).toBe(false);
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'acct-nif-1' },
        data: expect.objectContaining({
          isConnected: false,
          status: 'DISCONNECTED',
          encryptedSessionBundle: null,
        }),
      })
    );
  });

  it('disconnect clears token/expiry and stops ONLY that strategy automation without closing positions', async () => {
    const fakeClient = new ZebuMyntClient();
    const logoutSpy = vi.spyOn(fakeClient, 'logout').mockResolvedValue();
    fakeClient.setSession({ uid: '47000S88', actid: '47000S88', susertoken: 'ACTIVE_TOK' });

    vi.spyOn(prisma.brokerAccount, 'findFirst')
      .mockResolvedValueOnce({
        id: 'acct-nif-1',
        brokerName: 'zebu_strategy_nifty_intraday',
        clientId: '47000S88',
        isConnected: true,
      } as never)
      .mockResolvedValue({
        id: 'acct-nif-1',
        brokerName: 'zebu_strategy_nifty_intraday',
        clientId: '47000S88',
        isConnected: false,
        encryptedSessionBundle: null,
        expiresAt: null,
      } as never);

    const acctUpdate = vi.spyOn(prisma.brokerAccount, 'update').mockResolvedValue({} as never);
    vi.spyOn(prisma.tradingConfig, 'findUnique').mockResolvedValue({
      id: 1,
      allocationMode: 'FIXED_PREMIUM',
      fixedLots: 1,
      capitalPercent: '10',
      multiStrikeEnabled: false,
      strikeCount: 1,
      strategyConfigs: {
        SENSEX_SQUEEZE: { enabled: true, allocationMode: 'FIXED_PREMIUM', fixedLots: 1, capitalPercent: 10, strikeCount: 1 },
        SENSEX_EXPIRY: { enabled: true, allocationMode: 'FIXED_PREMIUM', fixedLots: 1, capitalPercent: 10, strikeCount: 1 },
        NIFTY_INTRADAY: { enabled: true, allocationMode: 'FIXED_PREMIUM', fixedLots: 1, capitalPercent: 10, strikeCount: 1 },
      },
    } as never);
    const cfgUpdate = vi.spyOn(prisma.tradingConfig, 'update').mockResolvedValue({} as never);
    vi.spyOn(prisma.executionLog, 'create').mockResolvedValue({
      id: 'log-2',
      level: 'INFO',
      category: 'STRATEGY_ZEBU_AUTH',
      message: '',
      metadata: null,
      createdAt: new Date(),
    } as never);

    const auth = new StrategyBrokerAuthService('NIFTY_INTRADAY', fakeClient);
    const res = await auth.disconnect();

    expect(logoutSpy).toHaveBeenCalledTimes(1);
    expect(acctUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isConnected: false,
          encryptedSessionBundle: null,
          expiresAt: null,
        }),
      })
    );
    // Disables NIFTY_INTRADAY only, leaving SENSEX_SQUEEZE and SENSEX_EXPIRY untouched!
    expect(cfgUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          strategyConfigs: expect.objectContaining({
            SENSEX_SQUEEZE: expect.objectContaining({ enabled: true }),
            SENSEX_EXPIRY: expect.objectContaining({ enabled: true }),
            NIFTY_INTRADAY: expect.objectContaining({ enabled: false }),
          }),
        }),
      })
    );
    expect(res.broker_connected).toBe(false);
    expect(res.broker_user_id_masked).toBeNull();
  });
});
