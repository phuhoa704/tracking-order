import 'reflect-metadata';
import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { OrderStatus, StockMovementType } from '@oms/database';
import { ChannelSyncService } from '../channels/channel-sync.service';
import { OrdersController } from './orders.module';
import { OrderStockPhase, OrderStockStep, orderStockPhase, plannedStockMoves } from './order-stock';

type Row = Record<string, any>;

const ORG = 'org-a';
const USER = { userId: 'user-1', organizationId: ORG, email: 'staff@example.test', role: 'OWNER' } as any;

const ALL_STATUSES = Object.values(OrderStatus) as OrderStatus[];
const HELD = [OrderStatus.CONFIRMED, OrderStatus.PACKING, OrderStatus.READY_TO_SHIP];

const MOVING: Record<OrderStockPhase, Partial<Record<OrderStatus, OrderStockStep[]>>> = {
  NONE: {
    CONFIRMED: ['RESERVE'],
    PACKING: ['RESERVE'],
    READY_TO_SHIP: ['RESERVE'],
    SHIPPING: ['DEDUCT_ON_HAND'],
    DELIVERED: ['DEDUCT_ON_HAND'],
    DELIVERY_FAILED: ['DEDUCT_ON_HAND'],
    RETURNING: ['DEDUCT_ON_HAND'],
  },
  RESERVED: {
    SHIPPING: ['DEDUCT_RESERVED'],
    DELIVERED: ['DEDUCT_RESERVED'],
    DELIVERY_FAILED: ['DEDUCT_RESERVED'],
    RETURNING: ['DEDUCT_RESERVED'],
    CANCELLED: ['RELEASE'],
    RETURNED: ['DEDUCT_RESERVED', 'RESTOCK'],
  },
  DEDUCTED: { RETURNED: ['RESTOCK'] },
  RESTOCKED: {},
  UNTRACKED: {},
};

function expectedMoves(phase: OrderStockPhase, status: OrderStatus): OrderStockStep[] {
  return MOVING[phase][status] ?? [];
}

const PHASES: OrderStockPhase[] = ['NONE', 'RESERVED', 'DEDUCTED', 'RESTOCKED', 'UNTRACKED'];

describe('order stock phase table', () => {
  it.each(PHASES.flatMap((phase) => ALL_STATUSES.map((status) => [phase, status, expectedMoves(phase, status)])))(
    '%s -> %s plans %j',
    (phase, status, moves) => {
      expect(plannedStockMoves(phase as OrderStockPhase, status as OrderStatus)).toEqual(moves);
    },
  );

  it('spells out the moves that change stock', () => {
    expect(plannedStockMoves('NONE', OrderStatus.CONFIRMED)).toEqual(['RESERVE']);
    expect(plannedStockMoves('NONE', OrderStatus.SHIPPING)).toEqual(['DEDUCT_ON_HAND']);
    expect(plannedStockMoves('RESERVED', OrderStatus.DELIVERED)).toEqual(['DEDUCT_RESERVED']);
    expect(plannedStockMoves('RESERVED', OrderStatus.CANCELLED)).toEqual(['RELEASE']);
    expect(plannedStockMoves('RESERVED', OrderStatus.RETURNED)).toEqual(['DEDUCT_RESERVED', 'RESTOCK']);
    expect(plannedStockMoves('DEDUCTED', OrderStatus.RETURNED)).toEqual(['RESTOCK']);
    expect(plannedStockMoves('DEDUCTED', OrderStatus.CANCELLED)).toEqual([]);
    expect(plannedStockMoves('DEDUCTED', OrderStatus.READY_TO_SHIP)).toEqual([]);
    expect(plannedStockMoves('UNTRACKED', OrderStatus.CONFIRMED)).toEqual([]);
  });
});

