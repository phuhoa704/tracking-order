import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import {
  ConnectionStatus,
  OrderStatus,
  PaymentMethod,
  SalesChannel,
  SyncJobStatus,
  WebhookStatus,
} from '@oms/database';
import { ChannelSyncService } from './channel-sync.service';
import { NormalizedExternalOrder } from './adapters/channel-adapter.interface';

type Row = Record<string, any>;

const ORG = 'org-a';
const NOW = new Date('2026-06-01T12:00:00.000Z');
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const TOKEN = 'plain-access-token-xyz';
const BUYER = { name: 'Nguyen Buyer', phone: '0912345678', address: '12 Secret Street' };

function makeStore() {
  return {
    connections: [] as Row[],
    orders: [] as Row[],
    history: [] as Row[],
    listings: [] as Row[],
    variants: [] as Row[],
    customers: [] as Row[],
    logs: [] as Row[],
    events: [] as Row[],
  };
}
type Store = ReturnType<typeof makeStore>;

function pick(rows: Row[], where: Row): Row | undefined {
  return rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v));
}

function createPrisma(db: Store) {
  let seq = 0;
  const nextId = (p: string) => `${p}-${++seq}`;
  const addHistory = (orderId: string, data: Row) =>
    db.history.push({ id: nextId('h'), orderId, fromState: null, changedBy: null, createdAt: new Date(), ...data });

  const prisma: Row = {
    channelConnection: {
      findUniqueOrThrow: jest.fn(async ({ where }: Row) => {
        const row = pick(db.connections, where);
        if (!row) throw new Error('not found');
        return { ...row };
      }),
      findFirst: jest.fn(async ({ where }: Row) => pick(db.connections, where) ?? null),
      update: jest.fn(async ({ where, data }: Row) => Object.assign(pick(db.connections, where)!, data)),
    },
    syncJobLog: {
      update: jest.fn(async ({ where, data }: Row) => Object.assign(pick(db.logs, where)!, data)),
      create: jest.fn(async ({ data }: Row) => {
        const row = { id: nextId('log'), ...data };
        db.logs.push(row);
        return row;
      }),
    },
    webhookEvent: {
      findUnique: jest.fn(async ({ where }: Row) => pick(db.events, where) ?? null),
      update: jest.fn(async ({ where, data }: Row) => Object.assign(pick(db.events, where)!, data)),
    },
    order: {
      findFirst: jest.fn(async ({ where }: Row) => pick(db.orders, where) ?? null),
      create: jest.fn(async ({ data }: Row) => {
        const { items, statusHistory, ...fields } = data;
        const row = { id: nextId('order'), ...fields, items: items.create };
        db.orders.push(row);
        for (const h of statusHistory.create) addHistory(row.id, h);
        return row;
      }),
      update: jest.fn(async ({ where, data }: Row) => {
        const row = pick(db.orders, where)!;
        const { statusHistory, ...fields } = data;
        Object.assign(row, fields);
        if (statusHistory) addHistory(row.id, statusHistory.create);
        return row;
      }),
    },
    orderStatusHistory: {
      findFirst: jest.fn(async ({ where }: Row) => {
        const rows = db.history.filter((h) => Object.entries(where).every(([k, v]) => h[k] === v));
        return rows[rows.length - 1] ?? null;
      }),
    },
    channelListing: {
      findUnique: jest.fn(async ({ where }: Row) => {
        const listing = pick(db.listings, where.channelConnectionId_externalSku);
        if (!listing) return null;
        return { ...listing, variant: db.variants.find((v) => v.id === listing.variantId) };
      }),
    },
    productVariant: {
      findFirst: jest.fn(
        async ({ where }: Row) =>
          db.variants.find(
            (v) =>
              v.product.organizationId === where.product?.organizationId &&
              (where.sku === undefined || v.sku === where.sku),
          ) ?? null,
      ),
    },
    warehouse: { findFirst: jest.fn(async () => ({ id: 'wh-1' })) },
    customer: {
      upsert: jest.fn(async ({ where, update, create }: Row) => {
        const key = where.organizationId_phone;
        const found = pick(db.customers, key);
        if (found) {
          found.totalOrders += update.totalOrders.increment;
          return found;
        }
        const row = { id: nextId('cust'), ...create };
        db.customers.push(row);
        return row;
      }),
    },
  };
  prisma.$transaction = jest.fn(async (cb: (tx: Row) => unknown) => cb(prisma));
  return prisma;
}

