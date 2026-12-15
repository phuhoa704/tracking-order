import 'reflect-metadata';
import { ExecutionContext, INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { ConnectionStatus, Prisma, Role, SalesChannel } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { JwtAuthGuard } from '../auth/auth.decorators';
import { RolesGuard } from '../auth/roles.guard';
import { CryptoService } from './crypto.service';
import { CHANNEL_SYNC_QUEUE } from './channel-sync.service';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { TikTokApiError } from './adapters/tiktok-client';
import { TikTokOAuthController, TikTokOAuthService } from './tiktok-oauth.controller';

type Row = Record<string, any>;

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const STATE_PREFIX = 'oauth:tiktok:state:';
const AUTHORIZE_BASE = 'https://services.tiktokshop.com/open/authorize?service_id=svc-test&state=';
const AUTH_HOST = 'https://auth.tiktok-shops.com/';
const API_HOST = 'https://open-api.tiktokglobalshop.com/';
const TOKEN_PATH = '/api/v2/token/get';
const SHOPS_PATH = '/authorization/202309/shops';
const APP_SECRET = 'tt-app-secret-value';
const CREDENTIALS = { TIKTOK_APP_KEY: 'tt-app-key', TIKTOK_APP_SECRET: APP_SECRET, TIKTOK_SERVICE_ID: 'svc-test' };
const AUTH_CODE = 'code-1';
const VN_SHOP_ID = '7495000000000000001';
const INVALID_STATE_MESSAGE = 'TikTok authorization expired or invalid. Start again from Channels.';
const NOT_CONFIGURED_MESSAGE = 'TikTok Shop credentials are not configured';
const SERVICE_ID_MESSAGE = 'TikTok Shop service id is not configured';
const CODE_USED_MESSAGE = 'TikTok authorization code expired or already used. Start again from Channels.';
const NOT_VIETNAMESE_MESSAGE = 'Only Vietnamese TikTok shops can be connected';
const HELD_MESSAGE = 'This shop is already connected by another organization';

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

const TOKEN_ANSWER = {
  code: 0,
  data: {
    access_token: 'acc-1',
    access_token_expire_in: 1893456000,
    refresh_token: 'ref-1',
    refresh_token_expire_in: 1924992000,
    seller_base_region: 'VN',
    user_type: 0,
  },
  request_id: 'r1',
};
const GB_SHOP = { id: '7000000000000000001', name: 'Shop GB', region: 'GB' };
const VN_SHOP = { id: VN_SHOP_ID, name: 'Shop VN', region: 'VN', seller_type: 'LOCAL', cipher: 'ROW_c1' };

function configOf(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
  } as unknown as ConfigService;
}

function shopsAnswer(shops: unknown[]) {
  return { code: 0, data: { shops }, message: 'Success', request_id: 'r2' };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

interface StoredValue {
  value: string;
  args: unknown[];
}

interface TikTokCall {
  url: URL;
  init: RequestInit;
}

// Shared order of Redis and TikTok calls, so the state is proven consumed before any TikTok call.
const events: string[] = [];
const tiktokCalls: TikTokCall[] = [];
let tokenReply: () => Response;
let shopsReply: () => Response;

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
      events.push('getdel');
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
      findFirst: jest.fn(async (): Promise<Row | null> => null),
      upsert: jest.fn(async (args: Row) => pick({ id: 'conn-live', ...args.create }, args.select)),
    },
  };
}

interface TestApp {
  app: INestApplication;
  baseUrl: string;
  prisma: ReturnType<typeof createPrisma>;
  redis: ReturnType<typeof createRedis>;
}

