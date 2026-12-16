import 'reflect-metadata';
import { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Role, SalesChannel } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { JwtAuthGuard } from '../auth/auth.decorators';
import { RolesGuard } from '../auth/roles.guard';
import { CryptoService } from './crypto.service';
import { ChannelSyncService } from './channel-sync.service';
import { ChannelsController } from './channels.controller';

type Row = Record<string, any>;

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const FORBIDDEN_MESSAGE = 'Your role may not perform this action';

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

const CONNECTION = {
  id: 'conn-a',
  organizationId: ORG,
  channel: SalesChannel.SHOPEE,
  shopId: 'shop-a',
  isSandbox: true,
  listings: [],
};
const LISTING = { id: 'listing-a', channelConnectionId: 'conn-a' };
const LOGS: Row[] = [
  { id: 'log-orders', organizationId: ORG, jobType: 'SYNC_ORDERS', channelConnectionId: 'conn-a' },
  { id: 'log-stock', organizationId: ORG, jobType: 'PUSH_INVENTORY', channelConnectionId: 'conn-a' },
];

function createPrisma() {
  return {
    membership: {
      findUnique: jest.fn(async (args: Row) => {
        const key = args.where.userId_organizationId;
        const role = key.organizationId === ORG ? MEMBERS[key.userId] : undefined;
        return role ? { role } : null;
      }),
    },
    channelConnection: {
      findMany: jest.fn(async (args: Row = {}) =>
        args.where?.organizationId === ORG ? [CONNECTION] : [],
      ),
      findFirst: jest.fn(async (args: Row = {}) => {
        const where = args.where ?? {};
        if (where.organizationId?.not !== undefined) return null;
        return where.id === CONNECTION.id && where.organizationId === ORG ? CONNECTION : null;
      }),
      upsert: jest.fn(async (args: Row) => ({ id: 'conn-upserted', ...args.create })),
    },
    channelListing: {
      findFirst: jest.fn(async (args: Row) =>
        args.where.id === LISTING.id && args.where.channelConnection?.organizationId === ORG ? LISTING : null,
      ),
      upsert: jest.fn(async (args: Row) => ({ id: 'listing-upserted', ...args.create })),
      delete: jest.fn(async () => LISTING),
    },
    productVariant: {
      findFirst: jest.fn(async (args: Row) =>
        args.where.id === 'v-1' && args.where.product?.organizationId === ORG ? { id: 'v-1' } : null,
      ),
    },
    syncJobLog: {
      findMany: jest.fn(async () => []),
      findFirst: jest.fn(
        async (args: Row) =>
          LOGS.find((l) => l.id === args.where.id && l.organizationId === args.where.organizationId) ?? null,
      ),
    },
    webhookEvent: {
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: Row) => ({ id: 'evt-new', ...args.data })),
    },
  };
}

function createSyncService() {
  return {
    getAdapter: jest.fn(() => ({
      exchangeAuthCode: jest.fn(async () => ({
        accessToken: 'access',
        refreshToken: 'refresh',
        expiresAt: new Date('2027-01-01T00:00:00Z'),
      })),
    })),
    enqueueOrderSync: jest.fn(async () => ({ queued: true, jobType: 'SYNC_ORDERS' })),
    enqueueInventoryPush: jest.fn(async () => ({ queued: true, jobType: 'PUSH_INVENTORY' })),
    enqueueListingImport: jest.fn(async () => ({ id: 'log-import', jobType: 'IMPORT_LISTINGS' })),
    enqueueWebhookProcessing: jest.fn(async () => ({ queued: true })),
    enqueueSimulatedWebhook: jest.fn(async () => undefined),
  };
}

let app: INestApplication;
let baseUrl: string;
let prisma: ReturnType<typeof createPrisma>;
let sync: ReturnType<typeof createSyncService>;

