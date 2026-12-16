import 'reflect-metadata';
import { createHash } from 'crypto';
import { AddressInfo } from 'net';
import { HttpException, Logger, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test, TestingModule } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import * as bcrypt from 'bcryptjs';
import { Role } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { CHANNEL_SYNC_QUEUE } from '../channels/channel-sync.service';
import { AuthController, DUMMY_PASSWORD_HASH, PASSWORD_HASH_COST } from './auth.module';
import {
  LOGIN_THROTTLE_REDIS_TIME_LIMIT_MS,
  LOGIN_THROTTLED_MESSAGE,
  LOGIN_UNAVAILABLE_MESSAGE,
  LoginThrottleService,
  trustProxySetting,
} from './login-throttle';

const USER_EMAIL = 'owner@shop.test';
const USER_PASSWORD = 'right-password';
const WRONG_PASSWORD = 'wrong-password';
const UNKNOWN_EMAIL = 'ghost@shop.test';
const INACTIVE_EMAIL = 'former@shop.test';
const JWT_SECRET = 'login-throttle-test-secret';
const THROTTLED_BODY = { statusCode: 429, message: LOGIN_THROTTLED_MESSAGE };
const UNAVAILABLE_BODY = { statusCode: 503, message: LOGIN_UNAVAILABLE_MESSAGE };
const HANG_CASE_TIMEOUT_MS = 6000;

interface Counter {
  count: number;
  ttl?: number;
}

interface ExpireCall {
  key: string;
  ttl: number;
  count: number;
}

function createRedis() {
  const store = new Map<string, Counter>();
  const expires: ExpireCall[] = [];
  return {
    store,
    expires,
    eval: jest.fn(async (script: string, numKeys: number, key: string, ttl: number, extendAt: number) => {
      expect(numKeys).toBe(1);
      expect(script).toMatch(/INCR/);
      const entry = store.get(key) ?? { count: 0 };
      entry.count += 1;
      if (entry.count === 1 || entry.count === Number(extendAt)) {
        entry.ttl = Number(ttl);
        expires.push({ key, ttl: Number(ttl), count: entry.count });
      }
      store.set(key, entry);
      return entry.count;
    }),
    del: jest.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
  };
}

function createPrisma(passwordHash: string) {
  const org = { id: 'org-1', name: 'Shop', slug: 'shop' };
  const user = {
    id: 'user-1',
    email: USER_EMAIL,
    passwordHash,
    fullName: 'Owner',
    phone: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    isActive: true,
    memberships: [{ organizationId: org.id, role: Role.OWNER, organization: org }],
  };
  const inactiveUser = { ...user, id: 'user-2', email: INACTIVE_EMAIL, isActive: false };
  const users = new Map([
    [USER_EMAIL, user],
    [INACTIVE_EMAIL, inactiveUser],
  ]);
  return {
    user: {
      findUnique: jest.fn(async (args: { where: { email: string } }) => users.get(args.where.email) ?? null),
    },
  };
}

function emailKey(email: string) {
  return `auth:login:email:${createHash('sha256').update(email).digest('hex')}`;
}

let app: NestExpressApplication;
let baseUrl: string;
let redis: ReturnType<typeof createRedis>;
let prisma: ReturnType<typeof createPrisma>;
let throttle: LoginThrottleService;
let moduleRef: TestingModule;
let queue: { client: Promise<unknown> };
let ipSeq = 0;

beforeAll(async () => {
  redis = createRedis();
  prisma = createPrisma(await bcrypt.hash(USER_PASSWORD, 4));
  queue = { client: Promise.resolve(redis) };

  moduleRef = await Test.createTestingModule({
    controllers: [AuthController],
    providers: [
      LoginThrottleService,
      { provide: PrismaService, useValue: prisma },
      { provide: JwtService, useValue: new JwtService({ secret: JWT_SECRET }) },
      { provide: getQueueToken(CHANNEL_SYNC_QUEUE), useValue: queue },
    ],
  }).compile();

  throttle = moduleRef.get(LoginThrottleService);
  app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
  app.set('trust proxy', trustProxySetting({}));
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  redis.store.clear();
  redis.expires.length = 0;
  queue.client = Promise.resolve(redis);
});

