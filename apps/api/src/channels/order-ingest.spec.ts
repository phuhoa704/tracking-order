import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import {
  ConnectionStatus,
  StockMovementType,
  OrderStatus,
  PaymentMethod,
  Prisma,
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
const ORDER_LOCK_SQL = 'SELECT "id" FROM "Order" WHERE "id" = ? AND "organizationId" = ? FOR UPDATE';
const ORDER_CODE_CLASH = 'Could not assign a unique order code. Try again.';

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
    levels: [] as Row[],
    movements: [] as Row[],
    trace: [] as string[],
    locks: [] as { sql: string; values: unknown[] }[],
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

  const levelOf = (key: Row) =>
    db.levels.find((l) => l.warehouseId === key.warehouseId && l.variantId === key.variantId);
  const apply = (value: number, change: Row | undefined) => value + (change?.increment ?? 0) - (change?.decrement ?? 0);

  const prisma: Row = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      db.trace.push('lock');
      db.locks.push({ sql: strings.join('?'), values });
      return [];
    }),
    inventoryLevel: {
      findUnique: jest.fn(async ({ where }: Row) => {
        const row = levelOf(where.warehouseId_variantId);
        return row ? { ...row } : null;
      }),
      upsert: jest.fn(async ({ where, create, update }: Row) => {
        db.trace.push('level.upsert');
        const row = levelOf(where.warehouseId_variantId);
        if (!row) {
          db.levels.push({ ...create });
          return { ...create };
        }
        row.onHand = apply(row.onHand, update.onHand);
        row.reserved = apply(row.reserved, update.reserved);
        return { ...row };
      }),
    },
    stockMovement: {
      findMany: jest.fn(async ({ where }: Row) => {
        db.trace.push('movement.findMany');
        return db.movements.filter((m) => m.referenceId === where.referenceId).map((m) => ({ ...m }));
      }),
      create: jest.fn(async ({ data }: Row) => {
        db.trace.push('movement.create');
        const row = { id: nextId('mv'), ...data };
        db.movements.push(row);
        return row;
      }),
    },
    channelConnection: {
      findUniqueOrThrow: jest.fn(async ({ where }: Row) => {
        const row = pick(db.connections, where);
        if (!row) throw new Error('not found');
        return { ...row };
      }),
      findFirst: jest.fn(async ({ where }: Row) => pick(db.connections, where) ?? null),
      update: jest.fn(async ({ where, data }: Row) => Object.assign(pick(db.connections, where)!, data)),
      findMany: jest.fn(async () => [] as Row[]),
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
      findFirst: jest.fn(async ({ where }: Row) => {
        if (where.id !== undefined) db.trace.push('order.findFirst');
        return pick(db.orders, where) ?? null;
      }),
      create: jest.fn(async ({ data }: Row) => {
        const { items, statusHistory, ...fields } = data;
        const row = { id: nextId('order'), ...fields, items: items.create };
        db.orders.push(row);
        for (const h of statusHistory.create) addHistory(row.id, h);
        return row;
      }),
      update: jest.fn(async ({ where, data }: Row) => {
        db.trace.push('order.update');
        const row = pick(db.orders, where)!;
        const { statusHistory, ...fields } = data;
        Object.assign(row, fields);
        if (statusHistory) addHistory(row.id, statusHistory.create);
        return row;
      }),
    },
    orderStatusHistory: {
      findFirst: jest.fn(async ({ where }: Row) => {
        db.trace.push('history.findFirst');
        const rows = db.history.filter((h) => Object.entries(where).every(([k, v]) => h[k] === v));
        return rows[rows.length - 1] ?? null;
      }),
    },
    channelListing: {
      findFirst: jest.fn(async ({ where }: Row) => {
        const sku = where.externalSku;
        const organizationId = where.variant?.product?.organizationId;
        const listing = db.listings.find((l) => {
          const variant = db.variants.find((v) => v.id === l.variantId);
          return (
            l.channelConnectionId === where.channelConnectionId &&
            (sku.mode === 'insensitive' ? l.externalSku.toLowerCase() === sku.equals.toLowerCase() : l.externalSku === sku.equals) &&
            (organizationId === undefined || variant?.product.organizationId === organizationId)
          );
        });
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
  prisma.$transaction = jest.fn(async (cb: (tx: Row) => unknown) => {
    const { trace, locks, ...data } = db;
    const snapshot = structuredClone(data);
    try {
      return await cb(prisma);
    } catch (err) {
      for (const key of Object.keys(snapshot) as (keyof typeof snapshot)[]) {
        db[key].splice(0, db[key].length, ...(snapshot[key] as Row[]));
      }
      throw err;
    }
  });
  return prisma;
}

function concurrentCreateError() {
  return new Prisma.PrismaClientKnownRequestError(
    `Unique constraint failed for ${BUYER.name} ${BUYER.phone} ${BUYER.address}`,
    { code: 'P2002', clientVersion: 'test' },
  );
}

function orderCodeClash() {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`organizationId`,`orderCode`)', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target: ['organizationId', 'orderCode'] },
  });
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
  const tiktok = adapter(SalesChannel.TIKTOK_SHOP);
  const service = new ChannelSyncService(
    prisma as any,
    crypto as any,
    shopee as any,
    tiktok as any,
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
  // A live Shopee webhook only queues the shop's order sync; the payload is imported for sandbox shops.
  const webhook = async (order: NormalizedExternalOrder) => {
    pick(db.connections, { id: 'conn-1' })!.isSandbox = true;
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
  return { db, prisma, crypto, shopee, tiktok, service, sync, webhook };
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
    orderCode: `OMS-SEED-${sn}`,
    warehouseId: 'wh-1',
    channel,
    externalOrderId: sn,
    status,
    recipientName: 'Old Name',
    recipientPhone: '0900000000',
    shippingAddress: 'Old address',
    totalAmount: 500,
    customerId: 'cust-old',
    trackingNumber: 'TRK-1',
    items: [{ variantId: 'v-master', sku: 'MASTER-1', quantity: 1 }],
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

describe('order ingest: listing match', () => {
  it('resolves a lowercase seller SKU through a listing mapped by hand in uppercase', async () => {
    const h = setup();
    h.db.listings.push({ channelConnectionId: 'conn-1', externalSku: 'TEE-LOW', variantId: 'v-other' });

    const log = await h.sync([extOrder('SN-LOW', [' tee-low '])]);

    expect(log.status).toBe(SyncJobStatus.COMPLETED);
    expect(h.db.orders[0].items.map((i: Row) => i.variantId)).toEqual(['v-other']);
    expect(h.prisma.channelListing.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          channelConnectionId: 'conn-1',
          externalSku: { equals: 'tee-low', mode: 'insensitive' },
          variant: { product: { organizationId: ORG } },
        },
      }),
    );
  });

  it("never uses a listing whose variant belongs to another organization", async () => {
    const h = setup();
    h.db.listings.push(
      { channelConnectionId: 'conn-1', externalSku: 'MASTER-1', variantId: 'v-foreign' },
      { channelConnectionId: 'conn-1', externalSku: 'FOREIGN-ONLY', variantId: 'v-foreign' },
    );

    const log = await h.sync([extOrder('SN-MASTER', ['MASTER-1']), extOrder('SN-FOREIGN', ['FOREIGN-ONLY'])]);

    expect(log.status).toBe(SyncJobStatus.FAILED);
    expect(log.errorMessage).toContain('Unmapped SKUs: FOREIGN-ONLY. Orders: SN-FOREIGN.');
    expect(h.db.orders.map((o) => o.externalOrderId)).toEqual(['SN-MASTER']);
    expect(h.db.orders[0].items.map((i: Row) => i.variantId)).toEqual(['v-master']);
    expect(h.db.orders.flatMap((o) => o.items).some((i: Row) => i.variantId === 'v-foreign')).toBe(false);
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

describe('order ingest: stock moves', () => {
  const Q = 2;
  const ORDER_CODE = /^OMS-\d{8}-\d{4}$/;
  const R = StockMovementType.RESERVE;
  const D = StockMovementType.DEDUCT;
  const SIGN: Record<string, number> = {
    [StockMovementType.ADJUSTMENT]: 0,
    [StockMovementType.RESERVE]: 1,
    [StockMovementType.RELEASE]: 1,
    [StockMovementType.DEDUCT]: -1,
    [StockMovementType.RESTOCK]: 1,
  };
  const synced = (toState: OrderStatus) => ({ toState, note: 'Synced from SHOPEE' });
  const tracked = () => setup({ lastSyncedAt: new Date(NOW.getTime() - 60 * MINUTE) });
  type Harness = ReturnType<typeof setup>;

  function withLevel(h: Harness, onHand: number, reserved: number, variantId = 'v-master') {
    h.db.levels.push({ warehouseId: 'wh-1', variantId, onHand, reserved });
  }
  const level = (h: Harness, variantId = 'v-master') =>
    h.db.levels.find((l) => l.warehouseId === 'wh-1' && l.variantId === variantId);
  const orderOf = (h: Harness, sn: string) => h.db.orders.find((o) => o.externalOrderId === sn)!;
  const movementsOf = (h: Harness, orderId: string) => h.db.movements.filter((m) => m.referenceId === orderId);

  function seedTracked(h: Harness, status: OrderStatus, lastSynced: OrderStatus, moves: StockMovementType[]) {
    const order = seedOrder(h.db, 'SN-S', status, [synced(lastSynced)]);
    order.items[0].quantity = Q;
    for (const type of moves) {
      h.db.movements.push({
        id: `seed-mv-${h.db.movements.length}`,
        warehouseId: 'wh-1',
        variantId: 'v-master',
        type,
        quantity: SIGN[type] * Q,
        referenceId: order.id,
        note: 'seeded',
      });
    }
    return { order, seeded: h.db.movements.length };
  }

  const itemsOf = (sku: string) => [{ externalSku: sku, productName: 'P', variantName: '', quantity: Q, unitPrice: 100 }];
  const newOrder = (status: OrderStatus) => extOrder('SN-N', ['MASTER-1'], { status, items: itemsOf('MASTER-1') });

  describe('new order of a later sync or a webhook', () => {
    it.each([OrderStatus.CONFIRMED, OrderStatus.PACKING, OrderStatus.READY_TO_SHIP])(
      'reserves for first status %s',
      async (status) => {
        const h = tracked();
        withLevel(h, 10, 1);
        const log = await h.sync([newOrder(status)]);
        const order = orderOf(h, 'SN-N');
        expect(log.status).toBe(SyncJobStatus.COMPLETED);
        expect(order.orderCode).toMatch(ORDER_CODE);
        expect(level(h)).toMatchObject({ onHand: 10, reserved: 1 + Q });
        expect(movementsOf(h, order.id)).toEqual([
          expect.objectContaining({
            warehouseId: 'wh-1',
            variantId: 'v-master',
            type: StockMovementType.RESERVE,
            quantity: Q,
            note: `Reserved for ${order.orderCode}`,
          }),
        ]);
      },
    );

    it.each([OrderStatus.SHIPPING, OrderStatus.DELIVERED, OrderStatus.DELIVERY_FAILED, OrderStatus.RETURNING])(
      'deducts on hand only for first status %s',
      async (status) => {
        const h = tracked();
        withLevel(h, 10, 1);
        await h.sync([newOrder(status)]);
        const order = orderOf(h, 'SN-N');
        expect(level(h)).toMatchObject({ onHand: 10 - Q, reserved: 1 });
        expect(movementsOf(h, order.id)).toEqual([
          expect.objectContaining({ type: StockMovementType.DEDUCT, quantity: -Q, note: `Shipped ${order.orderCode}` }),
        ]);
      },
    );

    it.each([OrderStatus.NEW, OrderStatus.CANCELLED, OrderStatus.RETURNED])('writes no stock for first status %s', async (status) => {
      const h = tracked();
      withLevel(h, 10, 1);
      const log = await h.sync([newOrder(status)]);
      expect(log.summary).toBe('Imported 1 order(s), updated 0, unchanged 0');
      expect(h.db.movements).toEqual([]);
      expect(h.prisma.inventoryLevel.upsert).not.toHaveBeenCalled();
      expect(level(h)).toMatchObject({ onHand: 10, reserved: 1 });
    });

    it('reserves for a webhook order even before the shop first synced', async () => {
      const h = setup();
      withLevel(h, 10, 0);
      const event = await h.webhook(newOrder(OrderStatus.CONFIRMED));
      expect(event.status).toBe(WebhookStatus.PROCESSED);
      expect(level(h)).toMatchObject({ onHand: 10, reserved: Q });
      expect(h.db.movements).toEqual([expect.objectContaining({ type: StockMovementType.RESERVE, quantity: Q })]);
    });

    it('imports an order short of stock and creates a missing level at 0', async () => {
      const h = tracked();
      withLevel(h, 1, 1);
      const log = await h.sync([
        newOrder(OrderStatus.CONFIRMED),
        extOrder('SN-M', ['OTHER-1'], { status: OrderStatus.SHIPPING, items: itemsOf('OTHER-1') }),
      ]);
      expect(log.status).toBe(SyncJobStatus.COMPLETED);
      expect(log.errorMessage).toBeUndefined();
      expect(log.summary).toBe('Imported 2 order(s), updated 0, unchanged 0');
      expect(level(h)).toMatchObject({ onHand: 1, reserved: 1 + Q });
      expect(level(h, 'v-other')).toEqual({ warehouseId: 'wh-1', variantId: 'v-other', onHand: -Q, reserved: 0 });
    });
  });

  describe('status change of an existing order', () => {
    it.each<[string, OrderStatus, StockMovementType[], OrderStatus, [StockMovementType, number][], number, number]>([
      ['none -> packing reserves', OrderStatus.CONFIRMED, [], OrderStatus.PACKING, [[R, Q]], 10, 4 + Q],
      [
        'released reserve -> ready to ship reserves again',
        OrderStatus.CANCELLED,
        [R, StockMovementType.RELEASE],
        OrderStatus.READY_TO_SHIP,
        [[R, Q]],
        10,
        4 + Q,
      ],
      ['reserved -> shipping deducts', OrderStatus.READY_TO_SHIP, [R], OrderStatus.SHIPPING, [[D, -Q]], 10 - Q, 4 - Q],
      ['reserved -> delivered deducts', OrderStatus.READY_TO_SHIP, [R], OrderStatus.DELIVERED, [[D, -Q]], 10 - Q, 4 - Q],
      ['reserved -> delivery failed deducts', OrderStatus.READY_TO_SHIP, [R], OrderStatus.DELIVERY_FAILED, [[D, -Q]], 10 - Q, 4 - Q],
      ['reserved -> returning deducts', OrderStatus.READY_TO_SHIP, [R], OrderStatus.RETURNING, [[D, -Q]], 10 - Q, 4 - Q],
      ['reserved -> cancelled releases', OrderStatus.PACKING, [R], OrderStatus.CANCELLED, [[StockMovementType.RELEASE, Q]], 10, 4 - Q],
      ['deducted -> returned restocks', OrderStatus.RETURNING, [R, D], OrderStatus.RETURNED, [[StockMovementType.RESTOCK, Q]], 10 + Q, 4],
      [
        'reserved -> returned deducts then restocks',
        OrderStatus.READY_TO_SHIP,
        [R],
        OrderStatus.RETURNED,
        [
          [D, -Q],
          [StockMovementType.RESTOCK, Q],
        ],
        10,
        4 - Q,
      ],
      ['an order with no movements -> shipping deducts on hand only', OrderStatus.READY_TO_SHIP, [], OrderStatus.SHIPPING, [[D, -Q]], 10 - Q, 4],
    ])('%s', async (_name, omsStatus, moves, marketplaceStatus, expected, onHand, reserved) => {
      const h = tracked();
      withLevel(h, 10, 4);
      const { order, seeded } = seedTracked(h, omsStatus, omsStatus, moves);

      const log = await h.sync([extOrder('SN-S', ['MASTER-1'], { status: marketplaceStatus })]);

      expect(log.summary).toBe('Imported 0 order(s), updated 1, unchanged 0');
      expect(h.db.movements.slice(seeded)).toEqual(
        expected.map(([type, quantity]) =>
          expect.objectContaining({ warehouseId: 'wh-1', variantId: 'v-master', type, quantity, referenceId: order.id }),
        ),
      );
      expect(level(h)).toMatchObject({ onHand, reserved });
      expect(orderOf(h, 'SN-S').status).toBe(marketplaceStatus);
    });

    it('writes the move notes with the order code', async () => {
      const h = tracked();
      withLevel(h, 10, 4);
      const returned = seedTracked(h, OrderStatus.READY_TO_SHIP, OrderStatus.READY_TO_SHIP, [R]);
      await h.sync([extOrder('SN-S', ['MASTER-1'], { status: OrderStatus.RETURNED })]);
      expect(h.db.movements.slice(returned.seeded).map((m) => m.note)).toEqual([
        `Shipped ${returned.order.orderCode}`,
        `Restocked returned order ${returned.order.orderCode}`,
      ]);

      const h2 = tracked();
      withLevel(h2, 10, 4);
      const cancelled = seedTracked(h2, OrderStatus.PACKING, OrderStatus.PACKING, [R]);
      await h2.sync([extOrder('SN-S', ['MASTER-1'], { status: OrderStatus.CANCELLED })]);
      expect(h2.db.movements.slice(cancelled.seeded).map((m) => m.note)).toEqual([
        `Released on cancel ${cancelled.order.orderCode}`,
      ]);
    });

    it.each<[string, StockMovementType[], OrderStatus, OrderStatus]>([
      ['reserved -> new', [R], OrderStatus.CONFIRMED, OrderStatus.NEW],
      ['reserved -> confirmed', [R], OrderStatus.PACKING, OrderStatus.CONFIRMED],
      ['reserved -> packing', [R], OrderStatus.CONFIRMED, OrderStatus.PACKING],
      ['reserved -> ready to ship', [R], OrderStatus.CONFIRMED, OrderStatus.READY_TO_SHIP],
      ['deducted -> cancelled', [R, D], OrderStatus.SHIPPING, OrderStatus.CANCELLED],
      ['deducted -> ready to ship', [R, D], OrderStatus.SHIPPING, OrderStatus.READY_TO_SHIP],
      ['deducted -> delivered', [R, D], OrderStatus.SHIPPING, OrderStatus.DELIVERED],
      ['restocked -> confirmed', [R, D, StockMovementType.RESTOCK], OrderStatus.RETURNED, OrderStatus.CONFIRMED],
      ['none -> new', [], OrderStatus.CONFIRMED, OrderStatus.NEW],
      ['none -> cancelled', [], OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
      ['none -> returned', [], OrderStatus.CONFIRMED, OrderStatus.RETURNED],
    ])('%s writes no stock but updates status and history', async (_name, moves, omsStatus, marketplaceStatus) => {
      const h = tracked();
      withLevel(h, 10, 4);
      const { order, seeded } = seedTracked(h, omsStatus, omsStatus, moves);
      const historyBefore = h.db.history.length;

      const log = await h.sync([extOrder('SN-S', ['MASTER-1'], { status: marketplaceStatus })]);

      expect(log.summary).toBe('Imported 0 order(s), updated 1, unchanged 0');
      expect(h.db.movements).toHaveLength(seeded);
      expect(h.prisma.inventoryLevel.upsert).not.toHaveBeenCalled();
      expect(level(h)).toMatchObject({ onHand: 10, reserved: 4 });
      expect(order.status).toBe(marketplaceStatus);
      expect(h.db.history).toHaveLength(historyBefore + 1);
      expect(h.db.history[historyBefore]).toMatchObject({ fromState: omsStatus, toState: marketplaceStatus, changedBy: null });
    });
  });

  describe('repeated status and staff moves', () => {
    it.each(['sync', 'webhook'])('a repeated status by %s writes nothing the second time', async (second) => {
      const h = tracked();
      withLevel(h, 10, 0);
      const ext = extOrder('SN-R', ['MASTER-1'], { status: OrderStatus.CONFIRMED });
      await h.sync([ext]);
      const snapshot = () => structuredClone({ orders: h.db.orders, history: h.db.history, levels: h.db.levels, movements: h.db.movements });
      const after = snapshot();
      expect(after.movements).toHaveLength(1);

      if (second === 'sync') {
        const log = await h.sync([ext]);
        expect(log.summary).toBe('Imported 0 order(s), updated 0, unchanged 1');
      } else {
        const event = await h.webhook(ext);
        expect(event.status).toBe(WebhookStatus.PROCESSED);
      }

      expect(h.prisma.order.update).not.toHaveBeenCalled();
      expect(h.prisma.inventoryLevel.upsert).toHaveBeenCalledTimes(1);
      expect(snapshot()).toEqual(after);
    });

    it('writes no second DEDUCT after staff shipped the order', async () => {
      const h = tracked();
      withLevel(h, 8, 2);
      const { order, seeded } = seedTracked(h, OrderStatus.SHIPPING, OrderStatus.READY_TO_SHIP, [R, D]);
      h.db.history.push({
        id: 'staff-h',
        orderId: order.id,
        fromState: OrderStatus.READY_TO_SHIP,
        toState: OrderStatus.SHIPPING,
        changedBy: 'staff@example.test',
      });
      const historyBefore = h.db.history.length;

      const log = await h.sync([extOrder('SN-S', ['MASTER-1'], { status: OrderStatus.SHIPPING })]);

      expect(log.summary).toBe('Imported 0 order(s), updated 1, unchanged 0');
      expect(h.db.history).toHaveLength(historyBefore + 1);
      expect(h.db.movements).toHaveLength(seeded);
      expect(level(h)).toMatchObject({ onHand: 8, reserved: 2 });
    });

    it('writes no movement when staff are at packing and the marketplace reports ready to ship', async () => {
      const h = tracked();
      withLevel(h, 10, 2);
      const { order, seeded } = seedTracked(h, OrderStatus.PACKING, OrderStatus.CONFIRMED, [R]);

      await h.sync([extOrder('SN-S', ['MASTER-1'], { status: OrderStatus.READY_TO_SHIP })]);

      expect(order.status).toBe(OrderStatus.READY_TO_SHIP);
      expect(h.db.movements).toHaveLength(seeded);
      expect(level(h)).toMatchObject({ onHand: 10, reserved: 2 });
    });

    it('updates an existing order that has no stock level', async () => {
      const h = tracked();
      seedTracked(h, OrderStatus.NEW, OrderStatus.NEW, []);
      const log = await h.sync([extOrder('SN-S', ['MASTER-1'], { status: OrderStatus.CONFIRMED })]);
      expect(log.status).toBe(SyncJobStatus.COMPLETED);
      expect(log.summary).toBe('Imported 0 order(s), updated 1, unchanged 0');
      expect(level(h)).toEqual({ warehouseId: 'wh-1', variantId: 'v-master', onHand: 0, reserved: Q });
    });
  });

  describe('lock and rollback', () => {
    it('locks the order row with a parameterized query before reading it', async () => {
      const h = tracked();
      withLevel(h, 10, 4);
      const { order } = seedTracked(h, OrderStatus.READY_TO_SHIP, OrderStatus.READY_TO_SHIP, [R]);

      await h.sync([extOrder('SN-S', ['MASTER-1'], { status: OrderStatus.SHIPPING })]);

      expect(h.db.locks).toEqual([{ sql: ORDER_LOCK_SQL, values: [order.id, ORG] }]);
      expect(h.prisma.order.findFirst).toHaveBeenCalledWith({
        where: { id: order.id, organizationId: ORG },
        include: { items: true },
      });
      expect(h.db.trace).toEqual([
        'lock',
        'order.findFirst',
        'history.findFirst',
        'movement.findMany',
        'level.upsert',
        'movement.create',
        'order.update',
      ]);
      expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('writes no stock, status or history of an order whose status update fails', async () => {
      const h = tracked();
      withLevel(h, 10, 4);
      const { seeded } = seedTracked(h, OrderStatus.READY_TO_SHIP, OrderStatus.READY_TO_SHIP, [R]);
      const historyBefore = h.db.history.length;
      h.prisma.order.update.mockRejectedValueOnce(new Error('write failed'));

      await expect(h.sync([extOrder('SN-S', ['MASTER-1'], { status: OrderStatus.SHIPPING })])).rejects.toThrow(
        'write failed',
      );

      expect(h.prisma.inventoryLevel.upsert).toHaveBeenCalledTimes(1);
      expect(h.db.movements).toHaveLength(seeded);
      expect(level(h)).toMatchObject({ onHand: 10, reserved: 4 });
      expect(h.db.history).toHaveLength(historyBefore);
      expect(orderOf(h, 'SN-S').status).toBe(OrderStatus.READY_TO_SHIP);
    });
  });

  describe('concurrent create of the same marketplace order', () => {
    const uniqueError = concurrentCreateError;

    it('runs the ingest once as an existing order when another ingest created it meanwhile', async () => {
      const h = tracked();
      withLevel(h, 10, 4);
      const { order, seeded } = seedTracked(h, OrderStatus.READY_TO_SHIP, OrderStatus.READY_TO_SHIP, [R]);
      const customers = structuredClone(h.db.customers);
      h.prisma.order.findFirst.mockResolvedValueOnce(null);
      h.prisma.order.create.mockRejectedValueOnce(uniqueError());

      const { id } = await h.sync([
        extOrder('SN-S', ['MASTER-1'], { status: OrderStatus.SHIPPING, items: itemsOf('MASTER-1') }),
      ]);

      // The rolled-back transaction restores the store from a copy, so rows are read back from it.
      const log = h.db.logs.find((l) => l.id === id)!;
      expect(log.status).toBe(SyncJobStatus.COMPLETED);
      expect(log.summary).toBe('Imported 0 order(s), updated 1, unchanged 0');
      expect(h.db.orders.map((o) => o.id)).toEqual([order.id]);
      expect(orderOf(h, 'SN-S').status).toBe(OrderStatus.SHIPPING);
      expect(h.db.customers).toEqual(customers);
      expect(h.db.movements.slice(seeded)).toEqual([
        expect.objectContaining({ type: D, quantity: -Q, referenceId: order.id }),
      ]);
      expect(level(h)).toMatchObject({ onHand: 10 - Q, reserved: 4 - Q });
      expect(h.db.locks).toEqual([{ sql: ORDER_LOCK_SQL, values: [order.id, ORG] }]);
      expect(h.prisma.order.create).toHaveBeenCalledTimes(1);
      expect(h.prisma.$transaction).toHaveBeenCalledTimes(2);
    });

    it('answers unchanged and writes nothing when the order created meanwhile already has that status', async () => {
      const h = tracked();
      withLevel(h, 10, 4);
      const { seeded } = seedTracked(h, OrderStatus.READY_TO_SHIP, OrderStatus.READY_TO_SHIP, [R]);
      h.prisma.order.findFirst.mockResolvedValueOnce(null);
      h.prisma.order.create.mockRejectedValueOnce(uniqueError());

      const { id } = await h.sync([extOrder('SN-S', ['MASTER-1'], { status: OrderStatus.READY_TO_SHIP })]);

      expect(h.db.logs.find((l) => l.id === id)!.summary).toBe('Imported 0 order(s), updated 0, unchanged 1');
      expect(h.db.orders).toHaveLength(1);
      expect(h.db.movements).toHaveLength(seeded);
      expect(level(h)).toMatchObject({ onHand: 10, reserved: 4 });
    });

    it('rethrows a unique-constraint error that comes with no such order', async () => {
      const h = tracked();
      withLevel(h, 10, 4);
      h.prisma.order.create.mockRejectedValueOnce(uniqueError());

      const error = await h.sync([newOrder(OrderStatus.CONFIRMED)]).catch((e: unknown) => e);
      expect(error).not.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('Database error PrismaClientKnownRequestError P2002');

      expect(h.db.orders).toHaveLength(0);
      expect(h.db.movements).toHaveLength(0);
      expect(h.db.customers).toHaveLength(0);
      expect(h.prisma.order.create).toHaveBeenCalledTimes(1);
      const log = h.db.logs[0];
      expect(log).toMatchObject({
        status: SyncJobStatus.FAILED,
        errorMessage: 'Database error PrismaClientKnownRequestError P2002',
      });
      for (const secret of [BUYER.name, BUYER.phone, BUYER.address]) {
        expect(loggerOutput.join(' ')).not.toContain(secret);
      }
    });
  });

  describe('order code clash on create', () => {
    const clash = orderCodeClash;
    const codesTried = (h: Harness) => h.prisma.order.create.mock.calls.map(([arg]: Row[]) => arg.data.orderCode);

    it('imports the order once with a newly drawn code when the first code clashes', async () => {
      const h = tracked();
      withLevel(h, 10, 1);
      jest.spyOn(Math, 'random').mockReturnValueOnce(0.1).mockReturnValueOnce(0.2);
      h.prisma.order.create.mockRejectedValueOnce(clash());

      const { id } = await h.sync([newOrder(OrderStatus.CONFIRMED)]);

      const log = h.db.logs.find((l) => l.id === id)!;
      expect(log.status).toBe(SyncJobStatus.COMPLETED);
      expect(log.summary).toBe('Imported 1 order(s), updated 0, unchanged 0');
      const [first, second] = codesTried(h);
      expect(first).not.toBe(second);
      expect(h.db.orders).toHaveLength(1);
      const order = orderOf(h, 'SN-N');
      expect(order.orderCode).toBe(second);
      expect(order.orderCode).toMatch(ORDER_CODE);
      expect(h.db.customers).toEqual([expect.objectContaining({ phone: BUYER.phone, totalOrders: 1 })]);
      expect(movementsOf(h, order.id)).toEqual([
        expect.objectContaining({ type: R, quantity: Q, note: `Reserved for ${second}` }),
      ]);
      expect(level(h)).toMatchObject({ onHand: 10, reserved: 1 + Q });
      expect(h.prisma.$transaction).toHaveBeenCalledTimes(2);
    });

    it('fails the run after 5 clashes and writes nothing of that order', async () => {
      const h = tracked();
      withLevel(h, 10, 1);
      for (let i = 0; i < 5; i++) h.prisma.order.create.mockRejectedValueOnce(clash());

      const error = await h.sync([newOrder(OrderStatus.CONFIRMED)]).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).name).toBe('Error');
      expect((error as Error).message).toBe(ORDER_CODE_CLASH);
      expect(h.prisma.order.create).toHaveBeenCalledTimes(5);
      expect(h.db.logs[0]).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: ORDER_CODE_CLASH });
      expect(h.db.orders).toHaveLength(0);
      expect(h.db.customers).toHaveLength(0);
      expect(h.db.movements).toHaveLength(0);
      expect(level(h)).toMatchObject({ onHand: 10, reserved: 1 });
    });

    it('fails the webhook event with the clash message after 5 clashes', async () => {
      const h = tracked();
      withLevel(h, 10, 1);
      for (let i = 0; i < 5; i++) h.prisma.order.create.mockRejectedValueOnce(clash());

      const error = await h.webhook(newOrder(OrderStatus.CONFIRMED)).catch((e: unknown) => e);

      expect((error as Error).message).toBe(ORDER_CODE_CLASH);
      expect(h.db.events[0]).toMatchObject({ status: WebhookStatus.FAILED, errorMessage: ORDER_CODE_CLASH });
      expect(h.db.orders).toHaveLength(0);
      expect(h.db.movements).toHaveLength(0);
    });
  });

  describe('first sync of a shop', () => {
    it('marks every item of its orders untracked and moves no stock now or later', async () => {
      const h = setup();
      withLevel(h, 10, 0);
      withLevel(h, 5, 0, 'v-listing');
      const first = await h.sync([extOrder('SN-F', ['MASTER-1', 'SHOP-1'], { status: OrderStatus.READY_TO_SHIP })]);
      const order = orderOf(h, 'SN-F');

      expect(first.status).toBe(SyncJobStatus.COMPLETED);
      expect(h.db.movements).toEqual(
        ['v-master', 'v-listing'].map((variantId) =>
          expect.objectContaining({
            warehouseId: 'wh-1',
            variantId,
            type: StockMovementType.ADJUSTMENT,
            quantity: 0,
            referenceId: order.id,
            note: "Stock not moved: imported by the shop's first sync",
          }),
        ),
      );
      expect(h.prisma.inventoryLevel.upsert).not.toHaveBeenCalled();
      expect(h.db.connections[0].lastSyncedAt).toEqual(NOW);

      jest.setSystemTime(NOW.getTime() + 10 * MINUTE);
      const later = await h.sync([extOrder('SN-F', ['MASTER-1', 'SHOP-1'], { status: OrderStatus.SHIPPING })]);

      expect(later.summary).toBe('Imported 0 order(s), updated 1, unchanged 0');
      expect(order.status).toBe(OrderStatus.SHIPPING);
      expect(h.db.movements).toHaveLength(2);
      expect(h.prisma.inventoryLevel.upsert).not.toHaveBeenCalled();
      expect(level(h)).toMatchObject({ onHand: 10, reserved: 0 });
      expect(level(h, 'v-listing')).toMatchObject({ onHand: 5, reserved: 0 });
    });
  });
});

describe('order ingest: automatic stock push', () => {
  const REDIS_ERROR = 'connect ECONNREFUSED 10.1.2.3:6379';
  const SCHEDULE_WARNING = 'Automatic stock push could not be scheduled';
  const TRACKED = { lastSyncedAt: new Date(NOW.getTime() - 60 * MINUTE) };
  const synced = (toState: OrderStatus) => ({ toState, note: 'Synced from SHOPEE' });

  function harness(conn: Row = TRACKED) {
    const h = setup(conn);
    for (const key of ['a', 'b', 'c', 'd', 'e']) {
      h.db.variants.push(variant(`v-${key}`, `SKU-${key.toUpperCase()}`));
      h.db.levels.push({ warehouseId: 'wh-1', variantId: `v-${key}`, onHand: 10, reserved: 1 });
    }
    const events: string[] = [];
    const transaction = h.prisma.$transaction;
    h.prisma.$transaction = jest.fn(async (cb: (tx: Row) => unknown) => {
      const result = await transaction(cb);
      events.push('commit');
      return result;
    });
    return { ...h, events };
  }
  type Harness = ReturnType<typeof harness>;

  function spySchedule(h: Harness) {
    return jest.spyOn(h.service, 'scheduleAutomaticStockPush').mockImplementation(async () => {
      h.events.push('schedule');
    });
  }

  function seedWith(h: Harness, sn: string, status: OrderStatus, variantId: string, moves: StockMovementType[] = []) {
    const order = seedOrder(h.db, sn, status, [synced(status)]);
    const sku = h.db.variants.find((v) => v.id === variantId)!.sku;
    order.items = [{ variantId, sku, quantity: 1 }];
    for (const type of moves) {
      h.db.movements.push({ id: `seed-${sn}-${type}`, warehouseId: 'wh-1', variantId, type, quantity: 1, referenceId: order.id });
    }
    return order;
  }

  const scheduledAfterLastCommit = (events: string[]) =>
    events.includes('schedule') && events.lastIndexOf('commit') < events.indexOf('schedule');

  it('schedules once per sync run with the variants of the orders whose stock moved, after the last commit', async () => {
    const h = harness();
    const schedule = spySchedule(h);
    seedWith(h, 'SN-2', OrderStatus.NEW, 'v-c');
    seedWith(h, 'SN-3', OrderStatus.CONFIRMED, 'v-d', [StockMovementType.RESERVE]);
    seedWith(h, 'SN-4', OrderStatus.SHIPPING, 'v-e', [StockMovementType.RESERVE, StockMovementType.DEDUCT]);
    const lastSyncedAt = h.db.connections[0].lastSyncedAt;

    const log = await h.sync([
      extOrder('SN-1', ['SKU-A', 'SKU-B']),
      extOrder('SN-2', ['SKU-C'], { status: OrderStatus.CONFIRMED }),
      extOrder('SN-3', ['SKU-D'], { status: OrderStatus.PACKING }),
      extOrder('SN-4', ['SKU-E'], { status: OrderStatus.SHIPPING }),
      extOrder('SN-5', ['NOT-MAPPED']),
    ]);

    expect(schedule).toHaveBeenCalledTimes(1);
    const [organizationId, variantIds] = schedule.mock.calls[0];
    expect(organizationId).toBe(ORG);
    expect([...new Set(variantIds)].sort()).toEqual(['v-a', 'v-b', 'v-c']);
    expect(h.events.filter((e) => e === 'commit')).toHaveLength(4);
    expect(scheduledAfterLastCommit(h.events)).toBe(true);
    expect(log).toMatchObject({
      status: SyncJobStatus.FAILED,
      summary: 'Imported 1 order(s), updated 2, unchanged 1, not imported 1',
    });
    expect(h.db.connections[0].lastSyncedAt).toBe(lastSyncedAt);
  });

  it.each<[string, (h: Harness) => NormalizedExternalOrder[], Row]>([
    ["the shop's first sync, whose orders are imported untracked", () => [extOrder('SN-1', ['SKU-A'])], { lastSyncedAt: null }],
    [
      'only unchanged orders',
      (h) => {
        seedWith(h, 'SN-4', OrderStatus.CONFIRMED, 'v-e', [StockMovementType.RESERVE]);
        return [extOrder('SN-4', ['SKU-E'])];
      },
      TRACKED,
    ],
    ['an empty order list', () => [], TRACKED],
    ['only held-back orders', () => [extOrder('SN-5', ['NOT-MAPPED'])], TRACKED],
  ])('makes no call for a run with %s', async (_label, orders, conn) => {
    const h = harness(conn);
    const schedule = spySchedule(h);
    await h.sync(orders(h));
    expect(schedule).not.toHaveBeenCalled();
  });

  it('schedules the orders saved before a run fails part way, and the run still fails as before', async () => {
    const h = harness();
    const schedule = spySchedule(h);
    const create = h.prisma.order.create.getMockImplementation()!;
    h.prisma.order.create.mockImplementationOnce(create).mockRejectedValueOnce(new Error('write failed'));

    const error = await h.sync([extOrder('SN-1', ['SKU-A']), extOrder('SN-2', ['SKU-B'])]).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('write failed');
    expect(h.db.logs[0]).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: 'write failed' });
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith(ORG, ['v-a']);
  });

  it('makes no call when the connection read fails', async () => {
    const h = harness();
    const schedule = spySchedule(h);
    h.prisma.channelConnection.findUniqueOrThrow.mockRejectedValueOnce(new Error('read failed'));
    await expect(h.sync([extOrder('SN-1', ['SKU-A'])])).rejects.toThrow('read failed');
    expect(schedule).not.toHaveBeenCalled();
  });

  it('schedules once after the last commit for an order imported with a newly drawn code after a clash', async () => {
    const h = harness();
    const schedule = spySchedule(h);
    h.prisma.order.create.mockRejectedValueOnce(orderCodeClash());

    const { id } = await h.sync([extOrder('SN-1', ['SKU-A'])]);

    expect(h.db.logs.find((l) => l.id === id)).toMatchObject({ status: SyncJobStatus.COMPLETED, summary: 'Imported 1 order(s), updated 0, unchanged 0' });
    expect(h.prisma.order.create).toHaveBeenCalledTimes(2);
    const order = h.db.orders.find((o) => o.externalOrderId === 'SN-1')!;
    expect(h.db.movements.filter((m) => m.referenceId === order.id)).toEqual([
      expect.objectContaining({ type: StockMovementType.RESERVE, variantId: 'v-a' }),
    ]);
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith(ORG, ['v-a']);
    expect(scheduledAfterLastCommit(h.events)).toBe(true);
  });

  describe('order created meanwhile by another ingest', () => {
    function createdMeanwhile(h: Harness) {
      const order = seedWith(h, 'SN-2', OrderStatus.CONFIRMED, 'v-c', [StockMovementType.RESERVE]);
      h.prisma.order.findFirst.mockResolvedValueOnce(null);
      h.prisma.order.create.mockRejectedValueOnce(concurrentCreateError());
      return order;
    }

    it.each(['sync', 'webhook'] as const)(
      'schedules once by %s with the variants of that order when the rerun moves its stock',
      async (kind) => {
        const h = harness();
        const schedule = spySchedule(h);
        const order = createdMeanwhile(h);
        const shipped = extOrder('SN-2', ['SKU-C'], { status: OrderStatus.SHIPPING });

        if (kind === 'sync') await h.sync([shipped]);
        else {
          const { id } = await h.webhook(shipped);
          expect(h.db.events.find((e) => e.id === id)!.status).toBe(WebhookStatus.PROCESSED);
        }

        expect(h.db.orders.map((o) => o.id)).toEqual([order.id]);
        expect(h.db.orders[0].status).toBe(OrderStatus.SHIPPING);
        expect(h.prisma.order.create).toHaveBeenCalledTimes(1);
        expect(schedule).toHaveBeenCalledTimes(1);
        expect(schedule).toHaveBeenCalledWith(ORG, ['v-c']);
        expect(scheduledAfterLastCommit(h.events)).toBe(true);
      },
    );

    it.each(['sync', 'webhook'] as const)('makes no call by %s when the rerun finds the status unchanged', async (kind) => {
      const h = harness();
      const schedule = spySchedule(h);
      createdMeanwhile(h);
      const same = extOrder('SN-2', ['SKU-C'], { status: OrderStatus.CONFIRMED });

      if (kind === 'sync') {
        const { id } = await h.sync([same]);
        expect(h.db.logs.find((l) => l.id === id)!.summary).toBe('Imported 0 order(s), updated 0, unchanged 1');
      } else {
        const { id } = await h.webhook(same);
        expect(h.db.events.find((e) => e.id === id)!.status).toBe(WebhookStatus.PROCESSED);
      }

      expect(h.prisma.order.create).toHaveBeenCalledTimes(1);
      expect(schedule).not.toHaveBeenCalled();
    });
  });

  describe('webhook event', () => {
    it('schedules once for an order imported arriving confirmed, after the commit', async () => {
      const h = harness();
      const schedule = spySchedule(h);
      const event = await h.webhook(extOrder('SN-1', ['SKU-A', 'SKU-B']));
      expect(schedule).toHaveBeenCalledTimes(1);
      const [organizationId, variantIds] = schedule.mock.calls[0];
      expect(organizationId).toBe(ORG);
      expect([...new Set(variantIds)].sort()).toEqual(['v-a', 'v-b']);
      expect(scheduledAfterLastCommit(h.events)).toBe(true);
      expect(event.status).toBe(WebhookStatus.PROCESSED);
      expect(h.db.logs).toEqual([
        expect.objectContaining({
          jobType: 'PROCESS_WEBHOOK',
          status: SyncJobStatus.COMPLETED,
          summary: 'Webhook E-1: imported order SN-1',
        }),
      ]);
    });

    it('schedules once for a status change that moves stock', async () => {
      const h = harness();
      const schedule = spySchedule(h);
      seedWith(h, 'SN-2', OrderStatus.NEW, 'v-c');
      const event = await h.webhook(extOrder('SN-2', ['SKU-C'], { status: OrderStatus.CONFIRMED }));
      expect(schedule).toHaveBeenCalledTimes(1);
      expect(schedule).toHaveBeenCalledWith(ORG, ['v-c']);
      expect(scheduledAfterLastCommit(h.events)).toBe(true);
      expect(event.status).toBe(WebhookStatus.PROCESSED);
      expect(h.db.logs).toEqual([
        expect.objectContaining({ status: SyncJobStatus.COMPLETED, summary: 'Webhook E-1: updated status of order SN-2' }),
      ]);
    });

    it('makes no call for an unchanged order', async () => {
      const h = harness();
      const schedule = spySchedule(h);
      seedWith(h, 'SN-4', OrderStatus.CONFIRMED, 'v-e', [StockMovementType.RESERVE]);
      const event = await h.webhook(extOrder('SN-4', ['SKU-E']));
      expect(event.status).toBe(WebhookStatus.PROCESSED);
      expect(schedule).not.toHaveBeenCalled();
    });

    it('makes no call for a status change without a stock move', async () => {
      const h = harness();
      const schedule = spySchedule(h);
      seedWith(h, 'SN-3', OrderStatus.CONFIRMED, 'v-d', [StockMovementType.RESERVE]);
      const event = await h.webhook(extOrder('SN-3', ['SKU-D'], { status: OrderStatus.PACKING }));
      expect(event.status).toBe(WebhookStatus.PROCESSED);
      expect(h.db.orders.find((o) => o.externalOrderId === 'SN-3')!.status).toBe(OrderStatus.PACKING);
      expect(schedule).not.toHaveBeenCalled();
    });

    it('makes no call for a held-back order', async () => {
      const h = harness();
      const schedule = spySchedule(h);
      const event = await h.webhook(extOrder('SN-5', ['NOT-MAPPED']));
      expect(event.status).toBe(WebhookStatus.FAILED);
      expect(schedule).not.toHaveBeenCalled();
    });

    it.each([
      ['an event without an order', { shopId: 'shop-1', payload: {} }],
      ['an event without a matching shop', { shopId: 'shop-unknown', payload: { order: extOrder('SN-1', ['SKU-A']) } }],
    ])('makes no call for %s', async (_label, fields) => {
      const h = harness({ ...TRACKED, isSandbox: true });
      const schedule = spySchedule(h);
      const event = { id: 'evt-x', provider: SalesChannel.SHOPEE, externalEventId: 'E-X', status: WebhookStatus.PENDING, ...fields };
      h.db.events.push(event);
      await h.service.executeWebhookEvent(event.id);
      expect(h.db.events[0].status).toBe(WebhookStatus.IGNORED);
      expect(schedule).not.toHaveBeenCalled();
    });
  });

  describe('scheduling trouble', () => {
    const run = (h: Harness, kind: 'sync' | 'webhook') =>
      kind === 'sync' ? h.sync([extOrder('SN-1', ['SKU-A'])]) : h.webhook(extOrder('SN-1', ['SKU-A']));

    function expectFinished(h: Harness, kind: 'sync' | 'webhook') {
      if (kind === 'sync') {
        expect(h.db.logs[0]).toMatchObject({
          status: SyncJobStatus.COMPLETED,
          summary: 'Imported 1 order(s), updated 0, unchanged 0',
        });
        expect(h.db.connections[0].lastSyncedAt).toEqual(NOW);
      } else {
        expect(h.db.events[0].status).toBe(WebhookStatus.PROCESSED);
        expect(h.db.logs).toEqual([
          expect.objectContaining({ jobType: 'PROCESS_WEBHOOK', status: SyncJobStatus.COMPLETED }),
        ]);
      }
    }

    it.each(['sync', 'webhook'] as const)(
      'a %s that moved stock ends as before with one warning naming only the type when the shop query throws',
      async (kind) => {
        const h = harness();
        h.prisma.channelConnection.findMany.mockRejectedValueOnce(new Error(REDIS_ERROR));
        await run(h, kind);
        expect(h.prisma.channelConnection.findMany).toHaveBeenCalledTimes(1);
        expectFinished(h, kind);
        expect(loggerOutput).toEqual([`${SCHEDULE_WARNING}: Error`]);
        expect(loggerOutput.join('\n')).not.toMatch(/ECONNREFUSED|10\.1\.2\.3/);
      },
    );

    it.each(['sync', 'webhook'] as const)(
      'a %s that moved stock ends as before after 2000 ms when the shop query never settles',
      async (kind) => {
        const h = harness();
        h.prisma.channelConnection.findMany.mockImplementationOnce(() => new Promise(() => undefined));
        let finished = false;
        const pending = run(h, kind).then(() => {
          finished = true;
        });
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
        expect(h.prisma.channelConnection.findMany).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1999);
        expect(finished).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        await pending;
        expectFinished(h, kind);
        expect(loggerOutput).toEqual([`${SCHEDULE_WARNING}: timed out`]);
      },
    );
  });
});

