import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { ConnectionStatus, SalesChannel, SyncJobStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { ShopeeApiError } from './adapters/shopee-client';
import { ChannelSyncProcessor } from './channel-sync.processor';
import { ListingImportService } from './listing-import.service';
import { ChannelSyncService } from './channel-sync.service';
import { CryptoService } from './crypto.service';
import {
  SHOPEE_TOKEN_REFRESH_JOB,
  SHOPEE_TOKEN_REFRESH_SCHEDULER,
  ShopeeTokenRefreshService,
} from './shopee-token-refresh.service';

type Row = Record<string, any>;

const NOW = new Date('2027-01-01T00:00:00.000Z');
const MINUTE = 60_000;
const NEW_EXPIRY = new Date(NOW.getTime() + 4 * 60 * MINUTE);
const PARTNER_KEY = 'partner-key-secret';
const REFRESH_PATH = '/api/v2/auth/access_token/get';

const enc = (value: string) => `enc(${value})`;
const dec = (value: string) => value.slice(4, -1);

function connection(id: string, overrides: Row = {}): Row {
  return {
    id,
    organizationId: `org-${id}`,
    channel: SalesChannel.SHOPEE,
    shopId: `${id.replace(/\D/g, '') || '1'}00`,
    shopName: `Shop ${id}`,
    isSandbox: false,
    status: ConnectionStatus.CONNECTED,
    accessTokenEnc: enc(`access-${id}`),
    refreshTokenEnc: enc(`refresh-${id}`),
    tokenExpiresAt: new Date(NOW.getTime() + 30 * MINUTE),
    ...overrides,
  };
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'OR') return (condition as Row[]).some((branch) => matches(row, branch));
    const value = row[key];
    if (condition instanceof Date) return value instanceof Date && value.getTime() === condition.getTime();
    if (condition && typeof condition === 'object') {
      if ('not' in condition && condition.not === null) return value !== null && value !== undefined;
      if ('lte' in condition) return value instanceof Date && value.getTime() <= condition.lte.getTime();
      throw new Error(`Unsupported condition on ${key}`);
    }
    if (condition === null) return value === null || value === undefined;
    return value === condition;
  });
}

function pick(row: Row, select?: Row): Row {
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
}

function createPrisma(rows: Row[]) {
  const logs: Row[] = [];
  return {
    rows,
    logs,
    channelConnection: {
      findMany: jest.fn(async (args: Row) =>
        rows.filter((row) => matches(row, args.where ?? {})).map((row) => pick(row, args.select)),
      ),
      updateMany: jest.fn(async (args: Row) => {
        const hits = rows.filter((row) => matches(row, args.where));
        for (const row of hits) Object.assign(row, args.data);
        return { count: hits.length };
      }),
    },
    syncJobLog: {
      create: jest.fn(async (args: Row) => {
        const row = { id: `log-${logs.length + 1}`, ...args.data };
        logs.push(row);
        return row;
      }),
    },
  };
}

function createShopee(configured = true) {
  return {
    client: { isConfigured: configured },
    refreshAccessToken: jest.fn(async (refreshToken: string, shopId: string) => ({
      accessToken: `new-access-for-${refreshToken}`,
      refreshToken: `new-${refreshToken}`,
      expiresAt: NEW_EXPIRY,
      shopId,
      shopName: `Shopee shop ${shopId}`,
    })),
  };
}

function createQueue() {
  return { upsertJobScheduler: jest.fn(async () => ({})) };
}

function build(rows: Row[], options: { configured?: boolean } = {}) {
  const prisma = createPrisma(rows);
  const shopee = createShopee(options.configured ?? true);
  const queue = createQueue();
  const crypto = { encrypt: jest.fn(enc), decrypt: jest.fn(dec) };
  const service = new ShopeeTokenRefreshService(
    prisma as unknown as PrismaService,
    crypto as unknown as CryptoService,
    shopee as unknown as ShopeeAdapter,
    queue as unknown as Queue,
  );
  return { service, prisma, shopee, queue, crypto };
}