async function createApp(values: Record<string, string | undefined>): Promise<TestApp> {
  const prisma = createPrisma();
  const redis = createRedis();
  const moduleRef = await Test.createTestingModule({
    controllers: [TikTokOAuthController],
    providers: [
      TikTokOAuthService,
      RolesGuard,
      { provide: PrismaService, useValue: prisma },
      { provide: CryptoService, useValue: { encrypt: (v: string) => `enc(${v})`, decrypt: (v: string) => v } },
      { provide: TikTokShopAdapter, useValue: new TikTokShopAdapter(configOf(values)) },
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

  const app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  return { app, baseUrl: `http://127.0.0.1:${app.getHttpServer().address().port}/api`, prisma, redis };
}

const originalFetch = global.fetch;
let fetchSpy: jest.SpyInstance;
let spies: jest.SpyInstance[] = [];
let logLines: string[];
let main: TestApp;

function stubFetchAndLogger() {
  fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!href.startsWith(AUTH_HOST) && !href.startsWith(API_HOST)) return originalFetch(input, init);
    const url = new URL(href);
    tiktokCalls.push({ url, init: init ?? {} });
    events.push(`fetch:${url.pathname}`);
    if (url.pathname === TOKEN_PATH) return tokenReply();
    if (url.pathname === SHOPS_PATH) return shopsReply();
    return jsonResponse({ code: 404, message: 'unexpected path' }, 404);
  });
  spies = [fetchSpy];
  for (const level of ['log', 'warn', 'error'] as const) {
    const spy = jest.spyOn(Logger.prototype as unknown as Record<string, (...args: unknown[]) => void>, level).mockImplementation((message: unknown, ...rest: unknown[]) => {
      logLines.push([message, ...rest].map(String).join(' '));
    });
    spies.push(spy);
  }
}

beforeAll(async () => {
  main = await createApp(CREDENTIALS);
});

afterAll(async () => {
  await main.app.close();
});

