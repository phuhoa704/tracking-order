import 'reflect-metadata';
import { createHash } from 'crypto';
import { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { CarrierCode, ConnectionStatus, Role, ShipmentStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { JwtAuthGuard } from '../auth/auth.decorators';
import { RolesGuard } from '../auth/roles.guard';
import { CryptoService } from '../channels/crypto.service';
import { ShippingService } from './shipping.service';
import { ShippingController } from './shipping.controller';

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
      update: jest.fn(async (args: Row) => {
        const row = CONNECTIONS.find((c) => c.id === args.where.id)!;
        return project({ ...row, ...args.data }, args.select);
      }),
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

let app: INestApplication;
let baseUrl: string;
let prisma: ReturnType<typeof createPrisma>;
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
        expect(prisma.carrierConnection.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id, organizationId: ORG } }),
        );
        expect(prisma.carrierConnection.update).toHaveBeenCalledTimes(1);
        const { where, data } = prisma.carrierConnection.update.mock.calls[0][0];
        expect(where).toEqual({ id });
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
    expect(prisma.carrierConnection.update).toHaveBeenCalledTimes(2);
    expect(prisma.carrierConnection.update.mock.calls[1][0].data.webhookSecretHash).toBe(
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
    expect(prisma.carrierConnection.update).not.toHaveBeenCalled();
  });

  it.each(STAFF)('answers 403 to %s and writes nothing', async (user) => {
    const res = await call(user, 'POST', '/shipping/carriers/carrier-ghn/webhook-secret');
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(FORBIDDEN_MESSAGE);
    expect(prisma.carrierConnection.findFirst).not.toHaveBeenCalled();
    expect(prisma.carrierConnection.update).not.toHaveBeenCalled();
  });

  it('answers 403 to a user without membership in the organization', async () => {
    const res = await call('no-member', 'POST', '/shipping/carriers/carrier-ghn/webhook-secret');
    expect(res.status).toBe(403);
    expect(prisma.carrierConnection.update).not.toHaveBeenCalled();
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
