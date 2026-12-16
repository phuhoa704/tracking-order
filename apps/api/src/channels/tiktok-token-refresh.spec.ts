import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job, Queue } from 'bullmq';
import { ConnectionStatus, SalesChannel, SyncJobStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { TikTokApiError } from './adapters/tiktok-client';
import { ChannelSyncProcessor } from './channel-sync.processor';
import { ChannelSyncService } from './channel-sync.service';
import { CryptoService } from './crypto.service';
import { ListingImportService } from './listing-import.service';
import { ShopeeTokenRefreshService, tokenRefreshFailureOf } from './shopee-token-refresh.service';
import {
  TIKTOK_AUTHORIZATION_ENDED_SUMMARY,
  TIKTOK_TOKEN_REFRESH_FAILED_SUMMARY,
  TIKTOK_TOKEN_REFRESH_JOB,
  TIKTOK_TOKEN_REFRESH_SCHEDULER,
  TikTokTokenRefreshService,
  tiktokAuthorizationEndWarningOf,
} from './tiktok-token-refresh.service';

type Row = Record<string, any>;

const NOW = new Date('2027-01-01T00:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NEW_EXPIRY = new Date(NOW.getTime() + 7 * DAY);
const EARLIER_AUTH_END = new Date(NOW.getTime() + 200 * DAY);
const NEW_AUTH_END = new Date(NOW.getTime() + 365 * DAY);
const RECONNECT_AUTH_END = new Date(NOW.getTime() + 300 * DAY);
const APP_KEY = 'tiktok-app-key';
const APP_SECRET = 'tiktok-app-secret-value';
const AUTH_HOST = 'https://auth.tiktok-shops.com/';
const REFRESH_PATH = '/api/v2/token/refresh';

const enc = (value: string) => `enc(${value})`;
const dec = (value: string) => value.slice(4, -1);

function configOf(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
  } as unknown as ConfigService;
}

function connection(id: string, overrides: Row = {}): Row {
  return {
    id,
    organizationId: `org-${id}`,
    channel: SalesChannel.TIKTOK_SHOP,
    shopId: `shop-${id}`,
    shopName: `Shop ${id}`,
    isSandbox: false,
    status: ConnectionStatus.CONNECTED,
    accessTokenEnc: enc(`access-${id}`),
    refreshTokenEnc: enc(`refresh-${id}`),
    tokenExpiresAt: new Date(NOW.getTime() + 30 * MINUTE),
    refreshTokenExpiresAt: EARLIER_AUTH_END,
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
      findFirst: jest.fn(async (args: Row) => {
        const row = rows.find((candidate) => matches(candidate, args.where ?? {}));
        return row ? pick(row, args.select) : null;
      }),
      updateMany: jest.fn(async (args: Row) => {
        const hits = rows.filter((row) => matches(row, args.where));
        for (const row of hits) Object.assign(row, args.data);
        return { count: hits.length };
      }),
    },
    syncJobLog: {
      create: jest.fn(async (args: Row) => {
        const row = { id: `log-${logs.length + 1}`, createdAt: new Date(), ...args.data };
        logs.push(row);
        return row;
      }),
    },
  };
}

function createTikTok(configured = true) {
  return {
    client: { isConfigured: configured },
    refreshAccessToken: jest.fn(async (refreshToken: string, shopId: string) => ({
      accessToken: `new-access-for-${refreshToken}`,
      refreshToken: `new-${refreshToken}`,
      expiresAt: NEW_EXPIRY,
      refreshExpiresAt: NEW_AUTH_END,
      shopId,
      shopName: 'Shop VN',
    })),
  };
}

function build(rows: Row[], options: { configured?: boolean; adapter?: TikTokShopAdapter } = {}) {
  const prisma = createPrisma(rows);
  const tiktok = createTikTok(options.configured ?? true);
  const queue = { upsertJobScheduler: jest.fn(async () => ({})) };
  const crypto = { encrypt: jest.fn(enc), decrypt: jest.fn(dec) };
  const service = new TikTokTokenRefreshService(
    prisma as unknown as PrismaService,
    crypto as unknown as CryptoService,
    (options.adapter ?? tiktok) as unknown as TikTokShopAdapter,
    queue as unknown as Queue,
  );
  return { service, prisma, tiktok, queue, crypto };
}

function apiError(code: string, message: string, status?: number): TikTokApiError {
  return new TikTokApiError(REFRESH_PATH, code, message, status === undefined ? undefined : 'req-1', status);
}

