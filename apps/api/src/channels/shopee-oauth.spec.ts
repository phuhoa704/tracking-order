import 'reflect-metadata';
import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { ConnectionStatus, Role, SalesChannel } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { JwtAuthGuard } from '../auth/auth.decorators';
import { RolesGuard } from '../auth/roles.guard';
import { CryptoService } from './crypto.service';
import { CHANNEL_SYNC_QUEUE } from './channel-sync.service';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { ShopeeApiError } from './adapters/shopee-client';
import { ShopeeOAuthController, ShopeeOAuthService } from './shopee-oauth.controller';

type Row = Record<string, any>;

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const STATE_PREFIX = 'oauth:shopee:state:';
const AUTHORIZE_BASE = 'https://shopee.test/authorize?state=';
const INVALID_STATE_MESSAGE = 'Shopee authorization expired or invalid. Start again from Channels.';
const NOT_CONFIGURED_MESSAGE = 'Shopee credentials are not configured';
const HELD_SHOP = '777';
const AUTH_CODE = 'auth-code-secret-123';
const PARTNER_KEY = 'partner-key-secret';

const MEMBERS: Record<string, Record<string, Role>> = {
  [ORG]: {
    owner: Role.OWNER,
    manager: Role.MANAGER,
    'order-staff': Role.ORDER_STAFF,
    'warehouse-staff': Role.WAREHOUSE_STAFF,
    accountant: Role.ACCOUNTANT,
  },
  [OTHER_ORG]: { 'owner-b': Role.OWNER },
};

const MANAGERS = ['owner', 'manager'];
const STAFF = ['order-staff', 'warehouse-staff', 'accountant'];
const TOKEN_EXPIRY = new Date('2027-01-01T04:00:00.000Z');

interface StoredValue {
  value: string;
  args: unknown[];
}

function createRedis() {
  const store = new Map<string, StoredValue>();
  return {
    store,
    set: jest.fn(async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(key)) return null;
      store.set(key, { value, args });
      return 'OK';
    }),
    getdel: jest.fn(async (key: string) => {
      const entry = store.get(key);
      store.delete(key);
      return entry ? entry.value : null;
    }),
  };
}

function pick(row: Row, select?: Row) {
  if (!select) return row;
  return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
}

function createPrisma() {
  return {
    membership: {
      findUnique: jest.fn(async (args: Row) => {
        const key = args.where.userId_organizationId;
        const role = MEMBERS[key.organizationId]?.[key.userId];
        return role ? { role } : null;
      }),
    },
    channelConnection: {
      findFirst: jest.fn(async (args: Row) => {
        const where = args.where ?? {};
        if (where.shopId === HELD_SHOP && where.organizationId?.not !== undefined && where.organizationId.not !== OTHER_ORG) {
          return { id: 'conn-held' };
        }
        return null;
      }),
      upsert: jest.fn(async (args: Row) => pick({ id: 'conn-live', ...args.create }, args.select)),
    },
  };
}

function createAdapter() {
  return {
    client: { isConfigured: true },
    getAuthorizationUrl: jest.fn((state: string) => `${AUTHORIZE_BASE}${state}`),
    exchangeAuthCode: jest.fn(async (_code: string, shopId: string) => ({
      accessToken: 'live-access-token',
      refreshToken: 'live-refresh-token',
      expiresAt: TOKEN_EXPIRY,
      shopId,
      shopName: `Shopee shop ${shopId}`,
    })),
    getShopName: jest.fn(async () => 'Real Shop Name'),
  };
}

let app: INestApplication;
let baseUrl: string;
let prisma: ReturnType<typeof createPrisma>;
let adapter: ReturnType<typeof createAdapter>;
let redis: ReturnType<typeof createRedis>;

