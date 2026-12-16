import 'reflect-metadata';
import { createHash } from 'crypto';
import { ExecutionContext, INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { CarrierCode, ConnectionStatus, Role, ShipmentStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { JwtAuthGuard } from '../auth/auth.decorators';
import { RolesGuard } from '../auth/roles.guard';
import { CHANNEL_SYNC_QUEUE } from '../channels/channel-sync.service';
import { CryptoService } from '../channels/crypto.service';
import { RATE_LIMITED_MESSAGE } from '../auth/request-rate-limit';
import { ShippingService } from './shipping.service';
import { ShippingController, WEBHOOK_URL_RATE_LIMIT, WEBHOOK_URL_RATE_LIMIT_KEY_PREFIX } from './shipping.controller';

type Row = Record<string, any>;

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const FORBIDDEN_MESSAGE = 'Your role may not perform this action';
const PUBLIC_FIELDS = [
  'accountName',
  'carrier',
  'createdAt',
  'id',
  'isSandbox',
  'shopId',
  'status',
  'updatedAt',
  'webhookSecretSetAt',
];

const MEMBERS: Record<string, Role> = {
  owner: Role.OWNER,
  manager: Role.MANAGER,
  'order-staff': Role.ORDER_STAFF,
  'warehouse-staff': Role.WAREHOUSE_STAFF,
  accountant: Role.ACCOUNTANT,
};

const MANAGERS = ['owner', 'manager'];
const STAFF = ['order-staff', 'warehouse-staff', 'accountant'];
const EVERYONE = [...MANAGERS, ...STAFF];

function connectionRow(id: string, organizationId: string, carrier: CarrierCode): Row {
  return {
    id,
    organizationId,
    carrier,
    accountName: `${carrier} account`,
    shopId: 'shop-1',
    apiTokenEnc: 'enc:secret-api-token',
    webhookSecretHash: 'a'.repeat(64),
    webhookSecretSetAt: new Date('2026-01-01T00:00:00Z'),
    isSandbox: false,
    status: ConnectionStatus.CONNECTED,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
}

const CONNECTIONS: Row[] = [
  connectionRow('carrier-ghn', ORG, CarrierCode.GHN),
  connectionRow('carrier-ghtk', ORG, CarrierCode.GHTK),
  connectionRow('carrier-vtp', ORG, CarrierCode.VTP),
  connectionRow('carrier-other', OTHER_ORG, CarrierCode.GHN),
];

function project(row: Row, select?: Row): Row {
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
}

function createPrisma() {
  return {
    membership: {
      findUnique: jest.fn(async (args: Row) => {
        const key = args.where.userId_organizationId;
        const role = key.organizationId === ORG ? MEMBERS[key.userId] : undefined;
        return role ? { role } : null;
      }),
    },
    carrierConnection: {
      findMany: jest.fn(async (args: Row) =>
        CONNECTIONS.filter((c) => c.organizationId === args.where.organizationId).map((c) =>
          project(c, args.select),
        ),
      ),
      findFirst: jest.fn(async (args: Row) => {
        const row = CONNECTIONS.find(
          (c) => c.id === args.where.id && c.organizationId === args.where.organizationId,
        );
        return row ? project(row, args.select) : null;
      }),
      updateMany: jest.fn(async (args: Row) => ({
        count: CONNECTIONS.filter(
          (c) => c.id === args.where.id && c.organizationId === args.where.organizationId,
        ).length,
      })),
      upsert: jest.fn(async (args: Row) =>
        project(
          {
            ...connectionRow('carrier-upserted', ORG, args.create.carrier),
            ...args.create,
          },
          args.select,
        ),
      ),
    },
    shipment: {
      findFirst: jest.fn(async (args: Row) =>
        args.where.id === 'shipment-a' && args.where.organizationId === ORG
          ? { id: 'shipment-a', carrier: CarrierCode.GHN, trackingNumber: 'GHN123' }
          : null,
      ),
    },
  };
}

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
    eval: jest.fn(async (_script: string, _numKeys: number, key: string, windowMs: string | number) => {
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

let app: INestApplication;
let baseUrl: string;
let prisma: ReturnType<typeof createPrisma>;
const store = createStore();
const queue = {
  get client() {
    return Promise.resolve(store);
  },
};
const shippingService = {
  applyTrackingEvent: jest.fn(async () => ({ ok: true })),
};

beforeAll(async () => {
  prisma = createPrisma();

  const moduleRef = await Test.createTestingModule({
    controllers: [ShippingController],
    providers: [
      RolesGuard,
      { provide: PrismaService, useValue: prisma },
      { provide: CryptoService, useValue: { encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v } },
      { provide: ShippingService, useValue: shippingService },
      { provide: getQueueToken(CHANNEL_SYNC_QUEUE), useValue: queue },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({
      canActivate: (ctx: ExecutionContext) => {
        const req = ctx.switchToHttp().getRequest();
        req.user = {
          userId: String(req.headers['x-test-user']),
          email: 'user@example.com',
          organizationId: ORG,
          role: 'OWNER',
        };
        return true;
      },
    })
    .compile();

  app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}/api`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  jest.clearAllMocks();
  store.counters.clear();
  store.status = 'ready';
});

function call(user: string, method: string, path: string, body?: Row) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function sha256Hex(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function tokenOf(path: string) {
  return path.slice(path.indexOf('?token=') + '?token='.length);
}

describe('making a carrier webhook secret', () => {
  const carriers: Array<[string, string]> = [
    ['carrier-ghn', 'ghn'],
    ['carrier-ghtk', 'ghtk'],
    ['carrier-vtp', 'vtp'],
  ];

  describe.each(MANAGERS)('as %s', (user) => {
    it.each(carriers)(
      'answers the webhook path of %s and stores only the hash of its secret',
      async (id, slug) => {
        const res = await call(user, 'POST', `/shipping/carriers/${id}/webhook-secret`);
        expect(res.status).toBe(201);
        const body = await res.json();
        expect(Object.keys(body).sort()).toEqual(['carrier', 'id', 'webhookPath', 'webhookSecretSetAt']);
        expect(body.id).toBe(id);
        expect(body.carrier).toBe(slug.toUpperCase());
        expect(body.webhookPath).toMatch(new RegExp(`^/webhooks/${slug}\\?token=[A-Za-z0-9_-]{43}$`));
        expect(Number.isNaN(Date.parse(body.webhookSecretSetAt))).toBe(false);

        const secret = tokenOf(body.webhookPath);
        expect(prisma.carrierConnection.findFirst).toHaveBeenCalledWith({
          where: { id, organizationId: ORG },
          select: { id: true, carrier: true },
        });
        expect(prisma.carrierConnection.updateMany).toHaveBeenCalledTimes(1);
        const { where, data } = prisma.carrierConnection.updateMany.mock.calls[0][0];
        expect(where).toEqual({ id, organizationId: ORG });
        expect(Object.keys(data).sort()).toEqual(['webhookSecretHash', 'webhookSecretSetAt']);
        expect(data.webhookSecretHash).toBe(sha256Hex(secret));
        expect(data.webhookSecretSetAt).toBeInstanceOf(Date);
      },
    );
  });

  it('makes a different secret each time and stores the hash of the latest one', async () => {
    const first = await (await call('owner', 'POST', '/shipping/carriers/carrier-ghn/webhook-secret')).json();
    const second = await (await call('owner', 'POST', '/shipping/carriers/carrier-ghn/webhook-secret')).json();
    const firstSecret = tokenOf(first.webhookPath);
    const secondSecret = tokenOf(second.webhookPath);
    expect(secondSecret).not.toBe(firstSecret);
    expect(prisma.carrierConnection.updateMany).toHaveBeenCalledTimes(2);
    expect(prisma.carrierConnection.updateMany.mock.calls[1][0].data.webhookSecretHash).toBe(
      sha256Hex(secondSecret),
    );
  });

  it.each([
    ['an unknown connection', 'carrier-missing'],
    ['a connection of another organization', 'carrier-other'],
  ])('answers 400 for %s and writes nothing', async (_label, id) => {
    const res = await call('owner', 'POST', `/shipping/carriers/${id}/webhook-secret`);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.message).toBe('Carrier connection not found');
    expect(JSON.stringify(body)).not.toContain('token');
    expect(prisma.carrierConnection.updateMany).not.toHaveBeenCalled();
  });

  it.each(STAFF)('answers 403 to %s and writes nothing', async (user) => {
    const res = await call(user, 'POST', '/shipping/carriers/carrier-ghn/webhook-secret');
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(FORBIDDEN_MESSAGE);
    expect(prisma.carrierConnection.findFirst).not.toHaveBeenCalled();
    expect(prisma.carrierConnection.updateMany).not.toHaveBeenCalled();
  });

  it('answers 403 to a user without membership in the organization', async () => {
    const res = await call('no-member', 'POST', '/shipping/carriers/carrier-ghn/webhook-secret');
    expect(res.status).toBe(403);
    expect(prisma.carrierConnection.updateMany).not.toHaveBeenCalled();
  });
});

describe('webhook URL limit per user', () => {
  const OWNER_KEY = `${WEBHOOK_URL_RATE_LIMIT_KEY_PREFIX}owner`;
  const secretUrl = (id = 'carrier-ghn') => `/shipping/carriers/${id}/webhook-secret`;

  it('answers 429 with Retry-After above 10 calls a minute, counting 400 answers, and reads nothing', async () => {
    expect(WEBHOOK_URL_RATE_LIMIT).toBe(10);
    const ids = ['carrier-ghn', 'carrier-ghtk', 'carrier-vtp', 'carrier-missing', 'carrier-other'];
    for (let i = 0; i < WEBHOOK_URL_RATE_LIMIT; i += 1) {
      const res = await call('owner', 'POST', secretUrl(ids[i % ids.length]));
      expect([201, 400]).toContain(res.status);
    }
    jest.clearAllMocks();

    const res = await call('owner', 'POST', secretUrl('carrier-ghtk'));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ statusCode: 429, message: RATE_LIMITED_MESSAGE });
    const retryAfter = Number(res.headers.get('retry-after'));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(prisma.carrierConnection.findFirst).not.toHaveBeenCalled();
    expect(prisma.carrierConnection.updateMany).not.toHaveBeenCalled();
    expect([...store.counters.keys()]).toEqual(['ratelimit:webhook-url:owner']);
    expect(store.counters.get(OWNER_KEY)?.count).toBe(WEBHOOK_URL_RATE_LIMIT + 1);
  });

  it('still answers another manager of the organization while one user is over the limit', async () => {
    store.seed(OWNER_KEY, WEBHOOK_URL_RATE_LIMIT);
    expect((await call('owner', 'POST', secretUrl())).status).toBe(429);
    expect((await call('manager', 'POST', secretUrl())).status).toBe(201);
  });

  it('answers the user again once their minute has ended', async () => {
    store.seed(OWNER_KEY, WEBHOOK_URL_RATE_LIMIT);
    expect((await call('owner', 'POST', secretUrl())).status).toBe(429);
    store.counters.get(OWNER_KEY)!.expiresAt = Date.now() - 1;

    const res = await call('owner', 'POST', secretUrl());
    expect(res.status).toBe(201);
    expect(res.headers.get('retry-after')).toBeNull();
  });

  it.each([...STAFF, 'no-member'])('answers 403 to %s without counting the call', async (user) => {
    const res = await call(user, 'POST', secretUrl());
    expect(res.status).toBe(403);
    expect(store.eval).not.toHaveBeenCalled();
    expect(store.counters.size).toBe(0);
  });
});

describe('webhook URL answer', () => {
  const secretUrl = (id = 'carrier-ghn') => `/shipping/carriers/${id}/webhook-secret`;
  let logged: unknown[][];
  let warn: jest.SpyInstance;

  beforeEach(() => {
    logged = [];
    for (const level of ['log', 'error', 'debug', 'verbose', 'fatal'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => void logged.push(args));
    }
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => void logged.push(args));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function answeredWithoutLimit() {
    const res = await call('owner', 'POST', secretUrl());
    expect(res.status).toBe(201);
    expect(res.headers.get('retry-after')).toBeNull();
    const body = await res.json();
    expect(body.webhookPath).toMatch(/^\/webhooks\/ghn\?token=[A-Za-z0-9_-]{43}$/);
    return tokenOf(body.webhookPath);
  }

  function expectCleanLogs(token: string) {
    const text = JSON.stringify(logged);
    for (const secret of ['ECONNREFUSED', '10.1.2.3', 'owner', token]) expect(text).not.toContain(secret);
  }

  it('lets the call through and warns once when the counter store is not ready', async () => {
    store.status = 'connecting';
    const token = await answeredWithoutLimit();
    expect(store.eval).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Rate limit store unavailable: not ready');
    expectCleanLogs(token);
  });

  it('lets the call through and warns once with the error name when the store command fails', async () => {
    store.eval.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.1.2.3:6379'));
    const token = await answeredWithoutLimit();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Rate limit store unavailable: Error');
    expectCleanLogs(token);
  });

  it.each([
    ['a webhook path', 'carrier-ghn', 201],
    ['an unknown connection', 'carrier-missing', 400],
  ])('marks the answer with %s as not to be stored', async (_label, id, status) => {
    const res = await call('owner', 'POST', secretUrl(id));
    expect(res.status).toBe(status);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('answers 400 without a token when the connection is deleted before the secret is written', async () => {
    prisma.carrierConnection.updateMany.mockResolvedValueOnce({ count: 0 });
    const res = await call('owner', 'POST', secretUrl('carrier-vtp'));
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.message).toBe('Carrier connection not found');
    expect(JSON.stringify(body)).not.toContain('token');
    expect(prisma.carrierConnection.updateMany).toHaveBeenCalledTimes(1);
  });

  it('writes only the secret hash and time, filtered by id and organization, and answers the time written', async () => {
    const res = await call('owner', 'POST', secretUrl('carrier-ghtk'));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['carrier', 'id', 'webhookPath', 'webhookSecretSetAt']);
    expect(body).toMatchObject({ id: 'carrier-ghtk', carrier: CarrierCode.GHTK });

    expect(prisma.carrierConnection.updateMany).toHaveBeenCalledTimes(1);
    const args = prisma.carrierConnection.updateMany.mock.calls[0][0];
    expect(Object.keys(args).sort()).toEqual(['data', 'where']);
    expect(args.where).toEqual({ id: 'carrier-ghtk', organizationId: ORG });
    expect(Object.keys(args.data).sort()).toEqual(['webhookSecretHash', 'webhookSecretSetAt']);
    expect(args.data.webhookSecretHash).toBe(sha256Hex(tokenOf(body.webhookPath)));
    expect(body.webhookSecretSetAt).toBe(args.data.webhookSecretSetAt.toISOString());
  });
});

describe('connecting a carrier', () => {
  it.each(STAFF)('answers 403 to %s and writes nothing', async (user) => {
    const res = await call(user, 'POST', '/shipping/carriers/connect', {
      carrier: CarrierCode.GHN,
      accountName: 'GHN shop',
      apiToken: 'api-token',
    });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(FORBIDDEN_MESSAGE);
    expect(prisma.carrierConnection.upsert).not.toHaveBeenCalled();
  });

  it.each(MANAGERS)('upserts the connection for %s with the API token encrypted', async (user) => {
    const res = await call(user, 'POST', '/shipping/carriers/connect', {
      carrier: CarrierCode.GHTK,
      accountName: 'GHTK shop',
      shopId: 'shop-9',
      apiToken: 'api-token',
    });
    expect(res.status).toBe(201);
    expect(prisma.carrierConnection.upsert).toHaveBeenCalledTimes(1);
    const args = prisma.carrierConnection.upsert.mock.calls[0][0];
    expect(args.where).toEqual({ organizationId_carrier: { organizationId: ORG, carrier: CarrierCode.GHTK } });
    expect(args.create).toMatchObject({
      organizationId: ORG,
      carrier: CarrierCode.GHTK,
      accountName: 'GHTK shop',
      shopId: 'shop-9',
      apiTokenEnc: 'enc:api-token',
      isSandbox: false,
      status: ConnectionStatus.CONNECTED,
    });
    expect(args.update).toMatchObject({
      accountName: 'GHTK shop',
      shopId: 'shop-9',
      apiTokenEnc: 'enc:api-token',
      status: ConnectionStatus.CONNECTED,
    });
    expect(args.update).not.toHaveProperty('isSandbox');
    expect(args.update).not.toHaveProperty('webhookSecretHash');
    expect(args.update).not.toHaveProperty('webhookSecretSetAt');
  });

  it('marks a connection without an API token as sandbox on create', async () => {
    await call('owner', 'POST', '/shipping/carriers/connect', {
      carrier: CarrierCode.VTP,
      accountName: 'VTP shop',
    });
    const args = prisma.carrierConnection.upsert.mock.calls[0][0];
    expect(args.create.isSandbox).toBe(true);
    expect(args.create.apiTokenEnc).toBeUndefined();
  });

  it('answers the connection without token or secret hash fields', async () => {
    const res = await call('owner', 'POST', '/shipping/carriers/connect', {
      carrier: CarrierCode.GHN,
      accountName: 'GHN shop',
      shopId: 'shop-1',
      apiToken: 'api-token',
    });
    const body = await res.json();
    expect(body).not.toHaveProperty('apiTokenEnc');
    expect(body).not.toHaveProperty('webhookSecretHash');
    expect(Object.keys(body).sort()).toEqual(PUBLIC_FIELDS);
  });
});

describe('carrier routes open to every role', () => {
  it.each(EVERYONE)('lists the connections without token or secret hash fields for %s', async (user) => {
    const res = await call(user, 'GET', '/shipping/carriers');
    expect(res.status).toBe(200);
    const body: Row[] = await res.json();
    expect(body.map((c) => c.id)).toEqual(['carrier-ghn', 'carrier-ghtk', 'carrier-vtp']);
    for (const connection of body) {
      expect(connection).not.toHaveProperty('apiTokenEnc');
      expect(connection).not.toHaveProperty('webhookSecretHash');
      expect(Object.keys(connection).sort()).toEqual(PUBLIC_FIELDS);
    }
  });

  it('lets Order staff simulate a tracking event', async () => {
    const res = await call('order-staff', 'POST', '/shipping/shipments/shipment-a/simulate-tracking', {
      status: ShipmentStatus.PICKED,
    });
    expect(res.status).toBe(201);
    expect(shippingService.applyTrackingEvent).toHaveBeenCalledWith(
      expect.objectContaining({ carrier: CarrierCode.GHN, trackingNumber: 'GHN123', status: ShipmentStatus.PICKED }),
      ORG,
    );
  });
});
