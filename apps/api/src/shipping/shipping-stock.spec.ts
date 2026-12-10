import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { CarrierCode, OrderStatus, Prisma, ShipmentStatus, StockMovementType } from '@oms/database';
import { ChannelSyncService } from '../channels/channel-sync.service';
import { ShippingService } from './shipping.service';

type Row = Record<string, any>;

const ORG = 'org-a';
const CODE = 'OMS-20260601-1234';
const LOCK_SQL = 'SELECT "id" FROM "Order" WHERE "id" = ? AND "organizationId" = ? FOR UPDATE';
const LEVEL_LOCK_SQL =
  'SELECT "onHand", "reserved" FROM "InventoryLevel" WHERE "warehouseId" = ? AND "variantId" = ? FOR UPDATE';
const ORDER_LOCK = { sql: LOCK_SQL, values: ['order-1', ORG] };

const MOVE_QUANTITY: Partial<Record<StockMovementType, number>> = {
  [StockMovementType.ADJUSTMENT]: 0,
  [StockMovementType.RESERVE]: 2,
  [StockMovementType.DEDUCT]: -2,
  [StockMovementType.RESTOCK]: 2,
};

interface SeedOptions {
  status: OrderStatus;
  movements?: StockMovementType[];
  level?: { onHand: number; reserved: number } | null;
  trackingNumber?: string | null;
  customer?: { returnedOrders: number; riskFlag: boolean };
  channelSync?: ChannelSyncService;
}