beforeEach(() => {
  jest.clearAllMocks();
  main.redis.store.clear();
  events.length = 0;
  tiktokCalls.length = 0;
  logLines = [];
  tokenReply = () => jsonResponse(TOKEN_ANSWER);
  shopsReply = () => jsonResponse(shopsAnswer([GB_SHOP, VN_SHOP]));
  stubFetchAndLogger();
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

function call(target: TestApp, user: string, path: string, body?: Row, headers: Record<string, string> = {}) {
  return originalFetch(`${target.baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': user, ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function authorize(user = 'owner', headers: Record<string, string> = {}): Promise<string> {
  const res = await call(main, user, '/channels/tiktok/authorize', undefined, headers);
  expect(res.status).toBe(201);
  const { url } = await res.json();
  return String(url).slice(AUTHORIZE_BASE.length);
}

function callback(user: string, body: Row, headers: Record<string, string> = {}) {
  return call(main, user, '/channels/tiktok/callback', body, headers);
}

function expectNoTikTokCallOrWrite(target: TestApp = main) {
  expect(tiktokCalls).toEqual([]);
  expect(target.prisma.channelConnection.findFirst).not.toHaveBeenCalled();
  expect(target.prisma.channelConnection.upsert).not.toHaveBeenCalled();
}

function expectNoSecret(text: string, state: string) {
  for (const secret of [APP_SECRET, AUTH_CODE, state, 'acc-1', 'ref-1']) expect(text).not.toContain(secret);
}

describe('starting the TikTok authorization', () => {
  it.each(MANAGERS)('returns the seller authorization link and stores a one-time state for %s', async (user) => {
    const res = await call(main, user, '/channels/tiktok/authorize');
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(Object.keys(body)).toEqual(['url']);
    const state = String(body.url).slice(AUTHORIZE_BASE.length);
    expect(state).toMatch(/^[0-9a-f]{64}$/);
    expect(body.url).toBe(`${AUTHORIZE_BASE}${state}`);

    const stored = main.redis.store.get(`${STATE_PREFIX}${state}`);
    expect(stored).toBeDefined();
    expect(JSON.parse(stored!.value)).toEqual({ organizationId: ORG, userId: user });
    expect(stored!.args).toEqual(['EX', 600, 'NX']);
    expect(tiktokCalls).toEqual([]);
  });

  it('issues a different state on every call', async () => {
    const first = await authorize();
    const second = await authorize();
    expect(first).not.toBe(second);
    expect(main.redis.store.size).toBe(2);
    expect(tiktokCalls).toEqual([]);
  });
});

describe('roles', () => {
  async function expectRefused(user: string, headers: Record<string, string> = {}) {
    const state = await authorize('owner');
    main.redis.set.mockClear();

    const start = await call(main, user, '/channels/tiktok/authorize', undefined, headers);
    expect(start.status).toBe(403);
    const finish = await callback(user, { code: AUTH_CODE, state }, headers);
    expect(finish.status).toBe(403);

    expect(main.redis.set).not.toHaveBeenCalled();
    expect(main.redis.getdel).not.toHaveBeenCalled();
    expect(main.redis.store.has(`${STATE_PREFIX}${state}`)).toBe(true);
    expectNoTikTokCallOrWrite();
  }

  it.each(STAFF)('answers 403 to %s on both endpoints and stores, consumes and writes nothing', async (user) => {
    await expectRefused(user);
  });

  it('answers 403 when the token says OWNER but the membership is Order staff', async () => {
    await expectRefused('order-staff', { 'x-test-token-role': 'OWNER' });
  });

  it('answers 403 when the token says OWNER but the user has no membership', async () => {
    await expectRefused('no-member');
  });
});

describe('configuration', () => {
  it('answers 400 on both endpoints without key and secret and touches neither Redis, TikTok nor the database', async () => {
    const bare = await createApp({ TIKTOK_APP_KEY: '', TIKTOK_APP_SECRET: '', TIKTOK_SERVICE_ID: 'svc-test' });
    try {
      const start = await call(bare, 'owner', '/channels/tiktok/authorize');
      expect(start.status).toBe(400);
      expect((await start.json()).message).toBe(NOT_CONFIGURED_MESSAGE);

      const finish = await call(bare, 'owner', '/channels/tiktok/callback', { code: AUTH_CODE, state: 'abc' });
      expect(finish.status).toBe(400);
      expect((await finish.json()).message).toBe(NOT_CONFIGURED_MESSAGE);

      expect(bare.redis.set).not.toHaveBeenCalled();
      expect(bare.redis.getdel).not.toHaveBeenCalled();
      expectNoTikTokCallOrWrite(bare);
    } finally {
      await bare.app.close();
    }
  });

  it('answers 400 to authorize without the service id and stores no state', async () => {
    const noService = await createApp({ ...CREDENTIALS, TIKTOK_SERVICE_ID: '' });
    try {
      const res = await call(noService, 'owner', '/channels/tiktok/authorize');
      expect(res.status).toBe(400);
      expect((await res.json()).message).toBe(SERVICE_ID_MESSAGE);
      expect(noService.redis.set).not.toHaveBeenCalled();
      expect(noService.redis.store.size).toBe(0);
      expect(tiktokCalls).toEqual([]);
    } finally {
      await noService.app.close();
    }
  });
});

describe('completing the TikTok authorization', () => {
  it.each(MANAGERS)('connects the Vietnamese shop with encrypted tokens for %s', async (user) => {
    const state = await authorize(user);
    events.length = 0;
    let exchangeAt = 0;
    tokenReply = () => {
      exchangeAt = Date.now();
      return jsonResponse(TOKEN_ANSWER);
    };
    const sentAt = Date.now();
    const res = await callback(user, { code: AUTH_CODE, state });
    expect(res.status).toBe(201);

    expect(events).toEqual(['getdel', `fetch:${TOKEN_PATH}`, `fetch:${SHOPS_PATH}`]);
    expect(main.redis.getdel).toHaveBeenCalledWith(`${STATE_PREFIX}${state}`);

    const [token, shops] = tiktokCalls;
    expect(token.url.origin + token.url.pathname).toBe(`https://auth.tiktok-shops.com${TOKEN_PATH}`);
    expect(token.init.method).toBe('GET');
    expect(token.url.searchParams.get('auth_code')).toBe(AUTH_CODE);
    expect(token.url.searchParams.get('grant_type')).toBe('authorized_code');

    expect(shops.url.origin + shops.url.pathname).toBe(`https://open-api.tiktokglobalshop.com${SHOPS_PATH}`);
    expect(shops.init.method).toBe('GET');
    expect((shops.init.headers as Record<string, string>)['x-tts-access-token']).toBe('acc-1');
    expect(shops.url.searchParams.has('shop_cipher')).toBe(false);

    const args = main.prisma.channelConnection.upsert.mock.calls[0][0];
    expect(args.where).toEqual({
      organizationId_channel_shopId: { organizationId: ORG, channel: SalesChannel.TIKTOK_SHOP, shopId: VN_SHOP_ID },
    });
    const authorizedAt = args.update.lastAuthorizedAt;
    expect(authorizedAt).toBeInstanceOf(Date);
    expect(authorizedAt.getTime()).toBeGreaterThanOrEqual(sentAt);
    expect(authorizedAt.getTime()).toBeLessThanOrEqual(exchangeAt);
    expect(args.create.lastAuthorizedAt).toEqual(authorizedAt);
    const written = {
      shopName: 'Shop VN',
      isSandbox: false,
      status: ConnectionStatus.CONNECTED,
      accessTokenEnc: 'enc(acc-1)',
      refreshTokenEnc: 'enc(ref-1)',
      tokenExpiresAt: new Date(1893456000000),
      refreshTokenExpiresAt: new Date(1924992000000),
      lastAuthorizedAt: authorizedAt,
    };
    expect(args.update).toEqual(written);
    expect(args.create).toEqual({
      ...written,
      organizationId: ORG,
      channel: SalesChannel.TIKTOK_SHOP,
      shopId: VN_SHOP_ID,
    });

    const body = await res.json();
    expect(body).toEqual({
      id: 'conn-live',
      channel: 'TIKTOK_SHOP',
      shopId: VN_SHOP_ID,
      shopName: 'Shop VN',
      status: 'CONNECTED',
      isSandbox: false,
      tokenExpiresAt: '2030-01-01T00:00:00.000Z',
    });
    expectNoSecret(JSON.stringify(body), state);
    expect(main.redis.store.size).toBe(0);
  });
});

