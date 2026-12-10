import 'reflect-metadata';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { CarrierCode, OrderStatus, ShipmentStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { CryptoService } from '../channels/crypto.service';
import { CHANNEL_SYNC_QUEUE, ChannelSyncService } from '../channels/channel-sync.service';
import { GhnAdapter } from './adapters/ghn.adapter';
import { GhtkAdapter } from './adapters/ghtk.adapter';
import { ViettelPostAdapter } from './adapters/vtp.adapter';
import { createWebhookSecret, hashWebhookSecret } from './carrier-webhook-secret';
import { CarrierWebhooksController } from './shipping.controller';
import { ShippingService } from './shipping.service';

type Row = Record<string, any>;

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const INVALID = 'Invalid webhook token';
const LOG_LEVELS = ['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const;
const CONSOLE_LEVELS = ['log', 'error', 'warn', 'info', 'debug'] as const;

function connection(id: string, organizationId: string, carrier: CarrierCode) {
  const { secret, hash } = createWebhookSecret();
  return { secret, row: { id, organizationId, carrier, webhookSecretHash: hash } };
}

const GHN_A = connection('carrier-ghn-a', ORG, CarrierCode.GHN);
const GHTK_A = connection('carrier-ghtk-a', ORG, CarrierCode.GHTK);
const VTP_A = connection('carrier-vtp-a', ORG, CarrierCode.VTP);
const GHN_B = connection('carrier-ghn-b', OTHER_ORG, CarrierCode.GHN);
const CONNECTIONS = [GHN_A, GHTK_A, VTP_A, GHN_B].map((c) => c.row);

const SHIPMENTS: Row[] = [
  { id: 'ship-ghn-a', organizationId: ORG, orderId: 'order-ghn-a', carrier: CarrierCode.GHN, trackingNumber: 'GHN-A1' },
  { id: 'ship-ghtk-a', organizationId: ORG, orderId: 'order-ghtk-a', carrier: CarrierCode.GHTK, trackingNumber: 'GHTK-A1' },
  { id: 'ship-vtp-a', organizationId: ORG, orderId: 'order-vtp-a', carrier: CarrierCode.VTP, trackingNumber: 'VTP-A1' },
  { id: 'ship-ghn-b', organizationId: OTHER_ORG, orderId: 'order-ghn-b', carrier: CarrierCode.GHN, trackingNumber: 'GHN-B1' },
];

function project(row: Row, select?: Row): Row {
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
}

function createPrisma() {
  const tx = {
    $queryRaw: jest.fn(async () => []),
    order: {
      findFirst: jest.fn(async ({ where }: Row) => ({
        id: where.id,
        organizationId: where.organizationId,
        status: OrderStatus.SHIPPING,
        customerId: null,
        items: [],
      })),
    },
    shipment: {
      update: jest.fn(async ({ where }: Row) => ({ id: where.id })),
      findUnique: jest.fn(async ({ where }: Row) => SHIPMENTS.find((s) => s.id === where.id) ?? null),
    },
  };
  const prisma = {
    carrierConnection: {
      findUnique: jest.fn(async ({ where, select }: Row) => {
        const row = CONNECTIONS.find((c) => c.webhookSecretHash === where.webhookSecretHash);
        return row ? project(row, select) : null;
      }),
    },
    shipment: {
      findUnique: jest.fn(async ({ where }: Row) => {
        const { carrier, trackingNumber } = where.carrier_trackingNumber;
        const row = SHIPMENTS.find(
          (s) =>
            s.carrier === carrier &&
            s.trackingNumber === trackingNumber &&
            s.organizationId === where.organizationId,
        );
        return row ? { ...row } : null;
      }),
    },
    $transaction: jest.fn(async (cb: (client: typeof tx) => unknown) => cb(tx)),
  };
  return { prisma, tx };
}

let app: INestApplication;
let baseUrl: string;
let db: ReturnType<typeof createPrisma>;
let logged: unknown[][];
let normalized: jest.SpyInstance[];
const channelSync = { scheduleAutomaticStockPush: jest.fn(async () => undefined) };

beforeAll(async () => {
  db = createPrisma();
  const moduleRef = await Test.createTestingModule({
    controllers: [CarrierWebhooksController],
    providers: [
      ShippingService,
      GhnAdapter,
      GhtkAdapter,
      ViettelPostAdapter,
      { provide: PrismaService, useValue: db.prisma },
      { provide: CryptoService, useValue: { encrypt: (v: string) => v, decrypt: (v: string) => v } },
      { provide: ChannelSyncService, useValue: channelSync },
      {
        provide: getQueueToken(CHANNEL_SYNC_QUEUE),
        useValue: { client: Promise.resolve({ status: 'ready', eval: async () => [1, 60000] }) },
      },
    ],
  }).compile();

  app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}/api`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  jest.clearAllMocks();
  logged = [];
  const record = (...args: unknown[]) => {
    logged.push(args);
  };
  for (const level of LOG_LEVELS) {
    jest.spyOn(Logger.prototype, level).mockImplementation(record);
    jest.spyOn(Logger, level).mockImplementation(record);
  }
  for (const level of CONSOLE_LEVELS) {
    jest.spyOn(console, level).mockImplementation(record);
  }
  normalized = [GhnAdapter, GhtkAdapter, ViettelPostAdapter].map((adapter) =>
    jest.spyOn(adapter.prototype, 'normalizeTrackingWebhook'),
  );
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function post(path: string, query: string, body: Row) {
  const res = await fetch(`${baseUrl}/webhooks/${path}${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

function expectNotLogged(token: string) {
  expect(JSON.stringify(logged)).not.toContain(token);
}

function expectNothingApplied() {
  expect(db.prisma.shipment.findUnique).not.toHaveBeenCalled();
  expect(db.prisma.$transaction).not.toHaveBeenCalled();
  expect(db.tx.shipment.update).not.toHaveBeenCalled();
}

const routes: Array<[string, CarrierCode, { secret: string }, string, Row]> = [
  ['ghn', CarrierCode.GHN, GHN_A, 'GHN-A1', { OrderCode: 'GHN-A1', Status: 'picked' }],
  ['ghtk', CarrierCode.GHTK, GHTK_A, 'GHTK-A1', { label_id: 'GHTK-A1', status_id: 3 }],
  ['vtp', CarrierCode.VTP, VTP_A, 'VTP-A1', { DATA: { ORDER_NUMBER: 'VTP-A1', ORDER_STATUS: 105 } }],
];

describe('carrier webhooks with the token of a connection of that carrier', () => {
  it.each(routes)(
    '/webhooks/%s applies the event to the shipment of the connection organization',
    async (path, carrier, conn, trackingNumber, body) => {
      const res = await post(path, `?token=${conn.secret}`, body);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({ ok: true });

      expect(db.prisma.carrierConnection.findUnique).toHaveBeenCalledWith({
        where: { webhookSecretHash: hashWebhookSecret(conn.secret) },
        select: { carrier: true, organizationId: true },
      });
      expect(db.prisma.shipment.findUnique).toHaveBeenCalledWith({
        where: { carrier_trackingNumber: { carrier, trackingNumber }, organizationId: ORG },
      });
      expect(db.prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(db.tx.shipment.update).toHaveBeenCalledTimes(1);
      expect(db.tx.shipment.update.mock.calls[0][0]).toMatchObject({
        where: { id: `ship-${path}-a` },
        data: { status: ShipmentStatus.PICKED },
      });
      expect(JSON.stringify(db.prisma.carrierConnection.findUnique.mock.calls)).not.toContain(conn.secret);
      expect(channelSync.scheduleAutomaticStockPush).not.toHaveBeenCalled();
      expectNotLogged(conn.secret);
    },
  );
});

describe('carrier webhooks without a valid token', () => {
  const replaced = createWebhookSecret().secret;
  const unknown = createWebhookSecret().secret;
  const malformed: Array<[string, string, string]> = [
    ['a missing token', '', ''],
    ['an empty token', '?token=', ''],
    ['a repeated token', `?token=${GHN_A.secret}&token=${GHN_A.secret}`, GHN_A.secret],
    ['a token of 42 characters', `?token=${GHN_A.secret.slice(1)}`, GHN_A.secret.slice(1)],
    ['a token of 44 characters', `?token=${GHN_A.secret}A`, `${GHN_A.secret}A`],
    ['a token outside base64url', `?token=${GHN_A.secret.slice(1)}%2B`, `${GHN_A.secret.slice(1)}+`],
  ];

  describe.each(routes)('on /webhooks/%s', (path, _carrier, _conn, _tn, body) => {
    it.each(malformed)('answers 401 to %s without looking a connection up', async (_label, query, token) => {
      const res = await post(path, query, body);
      expect(res.status).toBe(401);
      expect(JSON.parse(res.text).message).toBe(INVALID);
      expect(db.prisma.carrierConnection.findUnique).not.toHaveBeenCalled();
      expectNothingApplied();
      normalized.forEach((spy) => expect(spy).not.toHaveBeenCalled());
      if (token) {
        expect(res.text).not.toContain(token);
        expectNotLogged(token);
      }
    });

    it.each([
      ['a token stored nowhere', unknown],
      ['the token of a URL made again since', replaced],
    ])('answers 401 to %s after a lookup by its hash', async (_label, token) => {
      const res = await post(path, `?token=${token}`, body);
      expect(res.status).toBe(401);
      expect(JSON.parse(res.text).message).toBe(INVALID);
      expect(db.prisma.carrierConnection.findUnique).toHaveBeenCalledTimes(1);
      expect(db.prisma.carrierConnection.findUnique.mock.calls[0][0].where).toEqual({
        webhookSecretHash: hashWebhookSecret(token),
      });
      expectNothingApplied();
      normalized.forEach((spy) => expect(spy).not.toHaveBeenCalled());
      expect(res.text).not.toContain(token);
      expectNotLogged(token);
    });
  });

  it.each([
    ['ghtk', { label_id: 'GHN-A1', status_id: 3 }],
    ['vtp', { DATA: { ORDER_NUMBER: 'GHN-A1', ORDER_STATUS: 105 } }],
  ])('answers 401 when the GHN token is sent to /webhooks/%s', async (path, body) => {
    const res = await post(path, `?token=${GHN_A.secret}`, body);
    expect(res.status).toBe(401);
    expect(JSON.parse(res.text).message).toBe(INVALID);
    expectNothingApplied();
    expect(res.text).not.toContain(GHN_A.secret);
    expectNotLogged(GHN_A.secret);
  });
});

describe('carrier webhooks stay inside the connection organization', () => {
  it.each([
    ['a GHN shipment of another organization', 'GHN-B1'],
    ['an unknown tracking number', 'GHN-UNKNOWN'],
  ])('answers 404 for %s and writes nothing', async (_label, trackingNumber) => {
    const res = await post('ghn', `?token=${GHN_A.secret}`, { OrderCode: trackingNumber, Status: 'picked' });
    expect(res.status).toBe(404);
    expect(JSON.parse(res.text).message).toBe(`Shipment GHN/${trackingNumber} not found`);
    expect(db.prisma.shipment.findUnique).toHaveBeenCalledWith({
      where: { carrier_trackingNumber: { carrier: CarrierCode.GHN, trackingNumber }, organizationId: ORG },
    });
    expect(db.prisma.$transaction).not.toHaveBeenCalled();
    expect(db.tx.shipment.update).not.toHaveBeenCalled();
    expect(res.text).not.toContain(GHN_A.secret);
    expectNotLogged(GHN_A.secret);
  });

  it('applies an event of the other organization only with that organization token', async () => {
    const res = await post('ghn', `?token=${GHN_B.secret}`, { OrderCode: 'GHN-B1', Status: 'picked' });
    expect(res.status).toBe(200);
    expect(db.prisma.shipment.findUnique).toHaveBeenCalledWith({
      where: { carrier_trackingNumber: { carrier: CarrierCode.GHN, trackingNumber: 'GHN-B1' }, organizationId: OTHER_ORG },
    });
    expect(db.tx.shipment.update.mock.calls[0][0].where).toEqual({ id: 'ship-ghn-b' });
  });
});

describe('carrier webhooks naming no tracking number', () => {
  it.each(routes)('/webhooks/%s answers ignored and reads no shipment', async (path, _carrier, conn) => {
    const res = await post(path, `?token=${conn.secret}`, { note: 'no tracking number' });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({ ok: true, ignored: true });
    expectNothingApplied();
    expectNotLogged(conn.secret);
  });
});

const statusFields: Record<string, (status: unknown) => Row> = {
  ghn: (status) => ({ OrderCode: 'GHN-A1', Status: status }),
  ghtk: (status) => ({ label_id: 'GHTK-A1', status_id: status }),
  vtp: (status) => ({ DATA: { ORDER_NUMBER: 'VTP-A1', ORDER_STATUS: status } }),
};

const knownStatus: Record<string, string> = { ghn: 'picked', ghtk: '3', vtp: '105' };

const timeFields: Record<string, (time: unknown) => Row> = {
  ghn: (time) => ({ OrderCode: 'GHN-A1', Status: 'picked', Time: time }),
  ghtk: (time) => ({ label_id: 'GHTK-A1', status_id: 3, action_time: time }),
  vtp: (time) => ({ DATA: { ORDER_NUMBER: 'VTP-A1', ORDER_STATUS: 105, ORDER_STATUSDATE: time } }),
};

describe('carrier webhooks with a status outside the carrier map', () => {
  describe.each(routes)('on /webhooks/%s', (path, _carrier, conn) => {
    it.each([
      ['an unknown status', 'no-such-status'],
      ['the constructor key', 'constructor'],
      ['the __proto__ key', '__proto__'],
      ['a status of the wrong type', { code: 1 }],
    ])('answers ignored to %s and writes nothing', async (_label, status) => {
      const res = await post(path, `?token=${conn.secret}`, statusFields[path](status));
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({ ok: true, ignored: true });
      expectNothingApplied();
    });

    it('answers ignored to a known code followed by spaces past 64 characters and writes nothing', async () => {
      const known = knownStatus[path];
      const status = `${known}${' '.repeat(64 - known.length)}x`;
      expect(status).toHaveLength(65);
      const res = await post(path, `?token=${conn.secret}`, statusFields[path](status));
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({ ok: true, ignored: true });
      expectNothingApplied();
    });

    it('answers ignored to a missing status and writes nothing', async () => {
      const res = await post(path, `?token=${conn.secret}`, statusFields[path](undefined));
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({ ok: true, ignored: true });
      expectNothingApplied();
    });

    it('answers ignored to an unknown status of an unknown tracking number', async () => {
      const body = JSON.parse(JSON.stringify(statusFields[path]('no-such-status')).replace(/-A1/g, '-UNKNOWN'));
      const res = await post(path, `?token=${conn.secret}`, body);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({ ok: true, ignored: true });
      expectNothingApplied();
    });
  });
});

describe('carrier webhooks with a time that is no date', () => {
  describe.each(routes)('on /webhooks/%s', (path, _carrier, conn) => {
    it.each([
      ['unparseable text', 'not a date'],
      ['a date after 9999', '+010000-01-01T00:00:00.000Z'],
      ['an object', { at: 1 }],
    ])('applies the event at the receipt time when the time is %s', async (_label, time) => {
      const before = Date.now();
      const res = await post(path, `?token=${conn.secret}`, timeFields[path](time));
      const after = Date.now();
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({ ok: true });
      expect(db.tx.shipment.update).toHaveBeenCalledTimes(1);
      const occurredAt = db.tx.shipment.update.mock.calls[0][0].data.events.create.occurredAt as Date;
      expect(occurredAt).toBeInstanceOf(Date);
      expect(occurredAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(occurredAt.getTime()).toBeLessThanOrEqual(after);
    });
  });
});

describe('carrier webhooks with control characters in the tracking number', () => {
  it('answers 404 with a one-line message', async () => {
    const res = await post('ghn', `?token=${GHN_A.secret}`, { OrderCode: 'GHN-\r\nX\u2028', Status: 'picked' });
    expect(res.status).toBe(404);
    const message = JSON.parse(res.text).message as string;
    expect(message).toBe('Shipment GHN/GHN- X not found');
    expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    expect(db.prisma.shipment.findUnique).toHaveBeenCalledWith({
      where: { carrier_trackingNumber: { carrier: CarrierCode.GHN, trackingNumber: 'GHN- X' }, organizationId: ORG },
    });
    expect(db.tx.shipment.update).not.toHaveBeenCalled();
  });

  it('applies the event when the tracking number is the stored one wrapped in line breaks', async () => {
    const res = await post('ghn', `?token=${GHN_A.secret}`, { OrderCode: '\nGHN-A1\r\n', Status: 'picked' });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({ ok: true });
    expect(db.tx.shipment.update.mock.calls[0][0].where).toEqual({ id: 'ship-ghn-a' });
  });
});
