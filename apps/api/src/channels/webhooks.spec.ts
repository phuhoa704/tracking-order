import 'reflect-metadata';
import * as crypto from 'crypto';
import { ExecutionContext, INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { ConnectionStatus, SalesChannel, SyncJobStatus, WebhookStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { JwtAuthGuard } from '../auth/auth.decorators';
import { CryptoService } from './crypto.service';
import {
  AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS,
  CHANNEL_SYNC_QUEUE,
  ChannelSyncService,
  JOB_QUEUE_UNAVAILABLE,
  SIMULATED_CONNECTION_KEY,
} from './channel-sync.service';
import { ChannelsController, WebhooksController } from './channels.controller';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';

type Row = Record<string, any>;

const ORG_A = 'org-a';
const ORG_B = 'org-b';
const ORG_EMPTY = 'org-empty';
const PUSH_URL = 'https://oms.example.com/api/webhooks/shopee';

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value !== null && typeof value === 'object') {
      if ('not' in value) return row[key] !== value.not;
      return true;
    }
    return row[key] === value;
  });
}

function createPrisma(connections: Row[], events: Row[]) {
  return {
    membership: { findUnique: jest.fn(async () => ({ role: 'OWNER' })) },
    channelConnection: {
      findMany: jest.fn(async (args: Row = {}) => connections.filter((c) => matches(c, args.where))),
      findFirst: jest.fn(async (args: Row = {}) => {
        const found = connections.find((c) => matches(c, args.where));
        return found ? { listings: [], ...found } : null;
      }),
      upsert: jest.fn(async (args: Row) => ({ id: 'conn-upserted', ...args.create })),
    },
    syncJobLog: {
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: Row) => ({ id: 'log-1', ...args.data })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    webhookEvent: {
      findMany: jest.fn(async (args: Row = {}) => {
        const or: Row[] | undefined = args.where?.OR;
        if (!or) return events;
        return events.filter((e) => or.some((c) => e.provider === c.provider && e.shopId === c.shopId));
      }),
      findUnique: jest.fn(async (args: Row) => {
        if (args.where?.id) return events.find((e) => e.id === args.where.id) ?? null;
        return null;
      }),
      create: jest.fn(async (args: Row) => {
        const row = { id: 'evt-new', ...args.data };
        events.push(row);
        return row;
      }),
      update: jest.fn(async (args: Row) => ({ id: args.where.id, ...args.data })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order: { findFirst: jest.fn(async () => null) },
    warehouse: { findFirst: jest.fn(async () => ({ id: 'wh-1' })) },
    channelListing: { findFirst: jest.fn(async () => null) },
    productVariant: {
      findFirst: jest.fn(async () => ({ id: 'v-1', sku: 'SKU', name: 'V', product: { name: 'P' } })),
    },
    $transaction: jest.fn(async () => undefined),
  };
}

const CONNECTIONS: Row[] = [
  {
    id: 'conn-a',
    organizationId: ORG_A,
    channel: SalesChannel.SHOPEE,
    shopId: 'shop-a',
    isSandbox: true,
  },
  {
    id: 'conn-a-live',
    organizationId: ORG_A,
    channel: SalesChannel.TIKTOK_SHOP,
    shopId: 'tt-a',
    isSandbox: false,
  },
  {
    id: 'conn-b',
    organizationId: ORG_B,
    channel: SalesChannel.SHOPEE,
    shopId: 'shop-b',
    isSandbox: true,
  },
  {
    id: 'conn-b-claimed',
    organizationId: ORG_B,
    channel: SalesChannel.SHOPEE,
    shopId: 'shop-a',
    isSandbox: true,
  },
];

const EVENTS: Row[] = [
  { id: 'evt-a', provider: SalesChannel.SHOPEE, shopId: 'shop-a', status: WebhookStatus.PROCESSED },
  { id: 'evt-b', provider: SalesChannel.SHOPEE, shopId: 'shop-b', status: WebhookStatus.PROCESSED },
  { id: 'evt-cross', provider: SalesChannel.TIKTOK_SHOP, shopId: 'shop-a', status: WebhookStatus.PROCESSED },
  {
    id: 'evt-no-shop',
    provider: SalesChannel.SHOPEE,
    shopId: null,
    externalEventId: 'E-NO-SHOP',
    status: WebhookStatus.PENDING,
    payload: { data: { ordersn: 'SN-1', items: [{ sku: 'SKU', quantity: 1 }] } },
  },
  {
    id: 'evt-unknown-shop',
    provider: SalesChannel.SHOPEE,
    shopId: 'shop-unknown',
    externalEventId: 'E-UNKNOWN',
    status: WebhookStatus.PENDING,
    payload: { data: { ordersn: 'SN-2', items: [{ sku: 'SKU', quantity: 1 }] } },
  },
];

interface Harness {
  app: INestApplication;
  baseUrl: string;
  prisma: ReturnType<typeof createPrisma>;
  queue: { add: jest.Mock };
  syncService: ChannelSyncService;
}

const SIGNATURE_REFUSAL = { statusCode: 401, message: 'Invalid webhook signature', error: 'Unauthorized' };

async function createHarness(
  config: Record<string, string> = {},
  options: { connections?: Row[]; events?: Row[] } = {},
): Promise<Harness> {
  const prisma = createPrisma(
    (options.connections ?? CONNECTIONS).map((c) => ({ ...c })),
    [...EVENTS, ...(options.events ?? [])].map((e) => ({ ...e })),
  );
  const queue = { add: jest.fn(async () => undefined) };
  const configStub = {
    get: (key: string, fallback?: unknown) => (key in config ? config[key] : fallback),
  };

  const moduleRef = await Test.createTestingModule({
    controllers: [ChannelsController, WebhooksController],
    providers: [
      ChannelSyncService,
      ShopeeAdapter,
      TikTokShopAdapter,
      LazadaAdapter,
      { provide: PrismaService, useValue: prisma },
      { provide: CryptoService, useValue: { encrypt: (v: string) => v, decrypt: (v: string) => v } },
      { provide: ConfigService, useValue: configStub },
      { provide: getQueueToken(CHANNEL_SYNC_QUEUE), useValue: queue },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({
      canActivate: (ctx: ExecutionContext) => {
        const req = ctx.switchToHttp().getRequest();
        const organizationId = String(req.headers['x-test-org'] ?? ORG_A);
        req.user = { userId: 'u-1', email: 'u@example.com', organizationId, role: 'OWNER' };
        return true;
      },
    })
    .compile();

  const app = moduleRef.createNestApplication({ rawBody: true, logger: false });
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  return {
    app,
    baseUrl: `http://127.0.0.1:${address.port}/api`,
    prisma,
    queue,
    syncService: moduleRef.get(ChannelSyncService),
  };
}

function hmac(key: string, data: string): string {
  return crypto.createHmac('sha256', key).update(data).digest('hex');
}

function postRaw(url: string, raw: string, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: raw,
  });
}

describe('channel logs', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.app.close();
  });

  it('returns only webhook events matching the channel and shop id of the caller organization connections', async () => {
    const res = await fetch(`${h.baseUrl}/channels/logs`, { headers: { 'x-test-org': ORG_A } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['syncLogs', 'webhookEvents']);
    expect(body.webhookEvents.map((e: Row) => e.id)).toEqual(['evt-a']);
  });

  it('returns no webhook events for an organization without connections', async () => {
    h.prisma.webhookEvent.findMany.mockClear();
    const res = await fetch(`${h.baseUrl}/channels/logs`, { headers: { 'x-test-org': ORG_EMPTY } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.webhookEvents).toEqual([]);
    expect(h.prisma.webhookEvent.findMany).not.toHaveBeenCalled();
  });
});

describe('webhook signatures with secrets configured', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({
      SHOPEE_PARTNER_KEY: 'shopee-key',
      SHOPEE_PUSH_URL: PUSH_URL,
      TIKTOK_APP_KEY: 'tt-app',
      TIKTOK_APP_SECRET: 'tt-secret',
      LAZADA_APP_SECRET: 'lz-secret',
    });
  });
  afterAll(async () => {
    await h.app.close();
  });
  beforeEach(() => {
    h.prisma.webhookEvent.create.mockClear();
    h.queue.add.mockClear();
  });

  const raw = '{ "data": {"ordersn": "SN-9"},   "shop_id": 123, "event_id": "E-9" }';

  it('accepts a Shopee webhook signed over the push URL and the raw body', async () => {
    expect(JSON.stringify(JSON.parse(raw))).not.toBe(raw);
    const res = await postRaw(`${h.baseUrl}/webhooks/shopee`, raw, {
      authorization: hmac('shopee-key', `${PUSH_URL}|${raw}`),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, deduplicated: false });
    expect(h.prisma.webhookEvent.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.webhookEvent.create.mock.calls[0][0].data).toMatchObject({
      provider: SalesChannel.SHOPEE,
      shopId: '123',
      externalEventId: 'E-9',
    });
    expect(h.queue.add).toHaveBeenCalledWith('process-webhook', { webhookEventId: 'evt-new' }, expect.anything());
  });

  it.each([
    ['missing', undefined],
    ['wrong', hmac('other-key', `${PUSH_URL}|${raw}`)],
    ['wrong-length', 'abc'],
    ['computed over re-serialized JSON', hmac('shopee-key', `${PUSH_URL}|${JSON.stringify(JSON.parse(raw))}`)],
  ])('rejects a Shopee webhook whose signature is %s with 401 and stores nothing', async (_label, signature) => {
    const res = await postRaw(
      `${h.baseUrl}/webhooks/shopee`,
      raw,
      signature ? { authorization: signature } : {},
    );
    expect(res.status).toBe(401);
    expect(h.prisma.webhookEvent.create).not.toHaveBeenCalled();
    expect(h.queue.add).not.toHaveBeenCalled();
  });

  it('accepts a TikTok webhook signed over the raw body in Authorization with an empty 200', async () => {
    const res = await postRaw(`${h.baseUrl}/webhooks/tiktok`, raw, {
      authorization: hmac('tt-secret', `tt-app${raw}`),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
    expect(h.prisma.webhookEvent.create).toHaveBeenCalledTimes(1);
    expect(h.queue.add).toHaveBeenCalledWith('process-webhook', { webhookEventId: 'evt-new' }, expect.anything());
  });

  it('rejects a TikTok webhook whose right signature comes only in x-tts-signature with 401 and stores nothing', async () => {
    const res = await postRaw(`${h.baseUrl}/webhooks/tiktok`, raw, {
      'x-tts-signature': hmac('tt-secret', `tt-app${raw}`),
    });
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('');
    expect(h.prisma.webhookEvent.create).not.toHaveBeenCalled();
    expect(h.queue.add).not.toHaveBeenCalled();
  });

  it.each([
    ['tiktok', 'authorization'],
    ['lazada', 'authorization'],
  ])('rejects a %s webhook with a wrong-length signature with 401', async (path, header) => {
    const res = await postRaw(`${h.baseUrl}/webhooks/${path}`, raw, { [header]: 'short' });
    expect(res.status).toBe(401);
    if (path === 'tiktok') expect(await res.text()).toBe('');
    else expect(await res.json()).toEqual(SIGNATURE_REFUSAL);
    expect(h.prisma.webhookEvent.create).not.toHaveBeenCalled();
  });

  it('accepts a Lazada webhook signed over the raw body', async () => {
    const res = await postRaw(`${h.baseUrl}/webhooks/lazada`, raw, {
      authorization: hmac('lz-secret', raw),
    });
    expect(res.status).toBe(200);
    expect(h.prisma.webhookEvent.create).toHaveBeenCalledTimes(1);
  });
});

// Reproducible example: https://partner.tiktokshop.com/docv2/page/64f1997e93f5dc028e357341
const TIKTOK_EXAMPLE_BODY =
  '{"type":1,"tts_notification_id":"7380066284010030890","shop_id":"7495540735365777507","timestamp":1718305585,"data":{"is_on_hold_order":true,"order_id":"576653688135258178","order_status":"UNPAID","update_time":1718305585}}';
const TIKTOK_EXAMPLE_SIGNATURE = '5dec0f11ec2f6783b8deee53c9ffbf8d024302f7c7e7fa55a35d17629031ac05';

describe.each([
  ['NODE_ENV unset', { TIKTOK_APP_KEY: 'abcdef', TIKTOK_APP_SECRET: '123' }],
  ['padded key and secret in development', { TIKTOK_APP_KEY: '  abcdef ', TIKTOK_APP_SECRET: ' 123  ', NODE_ENV: 'development' }],
])('TikTok webhook signature from the documented example (%s)', (_label, config) => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness(config);
  });
  afterAll(async () => {
    await h.app.close();
  });
  beforeEach(() => {
    h.prisma.webhookEvent.create.mockClear();
    h.queue.add.mockClear();
  });

  it('accepts the documented signature in Authorization with an empty 200', async () => {
    const res = await postRaw(`${h.baseUrl}/webhooks/tiktok`, TIKTOK_EXAMPLE_BODY, {
      authorization: TIKTOK_EXAMPLE_SIGNATURE,
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
    expect(h.prisma.webhookEvent.create).toHaveBeenCalledTimes(1);
    expect(h.queue.add).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing', {}],
    ['empty', { authorization: '' }],
    ['uppercase', { authorization: TIKTOK_EXAMPLE_SIGNATURE.toUpperCase() }],
    ['Bearer-prefixed', { authorization: `Bearer ${TIKTOK_EXAMPLE_SIGNATURE}` }],
    ['only in x-tts-signature', { 'x-tts-signature': TIKTOK_EXAMPLE_SIGNATURE }],
    ['wrong', { authorization: hmac('other', `abcdef${TIKTOK_EXAMPLE_BODY}`) }],
    ['wrong-length', { authorization: 'short' }],
    [
      'computed over re-serialized JSON',
      { authorization: hmac('123', `abcdef${JSON.stringify(JSON.parse(TIKTOK_EXAMPLE_BODY), null, 1)}`) },
    ],
  ])('rejects a %s signature with 401 and stores and queues nothing', async (_kind, headers) => {
    const res = await postRaw(`${h.baseUrl}/webhooks/tiktok`, TIKTOK_EXAMPLE_BODY, headers as Record<string, string>);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('');
    expect(h.prisma.webhookEvent.create).not.toHaveBeenCalled();
    expect(h.queue.add).not.toHaveBeenCalled();
  });
});

