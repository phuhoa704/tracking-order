import 'reflect-metadata';
import { createHash } from 'crypto';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { ConnectionStatus, OrderStatus, SalesChannel, SyncJobStatus, WebhookStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import {
  TikTokShopAdapter,
  tiktokSellerDeauthorization,
  tiktokUpcomingAuthorizationExpiration,
  tiktokWebhookTimestamp,
} from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';
import {
  AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS,
  ChannelSyncService,
  JOB_QUEUE_UNAVAILABLE,
  SIMULATED_CONNECTION_KEY,
  TIKTOK_EXPIRATION_TIME_INVALID,
  TIKTOK_WEBHOOK_OLDER_THAN_AUTHORIZATION,
} from './channel-sync.service';
import { WebhooksController } from './channels.controller';
import { CryptoService } from './crypto.service';

type Row = Record<string, any>;

function receiver() {
  const created: Row[] = [];
  const prisma = {
    webhookEvent: {
      findUnique: jest.fn(async (args: Row): Promise<Row | null> => {
        const key = args.where.provider_externalEventId;
        return (
          created.find((row) => row.provider === key.provider && row.externalEventId === key.externalEventId) ?? null
        );
      }),
      create: jest.fn(async (args: Row) => {
        const row = { id: `evt-${created.length + 1}`, ...args.data };
        created.push(row);
        return row;
      }),
    },
  };
  const sync = {
    getAdapter: jest.fn(() => ({ verifyWebhookSignature: () => true })),
    queueReceivedWebhook: jest.fn(async () => undefined),
  };
  const controller = new WebhooksController(prisma as unknown as PrismaService, sync as unknown as ChannelSyncService);
  const post = (body: unknown, raw = JSON.stringify(body)) =>
    controller.receiveTikTok({ rawBody: Buffer.from(raw) } as any, body);
  return { controller, created, prisma, sync, post };
}

function statusChange(notificationId: unknown, orderStatus: string, shopId: unknown = '7495540735365777507'): Row {
  return {
    type: 1,
    tts_notification_id: notificationId,
    shop_id: shopId,
    timestamp: 1718305585,
    data: { is_on_hold_order: false, order_id: '576653688135258178', order_status: orderStatus, update_time: 1718305585 },
  };
}

describe('TikTok webhook event id', () => {
  it('stores two status changes of one order with different notification ids as two events', async () => {
    const { created, sync, post } = receiver();

    await post(statusChange('7380066284010030890', 'AWAITING_SHIPMENT'));
    await post(statusChange('7380066284010030891', 'CANCEL'));

    expect(created).toHaveLength(2);
    expect(created.map((row) => row.provider)).toEqual([SalesChannel.TIKTOK_SHOP, SalesChannel.TIKTOK_SHOP]);
    expect(sync.queueReceivedWebhook).toHaveBeenCalledTimes(2);
  });
});

describe('TikTok webhook event id cases', () => {
  const bodyId = (raw: string) => `sha256:${createHash('sha256').update(Buffer.from(raw)).digest('hex')}`;

  it('ids an event by shop id and notification id, and by the notification id alone without a shop id', async () => {
    const { created, post } = receiver();

    await post(statusChange('7380066284010030890', 'UNPAID', 7495540735));
    await post(statusChange(' 7380066284010030891\n', 'UNPAID', ''));

    expect(created.map((row) => row.externalEventId)).toEqual(['7495540735:7380066284010030890', '7380066284010030891']);
    expect(created[0]).toMatchObject({ shopId: '7495540735', eventType: '1' });
    expect(created[1].shopId).toBeUndefined();
  });

  it.each([
    ['missing', undefined],
    ['empty', ' '],
    ['a number', 7380066284010030],
    ['an object', { id: 'N-1' }],
    ['an array', ['N-1']],
  ])('ids an event whose notification id is %s by the SHA-256 of its raw body', async (_kind, notificationId) => {
    const { created, post } = receiver();
    const body = { ...statusChange(notificationId, 'UNPAID'), event_id: 'E-1', msg_id: 'M-1' };
    const raw = JSON.stringify(body);

    await post(body, raw);

    expect(created).toHaveLength(1);
    expect(created[0].externalEventId).toBe(bodyId(raw));
  });

  it('stores a retried notification once, answers it with nothing and queues it once', async () => {
    const { created, sync, post } = receiver();
    const body = statusChange('7380066284010030890', 'CANCEL');

    await expect(post(body)).resolves.toBeUndefined();
    await expect(post(body)).resolves.toBeUndefined();

    expect(created).toHaveLength(1);
    expect(sync.queueReceivedWebhook).toHaveBeenCalledTimes(1);
  });

  it('stores the same notification id from two shops as two events', async () => {
    const { created, sync, post } = receiver();

    await post(statusChange('7380066284010030890', 'CANCEL', 'shop-1'));
    await post(statusChange('7380066284010030890', 'CANCEL', 'shop-2'));

    expect(created.map((row) => row.externalEventId)).toEqual(['shop-1:7380066284010030890', 'shop-2:7380066284010030890']);
    expect(sync.queueReceivedWebhook).toHaveBeenCalledTimes(2);
  });
});

const LIVE_SHOP = 'tt-live';
const SANDBOX_SHOP = 'tt-sandbox';

function connection(overrides: Row): Row {
  return {
    id: 'conn-live',
    organizationId: 'org-a',
    channel: SalesChannel.TIKTOK_SHOP,
    shopId: LIVE_SHOP,
    isSandbox: false,
    status: ConnectionStatus.CONNECTED,
    createdAt: new Date(0),
    accessTokenEnc: 'enc-access',
    refreshTokenEnc: 'enc-refresh',
    tokenExpiresAt: new Date('2026-12-20T00:00:00.000Z'),
    refreshTokenExpiresAt: new Date('2027-06-01T00:00:00.000Z'),
    lastAuthorizedAt: null,
    autoPushStock: true,
    ...overrides,
  };
}

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, value]) =>
    value instanceof Date ? row[key] instanceof Date && row[key].getTime() === value.getTime() : row[key] === value,
  );
}

