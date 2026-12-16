import 'reflect-metadata';
import { AddressInfo } from 'net';
import { ExecutionContext, HttpException, Logger, UnauthorizedException } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.module';
import { CHANNEL_SYNC_QUEUE, ChannelSyncService } from '../channels/channel-sync.service';
import { WebhooksController } from '../channels/channels.controller';
import { CarrierWebhooksController } from '../shipping/shipping.controller';
import { ShippingService } from '../shipping/shipping.service';
import { trustProxySetting } from './login-throttle';
import {
  RATE_LIMIT_REDIS_TIME_LIMIT_MS,
  RATE_LIMITED_MESSAGE,
  RequestRateLimiter,
  WebhookRateLimitGuard,
} from './request-rate-limit';

const LIMITED_BODY = { statusCode: 429, message: RATE_LIMITED_MESSAGE };
const TOKEN_BODY = { statusCode: 401, message: 'Invalid webhook token', error: 'Unauthorized' };
const SIGNATURE_BODY = { statusCode: 401, message: 'Invalid webhook signature', error: 'Unauthorized' };
const HANG_CASE_TIMEOUT_MS = 8000;

function createStore() {
  const counters = new Map<string, { count: number; expiresAt?: number }>();
  const live = (key: string) => {
    const entry = counters.get(key);
    if (entry?.expiresAt !== undefined && entry.expiresAt <= Date.now()) counters.delete(key);
    return counters.get(key);
  };
  return {
    status: 'ready',
    counters,
    seed(key: string, count: number, msLeft = 60000) {
      counters.set(key, { count, expiresAt: Date.now() + msLeft });
    },
    eval: jest.fn(async (script: string, numKeys: number, key: string, windowMs: string | number) => {
      expect(numKeys).toBe(1);
      expect(script).toMatch(/INCR[\s\S]*PTTL[\s\S]*PEXPIRE/);
      const entry = live(key) ?? { count: 0 };
      entry.count += 1;
      counters.set(key, entry);
      let ttl = entry.expiresAt === undefined ? -1 : entry.expiresAt - Date.now();
      if (ttl < 0) {
        entry.expiresAt = Date.now() + Number(windowMs);
        ttl = Number(windowMs);
      }
      return [entry.count, ttl];
    }),
  };
}

const never = <T>() => new Promise<T>(() => undefined);

let app: NestExpressApplication;
let baseUrl: string;
let store: ReturnType<typeof createStore>;
let clientPromise: Promise<unknown>;
let ipSeq = 10;
const queue = {
  get client() {
    return clientPromise;
  },
};
const verifyWebhookSignature = jest.fn(() => false);
const syncService = { getAdapter: jest.fn(() => ({ verifyWebhookSignature })) };
const shippingService = {
  authenticateWebhook: jest.fn(async () => {
    throw new UnauthorizedException('Invalid webhook token');
  }),
};
let warn: jest.SpyInstance;
let logged: unknown[][];

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    controllers: [WebhooksController, CarrierWebhooksController],
    providers: [
      { provide: PrismaService, useValue: {} },
      { provide: ChannelSyncService, useValue: syncService },
      { provide: ShippingService, useValue: shippingService },
      { provide: getQueueToken(CHANNEL_SYNC_QUEUE), useValue: queue },
    ],
  }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true, logger: false });
  app.set('trust proxy', trustProxySetting({}));
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  jest.clearAllMocks();
  store = createStore();
  clientPromise = Promise.resolve(store);
  logged = [];
  for (const level of ['log', 'error', 'debug', 'verbose', 'fatal'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => void logged.push(args));
  }
  warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => void logged.push(args));
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

function nextIp() {
  ipSeq += 1;
  return `203.0.113.${ipSeq}`;
}

const keyOf = (route: string, ip: string) => `ratelimit:webhook:/api/webhooks/${route}:${ip}`;