describe.each([
  ['NODE_ENV production', { NODE_ENV: 'production' }],
  ['key and secret of spaces and a padded Production', { TIKTOK_APP_KEY: '  ', TIKTOK_APP_SECRET: ' ', NODE_ENV: ' Production ' }],
])('TikTok webhooks without app key and secret in production (%s)', (_label, config) => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness(config);
  });
  afterAll(async () => {
    await h.app.close();
  });
  beforeEach(() => {
    h.prisma.webhookEvent.create.mockClear();
    h.queue.add.mockClear();
  });

  const raw = '{"type":1,"tts_notification_id":"N-1","shop_id":"tt-a","data":{"order_id":"O-1","order_status":"CANCEL"}}';

  it.each([
    ['unsigned', {}],
    ['with an Authorization value', { authorization: hmac('', raw) }],
    ['with a Bearer Authorization value', { authorization: 'Bearer anything' }],
  ])('answers 401 to a %s TikTok webhook and stores and queues nothing', async (_kind, headers) => {
    const res = await postRaw(`${h.baseUrl}/webhooks/tiktok`, raw, headers);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('');
    expect(h.prisma.webhookEvent.create).not.toHaveBeenCalled();
    expect(h.queue.add).not.toHaveBeenCalled();
  });
});

describe.each([
  ['NODE_ENV unset', {}],
  ['key and secret of spaces in development', { TIKTOK_APP_KEY: ' ', TIKTOK_APP_SECRET: '   ', NODE_ENV: 'development' }],
])('TikTok webhooks without app key and secret outside production (%s)', (_label, config) => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness(config);
  });
  afterAll(async () => {
    await h.app.close();
  });
  beforeEach(() => {
    h.prisma.webhookEvent.create.mockClear();
  });

  it.each([
    ['unsigned', {}],
    ['with any Authorization value', { authorization: 'Bearer anything' }],
  ])('accepts a %s TikTok webhook and stores it', async (_kind, headers) => {
    const res = await postRaw(`${h.baseUrl}/webhooks/tiktok`, '{"shop_id":"tt-a","tts_notification_id":"N-2"}', headers);
    expect(res.status).toBe(200);
    expect(h.prisma.webhookEvent.create).toHaveBeenCalledTimes(1);
  });
});