function processing(options: { configured?: boolean; connections?: Row[] } = {}) {
  const connections = options.connections ?? [
    connection({}),
    connection({ id: 'conn-sandbox', shopId: SANDBOX_SHOP, isSandbox: true }),
  ];
  const events: Row[] = [];
  const logs: Row[] = [];
  let nextLog = 1;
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
      findFirst: jest.fn(async (args: Row = {}) => connections.find((c) => matches(c, args.where)) ?? null),
      updateMany: jest.fn(async (args: Row) => {
        const hit = connections.filter((c) => matches(c, args.where));
        for (const row of hit) Object.assign(row, args.data);
        return { count: hit.length };
      }),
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
      findFirst: jest.fn(async (args: Row) => logs.find((l) => matches(l, args.where)) ?? null),
      updateMany: jest.fn(async (args: Row) => {
        const hit = logs.filter((l) => matches(l, args.where));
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
  const settings: Record<string, string> =
    options.configured === false ? {} : { TIKTOK_APP_KEY: 'tt-app', TIKTOK_APP_SECRET: 'tt-secret' };
  const config = {
    get: (key: string, fallback?: unknown) => (key in settings ? settings[key] : fallback),
  } as unknown as ConfigService;
  const tiktok = new TikTokShopAdapter(config);
  const normalize = jest.spyOn(tiktok, 'normalizeWebhookPayload');
  const service = new ChannelSyncService(
    prisma as unknown as PrismaService,
    {} as CryptoService,
    new ShopeeAdapter(config),
    tiktok,
    new LazadaAdapter(config),
    queue as unknown as Queue,
  );
  const addEvent = (payload: Row, shopId: string | null = LIVE_SHOP) => {
    const event = {
      id: `evt-${events.length + 1}`,
      provider: SalesChannel.TIKTOK_SHOP,
      shopId,
      externalEventId: `${shopId}:N-${events.length + 1}`,
      eventType: String(payload.type ?? ''),
      payload,
      status: WebhookStatus.PENDING,
    };
    events.push(event);
    return event;
  };
  const orderSyncAdds = () => queue.add.mock.calls.filter((call) => call[0] === 'sync-orders');
  const logsOf = (jobType: string) => logs.filter((l) => l.jobType === jobType);
  return { prisma, queue, service, connections, events, logs, addEvent, normalize, orderSyncAdds, logsOf };
}

describe('Processing a TikTok webhook of a live shop', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('queues only the order sync of the shop for an order status change', async () => {
    const t = processing();
    const event = t.addEvent(statusChange('N-1', 'CANCEL', LIVE_SHOP));

    await t.service.executeWebhookEvent(event.id);

    expect(t.orderSyncAdds()).toHaveLength(1);
    const [, data, opts] = t.orderSyncAdds()[0];
    expect(data).toEqual({ logId: 'log-1', organizationId: 'org-a', channelConnectionId: 'conn-live' });
    expect(opts).toMatchObject({ jobId: 'log-1', deduplication: { id: 'sync-orders-conn-live' } });
    expect(opts).not.toHaveProperty('delay');
    expect(t.logsOf('SYNC_ORDERS')).toEqual([
      expect.objectContaining({ organizationId: 'org-a', channelConnectionId: 'conn-live', status: SyncJobStatus.QUEUED }),
    ]);
    expect(t.normalize).not.toHaveBeenCalled();
    expect(t.prisma.order.findFirst).not.toHaveBeenCalled();
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.PROCESSED, attempts: 1 });
    expect(t.events[0].processedAt).toBeInstanceOf(Date);
    expect(t.logsOf('PROCESS_WEBHOOK')).toEqual([
      expect.objectContaining({
        organizationId: 'org-a',
        channelConnectionId: 'conn-live',
        status: SyncJobStatus.COMPLETED,
        summary: `Webhook ${event.externalEventId}: order 576653688135258178 changed to CANCEL; order sync queued`,
      }),
    ]);
  });

  it('joins and starts the pending order sync of the shop instead of adding a second one', async () => {
    const t = processing();
    t.logs.push({ id: 'log-pending', organizationId: 'org-a', jobType: 'SYNC_ORDERS', status: SyncJobStatus.QUEUED });
    const pending = { isDelayed: jest.fn(async () => true), promote: jest.fn(async () => undefined) };
    t.queue.add.mockResolvedValueOnce({ id: 'log-pending' });
    t.queue.getJob.mockResolvedValueOnce(pending);
    const event = t.addEvent(statusChange('N-1', 'AWAITING_SHIPMENT', LIVE_SHOP));

    await t.service.executeWebhookEvent(event.id);

    expect(t.orderSyncAdds()).toHaveLength(1);
    expect(t.prisma.syncJobLog.delete).toHaveBeenCalledWith({ where: { id: 'log-1' } });
    expect(t.logsOf('SYNC_ORDERS').map((l) => l.id)).toEqual(['log-pending']);
    expect(t.queue.getJob).toHaveBeenCalledWith('log-pending');
    expect(pending.promote).toHaveBeenCalledTimes(1);
    expect(t.events[0].status).toBe(WebhookStatus.PROCESSED);
  });

  it.each([
    ['cancellation status change (type 11)', { ...statusChange('N-1', 'CANCEL'), type: 11 }],
    ['inventory status change (type 27)', { ...statusChange('N-1', 'CANCEL'), type: 27 }],
    ['type 1 without a string order_id', { type: 1, shop_id: LIVE_SHOP, data: { order_id: 576653688135258, order_status: 'CANCEL' } }],
    ['type 1 without a string order_status', { type: 1, shop_id: LIVE_SHOP, data: { order_id: 'O-1', order_status: ' ' } }],
    ['type 1 with data as an array', { type: 1, shop_id: LIVE_SHOP, data: [{ order_id: 'O-1', order_status: 'CANCEL' }] }],
  ])('ignores a %s', async (_kind, payload) => {
    const t = processing();
    const event = t.addEvent(payload);

    await t.service.executeWebhookEvent(event.id);

    expectIgnored(t, 'Only TikTok order status changes are handled');
  });

  it('ignores an order status change while the app key and secret are not set', async () => {
    const t = processing({ configured: false });
    const event = t.addEvent(statusChange('N-1', 'CANCEL', LIVE_SHOP));

    await t.service.executeWebhookEvent(event.id);

    expectIgnored(t, 'TikTok Shop credentials are not configured');
  });

  it.each([ConnectionStatus.EXPIRED, ConnectionStatus.DISCONNECTED])(
    'ignores an order status change of a %s shop',
    async (status) => {
      const t = processing({ connections: [connection({ status })] });
      const event = t.addEvent(statusChange('N-1', 'CANCEL', LIVE_SHOP));

      await t.service.executeWebhookEvent(event.id);

      expectIgnored(t, 'Shop is not connected');
    },
  );

  function expectIgnored(t: ReturnType<typeof processing>, reason: string) {
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.IGNORED, errorMessage: reason, attempts: 1 });
    expect(t.events[0].processedAt).toBeInstanceOf(Date);
    expect(t.queue.add).not.toHaveBeenCalled();
    expect(t.logsOf('SYNC_ORDERS')).toEqual([]);
    expect(t.normalize).not.toHaveBeenCalled();
    expect(t.prisma.order.findFirst).not.toHaveBeenCalled();
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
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
    const event = t.addEvent(statusChange('N-1', 'CANCEL', LIVE_SHOP));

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

  it('fails the event and rejects when the order sync add is refused', async () => {
    const t = processing();
    t.queue.add.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.1.2.3:6379'));
    const event = t.addEvent(statusChange('N-1', 'CANCEL', LIVE_SHOP));

    const err = await t.service.executeWebhookEvent(event.id).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain('10.1.2.3');
    expectQueueFailure(t);
  });
});