afterEach(() => {
  queue.client = Promise.resolve(redis);
});

afterEach(() => jest.restoreAllMocks());

function nextIp() {
  ipSeq += 1;
  return `198.51.100.${ipSeq}`;
}

function login(email: string, password: string, ip: string, signal?: AbortSignal) {
  return fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ email, password }),
    signal,
  });
}

function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return undefined;
}

function expectHttpError(err: unknown, status: number, message: string) {
  expect(err).toBeInstanceOf(HttpException);
  expect((err as HttpException).getStatus()).toBe(status);
  expect((err as HttpException).getResponse()).toBe(message);
}

async function failTimes(email: string, times: number, ip: string) {
  for (let i = 0; i < times; i += 1) {
    const res = await login(email, WRONG_PASSWORD, ip);
    expect(res.status).toBe(401);
  }
}

describe('sign-in lockout per email', () => {
  it('refuses the right password after 5 failures without looking up the user or checking the password', async () => {
    const ip = nextIp();
    await failTimes(USER_EMAIL, 5, ip);
    const lookups = prisma.user.findUnique.mock.calls.length;
    const compare = jest.spyOn(bcrypt, 'compare');

    const res = await login(USER_EMAIL, USER_PASSWORD, ip);

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual(THROTTLED_BODY);
    expect(prisma.user.findUnique.mock.calls.length).toBe(lookups);
    expect(compare).not.toHaveBeenCalled();
  });

  it('answers an email with no account exactly as an existing one', async () => {
    const ip = nextIp();
    await failTimes(UNKNOWN_EMAIL, 2, ip);
    await failTimes('Ghost@Shop.test', 2, ip);
    await failTimes('GHOST@SHOP.TEST', 1, ip);

    const res = await login('gHoSt@shop.test', USER_PASSWORD, ip);

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual(THROTTLED_BODY);
    expect([...redis.store.keys()].filter((k) => k.startsWith('auth:login:email:'))).toEqual([emailKey(UNKNOWN_EMAIL)]);
  });

  it('counts an email with surrounding spaces and other letter case under the same key', async () => {
    await throttle.checkEmail('  Ghost@Shop.TEST ');
    await throttle.checkEmail(UNKNOWN_EMAIL);

    expect(redis.store.get(emailKey(UNKNOWN_EMAIL))?.count).toBe(2);
    expect(redis.store.size).toBe(1);
  });

  it('clears the count on a successful sign-in', async () => {
    const ip = nextIp();
    await failTimes(USER_EMAIL, 4, ip);

    const ok = await login(USER_EMAIL, USER_PASSWORD, ip);
    expect(ok.status).toBe(201);
    const body = await ok.json();
    expect(body.user.email).toBe(USER_EMAIL);
    expect(body.organization.id).toBe('org-1');
    expect(new JwtService({ secret: JWT_SECRET }).verify(body.accessToken)).toMatchObject({ userId: 'user-1' });
    expect(redis.store.has(emailKey(USER_EMAIL))).toBe(false);

    await failTimes(USER_EMAIL, 5, ip);
    const res = await login(USER_EMAIL, USER_PASSWORD, ip);
    expect(res.status).toBe(429);
  });
});