function setup(opts: SeedOptions) {
  const db = {
    orders: [] as Row[],
    history: [] as Row[],
    levels: [] as Row[],
    movements: [] as Row[],
    customers: [] as Row[],
    shipments: [] as Row[],
  };
  const trace: string[] = [];
  const locks: { sql: string; values: unknown[] }[] = [];
  const orgFilters: unknown[] = [];
  const hooks: { onWaybill?: () => void; onShipmentRead?: () => void; failOrderUpdate?: unknown; failOrderRead?: unknown } = {};
  let seq = 0;
  const settlement = { settled: 0, commits: 0 };
  const scheduledAt: { settled: number; commits: number }[] = [];
  const apply = (value: number, change: Row | undefined) => value + (change?.increment ?? 0) - (change?.decrement ?? 0);
  const levelOf = (key: Row) => db.levels.find((l) => l.warehouseId === key.warehouseId && l.variantId === key.variantId);
  const withOrder = (s: Row, include: Row | undefined) =>
    include?.order ? { ...structuredClone(s), order: structuredClone(db.orders.find((o) => o.id === s.orderId)) } : structuredClone(s);

  db.orders.push({
    id: 'order-1',
    organizationId: ORG,
    orderCode: CODE,
    warehouseId: 'wh-1',
    status: opts.status,
    trackingNumber: opts.trackingNumber ?? null,
    customerId: opts.customer ? 'cust-1' : null,
    recipientName: 'Buyer',
    recipientPhone: '0900000000',
    shippingAddress: '1 Street',
    codAmount: 100000,
    items: [{ variantId: 'v-1', sku: 'SKU-1', quantity: 2, productName: 'Shirt', variantName: 'M', unitPrice: 50000 }],
  });
  if (opts.customer) db.customers.push({ id: 'cust-1', ...opts.customer });
  if (opts.level !== null) db.levels.push({ warehouseId: 'wh-1', variantId: 'v-1', ...(opts.level ?? { onHand: 10, reserved: 4 }) });
  const addMovement = (type: StockMovementType) =>
    db.movements.push({ id: `seed-${db.movements.length}`, warehouseId: 'wh-1', variantId: 'v-1', type, quantity: MOVE_QUANTITY[type], referenceId: 'order-1', note: 'seeded' });
  (opts.movements ?? []).forEach(addMovement);
  if (opts.trackingNumber) {
    db.shipments.push({ id: 'ship-1', organizationId: ORG, orderId: 'order-1', carrier: CarrierCode.GHN, trackingNumber: opts.trackingNumber, status: ShipmentStatus.CREATED, events: [] });
  }

  const tx: Row = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      locks.push({ sql, values });
      if (sql.includes('"InventoryLevel"')) {
        trace.push('level.lock');
        const row = levelOf({ warehouseId: values[0], variantId: values[1] });
        return row ? [{ onHand: row.onHand, reserved: row.reserved }] : [];
      }
      trace.push('lock');
      return [];
    }),
    order: {
      findFirst: jest.fn(async ({ where }: Row) => {
        trace.push('order.findFirst');
        if (hooks.failOrderRead) {
          const err = hooks.failOrderRead;
          hooks.failOrderRead = undefined;
          throw err;
        }
        orgFilters.push(where.organizationId);
        const row = db.orders.find((o) => o.id === where.id && o.organizationId === where.organizationId);
        return row ? structuredClone(row) : null;
      }),
      update: jest.fn(async ({ where, data }: Row) => {
        trace.push('order.update');
        if (hooks.failOrderUpdate) {
          const err = hooks.failOrderUpdate === true ? new Error('write failed') : hooks.failOrderUpdate;
          hooks.failOrderUpdate = undefined;
          throw err;
        }
        const row = db.orders.find((o) => o.id === where.id)!;
        const { statusHistory, ...fields } = data;
        Object.assign(row, fields);
        db.history.push({ orderId: row.id, ...statusHistory.create });
        return structuredClone(row);
      }),
    },
    shipment: {
      findUnique: jest.fn(async ({ where, include }: Row) => {
        if (where.carrier_trackingNumber) {
          const { carrier, trackingNumber } = where.carrier_trackingNumber;
          const row = db.shipments.find(
            (s) => s.carrier === carrier && s.trackingNumber === trackingNumber && s.organizationId === where.organizationId,
          );
          const read = row ? withOrder(row, include) : null;
          hooks.onShipmentRead?.();
          return read;
        }
        return withOrder(db.shipments.find((s) => s.id === where.id)!, include);
      }),
      create: jest.fn(async ({ data }: Row) => {
        trace.push('shipment.create');
        const { events, ...fields } = data;
        const row = { id: `ship-${++seq}`, ...fields, events: events.create };
        db.shipments.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: Row) => {
        trace.push('shipment.update');
        const row = db.shipments.find((s) => s.id === where.id)!;
        row.status = data.status;
        row.events.push(data.events.create);
        return structuredClone(row);
      }),
    },
    inventoryLevel: {
      findUnique: jest.fn(),
      update: jest.fn(async ({ where, data }: Row) => {
        const row = levelOf(where.warehouseId_variantId)!;
        row.onHand = apply(row.onHand, data.onHand);
        row.reserved = apply(row.reserved, data.reserved);
        return { ...row };
      }),
      upsert: jest.fn(async ({ where, create, update }: Row) => {
        const row = levelOf(where.warehouseId_variantId);
        if (!row) return db.levels.push({ ...create }) && { ...create };
        row.onHand = apply(row.onHand, update.onHand);
        row.reserved = apply(row.reserved, update.reserved);
        return { ...row };
      }),
    },
    stockMovement: {
      findMany: jest.fn(async ({ where }: Row) => db.movements.filter((m) => m.referenceId === where.referenceId).map((m) => ({ ...m }))),
      create: jest.fn(async ({ data }: Row) => {
        const row = { id: `mv-${++seq}`, ...data };
        db.movements.push(row);
        return row;
      }),
    },
    customer: {
      update: jest.fn(async ({ where, data }: Row) => {
        const row = db.customers.find((c) => c.id === where.id)!;
        if (data.returnedOrders) row.returnedOrders = apply(row.returnedOrders, data.returnedOrders);
        if (data.riskFlag !== undefined) row.riskFlag = data.riskFlag;
        return { ...row };
      }),
    },
  };
  const prisma: Row = {
    ...tx,
    carrierConnection: { findUnique: jest.fn(async () => ({ apiTokenEnc: 'enc', shopId: 'shop-1', isSandbox: true })) },
    vnLocation: { findUnique: jest.fn(async () => null) },
    $transaction: jest.fn(async (cb: (client: Row) => unknown) => {
      trace.push('transaction');
      const snapshot = structuredClone(db);
      try {
        const result = await cb(tx);
        settlement.commits++;
        return result;
      } catch (err) {
        for (const key of Object.keys(snapshot) as (keyof typeof db)[]) db[key].splice(0, db[key].length, ...snapshot[key]);
        throw err;
      } finally {
        settlement.settled++;
      }
    }),
  };
  const adapter = {
    carrier: CarrierCode.GHN,
    createWaybill: jest.fn(async () => {
      hooks.onWaybill?.();
      return { carrier: CarrierCode.GHN, trackingNumber: 'GHN-NEW', shippingFee: 30000, serviceName: 'Standard', rawResponse: {} };
    }),
  };
  const crypto = { decrypt: jest.fn(() => 'token') };
  const schedule = jest.fn(async (_organizationId: string, _variantIds: string[]) => {
    scheduledAt.push({ ...settlement });
  });
  const channelSync = opts.channelSync ?? ({ scheduleAutomaticStockPush: schedule } as unknown as ChannelSyncService);
  const service = new ShippingService(prisma as any, crypto as any, adapter as any, {} as any, {} as any, channelSync);
  const seeded = db.movements.length;
  return {
    db, trace, locks, orgFilters, hooks, adapter, addMovement, schedule, scheduledAt, transactions: prisma.$transaction,
    waybill: (orderIds = ['order-1']) => service.createBulkWaybills(ORG, 'owner@example.test', CarrierCode.GHN, orderIds),
    event: (status: ShipmentStatus) =>
      service.applyTrackingEvent({ carrier: CarrierCode.GHN, trackingNumber: opts.trackingNumber!, status, description: 'event', occurredAt: new Date() }, ORG),
    newMoves: () => db.movements.slice(seeded).map((m) => [m.type, m.quantity, m.note]),
    level: () => db.levels.find((l) => l.variantId === 'v-1'),
    txTrace: () => trace.slice(trace.lastIndexOf('transaction') + 1),
  };
}