describe('Shopee webhook without a configured push URL', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({ SHOPEE_PARTNER_KEY: 'shopee-key', SHOPEE_PUSH_URL: '' });
  });
  afterAll(async () => {
    await h.app.close();
  });

  it('rejects every signed webhook with 401', async () => {
    const raw = '{"shop_id":123,"event_id":"E-10"}';
    const res = await postRaw(`${h.baseUrl}/webhooks/shopee`, raw, {
      authorization: hmac('shopee-key', `|${raw}`),
    });
    expect(res.status).toBe(401);
    expect(h.prisma.webhookEvent.create).not.toHaveBeenCalled();
  });
});

describe('webhooks in sandbox mode', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.app.close();
  });

  it.each(['shopee', 'tiktok', 'lazada'])('accepts an unsigned %s webhook when no secret is configured', async (path) => {
    h.prisma.webhookEvent.create.mockClear();
    const res = await postRaw(`${h.baseUrl}/webhooks/${path}`, '{"shop_id":"shop-a","event_id":"E-11"}');
    expect(res.status).toBe(200);
    expect(h.prisma.webhookEvent.create).toHaveBeenCalledTimes(1);
  });

  it('answers 200 and leaves the stored event untouched when its job cannot be queued', async () => {
    h.prisma.webhookEvent.update.mockClear();
    h.prisma.webhookEvent.updateMany.mockClear();
    h.queue.add.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.1.2.3:6379'));
    const res = await postRaw(`${h.baseUrl}/webhooks/shopee`, '{"shop_id":"shop-a","event_id":"E-12"}');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, deduplicated: false, webhookEventId: 'evt-new' });
    expect(h.prisma.webhookEvent.update).not.toHaveBeenCalled();
    expect(h.prisma.webhookEvent.updateMany).not.toHaveBeenCalled();
  });
});

