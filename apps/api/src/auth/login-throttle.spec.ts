import 'reflect-metadata';
import { createHash } from 'crypto';
import { AddressInfo } from 'net';
import { ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import * as bcrypt from 'bcryptjs';
import { Role } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { CHANNEL_SYNC_QUEUE } from '../channels/channel-sync.service';
import { AuthController } from './auth.module';
import { LOGIN_THROTTLED_MESSAGE, LoginThrottleService, trustProxySetting } from './login-throttle';

const USER_EMAIL = 'owner@shop.test';
const USER_PASSWORD = 'right-password';
const WRONG_PASSWORD = 'wrong-password';
const UNKNOWN_EMAIL = 'ghost@shop.test';
const JWT_SECRET = 'login-throttle-test-secret';
const THROTTLED_BODY = { statusCode: 429, message: LOGIN_THROTTLED_MESSAGE };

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
  return {
    user: {
      findUnique: jest.fn(async (args: { where: { email: string } }) =>
        args.where.email === USER_EMAIL ? user : null,
      ),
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
let ipSeq = 0;

beforeAll(async () => {
  redis = createRedis();
  prisma = createPrisma(await bcrypt.hash(USER_PASSWORD, 4));

  const moduleRef = await Test.createTestingModule({
    controllers: [AuthController],
    providers: [
      LoginThrottleService,
      { provide: PrismaService, useValue: prisma },
      { provide: JwtService, useValue: new JwtService({ secret: JWT_SECRET }) },
      { provide: getQueueToken(CHANNEL_SYNC_QUEUE), useValue: { client: Promise.resolve(redis) } },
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
});

function nextIp() {
  ipSeq += 1;
  return `198.51.100.${ipSeq}`;
}

function login(email: string, password: string, ip: string) {
  return fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ email, password }),
  });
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
  });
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