function variant(id: string, sku: string, organizationId = ORG) {
  return { id, sku, name: `${sku} name`, product: { name: `Product ${sku}`, organizationId } };
}

function extOrder(sn: string, skus: string[], overrides: Partial<NormalizedExternalOrder> = {}): NormalizedExternalOrder {
  return {
    externalOrderId: sn,
    channel: SalesChannel.SHOPEE,
    status: OrderStatus.CONFIRMED,
    paymentMethod: PaymentMethod.COD,
    recipientName: BUYER.name,
    recipientPhone: BUYER.phone,
    shippingAddress: BUYER.address,
    shippingFee: 0,
    discountAmount: 0,
    items: skus.map((sku) => ({
      externalSku: sku,
      productName: `Listing ${sku || 'gift'}`,
      variantName: '',
      quantity: 1,
      unitPrice: 100,
    })),
    ...overrides,
  };
}

function setup(conn: Row = {}) {
  const db = makeStore();
  db.connections.push({
    id: 'conn-1',
    organizationId: ORG,
    channel: SalesChannel.SHOPEE,
    shopId: 'shop-1',
    isSandbox: false,
    status: ConnectionStatus.CONNECTED,
    accessTokenEnc: 'enc',
    lastSyncedAt: null,
    ...conn,
  });
  db.variants.push(variant('v-listing', 'INTERNAL-1'), variant('v-master', 'MASTER-1'), variant('v-other', 'OTHER-1'));
  db.variants.push(variant('v-foreign', 'UNKNOWN', 'org-b'));
  db.listings.push({ channelConnectionId: 'conn-1', externalSku: 'SHOP-1', variantId: 'v-listing' });

  const prisma = createPrisma(db);
  const crypto = { decrypt: jest.fn(() => TOKEN) };
  const adapter = (channel: SalesChannel) => ({
    channel,
    fetchRecentOrders: jest.fn(async () => [] as NormalizedExternalOrder[]),
    normalizeWebhookPayload: jest.fn((payload: Row) => payload.order ?? null),
  });
  const shopee = adapter(SalesChannel.SHOPEE);
  const service = new ChannelSyncService(
    prisma as any,
    crypto as any,
    shopee as any,
    adapter(SalesChannel.TIKTOK_SHOP) as any,
    adapter(SalesChannel.LAZADA) as any,
    { add: jest.fn() } as any,
  );

  let logCount = 0;
  const sync = async (orders?: NormalizedExternalOrder[]) => {
    if (orders) shopee.fetchRecentOrders.mockResolvedValueOnce(orders);
    const log = { id: `sync-log-${++logCount}`, jobType: 'SYNC_ORDERS', status: SyncJobStatus.QUEUED };
    db.logs.push(log);
    await service.executeOrderSync(log.id, 'conn-1');
    return log as Row;
  };
  const webhook = async (order: NormalizedExternalOrder) => {
    const event = {
      id: `evt-${db.events.length + 1}`,
      provider: SalesChannel.SHOPEE,
      shopId: 'shop-1',
      externalEventId: `E-${db.events.length + 1}`,
      status: WebhookStatus.PENDING,
      payload: { order },
    };
    db.events.push(event);
    await service.executeWebhookEvent(event.id);
    return event as Row;
  };
  return { db, prisma, crypto, shopee, service, sync, webhook };
}

function seedOrder(
  db: Store,
  sn: string,
  status: OrderStatus,
  history: Row[],
  channel: SalesChannel = SalesChannel.SHOPEE,
) {
  const order = {
    id: `existing-${sn}`,
    organizationId: ORG,
    channel,
    externalOrderId: sn,
    status,
    recipientName: 'Old Name',
    recipientPhone: '0900000000',
    shippingAddress: 'Old address',
    totalAmount: 500,
    customerId: 'cust-old',
    trackingNumber: 'TRK-1',
    items: [{ variantId: 'v-master', quantity: 1 }],
  };
  db.orders.push(order);
  db.customers.push({ id: 'cust-old', organizationId: ORG, phone: '0900000000', totalOrders: 3 });
  history.forEach((h, i) =>
    db.history.push({ id: `seed-h-${i}`, orderId: order.id, fromState: null, changedBy: null, ...h }),
  );
  return order;
}