describe('webhook event routing', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.app.close();
  });

  it.each([
    ['evt-no-shop', 'Webhook has no shop id'],
    ['evt-unknown-shop', 'No connected SHOPEE shop shop-unknown'],
  ])('marks %s IGNORED with its reason, creates no order and does not throw', async (eventId, reason) => {
    h.prisma.webhookEvent.update.mockClear();
    h.prisma.$transaction.mockClear();

    await expect(h.syncService.executeWebhookEvent(eventId)).resolves.toBeUndefined();

    expect(h.prisma.$transaction).not.toHaveBeenCalled();
    expect(h.prisma.order.findFirst).not.toHaveBeenCalled();
    expect(h.prisma.webhookEvent.update).toHaveBeenCalledTimes(1);
    const { where, data } = h.prisma.webhookEvent.update.mock.calls[0][0];
    expect(where).toEqual({ id: eventId });
    expect(data).toMatchObject({
      status: WebhookStatus.IGNORED,
      errorMessage: reason,
      attempts: { increment: 1 },
    });
    expect(data.processedAt).toBeInstanceOf(Date);
  });
});

describe('simulate webhook', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.app.close();
  });
  beforeEach(() => {
    h.prisma.webhookEvent.create.mockClear();
    h.queue.add.mockClear();
  });

  it('answers 400 on a live connection and creates and queues nothing', async () => {
    const res = await fetch(`${h.baseUrl}/channels/conn-a-live/simulate-webhook`, {
      method: 'POST',
      headers: { 'x-test-org': ORG_A },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe('Simulated webhooks are only available for sandbox connections');
    expect(h.prisma.webhookEvent.create).not.toHaveBeenCalled();
    expect(h.queue.add).not.toHaveBeenCalled();
  });

  it('queues a simulated event on a sandbox connection', async () => {
    const res = await fetch(`${h.baseUrl}/channels/conn-a/simulate-webhook`, {
      method: 'POST',
      headers: { 'x-test-org': ORG_A },
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ queued: true, webhookEventId: 'evt-new' });
    expect(h.prisma.webhookEvent.create).toHaveBeenCalledTimes(1);
    expect(h.queue.add).toHaveBeenCalledWith('process-webhook', { webhookEventId: 'evt-new' }, expect.anything());
  });

  it('answers 503 and marks the simulated event FAILED when its job cannot be queued', async () => {
    h.prisma.webhookEvent.updateMany.mockClear();
    h.queue.add.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.1.2.3:6379'));
    const res = await fetch(`${h.baseUrl}/channels/conn-a/simulate-webhook`, {
      method: 'POST',
      headers: { 'x-test-org': ORG_A },
    });
    expect(res.status).toBe(503);
    expect((await res.json()).message).toBe(JOB_QUEUE_UNAVAILABLE);
    expect(h.prisma.webhookEvent.updateMany).toHaveBeenCalledWith({
      where: { id: 'evt-new', status: WebhookStatus.PENDING },
      data: { status: WebhookStatus.FAILED, errorMessage: JOB_QUEUE_UNAVAILABLE },
    });
  });

  it('answers 503 to Sync orders and marks its log FAILED when its job cannot be queued', async () => {
    h.prisma.syncJobLog.updateMany.mockClear();
    h.queue.add.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.1.2.3:6379'));
    const res = await fetch(`${h.baseUrl}/channels/conn-a/sync-orders`, {
      method: 'POST',
      headers: { 'x-test-org': ORG_A },
    });
    expect(res.status).toBe(503);
    expect((await res.json()).message).toBe(JOB_QUEUE_UNAVAILABLE);
    expect(h.prisma.syncJobLog.updateMany).toHaveBeenCalledWith({
      where: { id: 'log-1', status: SyncJobStatus.QUEUED },
      data: { status: SyncJobStatus.FAILED, errorMessage: JOB_QUEUE_UNAVAILABLE, finishedAt: expect.any(Date) },
    });
  });
});