function deauthorization(shopId: string = LIVE_SHOP, notificationId = '7327112393057371910'): Row {
  return {
    type: 6,
    tts_notification_id: notificationId,
    shop_id: shopId,
    timestamp: 1644412885,
    data: { message: 'Shop_id {xxx} is deauthorized from your APP by merchant.' },
  };
}

describe('Processing a TikTok seller deauthorization', () => {
  const ERASED = {
    status: ConnectionStatus.EXPIRED,
    accessTokenEnc: null,
    refreshTokenEnc: null,
    tokenExpiresAt: null,
    refreshTokenExpiresAt: null,
  };
  const LIVE_WHERE = { id: 'conn-live', channel: SalesChannel.TIKTOK_SHOP, isSandbox: false, lastAuthorizedAt: null };
  const SUMMARY = (eventId: string) =>
    `Webhook ${eventId}: the seller removed the TikTok Shop authorization; reconnect the shop`;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const { type: _type, ...withoutType } = deauthorization();
  const forms: [string, Row][] = [
    ['type 6', deauthorization()],
    ['type "6"', { ...deauthorization(), type: '6' }],
    ['event_type SELLER_DEAUTHORIZATION without type', { ...withoutType, event_type: 'SELLER_DEAUTHORIZATION' }],
  ];
  const statuses = [ConnectionStatus.CONNECTED, ConnectionStatus.EXPIRED, ConnectionStatus.DISCONNECTED];

  it.each(forms.flatMap(([kind, payload]) => statuses.map((status) => [kind, status, payload] as const)))(
    'marks a live shop EXPIRED and erases its tokens for %s when the shop is %s',
    async (_kind, status, payload) => {
      const t = processing({ connections: [connection({ status })] });
      const before = { ...t.connections[0] };
      const event = t.addEvent(payload);

      await t.service.executeWebhookEvent(event.id);

      expect(t.prisma.channelConnection.updateMany).toHaveBeenCalledTimes(1);
      expect(t.prisma.channelConnection.updateMany).toHaveBeenCalledWith({ where: LIVE_WHERE, data: ERASED });
      expect(t.connections[0]).toEqual({ ...before, ...ERASED });
      expect(t.connections[0].autoPushStock).toBe(true);
      expect(t.queue.add).not.toHaveBeenCalled();
      expect(t.normalize).not.toHaveBeenCalled();
      expect(t.prisma.order.findFirst).not.toHaveBeenCalled();
      expect(t.prisma.$transaction).not.toHaveBeenCalled();
      expect(t.events[0]).toMatchObject({ status: WebhookStatus.PROCESSED, attempts: 1 });
      expect(t.events[0].processedAt).toBeInstanceOf(Date);
      expect(t.logs).toEqual([
        expect.objectContaining({
          organizationId: 'org-a',
          channelConnectionId: 'conn-live',
          jobType: 'PROCESS_WEBHOOK',
          status: SyncJobStatus.COMPLETED,
          summary: SUMMARY(event.externalEventId),
        }),
      ]);
    },
  );

  it('treats a type 6 body that also carries an order id and status as a deauthorization, not an order change', async () => {
    const t = processing();
    const event = t.addEvent({ ...deauthorization(), data: { order_id: '576653688135258178', order_status: 'CANCEL' } });

    await t.service.executeWebhookEvent(event.id);

    expect(t.prisma.channelConnection.updateMany).toHaveBeenCalledWith({ where: LIVE_WHERE, data: ERASED });
    expect(t.orderSyncAdds()).toEqual([]);
    expect(t.queue.add).not.toHaveBeenCalled();
    expect(t.normalize).not.toHaveBeenCalled();
    expect(t.events[0].status).toBe(WebhookStatus.PROCESSED);
    expect(t.logsOf('PROCESS_WEBHOOK').map((l) => l.summary)).toEqual([SUMMARY(event.externalEventId)]);
  });

  it('handles a second deauthorization of the same shop the same way', async () => {
    const t = processing();
    const first = t.addEvent(deauthorization(LIVE_SHOP, 'N-1'));
    const second = t.addEvent(deauthorization(LIVE_SHOP, 'N-2'));

    await t.service.executeWebhookEvent(first.id);
    await t.service.executeWebhookEvent(second.id);

    expect(t.prisma.channelConnection.updateMany).toHaveBeenCalledTimes(2);
    expect(t.prisma.channelConnection.updateMany).toHaveBeenNthCalledWith(2, { where: LIVE_WHERE, data: ERASED });
    expect(t.connections[0]).toMatchObject(ERASED);
    expect(t.events.map((e) => e.status)).toEqual([WebhookStatus.PROCESSED, WebhookStatus.PROCESSED]);
    expect(t.logsOf('PROCESS_WEBHOOK').map((l) => l.summary)).toEqual([
      SUMMARY(first.externalEventId),
      SUMMARY(second.externalEventId),
    ]);
  });

  it('ignores a deauthorization and keeps the connection while the app key and secret are not set', async () => {
    const t = processing({ configured: false });
    const before = t.connections.map((c) => ({ ...c }));
    const event = t.addEvent(deauthorization());

    await t.service.executeWebhookEvent(event.id);

    expect(t.prisma.channelConnection.updateMany).not.toHaveBeenCalled();
    expect(t.connections).toEqual(before);
    expect(t.events[0]).toMatchObject({
      status: WebhookStatus.IGNORED,
      errorMessage: 'TikTok Shop credentials are not configured',
      attempts: 1,
    });
    expect(t.logs).toEqual([]);
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it.each([
    ['a sandbox shop', deauthorization(SANDBOX_SHOP), SANDBOX_SHOP],
    ['a simulated event carrying a live shop id', { ...deauthorization(), [SIMULATED_CONNECTION_KEY]: 'conn-sandbox' }, LIVE_SHOP],
    ['a shop id OMS does not hold', deauthorization('tt-unknown'), 'tt-unknown'],
  ])('changes no connection for a deauthorization of %s', async (_kind, payload, shopId) => {
    const t = processing();
    const before = t.connections.map((c) => ({ ...c }));
    const event = t.addEvent(payload, shopId);

    await t.service.executeWebhookEvent(event.id);

    expect(t.prisma.channelConnection.updateMany).not.toHaveBeenCalled();
    expect(t.connections).toEqual(before);
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.IGNORED, attempts: 1 });
    expect(t.logs).toEqual([]);
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it.each([
    ['type 16', { ...withoutType, type: 16 }],
    ['type "06"', { ...withoutType, type: '06' }],
    ['lower-case event_type seller_deauthorization', { ...withoutType, event_type: 'seller_deauthorization' }],
  ])('is not a deauthorization: a live shop event with %s is ignored', async (_kind, payload) => {
    const t = processing();
    const before = t.connections.map((c) => ({ ...c }));
    const event = t.addEvent(payload);

    await t.service.executeWebhookEvent(event.id);

    expect(t.prisma.channelConnection.updateMany).not.toHaveBeenCalled();
    expect(t.connections).toEqual(before);
    expect(t.events[0]).toMatchObject({
      status: WebhookStatus.IGNORED,
      errorMessage: 'Only TikTok order status changes are handled',
      attempts: 1,
    });
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it.each([
    ['type 6', { type: 6 }],
    ['type "6"', { type: '6' }],
    ['event_type SELLER_DEAUTHORIZATION', { event_type: 'SELLER_DEAUTHORIZATION' }],
    ['type 6 with a message naming nothing', { type: 6, data: { message: 'anything' } }],
  ])('recognizes a seller deauthorization with %s', (_kind, payload) => {
    expect(tiktokSellerDeauthorization(payload)).toBe(true);
  });

  it.each([
    ['type 16', { type: 16 }],
    ['type "06"', { type: '06' }],
    ['type " 6"', { type: ' 6' }],
    ['type 1', { type: 1 }],
    ['type 7', { type: 7 }],
    ['lower-case event_type', { event_type: 'seller_deauthorization' }],
    ['event_type with spaces', { event_type: ' SELLER_DEAUTHORIZATION ' }],
    ['a message saying deauthorized', { data: { message: 'Shop_id {xxx} is deauthorized from your APP by merchant.' } }],
    ['null', null],
    ['an array', [{ type: 6 }]],
    ['a string body', '{"type":6}'],
  ])('does not recognize %s as a seller deauthorization', (_kind, payload) => {
    expect(tiktokSellerDeauthorization(payload)).toBe(false);
  });
});

const EXPIRATION_NOW = new Date('2026-12-15T00:00:00.000Z');
const AUTH_END = new Date('2027-01-04T00:00:00.000Z');
const AUTH_END_SECONDS = AUTH_END.getTime() / 1000;

function expiration(expirationTime: unknown = String(AUTH_END_SECONDS), shopId: string = LIVE_SHOP): Row {
  return {
    type: 7,
    tts_notification_id: '7327112393057371911',
    shop_id: shopId,
    timestamp: 1644412885,
    data: {
      message: 'Your authorization for this shop is about to expire.',
      expiration_time: expirationTime,
    },
  };
}

describe('Processing a TikTok upcoming authorization expiration', () => {
  const LIVE_WHERE = {
    id: 'conn-live',
    channel: SalesChannel.TIKTOK_SHOP,
    isSandbox: false,
    status: ConnectionStatus.CONNECTED,
    refreshTokenEnc: 'enc-refresh',
  };
  const SUMMARY = (eventId: string, end: Date = AUTH_END) =>
    `Webhook ${eventId}: TikTok Shop authorization ends on ${end.toISOString()}`;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    jest.setSystemTime(EXPIRATION_NOW);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const { type: _type, ...withoutType } = expiration();
  const forms: [string, Row][] = [
    ['type 7 with expiration_time a digit string', expiration()],
    ['type "7"', { ...expiration(), type: '7' }],
    [
      'event_type UPCOMING_AUTHORIZATION_EXPIRATION without type and expiration_time a number',
      { ...withoutType, event_type: 'UPCOMING_AUTHORIZATION_EXPIRATION', data: { expiration_time: AUTH_END_SECONDS } },
    ],
    [
      'type 7 that also carries an order id and status',
      {
        ...expiration(),
        data: { ...expiration().data, order_id: '576653688135258178', order_status: 'CANCEL' },
      },
    ],
  ];

  it.each(forms)('stores the authorization end of a live connected shop for %s', async (_kind, payload) => {
    const t = processing();
    const before = { ...t.connections[0] };
    const event = t.addEvent(payload);

    await t.service.executeWebhookEvent(event.id);

    expect(t.prisma.channelConnection.updateMany).toHaveBeenCalledTimes(1);
    expect(t.prisma.channelConnection.updateMany).toHaveBeenCalledWith({
      where: LIVE_WHERE,
      data: { refreshTokenExpiresAt: AUTH_END },
    });
    expect(t.connections[0]).toEqual({ ...before, refreshTokenExpiresAt: AUTH_END });
    expect(t.queue.add).not.toHaveBeenCalled();
    expect(t.normalize).not.toHaveBeenCalled();
    expect(t.prisma.order.findFirst).not.toHaveBeenCalled();
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.PROCESSED, attempts: 1 });
    expect(t.events[0].processedAt).toBeInstanceOf(Date);
    expect(t.logs).toEqual([
      expect.objectContaining({
        organizationId: 'org-a',
        channelConnectionId: 'conn-live',
        jobType: 'PROCESS_WEBHOOK',
        status: SyncJobStatus.COMPLETED,
        summary: SUMMARY(event.externalEventId),
      }),
    ]);
  });

  it('keeps the stored authorization end when a later notice arrives', async () => {
    const t = processing();
    const laterEnd = new Date('2027-01-05T00:00:00.000Z');
    const first = t.addEvent(expiration());
    const second = t.addEvent(expiration(String(laterEnd.getTime() / 1000)));

    await t.service.executeWebhookEvent(first.id);
    await t.service.executeWebhookEvent(second.id);

    expect(t.prisma.channelConnection.updateMany).toHaveBeenNthCalledWith(2, {
      where: LIVE_WHERE,
      data: { refreshTokenExpiresAt: AUTH_END },
    });
    expect(t.connections[0].refreshTokenExpiresAt).toEqual(AUTH_END);
    expect(t.events.map((e) => e.status)).toEqual([WebhookStatus.PROCESSED, WebhookStatus.PROCESSED]);
    expect(t.logsOf('PROCESS_WEBHOOK').map((l) => l.summary)).toEqual([
      SUMMARY(first.externalEventId),
      SUMMARY(second.externalEventId, AUTH_END),
    ]);
  });

  it.each([
    ['an earlier stored end', new Date('2027-01-02T00:00:00.000Z'), new Date('2027-01-02T00:00:00.000Z')],
    ['a later stored end', new Date('2027-06-01T00:00:00.000Z'), AUTH_END],
    ['a stored end equal to the notice', new Date(AUTH_END.getTime()), AUTH_END],
    ['a stored end that has already passed', new Date('2026-12-14T00:00:00.000Z'), new Date('2026-12-14T00:00:00.000Z')],
    ['no stored end', null, AUTH_END],
  ])('writes the earlier of the notice and the stored end for %s', async (_kind, stored, written) => {
    const t = processing({ connections: [connection({ refreshTokenExpiresAt: stored })] });
    const event = t.addEvent(expiration());

    await t.service.executeWebhookEvent(event.id);

    expect(t.prisma.channelConnection.updateMany).toHaveBeenCalledTimes(1);
    expect(t.prisma.channelConnection.updateMany).toHaveBeenCalledWith({
      where: LIVE_WHERE,
      data: { refreshTokenExpiresAt: written },
    });
    expect(t.connections[0].refreshTokenExpiresAt).toEqual(written);
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.PROCESSED, attempts: 1 });
    expect(t.logsOf('PROCESS_WEBHOOK').map((l) => l.summary)).toEqual([SUMMARY(event.externalEventId, written)]);
  });

  function expectUnchanged(t: ReturnType<typeof processing>, before: Row[], reason: string) {
    expect(t.prisma.channelConnection.updateMany).not.toHaveBeenCalled();
    expect(t.connections).toEqual(before);
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.IGNORED, errorMessage: reason, attempts: 1 });
    expect(t.events[0].processedAt).toBeInstanceOf(Date);
    expect(t.logs).toEqual([]);
    expect(t.queue.add).not.toHaveBeenCalled();
    expect(t.normalize).not.toHaveBeenCalled();
  }

  const { data: _data, ...withoutData } = expiration();
  it.each([
    ['no data', withoutData],
    ['data as an array', { ...expiration(), data: [{ expiration_time: String(AUTH_END_SECONDS) }] }],
    ['no expiration_time', { ...expiration(), data: { message: 'about to expire' } }],
    ['a fractional expiration_time', expiration(AUTH_END_SECONDS + 0.5)],
    ['a fractional expiration_time string', expiration(`${AUTH_END_SECONDS}.5`)],
    ['a negative expiration_time', expiration(-AUTH_END_SECONDS)],
    ['a negative expiration_time string', expiration(`-${AUTH_END_SECONDS}`)],
    ['expiration_time 0', expiration(0)],
    ['an empty expiration_time', expiration('')],
    ['expiration_time " 1999999999"', expiration(' 1999999999')],
    ['expiration_time "17e8"', expiration('17e8')],
    ['expiration_time null', expiration(null)],
    ['an expiration_time equal to now', expiration(EXPIRATION_NOW.getTime() / 1000)],
    ['an expiration_time in the past', expiration(String(EXPIRATION_NOW.getTime() / 1000 - 60))],
  ])('ignores an upcoming expiration with %s and keeps the connection', async (_kind, payload) => {
    const t = processing();
    const before = t.connections.map((c) => ({ ...c }));
    const event = t.addEvent(payload);

    await t.service.executeWebhookEvent(event.id);

    expectUnchanged(t, before, TIKTOK_EXPIRATION_TIME_INVALID);
  });

  it('ignores an upcoming expiration while the app key and secret are not set', async () => {
    const t = processing({ configured: false });
    const before = t.connections.map((c) => ({ ...c }));
    const event = t.addEvent(expiration());

    await t.service.executeWebhookEvent(event.id);

    expectUnchanged(t, before, 'TikTok Shop credentials are not configured');
  });

  it.each([ConnectionStatus.EXPIRED, ConnectionStatus.DISCONNECTED])(
    'ignores an upcoming expiration of a %s live shop',
    async (status) => {
      const t = processing({ connections: [connection({ status })] });
      const before = t.connections.map((c) => ({ ...c }));
      const event = t.addEvent(expiration());

      await t.service.executeWebhookEvent(event.id);

      expectUnchanged(t, before, 'Shop is not connected');
    },
  );

  it.each([
    ['a sandbox shop', expiration(undefined, SANDBOX_SHOP), SANDBOX_SHOP],
    ['a simulated event carrying a live shop id', { ...expiration(), [SIMULATED_CONNECTION_KEY]: 'conn-sandbox' }, LIVE_SHOP],
    ['a shop id OMS does not hold', expiration(undefined, 'tt-unknown'), 'tt-unknown'],
  ])('changes no connection for an upcoming expiration of %s', async (_kind, payload, shopId) => {
    const t = processing();
    const before = t.connections.map((c) => ({ ...c }));
    const event = t.addEvent(payload, shopId);

    await t.service.executeWebhookEvent(event.id);

    expect(t.prisma.channelConnection.updateMany).not.toHaveBeenCalled();
    expect(t.connections).toEqual(before);
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.IGNORED, attempts: 1 });
    expect(t.logs).toEqual([]);
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it.each([
    ['type 17', { ...withoutType, type: 17 }],
    ['type "07"', { ...withoutType, type: '07' }],
    ['lower-case event_type upcoming_authorization_expiration', { ...withoutType, event_type: 'upcoming_authorization_expiration' }],
  ])('is not an upcoming expiration: a live shop event with %s is ignored', async (_kind, payload) => {
    const t = processing();
    const before = t.connections.map((c) => ({ ...c }));
    const event = t.addEvent(payload);

    await t.service.executeWebhookEvent(event.id);

    expectUnchanged(t, before, 'Only TikTok order status changes are handled');
  });

  it('keeps a reconnect or deauthorization written after the read and ignores the notice', async () => {
    const t = processing();
    const reconnected = { refreshTokenEnc: 'enc-refresh-new', refreshTokenExpiresAt: new Date('2027-12-01T00:00:00.000Z') };
    const original = t.prisma.channelConnection.updateMany.getMockImplementation()!;
    t.prisma.channelConnection.updateMany.mockImplementationOnce(async (args: Row) => {
      Object.assign(t.connections[0], reconnected);
      return original(args);
    });
    const event = t.addEvent(expiration());

    await t.service.executeWebhookEvent(event.id);

    expect(t.connections[0]).toMatchObject(reconnected);
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.IGNORED, errorMessage: 'Shop is not connected', attempts: 1 });
    expect(t.logs).toEqual([]);
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it.each([
    ['type 7 with a digit string', expiration(), AUTH_END],
    ['type "7" with a number', { type: '7', data: { expiration_time: AUTH_END_SECONDS } }, AUTH_END],
    [
      'event_type UPCOMING_AUTHORIZATION_EXPIRATION',
      { event_type: 'UPCOMING_AUTHORIZATION_EXPIRATION', data: { expiration_time: AUTH_END_SECONDS } },
      AUTH_END,
    ],
    ['type 7 without data', { type: 7 }, null],
    ['type 7 with a lettered time', { type: 7, data: { expiration_time: '17e8' } }, null],
  ])('recognizes an upcoming authorization expiration with %s', (_kind, payload, expiresAt) => {
    expect(tiktokUpcomingAuthorizationExpiration(payload)).toEqual({ expiresAt });
  });

  it.each([
    ['type 17', { type: 17 }],
    ['type "07"', { type: '07' }],
    ['type " 7"', { type: ' 7' }],
    ['type 6', { type: 6 }],
    ['type 1', { type: 1, data: { expiration_time: AUTH_END_SECONDS } }],
    ['lower-case event_type', { event_type: 'upcoming_authorization_expiration' }],
    ['event_type with spaces', { event_type: ' UPCOMING_AUTHORIZATION_EXPIRATION ' }],
    ['only an expiration_time', { data: { expiration_time: AUTH_END_SECONDS } }],
    ['null', null],
    ['an array', [{ type: 7 }]],
    ['a string body', '{"type":7}'],
  ])('does not recognize %s as an upcoming authorization expiration', (_kind, payload) => {
    expect(tiktokUpcomingAuthorizationExpiration(payload)).toBeNull();
  });
});