beforeAll(async () => {
  prisma = createPrisma();
  sync = createSyncService();

  const moduleRef = await Test.createTestingModule({
    controllers: [ChannelsController],
    providers: [
      RolesGuard,
      { provide: PrismaService, useValue: prisma },
      { provide: CryptoService, useValue: { encrypt: (v: string) => v, decrypt: (v: string) => v } },
      { provide: ChannelSyncService, useValue: sync },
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
  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}/api`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  jest.clearAllMocks();
});

function call(
  user: string,
  method: string,
  path: string,
  body?: Row,
  headers: Record<string, string> = {},
) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user, ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
}

interface ManagementEndpoint {
  name: string;
  method: string;
  path: string;
  body?: Row;
  status: number;
  result: Row;
}

const MANAGEMENT_ENDPOINTS: ManagementEndpoint[] = [
  {
    name: 'connect a shop',
    method: 'POST',
    path: '/channels/connect',
    body: { channel: SalesChannel.SHOPEE, shopId: 'shop-new', shopName: 'Shop', isSandbox: true },
    status: 201,
    result: { id: 'conn-upserted', shopId: 'shop-new' },
  },
  {
    name: 'map a SKU',
    method: 'POST',
    path: '/channels/conn-a/listings',
    body: { variantId: 'v-1', externalItemId: 'item-1', externalSku: 'tee-blk-m' },
    status: 201,
    result: { id: 'listing-upserted', externalSku: 'TEE-BLK-M' },
  },
  {
    name: 'unmap a SKU',
    method: 'DELETE',
    path: '/channels/listings/listing-a',
    status: 200,
    result: { deleted: true },
  },
  {
    name: 'push stock',
    method: 'POST',
    path: '/channels/conn-a/push-inventory',
    status: 201,
    result: { queued: true, jobType: 'PUSH_INVENTORY' },
  },
  {
    name: 'import listings',
    method: 'POST',
    path: '/channels/conn-a/import-listings',
    status: 201,
    result: { jobType: 'IMPORT_LISTINGS' },
  },
  {
    name: 'simulate a webhook',
    method: 'POST',
    path: '/channels/conn-a/simulate-webhook',
    status: 201,
    result: { queued: true, webhookEventId: 'evt-new' },
  },
];

function expectNothingWrittenOrQueued() {
  expect(prisma.channelConnection.upsert).not.toHaveBeenCalled();
  expect(prisma.channelListing.upsert).not.toHaveBeenCalled();
  expect(prisma.channelListing.delete).not.toHaveBeenCalled();
  expect(prisma.webhookEvent.create).not.toHaveBeenCalled();
  expect(sync.enqueueOrderSync).not.toHaveBeenCalled();
  expect(sync.enqueueInventoryPush).not.toHaveBeenCalled();
  expect(sync.enqueueListingImport).not.toHaveBeenCalled();
  expect(sync.enqueueWebhookProcessing).not.toHaveBeenCalled();
  expect(sync.enqueueSimulatedWebhook).not.toHaveBeenCalled();
}

describe('channel management endpoints', () => {
  describe.each(MANAGEMENT_ENDPOINTS)('$name', (endpoint) => {
    it.each(STAFF)('answers 403 to %s and writes and queues nothing', async (user) => {
      const res = await call(user, endpoint.method, endpoint.path, endpoint.body);
      expect(res.status).toBe(403);
      expect((await res.json()).message).toBe(FORBIDDEN_MESSAGE);
      expectNothingWrittenOrQueued();
    });

    it.each(MANAGERS)('works for %s', async (user) => {
      const res = await call(user, endpoint.method, endpoint.path, endpoint.body);
      expect(res.status).toBe(endpoint.status);
      expect(await res.json()).toMatchObject(endpoint.result);
    });
  });

  it('queues the stock push and the simulated webhook for a manager', async () => {
    await call('manager', 'POST', '/channels/conn-a/push-inventory');
    expect(sync.enqueueInventoryPush).toHaveBeenCalledWith(ORG, 'conn-a');
    await call('manager', 'POST', '/channels/conn-a/simulate-webhook');
    expect(sync.enqueueSimulatedWebhook).toHaveBeenCalledWith('evt-new');
  });

  it('answers 400 to a manager importing listings of a connection outside the organization', async () => {
    const res = await call('manager', 'POST', '/channels/conn-b/import-listings');
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe('Channel connection not found');
    expect(sync.enqueueListingImport).not.toHaveBeenCalled();
  });

  it('answers 403 to staff even for a connection of another organization', async () => {
    const res = await call('order-staff', 'POST', '/channels/conn-b/push-inventory', undefined, {
      'x-test-org': ORG,
    });
    expect(res.status).toBe(403);
    expect(prisma.channelConnection.findFirst).not.toHaveBeenCalled();
  });
});

describe('role source', () => {
  it.each(MANAGEMENT_ENDPOINTS)(
    'answers 403 to $name when the token says OWNER but the membership is Order staff',
    async (endpoint) => {
      const res = await call('order-staff', endpoint.method, endpoint.path, endpoint.body, {
        'x-test-token-role': 'OWNER',
      });
      expect(res.status).toBe(403);
      expectNothingWrittenOrQueued();
    },
  );

  it.each(MANAGEMENT_ENDPOINTS)(
    'answers 403 to $name when the token says OWNER but the user has no membership in the organization',
    async (endpoint) => {
      const res = await call('no-member', endpoint.method, endpoint.path, endpoint.body, {
        'x-test-token-role': 'OWNER',
      });
      expect(res.status).toBe(403);
      expectNothingWrittenOrQueued();
    },
  );

  it('answers 403 to an owner of another organization acting with that organization in the token', async () => {
    const res = await call('owner', 'POST', '/channels/conn-a/push-inventory', undefined, {
      'x-test-org': OTHER_ORG,
    });
    expect(res.status).toBe(403);
    expect(prisma.membership.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_organizationId: { userId: 'owner', organizationId: OTHER_ORG } },
      }),
    );
    expectNothingWrittenOrQueued();
  });
});

describe('endpoints open to every role', () => {
  it.each(EVERYONE)('lists the connections for %s', async (user) => {
    const res = await call(user, 'GET', '/channels');
    expect(res.status).toBe(200);
    expect((await res.json()).map((c: Row) => c.id)).toEqual(['conn-a']);
  });

  it.each(EVERYONE)('returns the logs for %s', async (user) => {
    const res = await call(user, 'GET', '/channels/logs');
    expect(res.status).toBe(200);
    expect(Object.keys(await res.json()).sort()).toEqual(['syncLogs', 'webhookEvents']);
  });

  it.each(EVERYONE)('queues an order sync for %s', async (user) => {
    const res = await call(user, 'POST', '/channels/conn-a/sync-orders');
    expect(res.status).toBe(201);
    expect(sync.enqueueOrderSync).toHaveBeenCalledWith(ORG, 'conn-a');
  });
});

describe('retrying a sync log', () => {
  it.each(EVERYONE)('queues the order sync again when %s retries an order sync log', async (user) => {
    const res = await call(user, 'POST', '/channels/logs/log-orders/retry');
    expect(res.status).toBe(201);
    expect(sync.enqueueOrderSync).toHaveBeenCalledWith(ORG, 'conn-a');
  });

  it.each(STAFF)('answers 403 when %s retries a stock push log and queues nothing', async (user) => {
    const res = await call(user, 'POST', '/channels/logs/log-stock/retry');
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(FORBIDDEN_MESSAGE);
    expect(sync.enqueueInventoryPush).not.toHaveBeenCalled();
    expect(sync.enqueueOrderSync).not.toHaveBeenCalled();
  });

  it('answers 403 when a user without membership retries a stock push log', async () => {
    const res = await call('no-member', 'POST', '/channels/logs/log-stock/retry');
    expect(res.status).toBe(403);
    expect(sync.enqueueInventoryPush).not.toHaveBeenCalled();
  });

  it.each(MANAGERS)('queues the stock push again when %s retries a stock push log', async (user) => {
    const res = await call(user, 'POST', '/channels/logs/log-stock/retry');
    expect(res.status).toBe(201);
    expect(sync.enqueueInventoryPush).toHaveBeenCalledWith(ORG, 'conn-a');
  });
});