const loggerOutput: string[] = [];

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
  loggerOutput.length = 0;
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      loggerOutput.push(args.map(String).join(' '));
    });
  }
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('order ingest: SKU resolution and held-back orders', () => {
  it('imports mapped orders, holds back an order with unmapped SKUs and never guesses a variant', async () => {
    const h = setup();
    const log = await h.sync([
      extOrder('SN-A', ['SHOP-1', 'MASTER-1']),
      extOrder('SN-B', ['UNKNOWN', '', 'UNKNOWN'], { recipientPhone: '0987654321' }),
      extOrder('SN-C', ['MASTER-1']),
    ]);

    expect(log.status).toBe(SyncJobStatus.FAILED);
    expect(log.summary).toBe('Imported 2 order(s), updated 0, unchanged 0, not imported 1');
    expect(log.errorMessage).toBe(
      '1 order(s) not imported. Unmapped SKUs: UNKNOWN, (no SKU) Listing gift. Orders: SN-B. ' +
        'Map or import these SKUs; the next sync imports the orders.',
    );

    expect(h.db.orders.map((o) => o.externalOrderId)).toEqual(['SN-A', 'SN-C']);
    expect(h.db.orders[0].items.map((i: Row) => i.variantId)).toEqual(['v-listing', 'v-master']);
    expect(h.db.orders.flatMap((o) => o.items).some((i: Row) => i.variantId === 'v-other')).toBe(false);
    expect(h.db.customers.some((c) => c.phone === '0987654321')).toBe(false);
    expect(h.db.history).toHaveLength(2);
    expect(h.prisma.productVariant.findFirst).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.not.objectContaining({ sku: expect.anything() }) }),
    );
  });

  it('keeps lastSyncedAt while an order is held back and imports it once its SKU is mapped', async () => {
    const previous = new Date(NOW.getTime() - 2 * 60 * MINUTE);
    const h = setup({ lastSyncedAt: previous });
    const order = extOrder('SN-NEW', ['NEW-SKU']);

    const first = await h.sync([order]);
    expect(first.status).toBe(SyncJobStatus.FAILED);
    expect(h.db.connections[0].lastSyncedAt).toEqual(previous);
    expect(h.db.orders).toHaveLength(0);

    h.db.listings.push({ channelConnectionId: 'conn-1', externalSku: 'NEW-SKU', variantId: 'v-other' });
    const secondStart = new Date(NOW.getTime() + 10 * MINUTE);
    jest.setSystemTime(secondStart);
    const second = await h.sync([order]);

    expect(second.status).toBe(SyncJobStatus.COMPLETED);
    expect(second.summary).toBe('Imported 1 order(s), updated 0, unchanged 0');
    expect(h.db.orders[0].items[0].variantId).toBe('v-other');
    expect(h.db.connections[0].lastSyncedAt).toEqual(secondStart);
  });
});