describe('connect channel', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.app.close();
  });
  beforeEach(() => {
    h.prisma.channelConnection.upsert.mockClear();
  });

  function connect(organizationId: string, shopId: string) {
    return fetch(`${h.baseUrl}/channels/connect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-org': organizationId },
      body: JSON.stringify({ channel: SalesChannel.SHOPEE, shopId, shopName: 'Shop', isSandbox: true }),
    });
  }

  it('answers 409 when another organization already holds the shop id', async () => {
    const res = await connect(ORG_EMPTY, 'shop-a');
    expect(res.status).toBe(409);
    expect(h.prisma.channelConnection.upsert).not.toHaveBeenCalled();
  });

  it('reconnects a shop the caller organization already holds', async () => {
    const res = await connect(ORG_B, 'shop-b');
    expect(res.status).toBe(201);
    expect(h.prisma.channelConnection.upsert).toHaveBeenCalledTimes(1);
  });

  it('connects a shop id no organization holds', async () => {
    const res = await connect(ORG_EMPTY, 'shop-new');
    expect(res.status).toBe(201);
    expect(h.prisma.channelConnection.upsert).toHaveBeenCalledTimes(1);
  });
});

const LIVE_ROUTING_CONNECTIONS: Row[] = [
  ...CONNECTIONS,
  {
    id: 'conn-shopee-live',
    organizationId: ORG_A,
    channel: SalesChannel.SHOPEE,
    shopId: 'sp-live',
    isSandbox: false,
    status: 'CONNECTED',
  },
  {
    id: 'conn-lazada-live',
    organizationId: ORG_A,
    channel: SalesChannel.LAZADA,
    shopId: 'lz-live',
    isSandbox: false,
    status: 'CONNECTED',
  },
];

const FORGED_SIMULATED_EVENTS: Row[] = [
  {
    id: 'evt-forged-shopee',
    provider: SalesChannel.SHOPEE,
    shopId: 'sp-live',
    externalEventId: 'E-FORGED-SP',
    status: WebhookStatus.PENDING,
    payload: {
      data: { ordersn: 'SN-FORGED', items: [{ sku: 'SKU', quantity: 1 }] },
      [SIMULATED_CONNECTION_KEY]: 'conn-shopee-live',
    },
  },
  {
    id: 'evt-forged-tiktok',
    provider: SalesChannel.TIKTOK_SHOP,
    shopId: 'tt-a',
    externalEventId: 'tt-a:N-FORGED',
    status: WebhookStatus.PENDING,
    payload: {
      type: 1,
      shop_id: 'tt-a',
      data: { order_id: 'TT-FORGED', order_status: 'AWAITING_SHIPMENT', items: [{ sku: 'SKU', quantity: 1 }] },
      [SIMULATED_CONNECTION_KEY]: 'conn-a-live',
    },
  },
  {
    id: 'evt-forged-lazada',
    provider: SalesChannel.LAZADA,
    shopId: 'lz-live',
    externalEventId: 'E-FORGED-LZ',
    status: WebhookStatus.PENDING,
    payload: {
      data: { order_id: 'LZ-FORGED', order_status: 'pending', items: [{ sku: 'SKU', quantity: 1 }] },
      [SIMULATED_CONNECTION_KEY]: 'conn-lazada-live',
    },
  },
];

describe('simulated webhook routing', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({}, { connections: LIVE_ROUTING_CONNECTIONS, events: FORGED_SIMULATED_EVENTS });
  });
  afterAll(async () => {
    await h.app.close();
  });
  beforeEach(() => {
    h.prisma.webhookEvent.update.mockClear();
    h.prisma.order.findFirst.mockClear();
    h.prisma.$transaction.mockClear();
    h.prisma.syncJobLog.create.mockClear();
    h.queue.add.mockClear();
  });

  it.each([
    ['SHOPEE', 'evt-forged-shopee'],
    ['TIKTOK_SHOP', 'evt-forged-tiktok'],
    ['LAZADA', 'evt-forged-lazada'],
  ])('ignores a %s event whose simulated connection id names a live connection', async (_provider, eventId) => {
    await expect(h.syncService.executeWebhookEvent(eventId)).resolves.toBeUndefined();

    expect(h.prisma.webhookEvent.update).toHaveBeenCalledTimes(1);
    const { where, data } = h.prisma.webhookEvent.update.mock.calls[0][0];
    expect(where).toEqual({ id: eventId });
    expect(data).toMatchObject({
      status: WebhookStatus.IGNORED,
      errorMessage: 'Simulated webhooks are only available for sandbox connections',
      attempts: { increment: 1 },
    });
    expect(data.processedAt).toBeInstanceOf(Date);
    expect(h.prisma.order.findFirst).not.toHaveBeenCalled();
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
    expect(h.prisma.syncJobLog.create).not.toHaveBeenCalled();
    expect(h.queue.add).not.toHaveBeenCalled();
  });

  it('processes a simulated event only for the connection that created it', async () => {
    const res = await fetch(`${h.baseUrl}/channels/conn-b-claimed/simulate-webhook`, {
      method: 'POST',
      headers: { 'x-test-org': ORG_B },
    });
    expect(res.status).toBe(201);
    const { webhookEventId } = await res.json();

    await h.syncService.executeWebhookEvent(webhookEventId);

    const orgs = h.prisma.order.findFirst.mock.calls.map((c: Row[]) => c[0].where.organizationId);
    expect(orgs.length).toBeGreaterThan(0);
    expect(orgs).not.toContain(ORG_A);
    expect(h.prisma.syncJobLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ organizationId: ORG_B, channelConnectionId: 'conn-b-claimed' }),
      }),
    );
  });
});

describe.each([
  ['NODE_ENV production', { NODE_ENV: 'production' }],
  ['key and secret of spaces and a padded Production', { NODE_ENV: ' Production ', SHOPEE_PARTNER_KEY: '  ', LAZADA_APP_SECRET: ' ' }],
])('Shopee and Lazada webhooks without their secret in production (%s)', (_label, config) => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({ ...config, SHOPEE_PUSH_URL: PUSH_URL });
  });
  afterAll(async () => {
    await h.app.close();
  });
  beforeEach(() => {
    h.prisma.webhookEvent.create.mockClear();
    h.queue.add.mockClear();
  });

  const raw = '{"shop_id":"shop-a","event_id":"E-20","data":{"ordersn":"SN-20"}}';

  it.each([
    ['shopee', 'unsigned', {}],
    ['shopee', 'with an Authorization value', { authorization: hmac('', `${PUSH_URL}|${raw}`) }],
    ['lazada', 'unsigned', {}],
    ['lazada', 'with an Authorization value', { authorization: hmac('', raw) }],
  ])('answers 401 to a %s webhook %s and stores and queues nothing', async (path, _kind, headers) => {
    const res = await postRaw(`${h.baseUrl}/webhooks/${path}`, raw, headers as Record<string, string>);
    expect(res.status).toBe(401);
    expect((await res.json()).message).toBe('Invalid webhook signature');
    expect(h.prisma.webhookEvent.create).not.toHaveBeenCalled();
    expect(h.queue.add).not.toHaveBeenCalled();
  });
});

describe.each([
  ['NODE_ENV unset', {}],
  ['partner key and app secret of spaces in development', { NODE_ENV: 'development', SHOPEE_PARTNER_KEY: '  ', LAZADA_APP_SECRET: ' ' }],
])('Shopee and Lazada webhooks without their secret outside production (%s)', (_label, config) => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness(config);
  });
  afterAll(async () => {
    await h.app.close();
  });
  beforeEach(() => {
    h.prisma.webhookEvent.create.mockClear();
  });

  it.each(['shopee', 'lazada'])('accepts an unsigned %s webhook and stores it', async (path) => {
    const res = await postRaw(`${h.baseUrl}/webhooks/${path}`, '{"shop_id":"shop-a","event_id":"E-30"}');
    expect(res.status).toBe(200);
    expect(h.prisma.webhookEvent.create).toHaveBeenCalledTimes(1);
  });
});

describe('Shopee and Lazada webhook signatures in production with padded secrets', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({
      NODE_ENV: 'production',
      SHOPEE_PARTNER_KEY: ' shopee-key ',
      SHOPEE_PUSH_URL: PUSH_URL,
      LAZADA_APP_SECRET: ' lz-secret ',
    });
  });
  afterAll(async () => {
    await h.app.close();
  });
  beforeEach(() => {
    h.prisma.webhookEvent.create.mockClear();
    h.queue.add.mockClear();
  });

  const raw = '{ "data": {"ordersn": "SN-31"}, "shop_id": 131, "event_id": "E-31" }';

  it('accepts a Shopee webhook signed with the trimmed partner key over the push URL and the raw body', async () => {
    const res = await postRaw(`${h.baseUrl}/webhooks/shopee`, raw, {
      authorization: hmac('shopee-key', `${PUSH_URL}|${raw}`),
    });
    expect(res.status).toBe(200);
    expect(h.prisma.webhookEvent.create).toHaveBeenCalledTimes(1);
  });

  it('accepts a Lazada webhook signed with the trimmed app secret over the raw body', async () => {
    const res = await postRaw(`${h.baseUrl}/webhooks/lazada`, raw, { authorization: hmac('lz-secret', raw) });
    expect(res.status).toBe(200);
    expect(h.prisma.webhookEvent.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['shopee', 'missing', {}],
    ['shopee', 'wrong', { authorization: hmac(' shopee-key ', `${PUSH_URL}|${raw}`) }],
    ['lazada', 'missing', {}],
    ['lazada', 'wrong', { authorization: hmac(' lz-secret ', raw) }],
  ])('rejects a %s webhook whose signature is %s with 401 and stores nothing', async (path, _kind, headers) => {
    const res = await postRaw(`${h.baseUrl}/webhooks/${path}`, raw, headers as Record<string, string>);
    expect(res.status).toBe(401);
    expect((await res.json()).message).toBe('Invalid webhook signature');
    expect(h.prisma.webhookEvent.create).not.toHaveBeenCalled();
    expect(h.queue.add).not.toHaveBeenCalled();
  });
});

const SHOPEE_CREDENTIALS = { SHOPEE_PARTNER_ID: '1001', SHOPEE_PARTNER_KEY: 'sp-key' };
const SHOPEE_LIVE_SHOP = 'sp-live';

function liveConnection(overrides: Row = {}): Row {
  return {
    id: 'conn-sp-live',
    organizationId: ORG_A,
    channel: SalesChannel.SHOPEE,
    shopId: SHOPEE_LIVE_SHOP,
    isSandbox: false,
    status: ConnectionStatus.CONNECTED,
    createdAt: new Date(0),
    ...overrides,
  };
}

const WELL_FORMED_SHOPEE_ORDER = { data: { ordersn: 'SN-LIVE', items: [{ sku: 'SKU', quantity: 1 }] } };

function processing(options: { settings?: Record<string, string>; connections?: Row[] } = {}) {
  const connections = options.connections ?? [liveConnection()];
  const events: Row[] = [];
  const logs: Row[] = [];
  let nextLog = 1;
  const strictMatch = (row: Row, where: Row = {}) => Object.entries(where).every(([key, value]) => row[key] === value);
  const prisma = {
    webhookEvent: {
      findUnique: jest.fn(async (args: Row) => events.find((e) => e.id === args.where.id) ?? null),
      update: jest.fn(async (args: Row) => {
        const row = events.find((e) => e.id === args.where.id)!;
        const { attempts, ...data } = args.data;
        Object.assign(row, data, { attempts: (row.attempts ?? 0) + (attempts?.increment ?? 0) });
        return { ...row };
      }),
    },
    channelConnection: {
      findFirst: jest.fn(async (args: Row = {}) => connections.find((c) => strictMatch(c, args.where)) ?? null),
    },
    syncJobLog: {
      create: jest.fn(async (args: Row) => {
        const row = { id: `log-${nextLog++}`, ...args.data };
        logs.push(row);
        return { ...row };
      }),
      delete: jest.fn(async (args: Row) => {
        const index = logs.findIndex((l) => l.id === args.where.id);
        return logs.splice(index, 1)[0];
      }),
      findFirst: jest.fn(async (args: Row) => logs.find((l) => strictMatch(l, args.where)) ?? null),
      updateMany: jest.fn(async (args: Row) => {
        const hit = logs.filter((l) => strictMatch(l, args.where));
        for (const row of hit) Object.assign(row, args.data);
        return { count: hit.length };
      }),
    },
    order: { findFirst: jest.fn(async (): Promise<Row | null> => ({ id: 'order-1' })) },
    $transaction: jest.fn(async () => ({ kind: 'unchanged' })),
  };
  const queue = {
    add: jest.fn(async (_name: string, data: Row, _opts?: Row): Promise<{ id: string | undefined }> => ({ id: data.logId })),
    getJob: jest.fn(async (_id: string): Promise<Row | undefined> => undefined),
  };
  const settings = options.settings ?? SHOPEE_CREDENTIALS;
  const config = {
    get: (key: string, fallback?: unknown) => (key in settings ? settings[key] : fallback),
  } as unknown as ConfigService;
  const shopee = new ShopeeAdapter(config);
  const lazada = new LazadaAdapter(config);
  const normalizeShopee = jest.spyOn(shopee, 'normalizeWebhookPayload');
  const normalizeLazada = jest.spyOn(lazada, 'normalizeWebhookPayload');
  const service = new ChannelSyncService(
    prisma as unknown as PrismaService,
    {} as CryptoService,
    shopee,
    new TikTokShopAdapter(config),
    lazada,
    queue as unknown as Queue,
  );
  const addEvent = (payload: Row, provider: SalesChannel = SalesChannel.SHOPEE, shopId = SHOPEE_LIVE_SHOP) => {
    const event = {
      id: `evt-${events.length + 1}`,
      provider,
      shopId,
      externalEventId: `E-${events.length + 1}`,
      payload,
      status: WebhookStatus.PENDING,
    };
    events.push(event);
    return event;
  };
  const orderSyncAdds = () => queue.add.mock.calls.filter((call) => call[0] === 'sync-orders');
  const logsOf = (jobType: string) => logs.filter((l) => l.jobType === jobType);
  return { prisma, queue, service, events, logs, addEvent, normalizeShopee, normalizeLazada, orderSyncAdds, logsOf };
}

describe('Processing a Shopee webhook of a live shop', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    ['a well-formed order', WELL_FORMED_SHOPEE_ORDER],
    ['an empty object', {}],
  ])('queues only the order sync of the shop for a payload holding %s', async (_kind, payload) => {
    const t = processing();
    const event = t.addEvent(payload);

    await t.service.executeWebhookEvent(event.id);

    expect(t.orderSyncAdds()).toHaveLength(1);
    const [, data, opts] = t.orderSyncAdds()[0];
    expect(data).toEqual({ logId: 'log-1', organizationId: ORG_A, channelConnectionId: 'conn-sp-live' });
    expect(opts).toMatchObject({ jobId: 'log-1', deduplication: { id: 'sync-orders-conn-sp-live' } });
    expect(opts).not.toHaveProperty('delay');
    expect(t.logsOf('SYNC_ORDERS')).toEqual([
      expect.objectContaining({ organizationId: ORG_A, channelConnectionId: 'conn-sp-live', status: SyncJobStatus.QUEUED }),
    ]);
    expect(t.normalizeShopee).not.toHaveBeenCalled();
    expect(t.prisma.order.findFirst).not.toHaveBeenCalled();
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.PROCESSED, attempts: 1 });
    expect(t.events[0].processedAt).toBeInstanceOf(Date);
    expect(t.logsOf('PROCESS_WEBHOOK')).toEqual([
      expect.objectContaining({
        organizationId: ORG_A,
        channelConnectionId: 'conn-sp-live',
        status: SyncJobStatus.COMPLETED,
        summary: `Webhook ${event.externalEventId}: order sync queued`,
      }),
    ]);
  });

  it('joins and starts the pending order sync of the shop instead of adding a second one', async () => {
    const t = processing();
    t.logs.push({ id: 'log-pending', organizationId: ORG_A, jobType: 'SYNC_ORDERS', status: SyncJobStatus.QUEUED });
    const pending = { isDelayed: jest.fn(async () => true), promote: jest.fn(async () => undefined) };
    t.queue.add.mockResolvedValueOnce({ id: 'log-pending' });
    t.queue.getJob.mockResolvedValueOnce(pending);
    const event = t.addEvent(WELL_FORMED_SHOPEE_ORDER);

    await t.service.executeWebhookEvent(event.id);

    expect(t.orderSyncAdds()).toHaveLength(1);
    expect(t.prisma.syncJobLog.delete).toHaveBeenCalledWith({ where: { id: 'log-1' } });
    expect(t.logsOf('SYNC_ORDERS').map((l) => l.id)).toEqual(['log-pending']);
    expect(t.queue.getJob).toHaveBeenCalledWith('log-pending');
    expect(pending.promote).toHaveBeenCalledTimes(1);
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.PROCESSED, attempts: 1 });
    expect(t.logsOf('PROCESS_WEBHOOK')).toEqual([
      expect.objectContaining({ status: SyncJobStatus.COMPLETED, summary: `Webhook ${event.externalEventId}: order sync queued` }),
    ]);
  });

  it.each([
    ['without a partner id', { SHOPEE_PARTNER_KEY: 'sp-key' }],
    ['with a partner id and key of spaces', { SHOPEE_PARTNER_ID: '  ', SHOPEE_PARTNER_KEY: ' ' }],
  ])('ignores the event %s', async (_kind, settings) => {
    const t = processing({ settings });
    t.addEvent(WELL_FORMED_SHOPEE_ORDER);

    await t.service.executeWebhookEvent(t.events[0].id);

    expectIgnored(t, 'Shopee credentials are not configured');
  });

  it.each([ConnectionStatus.EXPIRED, ConnectionStatus.DISCONNECTED])('ignores the event of a %s shop', async (status) => {
    const t = processing({ connections: [liveConnection({ status })] });
    t.addEvent(WELL_FORMED_SHOPEE_ORDER);

    await t.service.executeWebhookEvent(t.events[0].id);

    expectIgnored(t, 'Shop is not connected');
  });

  function expectIgnored(t: ReturnType<typeof processing>, reason: string) {
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.IGNORED, errorMessage: reason, attempts: 1 });
    expect(t.events[0].processedAt).toBeInstanceOf(Date);
    expect(t.queue.add).not.toHaveBeenCalled();
    expect(t.normalizeShopee).not.toHaveBeenCalled();
    expect(t.prisma.order.findFirst).not.toHaveBeenCalled();
    expect(t.logsOf('SYNC_ORDERS')).toEqual([]);
    expect(t.logsOf('PROCESS_WEBHOOK')).toEqual([]);
  }

  function expectQueueFailure(t: ReturnType<typeof processing>) {
    expect(t.logsOf('SYNC_ORDERS')).toEqual([
      expect.objectContaining({ status: SyncJobStatus.FAILED, errorMessage: JOB_QUEUE_UNAVAILABLE }),
    ]);
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.FAILED, attempts: 1 });
    expect(t.logsOf('PROCESS_WEBHOOK')).toEqual([]);
    expect(t.prisma.order.findFirst).not.toHaveBeenCalled();
  }

  it('fails the event and rejects when the order sync add stalls for 2000 ms', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    const t = processing();
    t.queue.add.mockImplementation(() => new Promise<never>(() => undefined));
    const event = t.addEvent(WELL_FORMED_SHOPEE_ORDER);

    let settled = false;
    const outcome = t.service.executeWebhookEvent(event.id).then(
      () => {
        settled = true;
        return undefined;
      },
      (err: unknown) => {
        settled = true;
        return err;
      },
    );
    await jest.advanceTimersByTimeAsync(AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS - 1);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);

    expect(await outcome).toBeInstanceOf(Error);
    expectQueueFailure(t);
  });

  it('fails the event and rejects without the Redis address when the order sync add is refused', async () => {
    const t = processing();
    t.queue.add.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.1.2.3:6379'));
    const event = t.addEvent(WELL_FORMED_SHOPEE_ORDER);

    const err = await t.service.executeWebhookEvent(event.id).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain('10.1.2.3');
    expectQueueFailure(t);
  });
});

describe('Processing a webhook of a sandbox Shopee shop or a live Lazada shop', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('builds the order of a sandbox Shopee shop from the payload and queues no order sync', async () => {
    const t = processing({ connections: [liveConnection({ id: 'conn-sp-sandbox', isSandbox: true })] });
    const event = t.addEvent(WELL_FORMED_SHOPEE_ORDER);

    await t.service.executeWebhookEvent(event.id);

    expect(t.normalizeShopee).toHaveBeenCalledTimes(1);
    expect(t.normalizeShopee.mock.results[0].value).toMatchObject({ externalOrderId: 'SN-LIVE' });
    expect(t.prisma.order.findFirst).toHaveBeenCalledTimes(1);
    expect(t.orderSyncAdds()).toEqual([]);
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.PROCESSED, attempts: 1 });
    expect(t.logsOf('PROCESS_WEBHOOK')).toEqual([
      expect.objectContaining({
        channelConnectionId: 'conn-sp-sandbox',
        status: SyncJobStatus.COMPLETED,
        summary: `Webhook ${event.externalEventId}: order SN-LIVE unchanged`,
      }),
    ]);
  });

  it('builds the order of a live connected Lazada shop from the payload and queues no order sync', async () => {
    const t = processing({
      connections: [liveConnection({ id: 'conn-lz-live', channel: SalesChannel.LAZADA, shopId: 'lz-live' })],
    });
    const event = t.addEvent(
      { data: { order_id: 'LZ-1', order_status: 'pending', items: [{ sku: 'SKU', quantity: 1 }] } },
      SalesChannel.LAZADA,
      'lz-live',
    );

    await t.service.executeWebhookEvent(event.id);

    expect(t.normalizeLazada).toHaveBeenCalledTimes(1);
    expect(t.normalizeLazada.mock.results[0].value).toMatchObject({ externalOrderId: 'LZ-1' });
    expect(t.prisma.order.findFirst).toHaveBeenCalledTimes(1);
    expect(t.orderSyncAdds()).toEqual([]);
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.PROCESSED, attempts: 1 });
    expect(t.logsOf('PROCESS_WEBHOOK')).toEqual([
      expect.objectContaining({
        channelConnectionId: 'conn-lz-live',
        status: SyncJobStatus.COMPLETED,
        summary: `Webhook ${event.externalEventId}: order LZ-1 unchanged`,
      }),
    ]);
  });
});