describe('Vietnamese shops only', () => {
  it.each([
    ['only a GB shop', [GB_SHOP]],
    ['no shop', []],
  ])('answers 400 for %s and writes nothing', async (_label, shops) => {
    shopsReply = () => jsonResponse(shopsAnswer(shops));
    const state = await authorize();
    const res = await callback('owner', { code: AUTH_CODE, state });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(JSON.parse(text).message).toBe(NOT_VIETNAMESE_MESSAGE);
    expectNoSecret(text, state);
    expect(main.prisma.channelConnection.findFirst).not.toHaveBeenCalled();
    expect(main.prisma.channelConnection.upsert).not.toHaveBeenCalled();
  });

  it('answers 502 for two Vietnamese shops and writes nothing', async () => {
    shopsReply = () =>
      jsonResponse(shopsAnswer([VN_SHOP, { id: '7495000000000000002', name: 'Second VN', region: 'vn' }]));
    const state = await authorize();
    const res = await callback('owner', { code: AUTH_CODE, state });
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text).message).toBe('TikTok Shop authorization failed: more than one Vietnamese shop');
    expectNoSecret(text, state);
    expect(main.prisma.channelConnection.findFirst).not.toHaveBeenCalled();
    expect(main.prisma.channelConnection.upsert).not.toHaveBeenCalled();
  });
});

describe('invalid states', () => {
  async function expectInvalid(res: Response) {
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe(INVALID_STATE_MESSAGE);
    expectNoTikTokCallOrWrite();
  }

  it('rejects an unknown state', async () => {
    await expectInvalid(await callback('owner', { code: AUTH_CODE, state: 'f'.repeat(64) }));
  });

  it('rejects an expired state', async () => {
    const state = await authorize();
    main.redis.store.delete(`${STATE_PREFIX}${state}`);
    await expectInvalid(await callback('owner', { code: AUTH_CODE, state }));
  });

  it('accepts a state once and rejects the second use', async () => {
    const state = await authorize();
    const first = await callback('owner', { code: AUTH_CODE, state });
    expect(first.status).toBe(201);
    jest.clearAllMocks();
    tiktokCalls.length = 0;
    await expectInvalid(await callback('owner', { code: AUTH_CODE, state }));
  });

  it('rejects a state issued to another user and consumes it', async () => {
    const state = await authorize('owner');
    await expectInvalid(await callback('manager', { code: AUTH_CODE, state }));
    expect(main.redis.store.size).toBe(0);
  });

  it('rejects a state issued in another organization', async () => {
    const state = await authorize('owner-b', { 'x-test-org': OTHER_ORG });
    await expectInvalid(await callback('owner', { code: AUTH_CODE, state }));
  });

  it('keeps a state used once invalid even when its callback failed at TikTok', async () => {
    tokenReply = () => jsonResponse({ code: 36009004, message: 'Invalid credentials', request_id: 'r3' });
    const state = await authorize();
    const first = await callback('owner', { code: AUTH_CODE, state });
    expect(first.status).toBe(502);
    jest.clearAllMocks();
    tiktokCalls.length = 0;
    await expectInvalid(await callback('owner', { code: AUTH_CODE, state }));
  });
});