describe('Processing a TikTok webhook of a sandbox shop or a simulated one', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['a sandbox shop', SANDBOX_SHOP, {}],
    ['a simulated event of a shop id a live shop also holds', LIVE_SHOP, { [SIMULATED_CONNECTION_KEY]: 'conn-sandbox' }],
  ])('ingests %s from the payload as before and queues no order sync', async (_kind, shopId, extra) => {
    const t = processing({
      connections: [connection({}), connection({ id: 'conn-sandbox', shopId, isSandbox: true })],
    });
    const event = t.addEvent({ ...statusChange('N-1', 'CANCEL', shopId), ...extra }, shopId);

    await t.service.executeWebhookEvent(event.id);

    expect(t.normalize).toHaveBeenCalledTimes(1);
    expect(t.normalize.mock.results[0].value).toMatchObject({
      externalOrderId: '576653688135258178',
      status: OrderStatus.CANCELLED,
      recipientName: 'Khách TikTok Shop',
    });
    expect(t.prisma.order.findFirst).toHaveBeenCalledTimes(1);
    expect(t.orderSyncAdds()).toEqual([]);
    expect(t.events[0].status).toBe(WebhookStatus.PROCESSED);
  });

  it.each([
    ['CANCEL', OrderStatus.CANCELLED],
    ['ON_HOLD', OrderStatus.NEW],
    ['AWAITING_SHIPMENT', OrderStatus.CONFIRMED],
    ['constructor', OrderStatus.NEW],
    ['__proto__', OrderStatus.NEW],
  ])('maps the webhook order status %s to %s', (orderStatus, expected) => {
    const adapter = new TikTokShopAdapter({ get: (_key: string, fallback?: unknown) => fallback } as unknown as ConfigService);
    expect(adapter.normalizeWebhookPayload(statusChange('N-1', orderStatus))?.status).toBe(expected);
  });
});