beforeAll(async () => {
  prisma = createPrisma();
  adapter = createAdapter();
  redis = createRedis();

  const moduleRef = await Test.createTestingModule({
    controllers: [ShopeeOAuthController],
    providers: [
      ShopeeOAuthService,
      RolesGuard,
      { provide: PrismaService, useValue: prisma },
      { provide: CryptoService, useValue: { encrypt: (v: string) => `enc(${v})`, decrypt: (v: string) => v } },
      { provide: ShopeeAdapter, useValue: adapter },
      { provide: getQueueToken(CHANNEL_SYNC_QUEUE), useValue: { client: Promise.resolve(redis) } },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({
      canActivate: (ctx: ExecutionContext) => {
        const req = ctx.switchToHttp().getRequest();
        req.user = {
          userId: String(req.headers['x-test-user']),
          email: 'user@example.com',
          organizationId: String(req.headers['x-test-org'] ?? ORG),
          role: String(req.headers['x-test-token-role'] ?? 'OWNER'),
        };
        return true;
      },
    })
    .compile();

  app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}/api`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  jest.clearAllMocks();
  redis.store.clear();
  adapter.client.isConfigured = true;
});

function call(user: string, path: string, body?: Row, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': user, ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function authorize(user = 'owner', headers: Record<string, string> = {}): Promise<string> {
  const res = await call(user, '/channels/shopee/authorize', undefined, headers);
  expect(res.status).toBe(201);
  const { url } = await res.json();
  return String(url).slice(AUTHORIZE_BASE.length);
}

function callback(user: string, body: Row, headers: Record<string, string> = {}) {
  return call(user, '/channels/shopee/callback', body, headers);
}

function expectNothingExchangedOrWritten() {
  expect(adapter.exchangeAuthCode).not.toHaveBeenCalled();
  expect(adapter.getShopName).not.toHaveBeenCalled();
  expect(prisma.channelConnection.upsert).not.toHaveBeenCalled();
}

describe('starting the Shopee authorization', () => {
  it.each(MANAGERS)('returns the authorize url and stores a one-time state for %s', async (user) => {
    const res = await call(user, '/channels/shopee/authorize');
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(Object.keys(body)).toEqual(['url']);
    const state = String(body.url).slice(AUTHORIZE_BASE.length);
    expect(state).toMatch(/^[0-9a-f]{64}$/);
    expect(adapter.getAuthorizationUrl).toHaveBeenCalledWith(state);
    expect(body.url).toBe(`${AUTHORIZE_BASE}${state}`);

    const stored = redis.store.get(`${STATE_PREFIX}${state}`);
    expect(stored).toBeDefined();
    expect(JSON.parse(stored!.value)).toEqual({ organizationId: ORG, userId: user });
    expect(stored!.args).toEqual(['EX', 600, 'NX']);
  });

  it('issues a different state on every call', async () => {
    const first = await authorize();
    const second = await authorize();
    expect(first).not.toBe(second);
    expect(redis.store.size).toBe(2);
  });
});

describe('roles', () => {
  it.each(STAFF)('answers 403 to %s on both endpoints and stores, consumes and writes nothing', async (user) => {
    const state = await authorize('owner');
    redis.set.mockClear();

    const start = await call(user, '/channels/shopee/authorize');
    expect(start.status).toBe(403);
    const finish = await callback(user, { code: AUTH_CODE, shopId: '123', state });
    expect(finish.status).toBe(403);

    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.getdel).not.toHaveBeenCalled();
    expect(redis.store.has(`${STATE_PREFIX}${state}`)).toBe(true);
    expectNothingExchangedOrWritten();
  });

  it('answers 403 when the token says OWNER but the membership is Order staff', async () => {
    const headers = { 'x-test-token-role': 'OWNER' };
    const start = await call('order-staff', '/channels/shopee/authorize', undefined, headers);
    expect(start.status).toBe(403);
    const finish = await callback('order-staff', { code: AUTH_CODE, shopId: '123', state: 'abc' }, headers);
    expect(finish.status).toBe(403);
    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.getdel).not.toHaveBeenCalled();
    expectNothingExchangedOrWritten();
  });

  it('answers 403 when the token says OWNER but the user has no membership', async () => {
    const start = await call('no-member', '/channels/shopee/authorize');
    expect(start.status).toBe(403);
    const finish = await callback('no-member', { code: AUTH_CODE, shopId: '123', state: 'abc' });
    expect(finish.status).toBe(403);
    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.getdel).not.toHaveBeenCalled();
    expectNothingExchangedOrWritten();
  });
});

describe('without Shopee credentials', () => {
  it('answers 400 on both endpoints and touches neither Redis, Shopee nor the database', async () => {
    adapter.client.isConfigured = false;

    const start = await call('owner', '/channels/shopee/authorize');
    expect(start.status).toBe(400);
    expect((await start.json()).message).toBe(NOT_CONFIGURED_MESSAGE);

    const finish = await callback('owner', { code: AUTH_CODE, shopId: '123', state: 'abc' });
    expect(finish.status).toBe(400);
    expect((await finish.json()).message).toBe(NOT_CONFIGURED_MESSAGE);

    expect(adapter.getAuthorizationUrl).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.getdel).not.toHaveBeenCalled();
    expect(prisma.channelConnection.findFirst).not.toHaveBeenCalled();
    expectNothingExchangedOrWritten();
  });
});

describe('completing the Shopee authorization', () => {
  it.each(MANAGERS)('creates the live connection with encrypted tokens and the shop name for %s', async (user) => {
    const state = await authorize(user);
    let exchangeAt = 0;
    adapter.exchangeAuthCode.mockImplementationOnce(async (_code: string, shopId: string) => {
      exchangeAt = Date.now();
      return {
        accessToken: 'live-access-token',
        refreshToken: 'live-refresh-token',
        expiresAt: TOKEN_EXPIRY,
        shopId,
        shopName: `Shopee shop ${shopId}`,
      };
    });
    const sentAt = Date.now();
    const res = await callback(user, { code: AUTH_CODE, shopId: '123456', state });
    expect(res.status).toBe(201);

    expect(adapter.exchangeAuthCode).toHaveBeenCalledWith(AUTH_CODE, '123456');
    expect(adapter.getShopName).toHaveBeenCalledWith('live-access-token', '123456');

    const args = prisma.channelConnection.upsert.mock.calls[0][0];
    expect(args.where).toEqual({
      organizationId_channel_shopId: { organizationId: ORG, channel: SalesChannel.SHOPEE, shopId: '123456' },
    });
    const authorizedAt = args.update.lastAuthorizedAt;
    expect(authorizedAt).toBeInstanceOf(Date);
    expect(authorizedAt.getTime()).toBeGreaterThanOrEqual(sentAt);
    expect(authorizedAt.getTime()).toBeLessThanOrEqual(exchangeAt);
    expect(args.create.lastAuthorizedAt).toEqual(authorizedAt);
    const written = {
      shopName: 'Real Shop Name',
      isSandbox: false,
      status: ConnectionStatus.CONNECTED,
      accessTokenEnc: 'enc(live-access-token)',
      refreshTokenEnc: 'enc(live-refresh-token)',
      tokenExpiresAt: TOKEN_EXPIRY,
      lastAuthorizedAt: authorizedAt,
    };
    expect(args.update).toMatchObject(written);
    expect(args.create).toMatchObject({
      ...written,
      organizationId: ORG,
      channel: SalesChannel.SHOPEE,
      shopId: '123456',
    });

    const body = await res.json();
    expect(body).toEqual({
      id: 'conn-live',
      channel: SalesChannel.SHOPEE,
      shopId: '123456',
      shopName: 'Real Shop Name',
      status: ConnectionStatus.CONNECTED,
      isSandbox: false,
      tokenExpiresAt: TOKEN_EXPIRY.toISOString(),
    });
    expect(body).not.toHaveProperty('lastAuthorizedAt');
    const text = JSON.stringify(body);
    expect(text).not.toContain('live-access-token');
    expect(text).not.toContain('live-refresh-token');
  });

  it('consumes the state before exchanging the code', async () => {
    const state = await authorize();
    await callback('owner', { code: AUTH_CODE, shopId: '123', state });
    expect(redis.getdel).toHaveBeenCalledWith(`${STATE_PREFIX}${state}`);
    expect(redis.getdel.mock.invocationCallOrder[0]).toBeLessThan(
      adapter.exchangeAuthCode.mock.invocationCallOrder[0],
    );
    expect(redis.store.size).toBe(0);
  });
});

describe('invalid states', () => {
  async function expectInvalid(res: Response) {
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe(INVALID_STATE_MESSAGE);
    expectNothingExchangedOrWritten();
  }

  it('rejects an unknown state', async () => {
    await expectInvalid(await callback('owner', { code: AUTH_CODE, shopId: '123', state: 'f'.repeat(64) }));
  });

  it('rejects an expired state', async () => {
    const state = await authorize();
    redis.store.delete(`${STATE_PREFIX}${state}`);
    await expectInvalid(await callback('owner', { code: AUTH_CODE, shopId: '123', state }));
  });

  it('accepts a state once and rejects the second use', async () => {
    const state = await authorize();
    const first = await callback('owner', { code: AUTH_CODE, shopId: '123', state });
    expect(first.status).toBe(201);
    jest.clearAllMocks();
    await expectInvalid(await callback('owner', { code: AUTH_CODE, shopId: '123', state }));
  });

  it('rejects a state issued to another user and consumes it', async () => {
    const state = await authorize('owner');
    await expectInvalid(await callback('manager', { code: AUTH_CODE, shopId: '123', state }));
    expect(redis.store.size).toBe(0);
  });

  it('rejects a state issued in another organization', async () => {
    const state = await authorize('owner-b', { 'x-test-org': OTHER_ORG });
    await expectInvalid(await callback('owner', { code: AUTH_CODE, shopId: '123', state }));
  });

  it('keeps a state used once invalid even when its callback failed', async () => {
    const state = await authorize();
    adapter.exchangeAuthCode.mockRejectedValueOnce(new ShopeeApiError('/api/v2/auth/token/get', 'error_auth', 'bad'));
    const first = await callback('owner', { code: AUTH_CODE, shopId: '123', state });
    expect(first.status).toBe(502);
    jest.clearAllMocks();
    await expectInvalid(await callback('owner', { code: AUTH_CODE, shopId: '123', state }));
  });
});

describe('a shop held by another organization', () => {
  it('answers 409 and exchanges and writes nothing', async () => {
    const state = await authorize();
    const res = await callback('owner', { code: AUTH_CODE, shopId: HELD_SHOP, state });
    expect(res.status).toBe(409);
    expect((await res.json()).message).toBe('This shop is already connected by another organization');
    expect(prisma.channelConnection.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { channel: SalesChannel.SHOPEE, shopId: HELD_SHOP, organizationId: { not: ORG } },
      }),
    );
    expectNothingExchangedOrWritten();
  });
});

describe('callback validation', () => {
  it.each([
    ['an empty code', { code: '', shopId: '123', state: 'abc' }],
    ['a missing code', { shopId: '123', state: 'abc' }],
    ['an empty state', { code: AUTH_CODE, shopId: '123', state: '' }],
    ['a non-numeric shop id', { code: AUTH_CODE, shopId: '12a', state: 'abc' }],
    ['a missing shop id', { code: AUTH_CODE, state: 'abc' }],
  ])('answers 400 for %s and consumes no state', async (_name, body) => {
    const res = await callback('owner', body);
    expect(res.status).toBe(400);
    expect(redis.getdel).not.toHaveBeenCalled();
    expectNothingExchangedOrWritten();
  });
});

describe('Shopee failures', () => {
  it('answers 502 with the Shopee error code and no secret when the exchange is rejected', async () => {
    const state = await authorize();
    adapter.exchangeAuthCode.mockRejectedValueOnce(
      new ShopeeApiError('/api/v2/auth/token/get', 'error_auth', 'Invalid code [redacted]'),
    );
    const res = await callback('owner', { code: AUTH_CODE, shopId: '123', state });
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).toContain('error_auth');
    expect(text).not.toContain(AUTH_CODE);
    expect(text).not.toContain(PARTNER_KEY);
    expect(text).not.toContain(state);
    expect(prisma.channelConnection.upsert).not.toHaveBeenCalled();
  });

  it('creates the connection with the fallback name when get_shop_info fails', async () => {
    const state = await authorize();
    adapter.getShopName.mockRejectedValueOnce(
      new ShopeeApiError('/api/v2/shop/get_shop_info', 'error_permission', 'denied'),
    );
    const res = await callback('owner', { code: AUTH_CODE, shopId: '4242', state });
    expect(res.status).toBe(201);
    expect((await res.json()).shopName).toBe('Shopee shop 4242');
    expect(prisma.channelConnection.upsert.mock.calls[0][0].create.shopName).toBe('Shopee shop 4242');
  });
});