describe('callback validation', () => {
  it.each([
    ['an empty code', { code: '', state: 'abc' }],
    ['a missing code', { state: 'abc' }],
    ['an empty state', { code: AUTH_CODE, state: '' }],
    ['a missing state', { code: AUTH_CODE }],
    ['a code longer than 512 characters', { code: 'c'.repeat(513), state: 'abc' }],
    ['a state longer than 512 characters', { code: AUTH_CODE, state: 's'.repeat(513) }],
  ])('answers 400 for %s and consumes no state', async (_name, body) => {
    const res = await callback('owner', body);
    expect(res.status).toBe(400);
    expect(main.redis.getdel).not.toHaveBeenCalled();
    expectNoTikTokCallOrWrite();
  });
});

describe('a shop held by another organization', () => {
  it('answers 409 and writes nothing', async () => {
    main.prisma.channelConnection.findFirst.mockResolvedValueOnce({ id: 'conn-held' });
    const state = await authorize();
    const res = await callback('owner', { code: AUTH_CODE, state });
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(JSON.parse(text).message).toBe(HELD_MESSAGE);
    expectNoSecret(text, state);
    expect(main.prisma.channelConnection.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { channel: SalesChannel.TIKTOK_SHOP, shopId: VN_SHOP_ID, organizationId: { not: ORG } },
      }),
    );
    expect(main.prisma.channelConnection.upsert).not.toHaveBeenCalled();
  });

  it('answers 409 when the connection write hits the unique shop key', async () => {
    main.prisma.channelConnection.upsert.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`channel`,`shopId`)', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    const state = await authorize();
    const res = await callback('owner', { code: AUTH_CODE, state });
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(JSON.parse(text).message).toBe(HELD_MESSAGE);
    expectNoSecret(text, state);
  });
});

describe('TikTok failures', () => {
  async function failedCallback(expectedStatus: number, expectedMessage: string) {
    const state = await authorize();
    const res = await callback('owner', { code: AUTH_CODE, state });
    expect(res.status).toBe(expectedStatus);
    const text = await res.text();
    expect(JSON.parse(text).message).toBe(expectedMessage);
    expectNoSecret(text, state);
    expect(main.prisma.channelConnection.upsert).not.toHaveBeenCalled();
    for (const line of logLines) {
      expectNoSecret(line, state);
      expect(line).not.toContain('https://');
      expect(line).not.toContain('app_secret');
    }
    return state;
  }

  it('answers 400 when TikTok refuses the code as used or expired', async () => {
    tokenReply = () => jsonResponse({ code: 36004004, message: 'Invalid auth code', request_id: 'r9' });
    await failedCallback(400, CODE_USED_MESSAGE);
    expect(tiktokCalls.map((c) => c.url.pathname)).toEqual([TOKEN_PATH]);
    expect(logLines).toEqual(['TikTok authorization failed: 36004004 (request r9)']);
  });

  it.each([
    ['the token call answers 36009004', () => jsonResponse({ code: 36009004, message: `bad ${APP_SECRET}`, request_id: 'r4' }), '36009004'],
    ['the token call answers HTTP 500 without JSON', () => new Response('upstream down', { status: 500 }), 'http_500'],
  ])('answers 502 when %s and skips the shops call', async (_label, reply, code) => {
    tokenReply = reply;
    await failedCallback(502, `TikTok Shop authorization failed: ${code}`);
    expect(tiktokCalls.map((c) => c.url.pathname)).toEqual([TOKEN_PATH]);
  });

  it('answers 502 when the shops call answers 105005', async () => {
    shopsReply = () => jsonResponse({ code: 105005, message: 'Access denied', request_id: 'r5' });
    await failedCallback(502, 'TikTok Shop authorization failed: 105005');
    expect(tiktokCalls.map((c) => c.url.pathname)).toEqual([TOKEN_PATH, SHOPS_PATH]);
  });

  it('answers 502 invalid_response when the shops answer has no shops array', async () => {
    shopsReply = () => jsonResponse({ code: 0, data: {} });
    await failedCallback(502, 'TikTok Shop authorization failed: invalid_response');
  });
});