describe('Ordering TikTok lifecycle webhooks against the last authorization', () => {
  const LAST_AUTHORIZED_AT = new Date('2026-12-14T10:00:00.900Z');
  const S = Math.floor(LAST_AUTHORIZED_AT.getTime() / 1000);
  const ERASED = {
    status: ConnectionStatus.EXPIRED,
    accessTokenEnc: null,
    refreshTokenEnc: null,
    tokenExpiresAt: null,
    refreshTokenExpiresAt: null,
  };
  const statuses = [ConnectionStatus.CONNECTED, ConnectionStatus.EXPIRED, ConnectionStatus.DISCONNECTED];
  const withTimestamp = (payload: Row, timestamp: unknown): Row => ({ ...payload, timestamp });
  const { type: _deauthType, ...deauthWithoutType } = deauthorization();
  const deauthForms: [string, Row][] = [
    ['type 6', deauthorization()],
    ['type "6"', { ...deauthorization(), type: '6' }],
    ['event_type SELLER_DEAUTHORIZATION', { ...deauthWithoutType, event_type: 'SELLER_DEAUTHORIZATION' }],
  ];
  const { type: _expType, ...expWithoutType } = expiration();
  const expirationForms: [string, Row][] = [
    ['type 7', expiration()],
    ['type "7"', { ...expiration(), type: '7' }],
    [
      'event_type UPCOMING_AUTHORIZATION_EXPIRATION',
      { ...expWithoutType, event_type: 'UPCOMING_AUTHORIZATION_EXPIRATION', data: { expiration_time: AUTH_END_SECONDS } },
    ],
  ];
  const olderStamps: [string, unknown][] = [
    ['a number', S - 1],
    ['a digit string', String(S - 1)],
  ];
  const authorized = (overrides: Row = {}) =>
    processing({ connections: [connection({ lastAuthorizedAt: new Date(LAST_AUTHORIZED_AT.getTime()), ...overrides })] });

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    jest.setSystemTime(EXPIRATION_NOW);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function expectOlderIgnored(t: ReturnType<typeof processing>, before: Row[], reason = TIKTOK_WEBHOOK_OLDER_THAN_AUTHORIZATION) {
    expect(t.prisma.channelConnection.updateMany).not.toHaveBeenCalled();
    expect(t.connections).toEqual(before);
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.IGNORED, errorMessage: reason, attempts: 1 });
    expect(t.events[0].processedAt).toBeInstanceOf(Date);
    expect(t.logs).toEqual([]);
    expect(t.queue.add).not.toHaveBeenCalled();
    expect(t.normalize).not.toHaveBeenCalled();
  }

  function expectDeauthorized(t: ReturnType<typeof processing>, before: Row) {
    expect(t.connections[0]).toEqual({ ...before, ...ERASED });
    expect(t.connections[0].lastAuthorizedAt).toEqual(before.lastAuthorizedAt);
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.PROCESSED, attempts: 1 });
    expect(t.logsOf('PROCESS_WEBHOOK').map((l) => l.summary)).toEqual([
      `Webhook ${t.events[0].externalEventId}: the seller removed the TikTok Shop authorization; reconnect the shop`,
    ]);
  }

  function expectEndStored(t: ReturnType<typeof processing>, before: Row) {
    expect(t.connections[0]).toEqual({ ...before, refreshTokenExpiresAt: AUTH_END });
    expect(t.events[0]).toMatchObject({ status: WebhookStatus.PROCESSED, attempts: 1 });
    expect(t.logsOf('PROCESS_WEBHOOK').map((l) => l.summary)).toEqual([
      `Webhook ${t.events[0].externalEventId}: TikTok Shop authorization ends on ${AUTH_END.toISOString()}`,
    ]);
  }

  it.each(
    deauthForms.flatMap(([kind, payload]) =>
      statuses.flatMap((status) => olderStamps.map(([stamp, value]) => [kind, status, stamp, payload, value] as const)),
    ),
  )('ignores an older %s of a %s shop with the timestamp as %s', async (_kind, status, _stamp, payload, value) => {
    const t = authorized({ status });
    const before = t.connections.map((c) => ({ ...c }));
    const event = t.addEvent(withTimestamp(payload, value));

    await t.service.executeWebhookEvent(event.id);

    expectOlderIgnored(t, before);
  });

  it.each(
    expirationForms.flatMap(([kind, payload]) =>
      statuses.flatMap((status) => olderStamps.map(([stamp, value]) => [kind, status, stamp, payload, value] as const)),
    ),
  )('ignores an older %s of a %s shop with the timestamp as %s', async (_kind, status, _stamp, payload, value) => {
    const t = authorized({ status });
    const before = t.connections.map((c) => ({ ...c }));
    const event = t.addEvent(withTimestamp(payload, value));

    await t.service.executeWebhookEvent(event.id);

    expectOlderIgnored(t, before);
  });

  it.each([
    ['the same second as the authorization', S],
    ['a minute after the authorization', S + 60],
  ])('marks the shop EXPIRED for a deauthorization stamped %s', async (_kind, value) => {
    const t = authorized();
    const before = { ...t.connections[0] };
    const event = t.addEvent(withTimestamp(deauthorization(), value));

    await t.service.executeWebhookEvent(event.id);

    expect(t.prisma.channelConnection.updateMany).toHaveBeenCalledWith({
      where: { id: 'conn-live', channel: SalesChannel.TIKTOK_SHOP, isSandbox: false, lastAuthorizedAt: LAST_AUTHORIZED_AT },
      data: ERASED,
    });
    expectDeauthorized(t, before);
  });

  it.each([
    ['the same second as the authorization', S],
    ['a minute after the authorization', S + 60],
  ])('stores the authorization end for an upcoming expiration stamped %s', async (_kind, value) => {
    const t = authorized();
    const before = { ...t.connections[0] };
    const event = t.addEvent(withTimestamp(expiration(), value));

    await t.service.executeWebhookEvent(event.id);

    expectEndStored(t, before);
  });

  it('handles an old deauthorization and upcoming expiration as before when the shop has no last authorization time', async () => {
    const deauth = processing({ connections: [connection({})] });
    const deauthBefore = { ...deauth.connections[0] };
    const deauthEvent = deauth.addEvent(withTimestamp(deauthorization(), 1644412885));
    await deauth.service.executeWebhookEvent(deauthEvent.id);
    expectDeauthorized(deauth, deauthBefore);

    const notice = processing({ connections: [connection({})] });
    const noticeBefore = { ...notice.connections[0] };
    const noticeEvent = notice.addEvent(withTimestamp(expiration(), 1644412885));
    await notice.service.executeWebhookEvent(noticeEvent.id);
    expectEndStored(notice, noticeBefore);
  });

  const invalidStamps: [string, (payload: Row) => Row][] = [
    ['a missing timestamp', ({ timestamp: _t, ...rest }) => rest],
    ['a null timestamp', (p) => withTimestamp(p, null)],
    ['timestamp 0', (p) => withTimestamp(p, 0)],
    ['a negative timestamp', (p) => withTimestamp(p, -(S - 1))],
    ['a fractional timestamp', (p) => withTimestamp(p, S - 1.5)],
    ['timestamp " 1700000000"', (p) => withTimestamp(p, ' 1700000000')],
    ['timestamp "17e8"', (p) => withTimestamp(p, '17e8')],
    ['an empty timestamp', (p) => withTimestamp(p, '')],
    ['a timestamp object', (p) => withTimestamp(p, { seconds: S - 1 })],
    ['a digit string beyond the safe integer range', (p) => withTimestamp(p, '9007199254740993')],
    [
      'a timestamp only inside data',
      ({ timestamp: _t, ...rest }) => ({ ...rest, data: { ...(rest.data as Row), timestamp: S - 1, update_time: S - 1 } }),
    ],
  ];

  it.each(invalidStamps)('marks the shop EXPIRED for a deauthorization with %s', async (_kind, stamp) => {
    const t = authorized();
    const before = { ...t.connections[0] };
    const event = t.addEvent(stamp(deauthorization()));

    await t.service.executeWebhookEvent(event.id);

    expectDeauthorized(t, before);
  });

  it.each(invalidStamps)('stores the authorization end for an upcoming expiration with %s', async (_kind, stamp) => {
    const t = authorized();
    const before = { ...t.connections[0] };
    const event = t.addEvent(stamp(expiration()));

    await t.service.executeWebhookEvent(event.id);

    expectEndStored(t, before);
  });

  it.each([
    ['deauthorization', deauthorization()],
    ['upcoming expiration', expiration()],
  ])('ignores an older %s for missing credentials while the app key and secret are not set', async (_kind, payload) => {
    const t = processing({
      configured: false,
      connections: [connection({ lastAuthorizedAt: new Date(LAST_AUTHORIZED_AT.getTime()) })],
    });
    const before = t.connections.map((c) => ({ ...c }));
    const event = t.addEvent(withTimestamp(payload, S - 1));

    await t.service.executeWebhookEvent(event.id);

    expectOlderIgnored(t, before, 'TikTok Shop credentials are not configured');
  });

  it.each([
    ['a set last authorization time', new Date(LAST_AUTHORIZED_AT.getTime())],
    ['no last authorization time', null],
  ])('keeps a shop reconnected between the read and the deauthorization write from %s', async (_kind, lastAuthorizedAt) => {
    const t = processing({ connections: [connection({ status: ConnectionStatus.EXPIRED, lastAuthorizedAt })] });
    const reconnected = {
      status: ConnectionStatus.CONNECTED,
      refreshTokenEnc: 'enc-refresh-new',
      lastAuthorizedAt: new Date('2026-12-14T12:00:00.000Z'),
    };
    const original = t.prisma.channelConnection.updateMany.getMockImplementation()!;
    t.prisma.channelConnection.updateMany.mockImplementationOnce(async (args: Row) => {
      Object.assign(t.connections[0], reconnected);
      return original(args);
    });
    const warn = jest.spyOn(Logger.prototype, 'warn');
    const event = t.addEvent(withTimestamp(deauthorization(), S + 60));

    await t.service.executeWebhookEvent(event.id);

    expect(t.prisma.channelConnection.updateMany).toHaveBeenCalledTimes(1);
    expect(t.connections[0]).toMatchObject(reconnected);
    expect(t.connections[0].accessTokenEnc).toBe('enc-access');
    expect(t.events[0]).toMatchObject({
      status: WebhookStatus.IGNORED,
      errorMessage: TIKTOK_WEBHOOK_OLDER_THAN_AUTHORIZATION,
      attempts: 1,
    });
    expect(t.events[0].processedAt).toBeInstanceOf(Date);
    expect(t.logs).toEqual([]);
    expect(t.queue.add).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('handles a second deauthorization of a shop with a last authorization time the same way', async () => {
    const t = authorized();
    const first = t.addEvent(withTimestamp(deauthorization(LIVE_SHOP, 'N-1'), S + 60));
    const second = t.addEvent(withTimestamp(deauthorization(LIVE_SHOP, 'N-2'), S + 120));

    await t.service.executeWebhookEvent(first.id);
    await t.service.executeWebhookEvent(second.id);

    expect(t.prisma.channelConnection.updateMany).toHaveBeenCalledTimes(2);
    expect(t.connections[0]).toMatchObject({ ...ERASED, lastAuthorizedAt: LAST_AUTHORIZED_AT });
    expect(t.events.map((e) => e.status)).toEqual([WebhookStatus.PROCESSED, WebhookStatus.PROCESSED]);
    expect(t.logsOf('PROCESS_WEBHOOK')).toHaveLength(2);
  });

  it.each([
    ['a number', { timestamp: 1644412885 }, 1644412885],
    ['a digit string', { timestamp: '1644412885' }, 1644412885],
  ])('reads the webhook timestamp given as %s', (_kind, payload, seconds) => {
    expect(tiktokWebhookTimestamp(payload)).toBe(seconds);
  });

  it.each([
    ['no timestamp', {}],
    ['a null timestamp', { timestamp: null }],
    ['timestamp 0', { timestamp: 0 }],
    ['a negative timestamp', { timestamp: -1644412885 }],
    ['a negative timestamp string', { timestamp: '-1644412885' }],
    ['a fractional timestamp', { timestamp: 1644412885.5 }],
    ['a fractional timestamp string', { timestamp: '1644412885.5' }],
    ['a timestamp with spaces', { timestamp: ' 1700000000' }],
    ['a signed timestamp string', { timestamp: '+1700000000' }],
    ['timestamp "17e8"', { timestamp: '17e8' }],
    ['an empty timestamp', { timestamp: '' }],
    ['a timestamp object', { timestamp: { seconds: 1644412885 } }],
    ['a number beyond the safe integer range', { timestamp: Number.MAX_SAFE_INTEGER + 2 }],
    ['a digit string beyond the safe integer range', { timestamp: '9007199254740993' }],
    ['a timestamp only inside data', { data: { timestamp: 1644412885, update_time: 1644412885, message: '1644412885' } }],
    ['a null body', null],
    ['an array body', [{ timestamp: 1644412885 }]],
    ['a string body', '{"timestamp":1644412885}'],
  ])('reads no webhook timestamp from %s', (_kind, payload) => {
    expect(tiktokWebhookTimestamp(payload)).toBeNull();
  });
});