describe('order stock phase from the order movements', () => {
  const m = (type: StockMovementType, quantity: number) => ({ type, quantity });
  it.each<[string, { type: StockMovementType; quantity: number }[], OrderStockPhase]>([
    ['no movements', [], 'NONE'],
    ['a reserve', [m(StockMovementType.RESERVE, 2)], 'RESERVED'],
    ['a release balancing the reserve', [m(StockMovementType.RESERVE, 2), m(StockMovementType.RELEASE, 2)], 'NONE'],
    [
      'a reserve again after a release',
      [m(StockMovementType.RESERVE, 2), m(StockMovementType.RELEASE, 2), m(StockMovementType.RESERVE, 2)],
      'RESERVED',
    ],
    ['a deduct', [m(StockMovementType.RESERVE, 2), m(StockMovementType.DEDUCT, -2)], 'DEDUCTED'],
    ['a deduct without reserve', [m(StockMovementType.DEDUCT, -2)], 'DEDUCTED'],
    [
      'a restock',
      [m(StockMovementType.RESERVE, 2), m(StockMovementType.DEDUCT, -2), m(StockMovementType.RESTOCK, 2)],
      'RESTOCKED',
    ],
    ['an adjustment', [m(StockMovementType.ADJUSTMENT, 0)], 'UNTRACKED'],
    ['an adjustment next to other moves', [m(StockMovementType.ADJUSTMENT, 0), m(StockMovementType.RESERVE, 2)], 'UNTRACKED'],
  ])('%s', (_name, movements, phase) => {
    expect(orderStockPhase(movements)).toBe(phase);
  });
});

function makeDb() {
  return {
    orders: [] as Row[],
    history: [] as Row[],
    levels: [] as Row[],
    movements: [] as Row[],
    customers: [] as Row[],
    trace: [] as string[],
    locks: [] as { sql: string; values: unknown[] }[],
  };
}
type Db = ReturnType<typeof makeDb>;