describe('order ingest: marketplace status of an existing order', () => {
  const synced = (toState: OrderStatus) => ({ toState, note: 'Synced from SHOPEE' });
  it.each([
    ['marketplace moved on', OrderStatus.CONFIRMED, [synced(OrderStatus.CONFIRMED)], OrderStatus.SHIPPING, 'updated'],
    ['staff moved on, marketplace unchanged', OrderStatus.PACKING, [synced(OrderStatus.CONFIRMED)], OrderStatus.CONFIRMED, 'unchanged'],
    ['staff moved on, marketplace moved on', OrderStatus.PACKING, [synced(OrderStatus.CONFIRMED)], OrderStatus.SHIPPING, 'updated'],
    ['no synced history row', OrderStatus.CONFIRMED, [], OrderStatus.CONFIRMED, 'updated'],
    [
      'newer staff row is ignored',
      OrderStatus.SHIPPING,
      [synced(OrderStatus.CONFIRMED), { toState: OrderStatus.SHIPPING, note: 'Synced from SHOPEE', changedBy: 'user-1' }],
      OrderStatus.CONFIRMED,
      'unchanged',
    ],
  ])('%s', async (_name, omsStatus, history, marketplaceStatus, kind) => {
    const h = setup();
    const order = seedOrder(h.db, 'SN-X', omsStatus as OrderStatus, history as Row[]);
    const before = { ...order };
    const historyBefore = h.db.history.length;

    const log = await h.sync([extOrder('SN-X', ['UNKNOWN'], { status: marketplaceStatus as OrderStatus })]);

    expect(log.status).toBe(SyncJobStatus.COMPLETED);
    expect(h.db.orders).toHaveLength(1);
    expect(h.prisma.customer.upsert).not.toHaveBeenCalled();
    expect(h.db.customers[0].totalOrders).toBe(3);
    if (kind === 'unchanged') {
      expect(log.summary).toBe('Imported 0 order(s), updated 0, unchanged 1');
      expect(h.prisma.order.update).not.toHaveBeenCalled();
      expect(h.db.history).toHaveLength(historyBefore);
      expect(order).toEqual(before);
    } else {
      expect(log.summary).toBe('Imported 0 order(s), updated 1, unchanged 0');
      expect(order).toEqual({ ...before, status: marketplaceStatus });
      expect(h.db.history).toHaveLength(historyBefore + 1);
      expect(h.db.history[h.db.history.length - 1]).toMatchObject({
        orderId: order.id,
        fromState: omsStatus,
        toState: marketplaceStatus,
        note: 'Synced from SHOPEE',
        changedBy: null,
      });
    }
  });

  it('does not match an order of another channel with the same order number', async () => {
    const h = setup();
    seedOrder(h.db, 'SN-X', OrderStatus.SHIPPING, [], SalesChannel.TIKTOK_SHOP);
    const log = await h.sync([extOrder('SN-X', ['MASTER-1'])]);
    expect(log.summary).toBe('Imported 1 order(s), updated 0, unchanged 0');
    expect(h.db.orders.find((o) => o.channel === SalesChannel.TIKTOK_SHOP)!.status).toBe(OrderStatus.SHIPPING);
  });
});

describe('order ingest: sync window and connection status', () => {
  it.each([
    ['no previous sync', null, NOW.getTime() - 15 * DAY],
    ['synced an hour ago', NOW.getTime() - 60 * MINUTE, NOW.getTime() - 70 * MINUTE],
    ['synced 40 days ago', NOW.getTime() - 40 * DAY, NOW.getTime() - 15 * DAY],
  ])('%s', async (_name, lastSynced, expectedSince) => {
    const h = setup({ lastSyncedAt: lastSynced === null ? null : new Date(lastSynced) });
    h.shopee.fetchRecentOrders.mockImplementationOnce(async () => {
      jest.setSystemTime(NOW.getTime() + 5000);
      return [];
    });

    const log = await h.sync();

    expect(h.shopee.fetchRecentOrders).toHaveBeenCalledWith(TOKEN, 'shop-1', false, new Date(expectedSince));
    expect(log.status).toBe(SyncJobStatus.COMPLETED);
    expect(h.db.connections[0].lastSyncedAt).toEqual(NOW);
  });

  it.each([
    [ConnectionStatus.EXPIRED, 'Shop authorization expired. Reconnect the shop.'],
    [ConnectionStatus.DISCONNECTED, 'Shop is disconnected.'],
  ])('stops a %s connection before the marketplace call', async (status, message) => {
    const lastSyncedAt = new Date(NOW.getTime() - DAY);
    const h = setup({ status, lastSyncedAt });

    const log = await h.sync();

    expect(log.status).toBe(SyncJobStatus.FAILED);
    expect(log.errorMessage).toBe(message);
    expect(h.shopee.fetchRecentOrders).not.toHaveBeenCalled();
    expect(h.crypto.decrypt).not.toHaveBeenCalled();
    expect(h.db.connections[0].lastSyncedAt).toEqual(lastSyncedAt);
  });
});

describe('order ingest: customer link', () => {
  it.each(['', '  ', '84*****12'])('creates the order without a customer for phone "%s"', async (phone) => {
    const h = setup();
    await h.sync([extOrder('SN-P', ['MASTER-1'], { recipientPhone: phone })]);
    expect(h.db.orders[0]).toMatchObject({ recipientPhone: phone, customerId: null });
    expect(h.prisma.customer.upsert).not.toHaveBeenCalled();
  });

  it('upserts the customer by organization and phone for a plain number', async () => {
    const h = setup();
    await h.sync([extOrder('SN-P', ['MASTER-1'])]);
    expect(h.prisma.customer.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId_phone: { organizationId: ORG, phone: BUYER.phone } } }),
    );
    expect(h.db.orders[0].customerId).toBe(h.db.customers[0].id);
  });
});