describe('TikTokTokenRefreshService', () => {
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

  function loggerCalls(): unknown[][] {
    return logged.flatMap((spy) => spy.mock.calls);
  }

  function loggerOutput(): string {
    return JSON.stringify(loggerCalls());
  }

  function linesAbout(id: string): unknown[][] {
    return loggerCalls().filter((args) => String(args[0]).includes(`connection ${id} `));
  }

  describe('which shops are refreshed', () => {
    it('refreshes live connected TikTok shops expiring within 24 hours, already expired or without expiry', async () => {
      const rows = [
        connection('soon', { tokenExpiresAt: new Date(NOW.getTime() + DAY - MINUTE) }),
        connection('edge', { tokenExpiresAt: new Date(NOW.getTime() + DAY) }),
        connection('past', { tokenExpiresAt: new Date(NOW.getTime() - 10 * MINUTE) }),
        connection('none', { tokenExpiresAt: null }),
      ];
      const { service, tiktok } = build(rows);

      await service.refreshDueTokens();

      expect(tiktok.refreshAccessToken).toHaveBeenCalledTimes(4);
      for (const row of rows) {
        const id = row.id as string;
        expect(tiktok.refreshAccessToken).toHaveBeenCalledWith(`refresh-${id}`, `shop-${id}`);
        expect(row.accessTokenEnc).toBe(enc(`new-access-for-refresh-${id}`));
        expect(row.refreshTokenEnc).toBe(enc(`new-refresh-${id}`));
        expect(row.tokenExpiresAt).toEqual(NEW_EXPIRY);
        expect(row.refreshTokenExpiresAt).toEqual(NEW_AUTH_END);
        expect(row.status).toBe(ConnectionStatus.CONNECTED);
      }
    });

    it('skips later expiry, sandbox, expired, other channels and shops without a refresh token', async () => {
      const rows = [
        connection('later', { tokenExpiresAt: new Date(NOW.getTime() + DAY + MINUTE) }),
        connection('sandbox', { isSandbox: true }),
        connection('expired', { status: ConnectionStatus.EXPIRED }),
        connection('shopee', { channel: SalesChannel.SHOPEE }),
        connection('lazada', { channel: SalesChannel.LAZADA }),
        connection('notoken', { refreshTokenEnc: null }),
      ];
      const before = rows.map((row) => ({ ...row }));
      const { service, tiktok, prisma } = build(rows);

      await service.refreshDueTokens();

      expect(tiktok.refreshAccessToken).not.toHaveBeenCalled();
      expect(prisma.channelConnection.updateMany).not.toHaveBeenCalled();
      expect(rows).toEqual(before);
    });

    it('makes no query and no refresh call without TikTok key and secret', async () => {
      const { service, tiktok, prisma } = build([connection('soon')], { configured: false });

      await service.refreshDueTokens();

      expect(prisma.channelConnection.findMany).not.toHaveBeenCalled();
      expect(prisma.channelConnection.updateMany).not.toHaveBeenCalled();
      expect(tiktok.refreshAccessToken).not.toHaveBeenCalled();
    });
  });

  describe('refused refresh', () => {
    it.each([
      ['an invalid auth code', apiError('36004004', 'Invalid auth code.', 200), '36004004'],
      [
        'a 36009004 answer without a setup keyword',
        apiError('36009004', 'Invalid API version. The version value is invalid or unsupported.', 200),
        '36009004',
      ],
      [
        'another code that reads like a setup error',
        apiError('106001', 'Invalid credentials. The sign query parameter is invalid.', 200),
        '106001',
      ],
      ['a 401 answer', apiError('http_401', '', 401), 'http_401'],
      ['an invalid token answer', apiError('invalid_response', 'token fields missing'), 'invalid_response'],
    ])('marks the shop EXPIRED after %s, logs it once and still refreshes the others', async (_label, error, code) => {
      const rows = [connection('bad1'), connection('good2')];
      const { service, tiktok, prisma } = build(rows);
      tiktok.refreshAccessToken.mockRejectedValueOnce(error);

      await service.refreshDueTokens();

      expect(rows[0].status).toBe(ConnectionStatus.EXPIRED);
      expect(rows[0].accessTokenEnc).toBe(enc('access-bad1'));
      expect(rows[0].refreshTokenEnc).toBe(enc('refresh-bad1'));
      expect(rows[0].refreshTokenExpiresAt).toEqual(EARLIER_AUTH_END);
      expect(rows[1].refreshTokenExpiresAt).toEqual(NEW_AUTH_END);
      expect(rows[1].status).toBe(ConnectionStatus.CONNECTED);
      expect(rows[1].refreshTokenEnc).toBe(enc('new-refresh-good2'));
      expect(prisma.logs).toHaveLength(1);
      expect(prisma.logs[0]).toMatchObject({
        organizationId: 'org-bad1',
        channelConnectionId: 'bad1',
        jobType: 'REFRESH_TOKEN',
        status: SyncJobStatus.FAILED,
        summary: 'TikTok Shop token refresh refused',
      });
      expect(prisma.logs[0].errorMessage).toContain(code);
      expect(prisma.logs[0].startedAt).toBeInstanceOf(Date);
      expect(prisma.logs[0].finishedAt).toBeInstanceOf(Date);
      expect(prisma.logs[0]).not.toHaveProperty('payload');
      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        `TikTok Shop refused the token refresh of connection bad1: ${code}`,
      );
    });
  });

  describe('temporary failure', () => {
    it.each([
      ['a timeout', apiError('timeout', 'request did not complete')],
      ['a network error', apiError('network_error', 'request did not complete')],
      ['a 429 answer', apiError('http_429', 'too many', 429)],
      ['a 5xx answer', apiError('http_503', 'busy', 503)],
      ['a rate limit code', apiError('36009002', 'Too many requests.', 200)],
      ['a request timeout code', apiError('36009007', 'Request timeout. Please try again.', 200)],
    ])('keeps the shop as it was after %s and refreshes it on the next run', async (_label, error) => {
      const rows = [connection('flaky')];
      const before = { ...rows[0] };
      const { service, tiktok, prisma } = build(rows);
      tiktok.refreshAccessToken.mockRejectedValueOnce(error);

      await service.refreshDueTokens();

      expect(rows[0]).toEqual(before);
      expect(rows[0].refreshTokenExpiresAt).toEqual(EARLIER_AUTH_END);
      expect(prisma.logs).toHaveLength(0);
      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        `TikTok Shop token refresh of connection flaky will retry: ${error.code}`,
      );

      await service.refreshDueTokens();

      expect(tiktok.refreshAccessToken).toHaveBeenCalledTimes(2);
      expect(rows[0].accessTokenEnc).toBe(enc('new-access-for-refresh-flaky'));
      expect(rows[0].refreshTokenEnc).toBe(enc('new-refresh-flaky'));
      expect(rows[0].refreshTokenExpiresAt).toEqual(NEW_AUTH_END);
      expect(rows[0].status).toBe(ConnectionStatus.CONNECTED);
    });
  });

  describe('setup error', () => {
    const SETUP_MESSAGES = [
      'Invalid credentials. Invalid app_key query parameter.',
      'Invalid credentials. Invalid `app_key` query parameter.',
      'Missing credentials. The request does not include a required signature in the query.',
      'Invalid credentials. The x-tts-access-token header is invalid.',
      'INVALID TIMESTAMP. The value of the timestamp query parameter must not be earlier than 5 minutes before the current time.',
      'Invalid timestamp. The value of the timestamp query parameter must not exceed the current time by more than 30 seconds.',
    ];

    it.each(SETUP_MESSAGES)('keeps the shop CONNECTED and logs one failure for "%s"', async (message) => {
      const rows = [connection('setup'), connection('fine')];
      const before = { ...rows[0] };
      const { service, tiktok, prisma } = build(rows);
      tiktok.refreshAccessToken.mockRejectedValueOnce(apiError('36009004', message, 200));

      await service.refreshDueTokens();

      expect(rows[0]).toEqual(before);
      expect(rows[0].refreshTokenExpiresAt).toEqual(EARLIER_AUTH_END);
      expect(rows[1].refreshTokenEnc).toBe(enc('new-refresh-fine'));
      expect(rows[1].status).toBe(ConnectionStatus.CONNECTED);
      expect(prisma.logs).toHaveLength(1);
      expect(prisma.logs[0]).toMatchObject({
        organizationId: 'org-setup',
        channelConnectionId: 'setup',
        jobType: 'REFRESH_TOKEN',
        status: SyncJobStatus.FAILED,
        summary: 'TikTok Shop token refresh failed',
        payload: { tokenExpiresAt: before.tokenExpiresAt.toISOString() },
      });
      expect(prisma.logs[0].errorMessage).toContain('36009004');
      expect(prisma.logs[0].startedAt).toBeInstanceOf(Date);
      expect(prisma.logs[0].finishedAt).toBeInstanceOf(Date);
      expect(tokenRefreshFailureOf(rows[0] as any, prisma.logs[0] as any)).toEqual({
        errorMessage: prisma.logs[0].errorMessage,
        createdAt: prisma.logs[0].createdAt,
      });
      expect(linesAbout('setup')).toEqual([['TikTok Shop token refresh of connection setup failed: 36009004']]);
    });

    it('tries again and logs once more when the next run fails the same way', async () => {
      const rows = [connection('setup')];
      const { service, tiktok, prisma } = build(rows);
      tiktok.refreshAccessToken.mockRejectedValue(apiError('36009004', SETUP_MESSAGES[0], 200));

      await service.refreshDueTokens();
      await service.refreshDueTokens();

      expect(tiktok.refreshAccessToken).toHaveBeenCalledTimes(2);
      expect(prisma.logs).toHaveLength(2);
      for (const log of prisma.logs) {
        expect(log).toMatchObject({ summary: TIKTOK_TOKEN_REFRESH_FAILED_SUMMARY, status: SyncJobStatus.FAILED });
      }
      expect(rows[0].status).toBe(ConnectionStatus.CONNECTED);
    });

    it('stores the new tokens and writes no log when the next run succeeds', async () => {
      const rows = [connection('setup')];
      const { service, tiktok, prisma } = build(rows);
      tiktok.refreshAccessToken.mockRejectedValueOnce(apiError('36009004', SETUP_MESSAGES[2], 200));

      await service.refreshDueTokens();
      await service.refreshDueTokens();

      expect(rows[0].accessTokenEnc).toBe(enc('new-access-for-refresh-setup'));
      expect(rows[0].refreshTokenEnc).toBe(enc('new-refresh-setup'));
      expect(rows[0].tokenExpiresAt).toEqual(NEW_EXPIRY);
      expect(rows[0].status).toBe(ConnectionStatus.CONNECTED);
      expect(prisma.logs).toHaveLength(1);
    });
  });

  describe('failure that is not a TikTok answer', () => {
    const DECRYPT_MESSAGE = 'Unsupported state or unable to authenticate data';

    function failDecryptOnce(crypto: { decrypt: jest.Mock }, thrown: unknown = new Error(DECRYPT_MESSAGE)) {
      crypto.decrypt.mockImplementationOnce(() => {
        throw thrown;
      });
    }

    it('keeps the shop CONNECTED, logs one failure and still refreshes the others', async () => {
      const rows = [connection('broken'), connection('fine')];
      const before = { ...rows[0] };
      const { service, crypto, prisma } = build(rows);
      failDecryptOnce(crypto);

      await service.refreshDueTokens();

      expect(rows[0]).toEqual(before);
      expect(rows[0].refreshTokenExpiresAt).toEqual(EARLIER_AUTH_END);
      expect(rows[1].refreshTokenEnc).toBe(enc('new-refresh-fine'));
      expect(rows[1].status).toBe(ConnectionStatus.CONNECTED);
      expect(prisma.logs).toHaveLength(1);
      expect(prisma.logs[0]).toMatchObject({
        organizationId: 'org-broken',
        channelConnectionId: 'broken',
        jobType: 'REFRESH_TOKEN',
        status: SyncJobStatus.FAILED,
        summary: 'TikTok Shop token refresh failed',
        errorMessage: 'Error',
        payload: { tokenExpiresAt: before.tokenExpiresAt.toISOString() },
      });
      expect(TIKTOK_TOKEN_REFRESH_FAILED_SUMMARY).toBe('TikTok Shop token refresh failed');
      expect(prisma.logs[0].startedAt).toBeInstanceOf(Date);
      expect(prisma.logs[0].finishedAt).toBeInstanceOf(Date);
      expect(tokenRefreshFailureOf(rows[0] as any, prisma.logs[0] as any)).toEqual({
        errorMessage: 'Error',
        createdAt: prisma.logs[0].createdAt,
      });
      expect(linesAbout('broken')).toEqual([['TikTok Shop token refresh of connection broken failed: Error']]);
      expect(loggerOutput()).not.toContain('Unsupported state');
    });

    it('names a thrown value that is not an Error UnknownError', async () => {
      const rows = [connection('broken')];
      const { service, crypto, prisma } = build(rows);
      failDecryptOnce(crypto, 'boom');

      await service.refreshDueTokens();

      expect(prisma.logs).toHaveLength(1);
      expect(prisma.logs[0].errorMessage).toBe('UnknownError');
      expect(JSON.stringify(prisma.logs) + loggerOutput()).not.toContain('boom');
    });

    it('stores a null tokenExpiresAt for a shop without expiry', async () => {
      const rows = [connection('noexpiry', { tokenExpiresAt: null })];
      const { service, crypto, prisma } = build(rows);
      failDecryptOnce(crypto);

      await service.refreshDueTokens();

      expect(prisma.logs).toHaveLength(1);
      expect(prisma.logs[0].payload).toEqual({ tokenExpiresAt: null });
      expect(rows[0].tokenExpiresAt).toBeNull();
    });
  });

  describe('reconnect during a refresh', () => {
    function reconnect(row: Row) {
      row.accessTokenEnc = enc('reconnected-access');
      row.refreshTokenEnc = enc('reconnected-refresh');
      row.tokenExpiresAt = NEW_EXPIRY;
      row.refreshTokenExpiresAt = RECONNECT_AUTH_END;
      row.status = ConnectionStatus.CONNECTED;
    }

    it('does not overwrite the tokens a reconnect wrote meanwhile', async () => {
      const rows = [connection('race')];
      const { service, tiktok, prisma } = build(rows);
      tiktok.refreshAccessToken.mockImplementationOnce(async (refreshToken: string, shopId: string) => {
        reconnect(rows[0]);
        return {
          accessToken: `new-access-for-${refreshToken}`,
          refreshToken: `new-${refreshToken}`,
          expiresAt: new Date(NOW.getTime() + 2 * DAY),
          refreshExpiresAt: NEW_AUTH_END,
          shopId,
          shopName: 'x',
        };
      });

      await service.refreshDueTokens();

      expect(rows[0].accessTokenEnc).toBe(enc('reconnected-access'));
      expect(rows[0].refreshTokenEnc).toBe(enc('reconnected-refresh'));
      expect(rows[0].tokenExpiresAt).toEqual(NEW_EXPIRY);
      expect(rows[0].refreshTokenExpiresAt).toEqual(RECONNECT_AUTH_END);
      expect(prisma.logs).toHaveLength(0);
    });

    it('does not mark a reconnected shop EXPIRED when the old refresh is refused', async () => {
      const rows = [connection('race')];
      const { service, tiktok, prisma } = build(rows);
      tiktok.refreshAccessToken.mockImplementationOnce(async () => {
        reconnect(rows[0]);
        throw apiError('36004004', 'Invalid auth code.', 200);
      });

      await service.refreshDueTokens();

      expect(rows[0].status).toBe(ConnectionStatus.CONNECTED);
      expect(rows[0].refreshTokenEnc).toBe(enc('reconnected-refresh'));
      expect(rows[0].refreshTokenExpiresAt).toEqual(RECONNECT_AUTH_END);
      expect(prisma.logs).toHaveLength(0);
    });

    const changes: [string, (row: Row) => void][] = [
      ['its refresh token was replaced by a reconnect', reconnect],
      [
        'it was disconnected',
        (row: Row) => {
          row.status = ConnectionStatus.DISCONNECTED;
        },
      ],
    ];
    const failures: [string, () => unknown][] = [
      ['a failure that is not a TikTok answer', () => new Error('Unsupported state or unable to authenticate data')],
      ['a setup error', () => apiError('36009004', 'Invalid credentials. Invalid app_key query parameter.', 200)],
    ];

    it.each(failures.flatMap(([failure, make]) => changes.map(([change, apply]) => [failure, change, make, apply] as const)))(
      'writes no log and changes nothing after %s when %s during the call',
      async (_failure, _change, make, apply) => {
        const rows = [connection('race')];
        const { service, tiktok, prisma } = build(rows);
        let afterChange: Row = {};
        tiktok.refreshAccessToken.mockImplementationOnce(async () => {
          apply(rows[0]);
          afterChange = { ...rows[0] };
          throw make();
        });

        await service.refreshDueTokens();

        expect(prisma.logs).toHaveLength(0);
        expect(prisma.channelConnection.updateMany).not.toHaveBeenCalled();
        expect(rows[0]).toEqual(afterChange);
      },
    );
  });

  describe('with the TikTok token server', () => {
    let authUrls: string[];
    let answer: () => Response | Promise<Response>;

    function jsonResponse(body: unknown, status = 200): Response {
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }

    function tokenAnswer(expireIn: number): Response {
      return jsonResponse({
        code: 0,
        message: 'success',
        request_id: 'req-ok',
        data: {
          access_token: 'tiktok-new-access',
          access_token_expire_in: expireIn,
          refresh_token: 'tiktok-new-refresh',
          refresh_token_expire_in: expireIn + 30 * 86_400,
          seller_name: 'Shop VN',
        },
      });
    }

    beforeEach(() => {
      authUrls = [];
      answer = () => tokenAnswer(Math.floor(Date.now() / 1000) + 7 * 86_400);
      const originalFetch = global.fetch;
      jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.startsWith(AUTH_HOST)) return originalFetch(input, init);
        authUrls.push(url);
        return answer();
      });
    });

    function liveAdapter(): TikTokShopAdapter {
      return new TikTokShopAdapter(configOf({ TIKTOK_APP_KEY: APP_KEY, TIKTOK_APP_SECRET: APP_SECRET }));
    }

    it('stores the absolute expiry TikTok answers and refreshes again once it is within 24 hours', async () => {
      const rows = [connection('live')];
      const { service } = build(rows, { adapter: liveAdapter() });
      const expireIn = Math.floor(NOW.getTime() / 1000) + 7 * 86_400;

      await service.refreshDueTokens();

      expect(authUrls).toHaveLength(1);
      expect(new URL(authUrls[0]).searchParams.get('refresh_token')).toBe('refresh-live');
      expect(rows[0].tokenExpiresAt).toEqual(new Date(expireIn * 1000));
      expect(rows[0].tokenExpiresAt).toEqual(new Date(NOW.getTime() + 7 * DAY));
      expect(rows[0].refreshTokenExpiresAt).toEqual(new Date((expireIn + 30 * 86_400) * 1000));
      expect(rows[0].accessTokenEnc).toBe(enc('tiktok-new-access'));
      expect(rows[0].refreshTokenEnc).toBe(enc('tiktok-new-refresh'));
      expect(rows[0].status).toBe(ConnectionStatus.CONNECTED);

      await service.refreshDueTokens();

      expect(authUrls).toHaveLength(1);

      jest.setSystemTime(new Date(NOW.getTime() + 6 * DAY + HOUR));
      await service.refreshDueTokens();

      expect(authUrls).toHaveLength(2);
      expect(new URL(authUrls[1]).searchParams.get('refresh_token')).toBe('tiktok-new-refresh');
    });

    function echoing(code: number, message: string): Response {
      return jsonResponse({ code, message, request_id: 'req-bad' });
    }

    it.each([
      [
        'a refusal',
        () =>
          echoing(
            36004004,
            `Invalid refresh token ${APP_SECRET} refresh-echo app_secret=${APP_SECRET}&refresh_token=refresh-echo`,
          ),
        (row: Row) => expect(row.status).toBe(ConnectionStatus.EXPIRED),
      ],
      [
        'a setup error',
        () =>
          echoing(
            36009004,
            `Invalid credentials. Invalid app_key query parameter. app_secret=${APP_SECRET}&refresh_token=refresh-echo`,
          ),
        (row: Row) => expect(row.status).toBe(ConnectionStatus.CONNECTED),
      ],
      [
        'a timeout',
        () => {
          throw Object.assign(new Error(`timed out ${AUTH_HOST}api/v2/token/refresh?app_secret=${APP_SECRET}`), {
            name: 'TimeoutError',
          });
        },
        (row: Row) => expect(row.status).toBe(ConnectionStatus.CONNECTED),
      ],
    ])('keeps secrets, tokens and the token URL out of logs after %s', async (_label, respond, check) => {
      answer = respond;
      const rows = [connection('echo')];
      const { service, prisma } = build(rows, { adapter: liveAdapter() });

      await service.refreshDueTokens();

      expect(authUrls).toHaveLength(1);
      check(rows[0]);
      const written = JSON.stringify(prisma.logs) + loggerOutput();
      for (const secret of [APP_SECRET, 'refresh-echo', 'access-echo', 'auth.tiktok-shops.com', '/api/v2/token/refresh?']) {
        expect(written).not.toContain(secret);
      }
    });

    it('keeps secrets, tokens and the token URL out of logs after a decrypt failure', async () => {
      const rows = [connection('echo')];
      const { service, prisma, crypto } = build(rows, { adapter: liveAdapter() });
      crypto.decrypt.mockImplementationOnce(() => {
        throw new Error(`cannot decrypt refresh-echo with ${APP_SECRET} for ${AUTH_HOST}api/v2/token/refresh?`);
      });

      await service.refreshDueTokens();

      expect(authUrls).toHaveLength(0);
      expect(prisma.logs).toHaveLength(1);
      const written = JSON.stringify(prisma.logs) + loggerOutput();
      for (const secret of [APP_SECRET, 'refresh-echo', 'access-echo', 'auth.tiktok-shops.com', '/api/v2/token/refresh?']) {
        expect(written).not.toContain(secret);
      }
    });
  });

  describe('authorization end', () => {
    const ENDED_A_MINUTE_AGO = new Date(NOW.getTime() - MINUTE);

    function expectEnded(row: Row, before: Row) {
      expect(row).toEqual({ ...before, status: ConnectionStatus.EXPIRED });
    }

    function endedLog(id: string, end: Date): Row {
      return {
        id: expect.any(String),
        createdAt: expect.any(Date),
        organizationId: `org-${id}`,
        channelConnectionId: id,
        jobType: 'REFRESH_TOKEN',
        status: SyncJobStatus.FAILED,
        summary: TIKTOK_AUTHORIZATION_ENDED_SUMMARY,
        errorMessage: `TikTok Shop authorization ended on ${end.toISOString()}`,
        startedAt: expect.any(Date),
        finishedAt: expect.any(Date),
      };
    }

    it('marks a shop whose authorization ended EXPIRED with its tokens kept, without calling TikTok, and still refreshes a due shop', async () => {
      const rows = [
        connection('ended', { refreshTokenExpiresAt: ENDED_A_MINUTE_AGO }),
        connection('endsnow', { refreshTokenExpiresAt: NOW }),
        connection('due', { refreshTokenExpiresAt: new Date(NOW.getTime() + MINUTE) }),
      ];
      const before = rows.map((row) => ({ ...row }));
      const { service, tiktok, prisma } = build(rows);

      await service.refreshDueTokens();

      expectEnded(rows[0], before[0]);
      expectEnded(rows[1], before[1]);
      expect(tiktok.refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(tiktok.refreshAccessToken).toHaveBeenCalledWith('refresh-due', 'shop-due');
      expect(rows[2].refreshTokenEnc).toBe(enc('new-refresh-due'));
      expect(rows[2].status).toBe(ConnectionStatus.CONNECTED);
      expect(prisma.logs).toEqual([endedLog('ended', ENDED_A_MINUTE_AGO), endedLog('endsnow', NOW)]);
      for (const log of prisma.logs) expect(log).not.toHaveProperty('payload');
      expect(tokenRefreshFailureOf(rows[0] as any, prisma.logs[0] as any)).toBeNull();
    });

    it('refreshes a shop without a stored authorization end as before', async () => {
      const rows = [connection('noend', { refreshTokenExpiresAt: null })];
      const { service, tiktok, prisma } = build(rows);

      await service.refreshDueTokens();

      expect(tiktok.refreshAccessToken).toHaveBeenCalledWith('refresh-noend', 'shop-noend');
      expect(rows[0].status).toBe(ConnectionStatus.CONNECTED);
      expect(rows[0].refreshTokenExpiresAt).toEqual(NEW_AUTH_END);
      expect(prisma.logs).toEqual([]);
    });

    it('leaves sandbox, expired, disconnected and Shopee shops with a past end alone', async () => {
      const rows = [
        connection('sandbox', { isSandbox: true, refreshTokenExpiresAt: ENDED_A_MINUTE_AGO }),
        connection('expired', { status: ConnectionStatus.EXPIRED, refreshTokenExpiresAt: ENDED_A_MINUTE_AGO }),
        connection('disconnected', { status: ConnectionStatus.DISCONNECTED, refreshTokenExpiresAt: ENDED_A_MINUTE_AGO }),
        connection('shopee', { channel: SalesChannel.SHOPEE, refreshTokenExpiresAt: ENDED_A_MINUTE_AGO }),
      ];
      const before = rows.map((row) => ({ ...row }));
      const { service, tiktok, prisma } = build(rows);

      await service.refreshDueTokens();

      expect(rows).toEqual(before);
      expect(tiktok.refreshAccessToken).not.toHaveBeenCalled();
      expect(prisma.channelConnection.updateMany).not.toHaveBeenCalled();
      expect(prisma.logs).toEqual([]);
    });

    it('makes no query without TikTok key and secret', async () => {
      const rows = [connection('ended', { refreshTokenExpiresAt: ENDED_A_MINUTE_AGO })];
      const before = rows.map((row) => ({ ...row }));
      const { service, prisma } = build(rows, { configured: false });

      await service.refreshDueTokens();

      expect(prisma.channelConnection.findMany).not.toHaveBeenCalled();
      expect(rows).toEqual(before);
      expect(prisma.logs).toEqual([]);
    });

    it.each([
      [
        'a reconnect',
        (row: Row) => {
          row.accessTokenEnc = enc('reconnected-access');
          row.refreshTokenEnc = enc('reconnected-refresh');
          row.tokenExpiresAt = NEW_EXPIRY;
          row.refreshTokenExpiresAt = RECONNECT_AUTH_END;
        },
      ],
      [
        'a seller deauthorization',
        (row: Row) => {
          row.status = ConnectionStatus.EXPIRED;
          row.accessTokenEnc = null;
          row.refreshTokenEnc = null;
          row.tokenExpiresAt = null;
          row.refreshTokenExpiresAt = null;
        },
      ],
      [
        'a new authorization end',
        (row: Row) => {
          row.refreshTokenExpiresAt = new Date(NOW.getTime() + 20 * DAY);
        },
      ],
    ])('keeps %s written between the read and the write and logs nothing', async (_change, apply) => {
      const rows = [connection('race', { refreshTokenExpiresAt: ENDED_A_MINUTE_AGO })];
      const { service, tiktok, prisma } = build(rows);
      const original = prisma.channelConnection.updateMany.getMockImplementation()!;
      let afterChange: Row = {};
      prisma.channelConnection.updateMany.mockImplementationOnce(async (args: Row) => {
        apply(rows[0]);
        afterChange = { ...rows[0] };
        return original(args);
      });

      await service.refreshDueTokens();

      expect(prisma.channelConnection.updateMany).toHaveBeenCalledTimes(1);
      expect(rows[0]).toEqual(afterChange);
      expect(tiktok.refreshAccessToken).not.toHaveBeenCalled();
      expect(prisma.logs).toEqual([]);
    });

    it('logs a failed write by connection id and goes on with the other shops', async () => {
      const rows = [
        connection('broken', { refreshTokenExpiresAt: ENDED_A_MINUTE_AGO }),
        connection('ended', { refreshTokenExpiresAt: ENDED_A_MINUTE_AGO }),
      ];
      const { service, tiktok, prisma } = build(rows);
      prisma.channelConnection.updateMany.mockRejectedValueOnce(new TypeError('database unavailable at 10.0.0.5'));

      await service.refreshDueTokens();

      expect(rows[0].status).toBe(ConnectionStatus.CONNECTED);
      expect(rows[1].status).toBe(ConnectionStatus.EXPIRED);
      expect(tiktok.refreshAccessToken).not.toHaveBeenCalled();
      expect(prisma.logs).toEqual([endedLog('ended', ENDED_A_MINUTE_AGO)]);
      expect(linesAbout('broken')).toEqual([[expect.stringContaining('TypeError')]]);
      expect(loggerOutput()).not.toContain('10.0.0.5');
    });

    describe('warning on the card', () => {
      const live = (overrides: Row = {}) =>
        ({
          channel: SalesChannel.TIKTOK_SHOP,
          isSandbox: false,
          status: ConnectionStatus.CONNECTED,
          refreshTokenExpiresAt: new Date(NOW.getTime() + 30 * DAY),
          ...overrides,
        }) as Parameters<typeof tiktokAuthorizationEndWarningOf>[0];

      it.each([
        ['30 days ahead', new Date(NOW.getTime() + 30 * DAY)],
        ['1 hour ago', new Date(NOW.getTime() - HOUR)],
      ])('answers an authorization end %s', (_kind, end) => {
        expect(tiktokAuthorizationEndWarningOf(live({ refreshTokenExpiresAt: end }), NOW)).toEqual(end);
      });

      it.each([
        ['an end 30 days and 1 minute ahead', { refreshTokenExpiresAt: new Date(NOW.getTime() + 30 * DAY + MINUTE) }],
        ['a null end', { refreshTokenExpiresAt: null }],
        ['a sandbox shop', { isSandbox: true }],
        ['an EXPIRED shop', { status: ConnectionStatus.EXPIRED }],
        ['a DISCONNECTED shop', { status: ConnectionStatus.DISCONNECTED }],
        ['a Shopee shop', { channel: SalesChannel.SHOPEE }],
        ['a Lazada shop', { channel: SalesChannel.LAZADA }],
      ])('answers null for %s', (_kind, overrides) => {
        expect(tiktokAuthorizationEndWarningOf(live(overrides), NOW)).toBeNull();
      });
    });
  });

  describe('schedule', () => {
    it('registers the hourly job scheduler on bootstrap', async () => {
      const { service, queue } = build([]);

      await service.onApplicationBootstrap();

      expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
      expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
        'tiktok-token-refresh',
        { every: 3_600_000 },
        { name: 'refresh-tiktok-tokens', data: {}, opts: { removeOnComplete: true, removeOnFail: 20 } },
      );
      expect(TIKTOK_TOKEN_REFRESH_SCHEDULER).toBe('tiktok-token-refresh');
      expect(TIKTOK_TOKEN_REFRESH_JOB).toBe('refresh-tiktok-tokens');
    });

    it.each([
      ['an Error', new Error('connect ECONNREFUSED 127.0.0.1:6379'), 'Error'],
      ['a value that is not an Error', 'connect ECONNREFUSED 127.0.0.1:6379', 'UnknownError'],
    ])('logs only the name when the registration rejects with %s', async (_label, rejection, name) => {
      const { service, queue } = build([]);
      queue.upsertJobScheduler.mockRejectedValueOnce(rejection);

      await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();

      expect((Logger.prototype.error as unknown as jest.Mock).mock.calls).toEqual([
        [`Could not register the TikTok Shop token refresh schedule: ${name}`],
      ]);
      expect(loggerOutput()).not.toContain('ECONNREFUSED');
      expect(loggerOutput()).not.toContain('127.0.0.1');
    });
  });

  describe('processor', () => {
    function processorWith() {
      const shopeeRefresh = { refreshDueTokens: jest.fn(async () => undefined) };
      const tiktokRefresh = { refreshDueTokens: jest.fn(async () => undefined) };
      const syncService = { executeOrderSync: jest.fn() };
      const processor = new ChannelSyncProcessor(
        syncService as unknown as ChannelSyncService,
        shopeeRefresh as unknown as ShopeeTokenRefreshService,
        { importListings: jest.fn() } as unknown as ListingImportService,
        tiktokRefresh as unknown as TikTokTokenRefreshService,
      );
      return { processor, shopeeRefresh, tiktokRefresh };
    }

    it('runs only the TikTok refresh for the TikTok refresh job', async () => {
      const { processor, shopeeRefresh, tiktokRefresh } = processorWith();

      await processor.process({ name: 'refresh-tiktok-tokens', id: 'job-1', data: {} } as Job);

      expect(tiktokRefresh.refreshDueTokens).toHaveBeenCalledTimes(1);
      expect(shopeeRefresh.refreshDueTokens).not.toHaveBeenCalled();
    });

    it('runs only the Shopee refresh for the Shopee refresh job', async () => {
      const { processor, shopeeRefresh, tiktokRefresh } = processorWith();

      await processor.process({ name: 'refresh-shopee-tokens', id: 'job-2', data: {} } as Job);

      expect(shopeeRefresh.refreshDueTokens).toHaveBeenCalledTimes(1);
      expect(tiktokRefresh.refreshDueTokens).not.toHaveBeenCalled();
    });
  });
});