function post(route: string, ip: string, query = '') {
  return fetch(`${baseUrl}/webhooks/${route}${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ type: 'ORDER_EVENT' }),
    signal: AbortSignal.timeout(6000),
  });
}

async function expectLimited(res: Response, retryAfter?: string) {
  expect(res.status).toBe(429);
  expect(await res.json()).toEqual(LIMITED_BODY);
  const header = res.headers.get('retry-after');
  if (retryAfter) expect(header).toBe(retryAfter);
  expect(Number(header)).toBeGreaterThanOrEqual(1);
  expect(Number(header)).toBeLessThanOrEqual(60);
  expect(header).toMatch(/^\d+$/);
}

async function expectReachedCarrierHandler(res: Response) {
  expect(res.status).toBe(401);
  expect(await res.json()).toEqual(TOKEN_BODY);
  expect(res.headers.get('retry-after')).toBeNull();
}

describe('limit per address and Retry-After', () => {
  it('answers the 121st call in a window with 429 after 120 token checks', async () => {
    const ip = nextIp();
    for (let i = 0; i < 120; i += 1) {
      await expectReachedCarrierHandler(await post('ghn', ip));
    }
    await expectLimited(await post('ghn', ip));
    expect(shippingService.authenticateWebhook).toHaveBeenCalledTimes(120);
  }, 30000);

  it('sends the seconds left in the window rounded up', async () => {
    const ip = nextIp();
    store.seed(keyOf('ghn', ip), 120, 42500);
    await expectLimited(await post('ghn', ip), '43');
  });
});

describe('every public webhook route', () => {
  const marketplace = ['shopee', 'tiktok', 'lazada'];

  it.each([...marketplace, 'ghn', 'ghtk', 'vtp'])(
    '/webhooks/%s refuses a call over 120 before any signature or token check and admits the 120th',
    async (route) => {
      const ip = nextIp();
      store.seed(keyOf(route, ip), 120);
      await expectLimited(await post(route, ip));
      expect(verifyWebhookSignature).not.toHaveBeenCalled();
      expect(shippingService.authenticateWebhook).not.toHaveBeenCalled();

      const other = nextIp();
      store.seed(keyOf(route, other), 119);
      const res = await post(route, other);
      expect(res.status).toBe(401);
      if (route === 'tiktok') expect(await res.text()).toBe('');
      else expect(await res.json()).toEqual(marketplace.includes(route) ? SIGNATURE_BODY : TOKEN_BODY);
    },
  );
});

describe('separate counters and window end', () => {
  it('limits one address on one route only, until the window ends', async () => {
    const ip = nextIp();
    store.seed(keyOf('ghn', ip), 120);
    await expectLimited(await post('ghn', ip));
    await expectReachedCarrierHandler(await post('ghtk', ip));
    await expectReachedCarrierHandler(await post('ghn', nextIp()));

    store.counters.get(keyOf('ghn', ip))!.expiresAt = Date.now() - 1;
    await expectReachedCarrierHandler(await post('ghn', ip));
    expect(store.counters.get(keyOf('ghn', ip))?.count).toBe(1);
  });
});

describe('counter key', () => {
  it('holds the matched route and the address, never the query or its token', async () => {
    const secret = 'S3cr3tT0ken';
    const res = await post('ghn', '203.0.113.7', `?token=${secret}&x=1`);
    const text = await res.text();

    expect(store.eval).toHaveBeenCalledTimes(1);
    expect(store.eval).toHaveBeenCalledWith(expect.any(String), 1, keyOf('ghn', '203.0.113.7'), 60000);
    await post('ghn', '203.0.113.7');
    expect(store.eval.mock.calls[1][2]).toBe(keyOf('ghn', '203.0.113.7'));
    expect(store.counters.get(keyOf('ghn', '203.0.113.7'))?.count).toBe(2);

    const headers = JSON.stringify([...res.headers.entries()]);
    for (const seen of [JSON.stringify(store.eval.mock.calls), text, headers, JSON.stringify(logged)]) {
      expect(seen).not.toContain(secret);
    }
  });
});

describe('request without a client address', () => {
  it.each([
    ['undefined', undefined],
    ['empty', ''],
  ])('refuses an %s address with Retry-After 60 and no store call', async (_label, ip) => {
    const setHeader = jest.fn();
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({ ip, route: { path: '/api/webhooks/ghn' } }),
        getResponse: () => ({ setHeader }),
      }),
      getClass: () => CarrierWebhooksController,
      getHandler: () => CarrierWebhooksController.prototype.ghnWebhook,
    } as unknown as ExecutionContext;
    const guard = new WebhookRateLimitGuard(queue as unknown as Queue);

    const err = await guard.canActivate(context).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
    expect((err as HttpException).getResponse()).toBe(RATE_LIMITED_MESSAGE);
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '60');
    expect(store.eval).not.toHaveBeenCalled();
  });
});

describe('fail open while the store is unavailable', () => {
  it('lets the call through when the store fails, logging only the error name', async () => {
    const message = 'connect ECONNREFUSED 10.1.2.3:6379';
    clientPromise = Promise.resolve({ status: 'ready', eval: () => Promise.reject(new Error(message)) });
    const ip = nextIp();

    await expectReachedCarrierHandler(await post('ghn', ip));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Rate limit store unavailable: Error');
    for (const secret of [message, 'ECONNREFUSED', '10.1.2.3', ip]) {
      expect(JSON.stringify(logged)).not.toContain(secret);
    }
  });

  it.each([
    ['the store call', () => Promise.resolve({ status: 'ready', eval: () => never() })],
    ['the wait for the client', () => never()],
  ])(
    'lets the call through after the 2 s limit when %s never settles',
    async (_label, client) => {
      clientPromise = client();
      const started = Date.now();

      await expectReachedCarrierHandler(await post('ghn', nextIp()));

      expect(Date.now() - started).toBeGreaterThanOrEqual(RATE_LIMIT_REDIS_TIME_LIMIT_MS - 50);
      expect(Date.now() - started).toBeLessThan(4000);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('Rate limit store unavailable: timed out');
    },
    HANG_CASE_TIMEOUT_MS,
  );

  it('leaves no timer pending after giving up at the time limit or answering in time', async () => {
    jest.useFakeTimers();
    const hanging = new RequestRateLimiter({ client: never() } as unknown as Queue, new Logger('test'));
    const result = hanging.consume('ratelimit:webhook:test', 120, 60);
    await jest.advanceTimersByTimeAsync(RATE_LIMIT_REDIS_TIME_LIMIT_MS);
    await expect(result).resolves.toEqual({ limited: false });
    expect(jest.getTimerCount()).toBe(0);

    const answering = new RequestRateLimiter({ client: Promise.resolve(store) } as unknown as Queue, new Logger('test'));
    await expect(answering.consume('ratelimit:webhook:test', 120, 60)).resolves.toEqual({ limited: false });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('sends no command while the client is not ready', async () => {
    const reconnecting = { status: 'reconnecting', eval: jest.fn() };
    clientPromise = Promise.resolve(reconnecting);
    const started = Date.now();

    await expectReachedCarrierHandler(await post('ghn', nextIp()));

    expect(Date.now() - started).toBeLessThan(1000);
    expect(reconnecting.eval).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Rate limit store unavailable: not ready');
  });
});