describe('order ingest: webhooks', () => {
  it('fails the event and writes a FAILED log for an unmapped SKU without throwing', async () => {
    const h = setup();
    const event = await h.webhook(extOrder('SN-W', ['UNKNOWN']));
    const expected =
      '1 order(s) not imported. Unmapped SKUs: UNKNOWN. Orders: SN-W. Map or import these SKUs; the next sync imports the orders.';
    expect(event.status).toBe(WebhookStatus.FAILED);
    expect(event.errorMessage).toBe(expected);
    expect(h.db.logs).toEqual([
      expect.objectContaining({ jobType: 'PROCESS_WEBHOOK', status: SyncJobStatus.FAILED, errorMessage: expected }),
    ]);
    expect(h.db.orders).toHaveLength(0);
  });

  it.each([
    ['imported', null, OrderStatus.CONFIRMED, 'imported order SN-W'],
    ['updated', OrderStatus.CONFIRMED, OrderStatus.SHIPPING, 'updated status of order SN-W'],
    ['unchanged', OrderStatus.CONFIRMED, OrderStatus.CONFIRMED, 'order SN-W unchanged'],
  ])('%s order completes the PROCESS_WEBHOOK log', async (_name, lastSynced, marketplaceStatus, summary) => {
    const h = setup();
    if (lastSynced) {
      seedOrder(h.db, 'SN-W', OrderStatus.PACKING, [{ toState: lastSynced, note: 'Synced from SHOPEE' }]);
    }
    const event = await h.webhook(extOrder('SN-W', ['MASTER-1'], { status: marketplaceStatus }));
    expect(event.status).toBe(WebhookStatus.PROCESSED);
    expect(h.db.logs).toEqual([
      expect.objectContaining({
        jobType: 'PROCESS_WEBHOOK',
        status: SyncJobStatus.COMPLETED,
        summary: `Webhook ${event.externalEventId}: ${summary}`,
      }),
    ]);
    expect(h.db.orders).toHaveLength(1);
    expect(h.db.orders[0].status).toBe(lastSynced ? (marketplaceStatus === lastSynced ? OrderStatus.PACKING : marketplaceStatus) : marketplaceStatus);
  });
});

describe('order ingest: messages', () => {
  it('caps each list of the unmapped message at 20 entries', async () => {
    const h = setup();
    const orders = Array.from({ length: 25 }, (_, i) => extOrder(`SN-${i + 1}`, [`MISSING-${i + 1}`]));
    const log = await h.sync(orders);
    const skus = Array.from({ length: 20 }, (_, i) => `MISSING-${i + 1}`).join(', ');
    const sns = Array.from({ length: 20 }, (_, i) => `SN-${i + 1}`).join(', ');
    expect(log.errorMessage).toBe(
      `25 order(s) not imported. Unmapped SKUs: ${skus} (+5 more). Orders: ${sns} (+5 more). ` +
        'Map or import these SKUs; the next sync imports the orders.',
    );
  });

  it('keeps buyer data and the token out of summaries, errors and logger output', async () => {
    const h = setup();
    seedOrder(h.db, 'SN-OLD', OrderStatus.CONFIRMED, []);
    await h.sync([
      extOrder('SN-OLD', ['MASTER-1'], { status: OrderStatus.SHIPPING }),
      extOrder('SN-HELD', ['UNKNOWN']),
      extOrder('SN-NEW', ['MASTER-1']),
    ]);
    await h.webhook(extOrder('SN-HOOK', ['UNKNOWN']));
    h.shopee.fetchRecentOrders.mockRejectedValueOnce(new Error('Shopee request failed'));
    await expect(h.sync()).rejects.toThrow('Shopee request failed');

    const texts = [
      ...h.db.logs.flatMap((l) => [l.summary, l.errorMessage]),
      ...h.db.events.map((e) => e.errorMessage),
      ...loggerOutput,
    ]
      .filter(Boolean)
      .join('\n');
    expect(texts).toContain('SN-HELD');
    expect(loggerOutput.length).toBeGreaterThan(0);
    for (const secret of [BUYER.name, BUYER.phone, BUYER.address, TOKEN]) {
      expect(texts).not.toContain(secret);
    }
  });
});