function refused(code = 'error_param', status = 200): ShopeeApiError {
  return new ShopeeApiError(REFRESH_PATH, code, 'refresh_token is invalid', 'req-1', status);
}

describe('ShopeeTokenRefreshService', () => {
  let logged: jest.SpyInstance[];

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    logged = [
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined),
    ];
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function loggerOutput(): string {
    return JSON.stringify(logged.flatMap((spy) => spy.mock.calls));
  }

  describe('which shops are refreshed', () => {
    it('refreshes live connected Shopee shops expiring within 90 minutes, already expired or without expiry', async () => {
      const rows = [
        connection('soon', { tokenExpiresAt: new Date(NOW.getTime() + 89 * MINUTE) }),
        connection('edge', { tokenExpiresAt: new Date(NOW.getTime() + 90 * MINUTE) }),
        connection('past', { tokenExpiresAt: new Date(NOW.getTime() - 10 * MINUTE) }),
        connection('none', { tokenExpiresAt: null }),
      ];
      const { service, shopee } = build(rows);

      await service.refreshDueTokens();

      expect(shopee.refreshAccessToken).toHaveBeenCalledTimes(4);
      expect(shopee.refreshAccessToken).toHaveBeenCalledWith('refresh-soon', rows[0].shopId);
      expect(shopee.refreshAccessToken).toHaveBeenCalledWith('refresh-past', rows[2].shopId);
      for (const row of rows) {
        const id = row.id as string;
        expect(row.accessTokenEnc).toBe(enc(`new-access-for-refresh-${id}`));
        expect(row.refreshTokenEnc).toBe(enc(`new-refresh-${id}`));
        expect(row.tokenExpiresAt).toEqual(NEW_EXPIRY);
        expect(row.status).toBe(ConnectionStatus.CONNECTED);
      }
    });

    it('skips later expiry, sandbox, expired, other channels and shops without a refresh token', async () => {
      const rows = [
        connection('later', { tokenExpiresAt: new Date(NOW.getTime() + 91 * MINUTE) }),
        connection('sandbox', { isSandbox: true }),
        connection('expired', { status: ConnectionStatus.EXPIRED }),
        connection('tiktok', { channel: SalesChannel.TIKTOK_SHOP }),
        connection('notoken', { refreshTokenEnc: null }),
      ];
      const before = rows.map((row) => ({ ...row }));
      const { service, shopee, prisma } = build(rows);

      await service.refreshDueTokens();

      expect(shopee.refreshAccessToken).not.toHaveBeenCalled();
      expect(prisma.channelConnection.updateMany).not.toHaveBeenCalled();
      expect(rows).toEqual(before);
    });

    it('makes no query and no Shopee request without Shopee credentials', async () => {
      const { service, shopee, prisma } = build([connection('soon')], { configured: false });

      await service.refreshDueTokens();

      expect(prisma.channelConnection.findMany).not.toHaveBeenCalled();
      expect(prisma.channelConnection.updateMany).not.toHaveBeenCalled();
      expect(shopee.refreshAccessToken).not.toHaveBeenCalled();
    });
  });

  describe('refused refresh', () => {
    it('marks the shop EXPIRED, writes one FAILED REFRESH_TOKEN row and still refreshes the others', async () => {
      const rows = [connection('bad1'), connection('good2')];
      const { service, shopee, prisma } = build(rows);
      shopee.refreshAccessToken.mockImplementationOnce(async () => {
        throw refused('error_param');
      });

      await service.refreshDueTokens();

      expect(rows[0].status).toBe(ConnectionStatus.EXPIRED);
      expect(rows[0].refreshTokenEnc).toBe(enc('refresh-bad1'));
      expect(rows[0].accessTokenEnc).toBe(enc('access-bad1'));
      expect(rows[1].status).toBe(ConnectionStatus.CONNECTED);
      expect(rows[1].refreshTokenEnc).toBe(enc('new-refresh-good2'));
      expect(prisma.logs).toHaveLength(1);
      expect(prisma.logs[0]).toMatchObject({
        organizationId: 'org-bad1',
        channelConnectionId: 'bad1',
        jobType: 'REFRESH_TOKEN',
        status: SyncJobStatus.FAILED,
        summary: 'Shopee token refresh refused',
      });
      expect(prisma.logs[0].errorMessage).toContain('error_param');
      expect(prisma.logs[0].startedAt).toBeInstanceOf(Date);
      expect(prisma.logs[0].finishedAt).toBeInstanceOf(Date);
    });

    it.each([
      ['a 4xx answer', 'http_403', 403],
      ['an invalid token answer', 'invalid_response', undefined],
    ])('treats %s as a refusal', async (_label, code, status) => {
      const rows = [connection('bad1')];
      const { service, shopee, prisma } = build(rows);
      shopee.refreshAccessToken.mockRejectedValueOnce(
        new ShopeeApiError(REFRESH_PATH, code, 'refused', undefined, status),
      );

      await service.refreshDueTokens();

      expect(rows[0].status).toBe(ConnectionStatus.EXPIRED);
      expect(prisma.logs).toHaveLength(1);
      expect(prisma.logs[0].errorMessage).toContain(code);
    });

    it('keeps tokens and the partner key out of the log row and the logger output', async () => {
      const rows = [connection('bad1'), connection('bad2')];
      const { service, shopee, prisma } = build(rows);
      shopee.refreshAccessToken.mockRejectedValueOnce(refused('error_auth', 403));
      shopee.refreshAccessToken.mockRejectedValueOnce(new ShopeeApiError(REFRESH_PATH, 'timeout', 'request did not complete'));

      await service.refreshDueTokens();

      const written = JSON.stringify(prisma.logs) + loggerOutput();
      for (const secret of ['refresh-bad1', 'access-bad1', 'refresh-bad2', 'access-bad2', PARTNER_KEY]) {
        expect(written).not.toContain(secret);
      }
    });
  });

  describe('temporary failure', () => {
    it.each([
      ['a timeout', new ShopeeApiError(REFRESH_PATH, 'timeout', 'request did not complete')],
      ['a network error', new ShopeeApiError(REFRESH_PATH, 'network_error', 'request did not complete')],
      ['a 429 answer', new ShopeeApiError(REFRESH_PATH, 'http_429', 'too many', undefined, 429)],
      ['a 5xx answer', new ShopeeApiError(REFRESH_PATH, 'http_503', 'busy', undefined, 503)],
    ])('keeps the shop CONNECTED with its old tokens after %s and retries on the next run', async (_label, error) => {
      const rows = [connection('flaky')];
      const before = { ...rows[0] };
      const { service, shopee, prisma } = build(rows);
      shopee.refreshAccessToken.mockRejectedValueOnce(error);

      await service.refreshDueTokens();

      expect(rows[0]).toEqual(before);
      expect(prisma.logs).toHaveLength(0);
      expect(loggerOutput()).toContain('flaky');

      await service.refreshDueTokens();

      expect(shopee.refreshAccessToken).toHaveBeenCalledTimes(2);
      expect(rows[0].refreshTokenEnc).toBe(enc('new-refresh-flaky'));
      expect(rows[0].status).toBe(ConnectionStatus.CONNECTED);
    });

    it('leaves the shop unchanged when the failure is not a Shopee error', async () => {
      const rows = [connection('broken'), connection('fine')];
      const before = { ...rows[0] };
      const { service, crypto, prisma } = build(rows);
      crypto.decrypt.mockImplementationOnce(() => {
        throw new Error('Unsupported state or unable to authenticate data');
      });

      await service.refreshDueTokens();

      expect(rows[0]).toEqual(before);
      expect(rows[1].refreshTokenEnc).toBe(enc('new-refresh-fine'));
      expect(prisma.logs).toHaveLength(0);
    });
  });

  describe('reconnect during a refresh', () => {
    function reconnectDuringCall(row: Row) {
      row.accessTokenEnc = enc('reconnected-access');
      row.refreshTokenEnc = enc('reconnected-refresh');
      row.tokenExpiresAt = NEW_EXPIRY;
      row.status = ConnectionStatus.CONNECTED;
    }

    it('does not overwrite the tokens a reconnect wrote meanwhile', async () => {
      const rows = [connection('race')];
      const { service, shopee, prisma } = build(rows);
      shopee.refreshAccessToken.mockImplementationOnce(async (refreshToken: string, shopId: string) => {
        reconnectDuringCall(rows[0]);
        return {
          accessToken: `new-access-for-${refreshToken}`,
          refreshToken: `new-${refreshToken}`,
          expiresAt: NEW_EXPIRY,
          shopId,
          shopName: 'x',
        };
      });

      await service.refreshDueTokens();

      expect(rows[0].accessTokenEnc).toBe(enc('reconnected-access'));
      expect(rows[0].refreshTokenEnc).toBe(enc('reconnected-refresh'));
      expect(prisma.logs).toHaveLength(0);
    });

    it('does not mark a reconnected shop EXPIRED when the old refresh is refused', async () => {
      const rows = [connection('race')];
      const { service, shopee, prisma } = build(rows);
      shopee.refreshAccessToken.mockImplementationOnce(async () => {
        reconnectDuringCall(rows[0]);
        throw refused('error_param');
      });

      await service.refreshDueTokens();

      expect(rows[0].status).toBe(ConnectionStatus.CONNECTED);
      expect(rows[0].refreshTokenEnc).toBe(enc('reconnected-refresh'));
      expect(prisma.logs).toHaveLength(0);
    });
  });

  describe('schedule', () => {
    it('registers the 30-minute job scheduler on bootstrap', async () => {
      const { service, queue } = build([]);

      await service.onApplicationBootstrap();

      expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
      expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
        'shopee-token-refresh',
        { every: 1_800_000 },
        expect.objectContaining({ name: 'refresh-shopee-tokens', data: {} }),
      );
      expect(SHOPEE_TOKEN_REFRESH_SCHEDULER).toBe('shopee-token-refresh');
      expect(SHOPEE_TOKEN_REFRESH_JOB).toBe('refresh-shopee-tokens');
    });

    it('logs only the name of a scheduler registration error without throwing', async () => {
      const { service, queue } = build([]);
      queue.upsertJobScheduler.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:6379'));

      await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();

      expect(Logger.prototype.error).toHaveBeenCalledWith(
        'Could not register the Shopee token refresh schedule: Error',
      );
      expect(loggerOutput()).not.toContain('ECONNREFUSED');
      expect(loggerOutput()).not.toContain('127.0.0.1');
    });

    it('logs UnknownError when the scheduler registration rejects with a value that is not an Error', async () => {
      const { service, queue } = build([]);
      queue.upsertJobScheduler.mockRejectedValueOnce('boom');

      await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();

      expect(Logger.prototype.error).toHaveBeenCalledWith(
        'Could not register the Shopee token refresh schedule: UnknownError',
      );
      expect(loggerOutput()).not.toContain('boom');
    });

    it('runs refreshDueTokens once when the processor receives the refresh job', async () => {
      const tokenRefresh = { refreshDueTokens: jest.fn(async () => undefined) };
      const syncService = {
        executeOrderSync: jest.fn(),
        executeInventoryPush: jest.fn(),
        executeWebhookEvent: jest.fn(),
      };
      const processor = new ChannelSyncProcessor(
        syncService as unknown as ChannelSyncService,
        tokenRefresh as unknown as ShopeeTokenRefreshService,
        { importListings: jest.fn() } as unknown as ListingImportService,
      );

      await processor.process({ name: 'refresh-shopee-tokens', id: 'job-1', data: {} } as Job);

      expect(tokenRefresh.refreshDueTokens).toHaveBeenCalledTimes(1);
      expect(syncService.executeOrderSync).not.toHaveBeenCalled();
    });
  });
});
