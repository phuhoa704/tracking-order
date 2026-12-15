import 'reflect-metadata';
import * as crypto from 'crypto';
import { ExecutionContext, INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { SalesChannel, SyncJobStatus, WebhookStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { JwtAuthGuard } from '../auth/auth.decorators';
import { CryptoService } from './crypto.service';
import { CHANNEL_SYNC_QUEUE, ChannelSyncService, JOB_QUEUE_UNAVAILABLE } from './channel-sync.service';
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

async function createHarness(config: Record<string, string> = {}): Promise<Harness> {
  const prisma = createPrisma(
    CONNECTIONS.map((c) => ({ ...c })),
    EVENTS.map((e) => ({ ...e })),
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
    expect((await res.json()).message).toBe('Invalid webhook signature');
    expect(h.prisma.webhookEvent.create).not.toHaveBeenCalled();
    expect(h.queue.add).not.toHaveBeenCalled();
  });

  it.each([
    ['tiktok', 'authorization'],
    ['lazada', 'authorization'],
  ])('rejects a %s webhook with a wrong-length signature with 401', async (path, header) => {
    const res = await postRaw(`${h.baseUrl}/webhooks/${path}`, raw, { [header]: 'short' });
    expect(res.status).toBe(401);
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
    expect((await res.json()).message).toBe('Invalid webhook signature');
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
    expect((await res.json()).message).toBe('Invalid webhook signature');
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

describe('simulated webhook routing', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.app.close();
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