describe('counter expiry and keys', () => {
  it('expires the email counter 900 s after its first attempt and again at its 5th, and the IP counter after 60 s', async () => {
    const ip = nextIp();
    await failTimes(UNKNOWN_EMAIL, 5, ip);
    await login(UNKNOWN_EMAIL, WRONG_PASSWORD, ip);

    expect(redis.expires).toEqual([
      { key: `auth:login:ip:${ip}`, ttl: 60, count: 1 },
      { key: emailKey(UNKNOWN_EMAIL), ttl: 900, count: 1 },
      { key: emailKey(UNKNOWN_EMAIL), ttl: 900, count: 5 },
    ]);
  });

  it('stores only the address and the email hash in key names', async () => {
    const ip = nextIp();
    await login(USER_EMAIL, WRONG_PASSWORD, ip);

    const keys = [...redis.store.keys()].sort();
    expect(keys).toEqual([emailKey(USER_EMAIL), `auth:login:ip:${ip}`].sort());
    expect(emailKey(USER_EMAIL)).toMatch(/^auth:login:email:[0-9a-f]{64}$/);
    for (const key of keys) {
      expect(key).not.toContain(USER_EMAIL);
      expect(key).not.toContain('owner');
    }
  });
});

describe('sign-in limit per IP address', () => {
  it('refuses the 21st request in a minute without counting its email, and answers another address normally', async () => {
    const ip = nextIp();
    for (let i = 0; i < 20; i += 1) {
      const res = await login(`visitor${i}@shop.test`, WRONG_PASSWORD, ip);
      expect(res.status).toBe(401);
    }

    const refused = await login('visitor-last@shop.test', WRONG_PASSWORD, ip);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual(THROTTLED_BODY);
    expect(redis.store.has(emailKey('visitor-last@shop.test'))).toBe(false);

    const other = await login('visitor-last@shop.test', WRONG_PASSWORD, nextIp());
    expect(other.status).toBe(401);
  }, 30000);
});

describe('trusted client address', () => {
  afterEach(() => {
    app.set('trust proxy', trustProxySetting({}));
  });

  it.each([
    ['unset', {}],
    ['empty', { API_TRUST_PROXY: '' }],
    ['blank', { API_TRUST_PROXY: '   ' }],
  ])('trusts loopback when API_TRUST_PROXY is %s', (_label, env) => {
    expect(trustProxySetting(env)).toBe('loopback');
  });

  it('uses a trimmed API_TRUST_PROXY as given', () => {
    expect(trustProxySetting({ API_TRUST_PROXY: ' 10.0.0.1, uniquelocal ' })).toBe('10.0.0.1, uniquelocal');
  });

  it('counts a loopback peer under its X-Forwarded-For address', async () => {
    await login(UNKNOWN_EMAIL, WRONG_PASSWORD, '203.0.113.9');

    expect(redis.store.has('auth:login:ip:203.0.113.9')).toBe(true);
    expect(redis.store.has('auth:login:ip:127.0.0.1')).toBe(false);
  });

  it('ignores X-Forwarded-For from a peer that API_TRUST_PROXY does not name', async () => {
    app.set('trust proxy', trustProxySetting({ API_TRUST_PROXY: '10.0.0.1' }));

    await login(UNKNOWN_EMAIL, WRONG_PASSWORD, '203.0.113.9');

    expect(redis.store.has('auth:login:ip:127.0.0.1')).toBe(true);
    expect(redis.store.has('auth:login:ip:203.0.113.9')).toBe(false);
  });
});