describe('shop names and ids', () => {
  async function connectWith(shops: unknown[]) {
    shopsReply = () => jsonResponse(shopsAnswer(shops));
    const state = await authorize();
    const res = await callback('owner', { code: AUTH_CODE, state });
    expect(res.status).toBe(201);
    return res.json();
  }

  it.each([
    ['blank', { id: VN_SHOP_ID, name: '   ', region: 'VN' }],
    ['missing', { id: VN_SHOP_ID, region: 'VN' }],
  ])('names a shop with a %s name after its id', async (_label, shop) => {
    const body = await connectWith([shop]);
    expect(body.shopName).toBe(`TikTok Shop ${VN_SHOP_ID}`);
    expect(main.prisma.channelConnection.upsert.mock.calls[0][0].create.shopName).toBe(`TikTok Shop ${VN_SHOP_ID}`);
  });

  it('stores a name with a line break on one line', async () => {
    const body = await connectWith([{ id: VN_SHOP_ID, name: 'Shop\nVN', region: 'VN' }]);
    expect(body.shopName).toBe('Shop VN');
  });

  it('ignores entries without a string id', async () => {
    const body = await connectWith([
      { id: 7495, name: 'Numeric id', region: 'VN' },
      { name: 'No id', region: 'VN' },
      { id: '  ', name: 'Blank id', region: 'VN' },
      VN_SHOP,
    ]);
    expect(body.shopId).toBe(VN_SHOP_ID);
    expect(body.shopName).toBe('Shop VN');
  });
});

describe('TikTokShopAdapter.exchangeAuthCode', () => {
  function expectQuietLogs() {
    for (const line of logLines) {
      for (const secret of [AUTH_CODE, AUTH_CODE.slice(0, 6), 'acc-1', 'ref-1', 'app_secret', 'https://', 'tt_access_', 'tt_refresh_']) {
        expect(line).not.toContain(secret);
      }
    }
  }

  it('exchanges the code on the token server when key and secret are set', async () => {
    const adapter = new TikTokShopAdapter(configOf(CREDENTIALS));
    const tokens = await adapter.exchangeAuthCode(AUTH_CODE);

    expect(tiktokCalls).toHaveLength(1);
    const [token] = tiktokCalls;
    expect(token.init.method).toBe('GET');
    expect(token.url.origin + token.url.pathname).toBe(`https://auth.tiktok-shops.com${TOKEN_PATH}`);
    expect(token.url.searchParams.get('auth_code')).toBe(AUTH_CODE);
    expect(tokens.accessToken).toBe('acc-1');
    expect(tokens.refreshToken).toBe('ref-1');
    expect(tokens.expiresAt).toEqual(new Date(1893456000000));
    expect(tokens.refreshExpiresAt).toEqual(new Date(1924992000000));
    expect(tokens.accessToken).not.toMatch(/^tt_access_/);
    expect(tokens.refreshToken).not.toMatch(/^tt_refresh_/);
    expectQuietLogs();
  });

  it('rejects with TikTokApiError when TikTok refuses the code', async () => {
    tokenReply = () => jsonResponse({ code: 36004004, message: 'Invalid auth code', request_id: 'r9' });
    const adapter = new TikTokShopAdapter(configOf(CREDENTIALS));
    await expect(adapter.exchangeAuthCode(AUTH_CODE)).rejects.toBeInstanceOf(TikTokApiError);
    expectQuietLogs();
  });

  it('answers sandbox tokens without calling TikTok when key and secret are blank', async () => {
    const adapter = new TikTokShopAdapter(configOf({}));
    const tokens = await adapter.exchangeAuthCode(AUTH_CODE);

    expect(tokens.accessToken).toMatch(/^tt_access_/);
    expect(tokens.refreshToken).toMatch(/^tt_refresh_/);
    expect(tokens.shopId).toBe('7495102883');
    expect(tokens).not.toHaveProperty('refreshExpiresAt');
    const refreshed = await adapter.refreshAccessToken('ref-1', VN_SHOP_ID);
    expect(refreshed.accessToken).toMatch(/^tt_access_/);
    expect(refreshed).not.toHaveProperty('refreshExpiresAt');
    expect(adapter.sandboxConnectTokens(VN_SHOP_ID)).not.toHaveProperty('refreshExpiresAt');
    expect(fetchSpy).not.toHaveBeenCalled();
    expectQuietLogs();
  });
});