const SECRETS = ['0900000000', 'secret-token', '1 Street', 'write failed'];

function knownRequestError(): Error {
  return new Prisma.PrismaClientKnownRequestError(
    'Unique constraint failed on the fields: (`recipientPhone`) with value 0900000000',
    { code: 'P2002', clientVersion: 'test' },
  );
}

function withSecondOrder(h: ReturnType<typeof setup>) {
  h.db.orders.push({ ...structuredClone(h.db.orders[0]), id: 'order-2', orderCode: 'OMS-20260601-5678', items: [] });
}

describe('waybill creation moves stock through the locked order', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it('reserves a New order and makes it Ready to ship in one locked transaction', async () => {
    const h = setup({ status: OrderStatus.NEW });
    const res = await h.waybill();
    expect(res.results).toEqual([expect.objectContaining({ orderId: 'order-1', trackingNumber: 'GHN-NEW' })]);
    expect(h.newMoves()).toEqual([[StockMovementType.RESERVE, 2, `Reserved for ${CODE}`]]);
    expect(h.db.movements.at(-1)).toMatchObject({ referenceId: 'order-1' });
    expect(h.level()).toMatchObject({ onHand: 10, reserved: 6 });
    expect(h.db.shipments).toEqual([expect.objectContaining({ status: ShipmentStatus.CREATED, events: [expect.objectContaining({ status: ShipmentStatus.CREATED })] })]);
    expect(h.db.orders[0]).toMatchObject({ status: OrderStatus.READY_TO_SHIP, trackingNumber: 'GHN-NEW' });
    expect(h.db.history).toEqual([expect.objectContaining({ fromState: OrderStatus.NEW, toState: OrderStatus.READY_TO_SHIP })]);
    expect(h.txTrace().slice(0, 3)).toEqual(['lock', 'order.findFirst', 'level.lock']);
    expect(h.locks).toEqual([ORDER_LOCK, { sql: LEVEL_LOCK_SQL, values: ['wh-1', 'v-1'] }]);
    expect(h.orgFilters).toEqual([ORG, ORG]);
  });

  it.each([
    ['short available stock', { onHand: 3, reserved: 2 }, 1],
    ['no stock level in the warehouse', null, 0],
  ])('refuses a New order with %s and keeps the other orders going', async (_name, level, available) => {
    const h = setup({ status: OrderStatus.NEW, level });
    h.db.orders.push({ ...structuredClone(h.db.orders[0]), id: 'order-2', items: [] });
    const res = await h.waybill(['order-1', 'order-2']);
    expect(res.results[0]).toEqual({
      orderId: 'order-1',
      orderCode: CODE,
      error: `Insufficient available stock for SKU SKU-1 (available: ${available}, requested: 2)`,
    });
    expect(warn).not.toHaveBeenCalled();
    expect(res.results[1]).toEqual(expect.objectContaining({ orderId: 'order-2', trackingNumber: 'GHN-NEW' }));
    expect(h.db.orders[0]).toMatchObject({ status: OrderStatus.NEW, trackingNumber: null });
    expect(h.db.shipments.map((s) => s.orderId)).toEqual(['order-2']);
    expect(h.db.history.map((r) => r.orderId)).toEqual(['order-2']);
    expect(h.newMoves()).toEqual([]);
    expect(h.level() ?? null).toEqual(level && { warehouseId: 'wh-1', variantId: 'v-1', ...level });
  });

  it.each([
    [OrderStatus.CONFIRMED, [StockMovementType.RESERVE]],
    [OrderStatus.PACKING, [StockMovementType.RESERVE]],
    [OrderStatus.CONFIRMED, [StockMovementType.ADJUSTMENT]],
  ])('writes no stock for a %s order already showing %j', async (status, movements) => {
    const h = setup({ status, movements });
    await h.waybill();
    expect(h.newMoves()).toEqual([]);
    expect(h.level()).toMatchObject({ onHand: 10, reserved: 4 });
    expect(h.db.orders[0].status).toBe(OrderStatus.READY_TO_SHIP);
    expect(h.locks).toEqual([ORDER_LOCK]);
  });

  it('reserves a Packing order with no movement without refusing it for stock', async () => {
    const h = setup({ status: OrderStatus.PACKING, level: { onHand: 1, reserved: 1 } });
    const res = await h.waybill();
    expect(res.results[0].error).toBeUndefined();
    expect(h.newMoves()).toEqual([[StockMovementType.RESERVE, 2, `Reserved for ${CODE}`]]);
    expect(h.level()).toMatchObject({ onHand: 1, reserved: 3 });
    expect(h.locks).toEqual([ORDER_LOCK]);
  });

  it('reads the order again under the lock when a sync confirmed and reserved it meanwhile', async () => {
    const h = setup({ status: OrderStatus.NEW });
    h.hooks.onWaybill = () => {
      h.db.orders[0].status = OrderStatus.CONFIRMED;
      h.addMovement(StockMovementType.RESERVE);
      h.db.levels[0].reserved += 2;
    };
    await h.waybill();
    expect(h.db.movements.filter((m) => m.type === StockMovementType.RESERVE)).toHaveLength(1);
    expect(h.level()).toMatchObject({ reserved: 6 });
    expect(h.db.history).toEqual([expect.objectContaining({ fromState: OrderStatus.CONFIRMED, toState: OrderStatus.READY_TO_SHIP })]);
  });

  it.each<[string, (o: Row) => void, string]>([
    ['got a tracking number', (o) => (o.trackingNumber = 'GHTK-OTHER'), 'Already has tracking number'],
    ['was cancelled', (o) => (o.status = OrderStatus.CANCELLED), 'Order status CANCELLED cannot get a waybill'],
  ])('writes nothing when the locked order %s after the first read', async (_name, change, error) => {
    const h = setup({ status: OrderStatus.NEW });
    withSecondOrder(h);
    h.hooks.onWaybill = () => {
      change(h.db.orders[0]);
      h.hooks.onWaybill = undefined;
    };
    const res = await h.waybill(['order-1', 'order-2']);
    expect(res.results[0]).toEqual({ orderId: 'order-1', orderCode: CODE, error });
    expect(res.results[1]).toEqual(expect.objectContaining({ orderId: 'order-2', trackingNumber: 'GHN-NEW' }));
    expect(res.count).toBe(1);
    expect(warn).not.toHaveBeenCalled();
    expect(h.db.shipments.map((s) => s.orderId)).toEqual(['order-2']);
    expect(h.db.history.map((r) => r.orderId)).toEqual(['order-2']);
    expect(h.newMoves()).toEqual([]);
    expect(h.level()).toMatchObject({ onHand: 10, reserved: 4 });
  });

  it('does not call the carrier for an order outside New, Confirmed or Packing', async () => {
    const h = setup({ status: OrderStatus.SHIPPING });
    const res = await h.waybill();
    expect(res.results[0].error).toBe('Order status SHIPPING cannot get a waybill');
    expect(h.adapter.createWaybill).not.toHaveBeenCalled();
  });

  it('rolls back every write when a write fails', async () => {
    const h = setup({ status: OrderStatus.NEW });
    h.hooks.failOrderUpdate = true;
    const res = await h.waybill();
    expect(res.results[0]).toEqual({ orderId: 'order-1', orderCode: CODE, error: 'Failed to create waybill' });
    expect(h.db.shipments).toEqual([]);
    expect(h.newMoves()).toEqual([]);
    expect(h.level()).toMatchObject({ onHand: 10, reserved: 4 });
  });

  it.each<[string, (h: ReturnType<typeof setup>) => void, string]>([
    ['a database unique constraint', (h) => (h.hooks.failOrderUpdate = knownRequestError()), 'PrismaClientKnownRequestError P2002'],
    ['the carrier', (h) => h.adapter.createWaybill.mockRejectedValueOnce(new Error('GHN 401 token=secret-token')), 'Error'],
    ['a type error', (h) => (h.hooks.failOrderUpdate = new TypeError('boom 1 Street')), 'TypeError'],
    ['an order write', (h) => (h.hooks.failOrderUpdate = true), 'Error'],
  ])('answers a failure from %s with safe text, the order code and one warn line', async (_name, fail, name) => {
    const h = setup({ status: OrderStatus.NEW });
    withSecondOrder(h);
    fail(h);
    const res = await h.waybill(['order-1', 'order-2']);
    expect(res.results[0]).toEqual({ orderId: 'order-1', orderCode: CODE, error: 'Failed to create waybill' });
    expect(res.results[1]).toEqual({ orderId: 'order-2', orderCode: 'OMS-20260601-5678', trackingNumber: 'GHN-NEW' });
    expect(res.count).toBe(1);
    expect(h.db.orders[0]).toMatchObject({ status: OrderStatus.NEW, trackingNumber: null });
    expect(h.db.shipments.map((s) => s.orderId)).toEqual(['order-2']);
    expect(h.db.history.map((r) => r.orderId)).toEqual(['order-2']);
    expect(h.newMoves()).toEqual([]);
    expect(h.level()).toMatchObject({ onHand: 10, reserved: 4 });
    expect(warn.mock.calls).toEqual([[`Waybill for ${CODE} failed: ${name}`]]);
    const seen = JSON.stringify([res, warn.mock.calls]);
    for (const secret of SECRETS) expect(seen).not.toContain(secret);
  });

  it('answers a failed order read with N/A and the error name only', async () => {
    const h = setup({ status: OrderStatus.NEW });
    h.hooks.failOrderRead = knownRequestError();
    const res = await h.waybill();
    expect(res.results).toEqual([{ orderId: 'order-1', orderCode: 'N/A', error: 'Failed to create waybill' }]);
    expect(warn.mock.calls).toEqual([['Waybill for N/A failed: PrismaClientKnownRequestError P2002']]);
    expect(JSON.stringify([res, warn.mock.calls])).not.toContain('0900000000');
  });

  it('answers an unknown order id with Order not found and logs nothing', async () => {
    const h = setup({ status: OrderStatus.NEW });
    const res = await h.waybill(['order-unknown']);
    expect(res.results).toEqual([{ orderId: 'order-unknown', orderCode: 'N/A', error: 'Order not found' }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers a thrown non-error value with safe text and an unknown error name', async () => {
    const h = setup({ status: OrderStatus.NEW });
    h.adapter.createWaybill.mockRejectedValueOnce('token=secret-token');
    const res = await h.waybill();
    expect(res.results).toEqual([{ orderId: 'order-1', orderCode: CODE, error: 'Failed to create waybill' }]);
    expect(warn.mock.calls).toEqual([[`Waybill for ${CODE} failed: UnknownError`]]);
    expect(JSON.stringify([res, warn.mock.calls])).not.toContain('secret-token');
  });
});

describe('carrier tracking events move stock through the locked order', () => {
  const R = StockMovementType.RESERVE;
  const D = StockMovementType.DEDUCT;
  const deduct = [D, -2, `Shipped ${CODE}`];
  const restock = [StockMovementType.RESTOCK, 2, `Restocked returned order ${CODE}`];
  it.each<[ShipmentStatus, OrderStatus, StockMovementType[], OrderStatus, unknown[][], { onHand: number; reserved: number }]>([
    [ShipmentStatus.PICKED, OrderStatus.READY_TO_SHIP, [R], OrderStatus.SHIPPING, [deduct], { onHand: 8, reserved: 2 }],
    [ShipmentStatus.IN_TRANSIT, OrderStatus.READY_TO_SHIP, [R], OrderStatus.SHIPPING, [deduct], { onHand: 8, reserved: 2 }],
    [ShipmentStatus.DELIVERING, OrderStatus.READY_TO_SHIP, [R], OrderStatus.SHIPPING, [deduct], { onHand: 8, reserved: 2 }],
    [ShipmentStatus.DELIVERED, OrderStatus.READY_TO_SHIP, [R], OrderStatus.DELIVERED, [deduct], { onHand: 8, reserved: 2 }],
    [ShipmentStatus.DELIVERY_FAILED, OrderStatus.READY_TO_SHIP, [R], OrderStatus.DELIVERY_FAILED, [deduct], { onHand: 8, reserved: 2 }],
    [ShipmentStatus.RETURNING, OrderStatus.READY_TO_SHIP, [R], OrderStatus.RETURNING, [deduct], { onHand: 8, reserved: 2 }],
    [ShipmentStatus.DELIVERED, OrderStatus.SHIPPING, [R, D], OrderStatus.DELIVERED, [], { onHand: 10, reserved: 4 }],
    [ShipmentStatus.RETURNED, OrderStatus.RETURNING, [R, D], OrderStatus.RETURNED, [restock], { onHand: 12, reserved: 4 }],
    [ShipmentStatus.RETURNED, OrderStatus.READY_TO_SHIP, [R], OrderStatus.RETURNED, [deduct, restock], { onHand: 10, reserved: 2 }],
    [ShipmentStatus.RETURNED, OrderStatus.SHIPPING, [], OrderStatus.RETURNED, [], { onHand: 10, reserved: 4 }],
    [ShipmentStatus.RETURNED, OrderStatus.SHIPPING, [StockMovementType.ADJUSTMENT], OrderStatus.RETURNED, [], { onHand: 10, reserved: 4 }],
  ])('%s on a %s order with %j makes it %s', async (event, status, movements, target, moves, level) => {
    const h = setup({ status, movements, trackingNumber: 'GHN-1', customer: { returnedOrders: 1, riskFlag: false } });
    await h.event(event);
    expect(h.newMoves()).toEqual(moves);
    expect(h.level()).toMatchObject(level);
    expect(h.db.orders[0].status).toBe(target);
    expect(h.db.history).toEqual([expect.objectContaining({ fromState: status, toState: target })]);
    expect(h.db.shipments[0]).toMatchObject({ status: event, events: [expect.objectContaining({ status: event })] });
    const returned = target === OrderStatus.RETURNED;
    expect(h.db.customers[0]).toEqual({ id: 'cust-1', returnedOrders: returned ? 2 : 1, riskFlag: returned });
    expect(h.txTrace().slice(0, 2)).toEqual(['lock', 'order.findFirst']);
    expect(h.locks).toEqual([ORDER_LOCK]);
    expect(h.trace).not.toContain('level.lock');
    expect(h.orgFilters).toEqual([ORG]);
  });

  it.each([ShipmentStatus.PICKED, ShipmentStatus.RETURNED])('a second %s event writes only the shipment event', async (event) => {
    const status = event === ShipmentStatus.PICKED ? OrderStatus.READY_TO_SHIP : OrderStatus.RETURNING;
    const h = setup({ status, movements: [StockMovementType.RESERVE], trackingNumber: 'GHN-1', customer: { returnedOrders: 0, riskFlag: false } });
    await h.event(event);
    expect(h.db.history).toHaveLength(1);
    const after = structuredClone({ movements: h.db.movements, levels: h.db.levels, customers: h.db.customers, history: h.db.history });
    await h.event(event);
    expect({ movements: h.db.movements, levels: h.db.levels, customers: h.db.customers, history: h.db.history }).toEqual(after);
    expect(h.db.shipments[0].events).toHaveLength(2);
  });

  it('reads the order again under the lock when the marketplace shipped it meanwhile', async () => {
    const h = setup({ status: OrderStatus.READY_TO_SHIP, movements: [StockMovementType.RESERVE], trackingNumber: 'GHN-1' });
    h.hooks.onShipmentRead = () => {
      h.db.orders[0].status = OrderStatus.SHIPPING;
      h.addMovement(StockMovementType.DEDUCT);
    };
    await h.event(ShipmentStatus.PICKED);
    expect(h.db.movements.filter((m) => m.type === StockMovementType.DEDUCT)).toHaveLength(1);
    expect(h.level()).toMatchObject({ onHand: 10, reserved: 4 });
    expect(h.db.history).toEqual([]);
    expect(h.db.shipments[0]).toMatchObject({ status: ShipmentStatus.PICKED, events: [expect.objectContaining({ status: ShipmentStatus.PICKED })] });
  });

  it('answers an event for a tracking number of another organization like an unknown one and changes nothing', async () => {
    const h = setup({ status: OrderStatus.READY_TO_SHIP, movements: [StockMovementType.RESERVE], trackingNumber: 'GHN-1', customer: { returnedOrders: 1, riskFlag: false } });
    h.db.orders[0].organizationId = 'org-b';
    h.db.shipments[0].organizationId = 'org-b';
    const before = structuredClone(h.db);
    await expect(h.event(ShipmentStatus.DELIVERED)).rejects.toThrow('Shipment GHN/GHN-1 not found');
    expect(h.trace).not.toContain('transaction');
    expect(h.locks).toEqual([]);
    expect(h.db).toEqual(before);
  });

  it('rolls back the shipment, customer and stock writes when a write fails', async () => {
    const h = setup({ status: OrderStatus.SHIPPING, movements: [StockMovementType.RESERVE, StockMovementType.DEDUCT], trackingNumber: 'GHN-1', customer: { returnedOrders: 1, riskFlag: false } });
    h.hooks.failOrderUpdate = true;
    await expect(h.event(ShipmentStatus.RETURNED)).rejects.toThrow('write failed');
    expect(h.db.shipments[0]).toMatchObject({ status: ShipmentStatus.CREATED, events: [] });
    expect(h.db.customers[0]).toEqual({ id: 'cust-1', returnedOrders: 1, riskFlag: false });
    expect(h.newMoves()).toEqual([]);
    expect(h.level()).toMatchObject({ onHand: 10, reserved: 4 });
  });
});

const SCHEDULE_WARNING = 'Automatic stock push could not be scheduled';
const REDIS_ERROR = 'connect ECONNREFUSED 10.1.2.3:6379';

function realChannelSync(findMany: jest.Mock) {
  const queue = { add: jest.fn(async () => ({ id: 'auto-job' })) };
  const service = new ChannelSyncService(
    { channelConnection: { findMany } } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    queue as any,
  );
  return { service, queue };
}

function addOrder(h: ReturnType<typeof setup>, order: Row, level?: { onHand: number; reserved: number }) {
  const variantId = order.items[0].variantId;
  h.db.orders.push({
    ...structuredClone(h.db.orders[0]),
    trackingNumber: null,
    ...order,
    items: order.items.map((i: Row) => ({ ...h.db.orders[0].items[0], ...i })),
  });
  if (level) h.db.levels.push({ warehouseId: 'wh-1', variantId, ...level });
}

function withoutEventTimes(shipment: unknown) {
  const copy = structuredClone(shipment) as Row;
  for (const e of copy.events) delete e.occurredAt;
  return copy;
}

describe('waybills and tracking events: automatic stock push', () => {
  const R = StockMovementType.RESERVE;
  const D = StockMovementType.DEDUCT;
  let loggerOutput: string[];

  beforeEach(() => {
    loggerOutput = [];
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

  function mixedWaybillRequest(channelSync?: ChannelSyncService) {
    const h = setup({ status: OrderStatus.NEW, channelSync });
    addOrder(h, { id: 'order-fail', orderCode: 'OMS-20260601-0003', items: [{ variantId: 'v-3', sku: 'SKU-3' }] }, { onHand: 10, reserved: 0 });
    addOrder(h, { id: 'order-conf', orderCode: 'OMS-20260601-0002', status: OrderStatus.CONFIRMED, items: [{ variantId: 'v-2', sku: 'SKU-2' }] }, { onHand: 10, reserved: 2 });
    h.db.movements.push({ id: 'seed-conf', warehouseId: 'wh-1', variantId: 'v-2', type: R, quantity: 2, referenceId: 'order-conf', note: 'seeded' });
    addOrder(h, { id: 'order-tracked', orderCode: 'OMS-20260601-0004', trackingNumber: 'GHN-OLD', items: [{ variantId: 'v-4', sku: 'SKU-4' }] });
    h.hooks.failOrderUpdate = true;
    return h;
  }
  const MIXED_IDS = ['order-fail', 'order-1', 'order-conf', 'order-tracked', 'order-unknown'];
  const MIXED_RESULTS = [
    { orderId: 'order-fail', orderCode: 'OMS-20260601-0003', error: 'Failed to create waybill' },
    { orderId: 'order-1', orderCode: CODE, trackingNumber: 'GHN-NEW' },
    { orderId: 'order-conf', orderCode: 'OMS-20260601-0002', trackingNumber: 'GHN-NEW' },
    { orderId: 'order-tracked', orderCode: 'OMS-20260601-0004', trackingNumber: 'GHN-OLD', error: 'Already has tracking number' },
    { orderId: 'order-unknown', orderCode: 'N/A', error: 'Order not found' },
  ];

  it('schedules once per waybill request with only the committed orders that moved stock', async () => {
    const h = mixedWaybillRequest();

    const res = await h.waybill(MIXED_IDS);

    expect(res).toEqual({ carrier: CarrierCode.GHN, count: 2, results: MIXED_RESULTS });
    expect(h.schedule).toHaveBeenCalledTimes(1);
    expect(h.schedule).toHaveBeenCalledWith(ORG, ['v-1']);
    expect(h.transactions).toHaveBeenCalledTimes(3);
    expect(h.scheduledAt).toEqual([{ settled: 3, commits: 2 }]);
    expect(h.db.levels.find((l) => l.variantId === 'v-3')).toMatchObject({ onHand: 10, reserved: 0 });
    expect(h.level()).toMatchObject({ onHand: 10, reserved: 6 });
    expect(h.db.orders.find((o) => o.id === 'order-fail')).toMatchObject({ status: OrderStatus.NEW, trackingNumber: null });
    expect(loggerOutput).toEqual(['Waybill for OMS-20260601-0003 failed: Error']);
  });

  it.each<[string, (h: ReturnType<typeof setup>) => string[]]>([
    ['only Confirmed or Packing orders', (h) => {
      h.db.orders[0].status = OrderStatus.CONFIRMED;
      h.addMovement(R);
      addOrder(h, { id: 'order-2', orderCode: 'OMS-20260601-5678', status: OrderStatus.PACKING, items: [{ variantId: 'v-2', sku: 'SKU-2' }] });
      h.db.movements.push({ id: 'seed-2', warehouseId: 'wh-1', variantId: 'v-2', type: R, quantity: 2, referenceId: 'order-2', note: 'seeded' });
      return ['order-1', 'order-2'];
    }],
    ['only a refused New order', (h) => {
      h.db.levels[0].reserved = 9;
      return ['order-1'];
    }],
    ['only a New order whose transaction fails', (h) => {
      h.hooks.failOrderUpdate = true;
      return ['order-1'];
    }],
    ['only an unknown order', () => ['order-unknown']],
  ])('schedules nothing for a waybill request with %s', async (_name, arrange) => {
    const h = setup({ status: OrderStatus.NEW });
    const ids = arrange(h);
    await h.waybill(ids);
    expect(h.newMoves().filter(([, , note]) => note !== 'seeded')).toEqual([]);
    expect(h.schedule).not.toHaveBeenCalled();
  });

  it.each<[ShipmentStatus, OrderStatus, StockMovementType[], OrderStatus]>([
    [ShipmentStatus.RETURNED, OrderStatus.SHIPPING, [R, D], OrderStatus.RETURNED],
    [ShipmentStatus.PICKED, OrderStatus.READY_TO_SHIP, [R], OrderStatus.SHIPPING],
  ])('schedules once after the save for %s on a %s order with %j', async (event, status, movements, target) => {
    const h = setup({ status, movements, trackingNumber: 'GHN-1' });

    const shipment = await h.event(event);

    expect(h.schedule).toHaveBeenCalledTimes(1);
    expect(h.schedule).toHaveBeenCalledWith(ORG, ['v-1']);
    expect(h.scheduledAt).toEqual([{ settled: 1, commits: 1 }]);
    expect(shipment).toEqual({ ...h.db.shipments[0], order: h.db.orders[0] });
    expect(shipment).not.toHaveProperty('movedVariantIds');
    expect(shipment).toMatchObject({ status: event, order: { status: target } });
    expect(h.newMoves()).toHaveLength(1);
  });

  it.each<[string, ShipmentStatus, OrderStatus, StockMovementType[], (h: ReturnType<typeof setup>) => void]>([
    ['an event that changes no order status', ShipmentStatus.PICKED, OrderStatus.SHIPPING, [R, D], () => undefined],
    ['a status change without stock move', ShipmentStatus.DELIVERED, OrderStatus.SHIPPING, [R, D], () => undefined],
    ['a transaction that fails', ShipmentStatus.RETURNED, OrderStatus.SHIPPING, [R, D], (h) => (h.hooks.failOrderUpdate = true)],
  ])('schedules nothing for %s', async (_name, event, status, movements, arrange) => {
    const h = setup({ status, movements, trackingNumber: 'GHN-1' });
    arrange(h);
    await h.event(event).catch(() => undefined);
    expect(h.newMoves()).toEqual([]);
    expect(h.schedule).not.toHaveBeenCalled();
  });

  it.each<[string, (h: ReturnType<typeof setup>) => void]>([
    ['an unknown shipment', (h) => (h.db.shipments[0].trackingNumber = 'GHN-OTHER')],
    ['a shipment of another organization', (h) => (h.db.shipments[0].organizationId = 'org-b')],
  ])('schedules nothing for %s (404)', async (_name, arrange) => {
    const h = setup({ status: OrderStatus.RETURNING, movements: [R, D], trackingNumber: 'GHN-1' });
    arrange(h);
    await expect(h.event(ShipmentStatus.RETURNED)).rejects.toThrow('Shipment GHN/GHN-1 not found');
    expect(h.schedule).not.toHaveBeenCalled();
  });

  const failing: [string, (sync?: ChannelSyncService) => Promise<unknown>, (answer: unknown) => unknown][] = [
    ['a waybill request', (sync) => mixedWaybillRequest(sync).waybill(MIXED_IDS), (answer) => answer],
    [
      'a tracking event',
      (sync) => setup({ status: OrderStatus.SHIPPING, movements: [R, D], trackingNumber: 'GHN-1', channelSync: sync }).event(ShipmentStatus.RETURNED),
      withoutEventTimes,
    ],
  ];

  it.each(failing)('answers %s the same when the shop query fails and logs only the error name', async (_name, run, comparable) => {
    const baseline = comparable(await run());
    loggerOutput.length = 0;
    const findMany = jest.fn(async () => {
      throw new Error(REDIS_ERROR);
    });
    const { service, queue } = realChannelSync(findMany);

    const answer = await run(service);

    expect(comparable(answer)).toEqual(baseline);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(queue.add).not.toHaveBeenCalled();
    expect(loggerOutput.filter((l) => !l.startsWith('Waybill for '))).toEqual([`${SCHEDULE_WARNING}: Error`]);
    for (const line of loggerOutput) {
      expect(line).not.toContain('ECONNREFUSED');
      expect(line).not.toContain('10.1.2.3');
    }
  });

  it.each(failing)('answers %s 2 000 ms after the save when the shop query never settles', async (_name, run) => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    const findMany = jest.fn(() => new Promise<never>(() => undefined));
    const { service } = realChannelSync(findMany);

    let answer: unknown;
    const pending = run(service).then((a) => (answer = a));
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(findMany).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1999);
    expect(answer).toBeUndefined();
    expect(loggerOutput.filter((l) => l.startsWith(SCHEDULE_WARNING))).toEqual([]);

    await jest.advanceTimersByTimeAsync(1);
    await pending;
    expect(answer).toBeDefined();
    expect(loggerOutput.filter((l) => l.startsWith(SCHEDULE_WARNING))).toEqual([`${SCHEDULE_WARNING}: timed out`]);
  });
});