describe('throttle store time limit', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function serviceWith(client: Promise<unknown>) {
    return new LoginThrottleService({ client } as unknown as Queue);
  }

  function hangingStore() {
    return { eval: jest.fn(() => never<number>()), del: jest.fn(() => never<number>()) };
  }

  async function expectGivesUpAtTimeLimit(call: Promise<void>) {
    const settled = jest.fn();
    call.then(settled, settled);

    await jest.advanceTimersByTimeAsync(LOGIN_THROTTLE_REDIS_TIME_LIMIT_MS - 1);
    expect(settled).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalled();
    expectHttpError(await caught(call), 503, LOGIN_UNAVAILABLE_MESSAGE);
    expect(jest.getTimerCount()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Sign-in throttle store unavailable: timed out');
  }

  it('has a 2000 ms time limit', () => {
    expect(LOGIN_THROTTLE_REDIS_TIME_LIMIT_MS).toBe(2000);
  });

  it.each([
    ['the address count', (service: LoginThrottleService) => service.checkIp('198.51.100.200')],
    ['the email count', (service: LoginThrottleService) => service.checkEmail(USER_EMAIL)],
    ['the clear after a right password', (service: LoginThrottleService) => service.clearEmail(USER_EMAIL)],
  ])(
    'gives up on %s that never settles at the time limit with 503',
    async (_label, run) => {
      jest.useFakeTimers();
      await expectGivesUpAtTimeLimit(run(serviceWith(Promise.resolve(hangingStore()))));
    },
    HANG_CASE_TIMEOUT_MS,
  );

  it(
    'gives up with 503 when the store connection never resolves',
    async () => {
      jest.useFakeTimers();
      await expectGivesUpAtTimeLimit(serviceWith(never()).checkIp('198.51.100.201'));
    },
    HANG_CASE_TIMEOUT_MS,
  );

  it('leaves no timer running after calls that answer in time', async () => {
    jest.useFakeTimers();
    const service = serviceWith(Promise.resolve(createRedis()));

    await service.checkIp('198.51.100.202');
    expect(jest.getTimerCount()).toBe(0);
    await service.checkEmail(USER_EMAIL);
    expect(jest.getTimerCount()).toBe(0);
    await service.clearEmail(USER_EMAIL);
    expect(jest.getTimerCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers 429, never 503, when an in-time count is over its limit', async () => {
    jest.useFakeTimers();
    const store = createRedis();
    store.eval.mockResolvedValue(21);
    const service = serviceWith(Promise.resolve(store));

    expectHttpError(await caught(service.checkIp('198.51.100.203')), 429, LOGIN_THROTTLED_MESSAGE);
    expectHttpError(await caught(service.checkEmail(USER_EMAIL)), 429, LOGIN_THROTTLED_MESSAGE);
    expect(jest.getTimerCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['an Error', new Error('boom'), 'Error'],
    ['an error with an empty name', Object.assign(new Error('boom'), { name: '' }), 'Error'],
    ['a typed error', new TypeError('boom'), 'TypeError'],
    ['a non-Error value', 'boom', 'UnknownError'],
  ])('answers 503 and logs only the reason name for %s', async (_label, reason, logged) => {
    const store = createRedis();
    store.eval.mockRejectedValue(reason);

    const err = await caught(serviceWith(Promise.resolve(store)).checkEmail(USER_EMAIL));

    expectHttpError(err, 503, LOGIN_UNAVAILABLE_MESSAGE);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(`Sign-in throttle store unavailable: ${logged}`);
  });

  it(
    'answers 503 within 3 s when the email count hangs, without looking up the user or checking the password',
    async () => {
      queue.client = Promise.resolve({
        eval: (script: string, numKeys: number, key: string, ttl: number, extendAt: number) =>
          key.startsWith('auth:login:email:') ? never<number>() : redis.eval(script, numKeys, key, ttl, extendAt),
        del: redis.del,
      });
      const compare = jest.spyOn(bcrypt, 'compare');
      const started = Date.now();

      const res = await login(USER_EMAIL, USER_PASSWORD, nextIp(), AbortSignal.timeout(5000));

      expect(Date.now() - started).toBeLessThan(3000);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual(UNAVAILABLE_BODY);
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(compare).not.toHaveBeenCalled();
    },
    HANG_CASE_TIMEOUT_MS,
  );

  it(
    'answers 503 without a token when the clear after a right password hangs',
    async () => {
      queue.client = Promise.resolve({ eval: redis.eval, del: () => never<number>() });

      const res = await login(USER_EMAIL, USER_PASSWORD, nextIp(), AbortSignal.timeout(5000));

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body).toEqual(UNAVAILABLE_BODY);
      expect(body.accessToken).toBeUndefined();
    },
    HANG_CASE_TIMEOUT_MS,
  );

  it('answers 503 at once when the store rejects, logging no email, address or error message', async () => {
    const message = `connect ECONNREFUSED 10.0.0.5:6379 ${USER_EMAIL}`;
    queue.client = Promise.resolve({ eval: () => Promise.reject(new Error(message)), del: redis.del });
    const ip = nextIp();
    const started = Date.now();

    const res = await login(USER_EMAIL, USER_PASSWORD, ip, AbortSignal.timeout(5000));

    expect(Date.now() - started).toBeLessThan(LOGIN_THROTTLE_REDIS_TIME_LIMIT_MS);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(UNAVAILABLE_BODY);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Sign-in throttle store unavailable: Error');
    const logged = JSON.stringify(warn.mock.calls);
    for (const secret of [USER_EMAIL, emailKey(USER_EMAIL), ip, message, 'ECONNREFUSED', '10.0.0.5']) {
      expect(logged).not.toContain(secret);
    }
  });

  it('keeps 401, 429 and 201 answers when the store answers in time', async () => {
    const ip = nextIp();
    expect((await login(UNKNOWN_EMAIL, WRONG_PASSWORD, ip)).status).toBe(401);
    await failTimes(USER_EMAIL, 4, ip);
    expect((await login(USER_EMAIL, USER_PASSWORD, ip)).status).toBe(201);
    await failTimes(USER_EMAIL, 5, ip);
    const locked = await login(USER_EMAIL, USER_PASSWORD, ip);
    expect(locked.status).toBe(429);
    expect(await locked.json()).toEqual(THROTTLED_BODY);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('sign-in without a client address', () => {
  it.each([
    ['an undefined', undefined],
    ['an empty', ''],
  ])('refuses %s address with 429 before any store call, user lookup or password check', async (_label, ip) => {
    const compare = jest.spyOn(bcrypt, 'compare');

    const err = await caught(moduleRef.get(AuthController).login({ email: USER_EMAIL, password: USER_PASSWORD }, ip));

    expectHttpError(err, 429, LOGIN_THROTTLED_MESSAGE);
    expect(redis.eval).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(compare).not.toHaveBeenCalled();
    expect([...redis.store.keys()].filter((k) => k.startsWith('auth:login:ip:'))).toEqual([]);
  });
});

describe('equal password work for every email', () => {
  const INVALID_BODY = { statusCode: 401, message: 'Invalid email or password', error: 'Unauthorized' };

  it('makes the dummy hash with the cost of stored hashes', () => {
    expect(PASSWORD_HASH_COST).toBe(10);
    expect(bcrypt.getRounds(DUMMY_PASSWORD_HASH)).toBe(PASSWORD_HASH_COST);
  });

  it.each([
    ['an email with no account', UNKNOWN_EMAIL, WRONG_PASSWORD],
    ['an inactive user', INACTIVE_EMAIL, WRONG_PASSWORD],
    ['the right password of an inactive user', INACTIVE_EMAIL, USER_PASSWORD],
  ])('compares the password once against the dummy hash for %s and answers 401', async (_label, email, password) => {
    const compare = jest.spyOn(bcrypt, 'compare');

    const res = await login(email, password, nextIp());

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(INVALID_BODY);
    expect(compare).toHaveBeenCalledTimes(1);
    expect(compare).toHaveBeenCalledWith(password, DUMMY_PASSWORD_HASH);
  });

  it('compares the wrong password of a known active user once against its own hash', async () => {
    const compare = jest.spyOn(bcrypt, 'compare');
    const known = await prisma.user.findUnique({ where: { email: USER_EMAIL } });
    prisma.user.findUnique.mockClear();

    const res = await login(USER_EMAIL, WRONG_PASSWORD, nextIp());

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(INVALID_BODY);
    expect(compare).toHaveBeenCalledTimes(1);
    expect(compare).toHaveBeenCalledWith(WRONG_PASSWORD, known?.passwordHash);
  });
});