function createPrisma(db: Db, onCommit: () => void = () => undefined) {
  let seq = 0;
  const levelOf = (key: Row) =>
    db.levels.find((l) => l.warehouseId === key.warehouseId && l.variantId === key.variantId);
  const apply = (value: number, change: Row | undefined) => value + (change?.increment ?? 0) - (change?.decrement ?? 0);

  const tx: Row = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      db.locks.push({ sql, values });
      if (sql.includes('"InventoryLevel"')) {
        db.trace.push(`level.lock ${values[1]}`);
        const row = levelOf({ warehouseId: values[0], variantId: values[1] });
        return row ? [{ onHand: row.onHand, reserved: row.reserved }] : [];
      }
      db.trace.push('lock');
      return [];
    }),
    order: {
      findFirst: jest.fn(async ({ where }: Row) => {
        db.trace.push('order.findFirst');
        const row = db.orders.find((o) => o.id === where.id && o.organizationId === where.organizationId);
        return row ? structuredClone(row) : null;
      }),
      update: jest.fn(async ({ where, data }: Row) => {
        db.trace.push('order.update');
        const row = db.orders.find((o) => o.id === where.id)!;
        const { statusHistory, ...fields } = data;
        Object.assign(row, fields);
        db.history.push({ orderId: row.id, ...statusHistory.create });
        return structuredClone(row);
      }),
    },
    inventoryLevel: {
      findUnique: jest.fn(),
      upsert: jest.fn(async ({ where, create, update }: Row) => {
        db.trace.push(`level.upsert ${where.warehouseId_variantId.variantId}`);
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
        return db.movements.filter((mv) => mv.referenceId === where.referenceId).map((mv) => ({ ...mv }));
      }),
      create: jest.fn(async ({ data }: Row) => {
        db.trace.push(`movement.create ${data.variantId}`);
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
    $transaction: jest.fn(async (cb: (client: Row) => unknown) => {
      const { trace, locks, ...data } = db;
      const snapshot = structuredClone(data);
      try {
        const result = await cb(tx);
        onCommit();
        return result;
      } catch (err) {
        for (const key of Object.keys(snapshot) as (keyof typeof snapshot)[]) {
          db[key].splice(0, db[key].length, ...snapshot[key]);
        }
        throw err;
      }
    }),
  };
  return prisma;
}

interface SeedOptions {
  status: OrderStatus;
  movements?: StockMovementType[];
  items?: { variantId: string; sku: string; quantity: number }[];
  levels?: { variantId: string; onHand: number; reserved: number }[];
  customer?: { returnedOrders: number; riskFlag: boolean };
  channelSync?: ChannelSyncService;
}

const MOVE_QUANTITY: Record<StockMovementType, (q: number) => number> = {
  [StockMovementType.ADJUSTMENT]: () => 0,
  [StockMovementType.RESERVE]: (q) => q,
  [StockMovementType.RELEASE]: (q) => q,
  [StockMovementType.DEDUCT]: (q) => -q,
  [StockMovementType.RESTOCK]: (q) => q,
  [StockMovementType.TRANSFER]: (q) => q,
};

function setup(opts: SeedOptions) {
  const db = makeDb();
  const items = opts.items ?? [{ variantId: 'v-1', sku: 'SKU-1', quantity: 2 }];
  const order = {
    id: 'order-1',
    organizationId: ORG,
    orderCode: 'OMS-20260601-1234',
    warehouseId: 'wh-1',
    status: opts.status,
    customerId: opts.customer ? 'cust-1' : null,
    items,
  };
  db.orders.push(order);
  if (opts.customer) db.customers.push({ id: 'cust-1', ...opts.customer });
  for (const level of opts.levels ?? [{ variantId: 'v-1', onHand: 10, reserved: 4 }]) {
    db.levels.push({ warehouseId: 'wh-1', ...level });
  }
  for (const type of opts.movements ?? []) {
    for (const item of items) {
      db.movements.push({
        id: `seed-${db.movements.length}`,
        warehouseId: 'wh-1',
        variantId: item.variantId,
        type,
        quantity: MOVE_QUANTITY[type](item.quantity),
        referenceId: order.id,
        note: 'seeded',
      });
    }
  }
  let commits = 0;
  const commitsAtSchedule: number[] = [];
  const prisma = createPrisma(db, () => commits++);
  const schedule = jest.fn(async (_organizationId: string, _variantIds: string[]) => {
    commitsAtSchedule.push(commits);
  });
  const channelSync = opts.channelSync ?? ({ scheduleAutomaticStockPush: schedule } as unknown as ChannelSyncService);
  const controller = new OrdersController(prisma as any, {} as any, channelSync);
  const seededMovements = db.movements.length;
  const transition = (status: OrderStatus) => controller.transitionStatus(USER, order.id, { status } as any);
  const newMovements = () => db.movements.slice(seededMovements);
  const level = (variantId = 'v-1') => db.levels.find((l) => l.variantId === variantId);
  return { db, prisma, controller, schedule, commitsAtSchedule, transition, newMovements, level };
}

describe('staff status change: stock results', () => {
  it('reserves on NEW -> CONFIRMED', async () => {
    const h = setup({ status: OrderStatus.NEW });
    await h.transition(OrderStatus.CONFIRMED);
    expect(h.level()).toMatchObject({ onHand: 10, reserved: 6 });
    expect(h.newMovements()).toEqual([
      expect.objectContaining({
        warehouseId: 'wh-1',
        variantId: 'v-1',
        type: StockMovementType.RESERVE,
        quantity: 2,
        referenceId: 'order-1',
        note: 'Reserved for OMS-20260601-1234',
      }),
    ]);
    expect(h.db.orders[0].status).toBe(OrderStatus.CONFIRMED);
    expect(h.db.history).toEqual([
      expect.objectContaining({ fromState: OrderStatus.NEW, toState: OrderStatus.CONFIRMED, changedBy: USER.email }),
    ]);
  });

  it.each([
    ['short stock', [{ variantId: 'v-2', onHand: 3, reserved: 2 }], 'available: 1'],
    ['no stock level', [], 'available: 0'],
  ])('refuses NEW -> CONFIRMED with %s and writes nothing', async (_name, secondLevel, available) => {
    const h = setup({
      status: OrderStatus.NEW,
      items: [
        { variantId: 'v-1', sku: 'SKU-1', quantity: 2 },
        { variantId: 'v-2', sku: 'SKU-2', quantity: 2 },
      ],
      levels: [{ variantId: 'v-1', onHand: 10, reserved: 0 }, ...secondLevel],
    });
    const levelsBefore = structuredClone(h.db.levels);

    const result = h.transition(OrderStatus.CONFIRMED);
    await expect(result).rejects.toThrow(BadRequestException);
    await expect(result).rejects.toThrow(
      `Insufficient available stock for SKU SKU-2 (${available}, requested: 2)`,
    );

    expect(h.db.levels).toEqual(levelsBefore);
    expect(h.db.movements).toEqual([]);
    expect(h.db.history).toEqual([]);
    expect(h.db.orders[0].status).toBe(OrderStatus.NEW);
  });

  it('deducts on hand and reserved on READY_TO_SHIP -> SHIPPING', async () => {
    const h = setup({ status: OrderStatus.READY_TO_SHIP, movements: [StockMovementType.RESERVE] });
    await h.transition(OrderStatus.SHIPPING);
    expect(h.level()).toMatchObject({ onHand: 8, reserved: 2 });
    expect(h.newMovements()).toEqual([
      expect.objectContaining({ type: StockMovementType.DEDUCT, quantity: -2, note: 'Shipped OMS-20260601-1234' }),
    ]);
  });

  it.each(HELD)('releases on %s -> CANCELLED', async (from) => {
    const h = setup({ status: from, movements: [StockMovementType.RESERVE] });
    await h.transition(OrderStatus.CANCELLED);
    expect(h.level()).toMatchObject({ onHand: 10, reserved: 2 });
    expect(h.newMovements()).toEqual([
      expect.objectContaining({
        type: StockMovementType.RELEASE,
        quantity: 2,
        note: 'Released on cancel OMS-20260601-1234',
      }),
    ]);
  });

  it.each([
    ['first return', 0, 1, false],
    ['second return', 1, 2, true],
  ])('restocks on RETURNING -> RETURNED and counts the %s', async (_name, returned, expectedReturned, risk) => {
    const h = setup({
      status: OrderStatus.RETURNING,
      movements: [StockMovementType.RESERVE, StockMovementType.DEDUCT],
      customer: { returnedOrders: returned, riskFlag: false },
    });
    await h.transition(OrderStatus.RETURNED);
    expect(h.level()).toMatchObject({ onHand: 12, reserved: 4 });
    expect(h.newMovements()).toEqual([
      expect.objectContaining({
        type: StockMovementType.RESTOCK,
        quantity: 2,
        note: 'Restocked returned order OMS-20260601-1234',
      }),
    ]);
    expect(h.db.customers[0]).toMatchObject({ returnedOrders: expectedReturned, riskFlag: risk });
  });

  it.each<[OrderStatus, OrderStatus, StockMovementType[]]>([
    [OrderStatus.NEW, OrderStatus.CANCELLED, []],
    [OrderStatus.CONFIRMED, OrderStatus.PACKING, [StockMovementType.RESERVE]],
    [OrderStatus.PACKING, OrderStatus.READY_TO_SHIP, [StockMovementType.RESERVE]],
    [OrderStatus.SHIPPING, OrderStatus.DELIVERED, [StockMovementType.RESERVE, StockMovementType.DEDUCT]],
    [OrderStatus.SHIPPING, OrderStatus.DELIVERY_FAILED, [StockMovementType.RESERVE, StockMovementType.DEDUCT]],
    [OrderStatus.DELIVERY_FAILED, OrderStatus.SHIPPING, [StockMovementType.RESERVE, StockMovementType.DEDUCT]],
    [OrderStatus.DELIVERY_FAILED, OrderStatus.RETURNING, [StockMovementType.RESERVE, StockMovementType.DEDUCT]],
  ])('writes no stock on %s -> %s', async (from, to, movements) => {
    const h = setup({ status: from, movements });
    await h.transition(to);
    expect(h.level()).toMatchObject({ onHand: 10, reserved: 4 });
    expect(h.newMovements()).toEqual([]);
    expect(h.prisma.inventoryLevel.upsert).not.toHaveBeenCalled();
    expect(h.db.orders[0].status).toBe(to);
  });

  it('writes no second DEDUCT when the marketplace already deducted the order', async () => {
    const h = setup({
      status: OrderStatus.READY_TO_SHIP,
      movements: [StockMovementType.RESERVE, StockMovementType.DEDUCT],
    });
    await h.transition(OrderStatus.SHIPPING);
    expect(h.newMovements()).toEqual([]);
    expect(h.level()).toMatchObject({ onHand: 10, reserved: 4 });
    expect(h.db.orders[0].status).toBe(OrderStatus.SHIPPING);
  });

  it('neither reserves again nor refuses NEW -> CONFIRMED when the marketplace already reserved', async () => {
    const h = setup({
      status: OrderStatus.NEW,
      movements: [StockMovementType.RESERVE],
      levels: [{ variantId: 'v-1', onHand: 1, reserved: 2 }],
    });
    await h.transition(OrderStatus.CONFIRMED);
    expect(h.newMovements()).toEqual([]);
    expect(h.level()).toMatchObject({ onHand: 1, reserved: 2 });
    expect(h.db.orders[0].status).toBe(OrderStatus.CONFIRMED);
  });

  it.each<[OrderStatus, OrderStatus]>([
    [OrderStatus.NEW, OrderStatus.CONFIRMED],
    [OrderStatus.READY_TO_SHIP, OrderStatus.SHIPPING],
    [OrderStatus.PACKING, OrderStatus.CANCELLED],
    [OrderStatus.RETURNING, OrderStatus.RETURNED],
  ])('moves no stock of an order imported by the first sync on %s -> %s and never refuses it', async (from, to) => {
    const h = setup({
      status: from,
      movements: [StockMovementType.ADJUSTMENT],
      levels: [{ variantId: 'v-1', onHand: 0, reserved: 0 }],
    });
    await h.transition(to);
    expect(h.newMovements()).toEqual([]);
    expect(h.level()).toMatchObject({ onHand: 0, reserved: 0 });
    expect(h.db.orders[0].status).toBe(to);
  });
});

const ORDER_LOCK_SQL = 'SELECT "id" FROM "Order" WHERE "id" = ? AND "organizationId" = ? FOR UPDATE';
const LEVEL_LOCK_SQL =
  'SELECT "onHand", "reserved" FROM "InventoryLevel" WHERE "warehouseId" = ? AND "variantId" = ? FOR UPDATE';

describe('staff status change: locked shortage check', () => {
  const twoVariants = [
    { variantId: 'v-2', sku: 'SKU-2', quantity: 1 },
    { variantId: 'v-1', sku: 'SKU-1', quantity: 2 },
  ];

  it('locks each variant level in ascending variant id order after the reads and before any write', async () => {
    const h = setup({
      status: OrderStatus.NEW,
      items: [...twoVariants, { variantId: 'v-2', sku: 'SKU-2', quantity: 1 }],
      levels: [
        { variantId: 'v-1', onHand: 10, reserved: 0 },
        { variantId: 'v-2', onHand: 10, reserved: 0 },
      ],
    });
    await h.transition(OrderStatus.CONFIRMED);
    expect(h.db.locks).toEqual([
      { sql: ORDER_LOCK_SQL, values: ['order-1', ORG] },
      { sql: LEVEL_LOCK_SQL, values: ['wh-1', 'v-1'] },
      { sql: LEVEL_LOCK_SQL, values: ['wh-1', 'v-2'] },
    ]);
    expect(h.db.trace.slice(0, 6)).toEqual([
      'lock',
      'order.findFirst',
      'movement.findMany',
      'level.lock v-1',
      'level.lock v-2',
      'level.upsert v-1',
    ]);
    expect(h.prisma.inventoryLevel.findUnique).not.toHaveBeenCalled();
  });

  it('checks availability against the values the locked query returns', async () => {
    const h = setup({ status: OrderStatus.NEW, levels: [{ variantId: 'v-1', onHand: 10, reserved: 9 }] });
    await expect(h.transition(OrderStatus.CONFIRMED)).rejects.toThrow(
      'Insufficient available stock for SKU SKU-1 (available: 1, requested: 2)',
    );
    expect(h.prisma.inventoryLevel.findUnique).not.toHaveBeenCalled();
    expect(h.prisma.inventoryLevel.upsert).not.toHaveBeenCalled();
  });

  it('sums the lines of one variant and refuses two lines of 2 against 3 available', async () => {
    const h = setup({
      status: OrderStatus.NEW,
      items: [
        { variantId: 'v-1', sku: 'SKU-1', quantity: 2 },
        { variantId: 'v-1', sku: 'SKU-1', quantity: 2 },
      ],
      levels: [{ variantId: 'v-1', onHand: 5, reserved: 2 }],
    });
    const levelsBefore = structuredClone(h.db.levels);
    const result = h.transition(OrderStatus.CONFIRMED);
    await expect(result).rejects.toThrow(BadRequestException);
    await expect(result).rejects.toThrow('Insufficient available stock for SKU SKU-1 (available: 3, requested: 4)');
    expect(h.db.locks.filter((l) => l.sql === LEVEL_LOCK_SQL)).toHaveLength(1);
    expect(h.db.levels).toEqual(levelsBefore);
    expect(h.db.movements).toEqual([]);
    expect(h.db.history).toEqual([]);
    expect(h.db.orders[0].status).toBe(OrderStatus.NEW);
  });

  it('confirms two lines of one variant with exactly enough available, one RESERVE per line', async () => {
    const h = setup({
      status: OrderStatus.NEW,
      items: [
        { variantId: 'v-1', sku: 'SKU-1', quantity: 2 },
        { variantId: 'v-1', sku: 'SKU-1', quantity: 2 },
      ],
      levels: [{ variantId: 'v-1', onHand: 6, reserved: 2 }],
    });
    await h.transition(OrderStatus.CONFIRMED);
    expect(h.level()).toMatchObject({ onHand: 6, reserved: 6 });
    expect(h.newMovements()).toEqual([
      expect.objectContaining({ variantId: 'v-1', type: StockMovementType.RESERVE, quantity: 2 }),
      expect.objectContaining({ variantId: 'v-1', type: StockMovementType.RESERVE, quantity: 2 }),
    ]);
    expect(h.db.orders[0].status).toBe(OrderStatus.CONFIRMED);
  });

  it('writes levels and movements in ascending variant id order with the same quantities and notes', async () => {
    const h = setup({
      status: OrderStatus.READY_TO_SHIP,
      movements: [StockMovementType.RESERVE],
      items: twoVariants,
      levels: [
        { variantId: 'v-1', onHand: 10, reserved: 2 },
        { variantId: 'v-2', onHand: 10, reserved: 1 },
      ],
    });
    await h.transition(OrderStatus.SHIPPING);
    expect(h.db.trace.filter((t) => t.startsWith('level.upsert') || t.startsWith('movement.create'))).toEqual([
      'level.upsert v-1',
      'movement.create v-1',
      'level.upsert v-2',
      'movement.create v-2',
    ]);
    expect(h.newMovements()).toEqual([
      expect.objectContaining({
        variantId: 'v-1',
        type: StockMovementType.DEDUCT,
        quantity: -2,
        note: 'Shipped OMS-20260601-1234',
      }),
      expect.objectContaining({
        variantId: 'v-2',
        type: StockMovementType.DEDUCT,
        quantity: -1,
        note: 'Shipped OMS-20260601-1234',
      }),
    ]);
    expect(h.level('v-1')).toMatchObject({ onHand: 8, reserved: 0 });
    expect(h.level('v-2')).toMatchObject({ onHand: 9, reserved: 0 });
  });
});

describe('staff status change: lock and errors', () => {
  it('locks the order row with a parameterized query before the first read', async () => {
    const h = setup({ status: OrderStatus.NEW });
    await h.transition(OrderStatus.CONFIRMED);
    expect(h.db.locks[0]).toEqual({ sql: ORDER_LOCK_SQL, values: ['order-1', ORG] });
    expect(h.db.trace.slice(0, 3)).toEqual(['lock', 'order.findFirst', 'movement.findMany']);
    expect(h.db.trace.indexOf('order.update')).toBeGreaterThan(h.db.trace.lastIndexOf('movement.create v-1'));
  });

  it.each<[OrderStatus, OrderStatus, StockMovementType[]]>([
    [OrderStatus.READY_TO_SHIP, OrderStatus.SHIPPING, [StockMovementType.RESERVE]],
    [OrderStatus.CONFIRMED, OrderStatus.CANCELLED, [StockMovementType.RESERVE]],
    [OrderStatus.CONFIRMED, OrderStatus.PACKING, [StockMovementType.RESERVE]],
  ])('locks only the order, by organization, on %s -> %s', async (from, to, movements) => {
    const h = setup({ status: from, movements });
    await h.transition(to);
    expect(h.db.locks).toEqual([{ sql: ORDER_LOCK_SQL, values: ['order-1', ORG] }]);
  });

  it('locks nothing of another organization and answers 404 without writes', async () => {
    const h = setup({ status: OrderStatus.NEW });
    h.db.orders[0].organizationId = 'org-b';
    const levelsBefore = structuredClone(h.db.levels);
    await expect(h.transition(OrderStatus.CONFIRMED)).rejects.toThrow(NotFoundException);
    expect(h.db.locks).toEqual([{ sql: ORDER_LOCK_SQL, values: ['order-1', ORG] }]);
    expect(h.db.levels).toEqual(levelsBefore);
    expect(h.db.movements).toEqual([]);
    expect(h.db.history).toEqual([]);
    expect(h.db.orders[0].status).toBe(OrderStatus.NEW);
  });

  it('answers 404 for an order of another organization', async () => {
    const h = setup({ status: OrderStatus.NEW });
    h.db.orders[0].organizationId = 'org-b';
    await expect(h.transition(OrderStatus.CONFIRMED)).rejects.toThrow(NotFoundException);
    expect(h.db.movements).toEqual([]);
  });

  it('answers 400 for a transition the status flow does not allow', async () => {
    const h = setup({ status: OrderStatus.NEW });
    await expect(h.transition(OrderStatus.SHIPPING)).rejects.toThrow('Cannot transition order from NEW to SHIPPING');
    expect(h.db.movements).toEqual([]);
    expect(h.level()).toMatchObject({ onHand: 10, reserved: 4 });
  });
});

const SCHEDULE_WARNING = 'Automatic stock push could not be scheduled';
const REDIS_ERROR = 'connect ECONNREFUSED 10.1.2.3:6379';
const TWO_VARIANTS = [
  { variantId: 'v-1', sku: 'SKU-1', quantity: 2 },
  { variantId: 'v-2', sku: 'SKU-2', quantity: 1 },
];
const TWO_LEVELS = [
  { variantId: 'v-1', onHand: 10, reserved: 4 },
  { variantId: 'v-2', onHand: 10, reserved: 4 },
];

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

describe('staff status change: automatic stock push', () => {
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

  it.each<[OrderStatus, OrderStatus, StockMovementType[], Row, Row]>([
    [OrderStatus.NEW, OrderStatus.CONFIRMED, [], { onHand: 10, reserved: 6 }, { onHand: 10, reserved: 5 }],
    [OrderStatus.CONFIRMED, OrderStatus.CANCELLED, [R], { onHand: 10, reserved: 2 }, { onHand: 10, reserved: 3 }],
    [OrderStatus.RETURNING, OrderStatus.RETURNED, [R, D], { onHand: 12, reserved: 4 }, { onHand: 11, reserved: 4 }],
    [OrderStatus.READY_TO_SHIP, OrderStatus.SHIPPING, [R], { onHand: 8, reserved: 2 }, { onHand: 9, reserved: 3 }],
  ])('schedules the push once after the save on %s -> %s', async (from, to, movements, level1, level2) => {
    const h = setup({ status: from, movements, items: TWO_VARIANTS, levels: TWO_LEVELS });

    const answer = await h.transition(to);

    expect(h.schedule).toHaveBeenCalledTimes(1);
    expect(h.schedule).toHaveBeenCalledWith(ORG, ['v-1', 'v-2']);
    expect(h.commitsAtSchedule).toEqual([1]);
    expect(answer).toEqual(h.db.orders[0]);
    expect(answer).not.toHaveProperty('movedVariantIds');
    expect(answer).toMatchObject({ id: 'order-1', status: to });
    expect(h.level('v-1')).toMatchObject(level1);
    expect(h.level('v-2')).toMatchObject(level2);
    expect(h.newMovements()).toHaveLength(2);
    expect(h.db.history).toEqual([expect.objectContaining({ fromState: from, toState: to, changedBy: USER.email })]);
  });

  it.each<[string, OrderStatus, OrderStatus, StockMovementType[]]>([
    ['a change without stock move', OrderStatus.CONFIRMED, OrderStatus.PACKING, [R]],
    ['a delivery of a deducted order', OrderStatus.SHIPPING, OrderStatus.DELIVERED, [R, D]],
    ['a cancel of an order the first sync marked untracked', OrderStatus.CONFIRMED, OrderStatus.CANCELLED, [StockMovementType.ADJUSTMENT]],
  ])('schedules nothing for %s (%s -> %s)', async (_name, from, to, movements) => {
    const h = setup({ status: from, movements, items: TWO_VARIANTS, levels: TWO_LEVELS });
    const answer = await h.transition(to);
    expect(answer).toMatchObject({ status: to });
    expect(h.newMovements()).toEqual([]);
    expect(h.schedule).not.toHaveBeenCalled();
  });

  it('schedules nothing for a transition the status flow refuses', async () => {
    const h = setup({ status: OrderStatus.NEW });
    await expect(h.transition(OrderStatus.SHIPPING)).rejects.toThrow('Cannot transition order from NEW to SHIPPING');
    expect(h.schedule).not.toHaveBeenCalled();
  });

  it('schedules nothing when a shortage refuses the change and nothing is saved', async () => {
    const h = setup({ status: OrderStatus.NEW, levels: [{ variantId: 'v-1', onHand: 10, reserved: 9 }] });
    await expect(h.transition(OrderStatus.CONFIRMED)).rejects.toThrow(
      'Insufficient available stock for SKU SKU-1 (available: 1, requested: 2)',
    );
    expect(h.db.movements).toEqual([]);
    expect(h.db.orders[0].status).toBe(OrderStatus.NEW);
    expect(h.schedule).not.toHaveBeenCalled();
  });

  it.each<[string, (h: ReturnType<typeof setup>) => Promise<unknown>]>([
    ['an unknown order', (h) => h.controller.transitionStatus(USER, 'order-unknown', { status: OrderStatus.CONFIRMED } as any)],
    [
      'an order of another organization',
      (h) => {
        h.db.orders[0].organizationId = 'org-b';
        return h.transition(OrderStatus.CONFIRMED);
      },
    ],
  ])('schedules nothing for %s (404)', async (_name, run) => {
    const h = setup({ status: OrderStatus.NEW });
    const error = await run(h).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as Error).message).toBe('Order not found');
    expect(h.schedule).not.toHaveBeenCalled();
  });

  it('answers the same when the shop query fails and logs only the error name', async () => {
    const baseline = await setup({ status: OrderStatus.NEW }).transition(OrderStatus.CONFIRMED);
    const findMany = jest.fn(async () => {
      throw new Error(REDIS_ERROR);
    });
    const { service, queue } = realChannelSync(findMany);
    const h = setup({ status: OrderStatus.NEW, channelSync: service });

    const answer = await h.transition(OrderStatus.CONFIRMED);

    expect(answer).toEqual(baseline);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(queue.add).not.toHaveBeenCalled();
    expect(loggerOutput).toEqual([`${SCHEDULE_WARNING}: Error`]);
    for (const line of loggerOutput) {
      expect(line).not.toContain('ECONNREFUSED');
      expect(line).not.toContain('10.1.2.3');
    }
  });

  it('answers 2 000 ms after the save when the shop query never settles', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    const findMany = jest.fn(() => new Promise<never>(() => undefined));
    const { service } = realChannelSync(findMany);
    const h = setup({ status: OrderStatus.NEW, channelSync: service });

    let answer: unknown;
    const pending = h.transition(OrderStatus.CONFIRMED).then((a) => (answer = a));
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(h.db.orders[0].status).toBe(OrderStatus.CONFIRMED);

    await jest.advanceTimersByTimeAsync(1999);
    expect(answer).toBeUndefined();
    expect(loggerOutput).toEqual([]);

    await jest.advanceTimersByTimeAsync(1);
    await pending;
    expect(answer).toMatchObject({ id: 'order-1', status: OrderStatus.CONFIRMED });
    expect(loggerOutput).toEqual([`${SCHEDULE_WARNING}: timed out`]);
  });
});