describe('order ingest: filling empty fields of an existing order', () => {
  const synced = (toState: OrderStatus, channel: SalesChannel = SalesChannel.SHOPEE) => ({
    toState,
    note: `Synced from ${channel}`,
  });
  const BLANKED = { recipientName: '', recipientPhone: '', shippingAddress: '', trackingNumber: null, customerId: null };

  function seedBlank(h: ReturnType<typeof setup>, channel: SalesChannel): Row {
    const order: Row = seedOrder(h.db, 'SN-F', OrderStatus.NEW, [synced(OrderStatus.NEW, channel)], channel);
    return Object.assign(order, BLANKED);
  }

  function buyerFreeTexts(h: ReturnType<typeof setup>): string {
    return [...h.db.logs.flatMap((l) => [l.summary, l.errorMessage]), ...h.db.events.map((e) => e.errorMessage), ...loggerOutput]
      .filter(Boolean)
      .join('\n');
  }

  it.each([SalesChannel.TIKTOK_SHOP, SalesChannel.SHOPEE])(
    'fills the recipient and tracking number and links the customer when the status of a %s order is unchanged',
    async (channel) => {
      const h = setup({ channel });
      const order = seedBlank(h, channel);
      const push = jest.spyOn(h.service, 'scheduleAutomaticStockPush');
      const historyBefore = h.db.history.length;
      const fetched = [extOrder('SN-F', ['MASTER-1'], { channel, status: OrderStatus.NEW, trackingNumber: 'JX1' })];
      (channel === SalesChannel.TIKTOK_SHOP ? h.tiktok : h.shopee).fetchRecentOrders.mockResolvedValueOnce(fetched);

      const log = await h.sync();

      expect(order).toMatchObject({
        status: OrderStatus.NEW,
        recipientName: BUYER.name,
        recipientPhone: BUYER.phone,
        shippingAddress: BUYER.address,
        trackingNumber: 'JX1',
      });
      expect(h.prisma.customer.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ where: { organizationId_phone: { organizationId: ORG, phone: BUYER.phone } } }),
      );
      const customer = h.db.customers.find((c) => c.phone === BUYER.phone)!;
      expect(customer).toMatchObject({ fullName: BUYER.name, address: BUYER.address, totalOrders: 1 });
      expect(order.customerId).toBe(customer.id);
      expect(h.db.history).toHaveLength(historyBefore);
      expect(h.db.movements).toEqual([]);
      expect(log).toMatchObject({ status: SyncJobStatus.COMPLETED, summary: 'Imported 0 order(s), updated 1, unchanged 0' });
      expect(push).not.toHaveBeenCalled();
      for (const secret of [BUYER.name, BUYER.phone, BUYER.address]) expect(buyerFreeTexts(h)).not.toContain(secret);
    },
  );

  it('fills the recipient, links the customer and moves status and stock in one order write', async () => {
    const h = setup({ channel: SalesChannel.TIKTOK_SHOP, lastSyncedAt: new Date(NOW.getTime() - 60 * MINUTE) });
    const order = seedBlank(h, SalesChannel.TIKTOK_SHOP);
    h.db.levels.push({ warehouseId: 'wh-1', variantId: 'v-master', onHand: 10, reserved: 0 });
    h.tiktok.fetchRecentOrders.mockResolvedValueOnce([
      extOrder('SN-F', ['MASTER-1'], { channel: SalesChannel.TIKTOK_SHOP, status: OrderStatus.CONFIRMED }),
    ]);

    await h.sync();

    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.prisma.order.update).toHaveBeenCalledTimes(1);
    expect(order).toMatchObject({ status: OrderStatus.CONFIRMED, recipientName: BUYER.name, recipientPhone: BUYER.phone });
    expect(order.customerId).toBe(h.db.customers.find((c) => c.phone === BUYER.phone)!.id);
    expect(h.db.history[h.db.history.length - 1]).toMatchObject({
      orderId: order.id,
      fromState: OrderStatus.NEW,
      toState: OrderStatus.CONFIRMED,
      note: 'Synced from TIKTOK_SHOP',
    });
    expect(h.db.movements).toEqual([
      expect.objectContaining({ variantId: 'v-master', type: StockMovementType.RESERVE, referenceId: order.id }),
    ]);
    expect(h.db.levels[0]).toMatchObject({ onHand: 10, reserved: 1 });
  });

  it.each(['', '  '])('writes only the empty name "%s" and never carrier, note, payment, amounts or items', async (name) => {
    const h = setup();
    const order: Row = seedOrder(h.db, 'SN-F', OrderStatus.CONFIRMED, [synced(OrderStatus.CONFIRMED)]);
    Object.assign(order, { recipientName: name, carrierCode: 'GHN', customerNote: 'old note', paymentMethod: PaymentMethod.COD });
    const before = structuredClone(order);

    const log = await h.sync([
      extOrder('SN-F', ['OTHER-1'], {
        trackingNumber: 'JX9',
        carrierCode: 'J&T',
        customerNote: 'new note',
        paymentMethod: PaymentMethod.PREPAID,
        shippingFee: 999,
        discountAmount: 5,
      }),
    ]);

    expect(order).toEqual({ ...before, recipientName: BUYER.name });
    expect(h.prisma.customer.upsert).not.toHaveBeenCalled();
    expect(log.summary).toBe('Imported 0 order(s), updated 1, unchanged 0');
  });

  it('writes nothing for an order without empty fields even when the marketplace sends other values', async () => {
    const h = setup();
    const order = seedOrder(h.db, 'SN-F', OrderStatus.CONFIRMED, [synced(OrderStatus.CONFIRMED)]);
    const before = structuredClone(order);

    const log = await h.sync([extOrder('SN-F', ['MASTER-1'], { trackingNumber: 'JX9', recipientPhone: '0987654321' })]);

    expect(order).toEqual(before);
    expect(h.prisma.order.update).not.toHaveBeenCalled();
    expect(log.summary).toBe('Imported 0 order(s), updated 0, unchanged 1');
  });

  it('stores a masked phone in an empty phone and links no customer', async () => {
    const h = setup();
    const order = seedBlank(h, SalesChannel.SHOPEE);

    await h.sync([extOrder('SN-F', ['MASTER-1'], { status: OrderStatus.NEW, recipientPhone: '84*****12' })]);

    expect(order).toMatchObject({ recipientPhone: '84*****12', recipientName: BUYER.name, customerId: null });
    expect(h.prisma.customer.upsert).not.toHaveBeenCalled();
  });

  it('writes nothing when the marketplace sends blank values for the empty fields', async () => {
    const h = setup();
    const order = seedBlank(h, SalesChannel.SHOPEE);
    const before = structuredClone(order);

    const log = await h.sync([
      extOrder('SN-F', ['MASTER-1'], {
        status: OrderStatus.NEW,
        recipientName: ' ',
        recipientPhone: '',
        shippingAddress: '  ',
        trackingNumber: '',
      }),
    ]);

    expect(order).toEqual(before);
    expect(h.prisma.order.update).not.toHaveBeenCalled();
    expect(log.summary).toBe('Imported 0 order(s), updated 0, unchanged 1');
  });

  it('fills empty province, district and ward', async () => {
    const h = setup();
    const order: Row = seedOrder(h.db, 'SN-F', OrderStatus.CONFIRMED, [synced(OrderStatus.CONFIRMED)]);
    Object.assign(order, { provinceName: null, districtName: '', wardName: null });

    await h.sync([extOrder('SN-F', ['MASTER-1'], { provinceName: 'Ha Noi', districtName: 'Ba Dinh', wardName: 'Kim Ma' })]);

    expect(order).toMatchObject({ provinceName: 'Ha Noi', districtName: 'Ba Dinh', wardName: 'Kim Ma', recipientName: 'Old Name' });
    expect(h.prisma.customer.upsert).not.toHaveBeenCalled();
  });

  it('fills the order of a webhook event and completes its log', async () => {
    const h = setup();
    const order = seedBlank(h, SalesChannel.SHOPEE);

    const event = await h.webhook(extOrder('SN-F', ['MASTER-1'], { status: OrderStatus.NEW, trackingNumber: 'JX1' }));

    expect(order).toMatchObject({ recipientName: BUYER.name, recipientPhone: BUYER.phone, shippingAddress: BUYER.address, trackingNumber: 'JX1' });
    expect(order.customerId).toBe(h.db.customers.find((c) => c.phone === BUYER.phone)!.id);
    expect(event.status).toBe(WebhookStatus.PROCESSED);
    expect(h.db.logs).toEqual([
      expect.objectContaining({
        jobType: 'PROCESS_WEBHOOK',
        status: SyncJobStatus.COMPLETED,
        summary: `Webhook ${event.externalEventId}: updated status of order SN-F`,
      }),
    ]);
  });
});
