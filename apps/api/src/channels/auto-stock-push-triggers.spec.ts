import 'reflect-metadata';
import { BadRequestException, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { ConnectionStatus, SalesChannel, StockMovementType } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { ProductsController } from '../products/products.module';
import { AuthUser } from '../auth/auth.decorators';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';
import { AUTO_PUSH_INVENTORY_JOB, AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS, ChannelSyncService } from './channel-sync.service';
import { CryptoService } from './crypto.service';

type Row = Record<string, any>;

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const REDIS_ERROR = 'connect ECONNREFUSED 10.1.2.3:6379';
const BROADCAST_WARNING = 'Stock broadcast could not be queued';
const SCHEDULE_WARNING = 'Automatic stock push could not be scheduled';
const SHOP_FILTER_KEYS = ['organizationId', 'channel', 'isSandbox', 'status', 'autoPushStock'];

function filterHolds(value: unknown, filter: unknown): boolean {
  if (filter !== null && typeof filter === 'object' && Array.isArray((filter as Row).in)) {
    return (filter as Row).in.includes(value);
  }
  return value === filter;
}

const user: AuthUser = { userId: 'u-1', email: 'owner@example.com', organizationId: ORG, role: 'OWNER' };

function setup() {
  const db = {
    variants: [
      { id: 'v-1', organizationId: ORG },
      { id: 'v-foreign', organizationId: OTHER_ORG },
    ],
    warehouses: [{ id: 'wh-1', organizationId: ORG }] as Row[],
    levels: [{ warehouseId: 'wh-1', variantId: 'v-1', onHand: 5, reserved: 2 }] as Row[],
    movements: [] as Row[],
    logs: [] as Row[],
    connections: [
      {
        id: 'shop-live',
        organizationId: ORG,
        channel: SalesChannel.SHOPEE,
        isSandbox: false,
        status: ConnectionStatus.CONNECTED,
        autoPushStock: true,
      },
    ] as Row[],
    listings: [{ channelConnectionId: 'shop-live', variantId: 'v-1' }] as Row[],
  };
  const trace: string[] = [];
  const orgOf = (variantId: string) => db.variants.find((v) => v.id === variantId)?.organizationId;
  const levelOf = (key: Row) => db.levels.find((l) => l.warehouseId === key.warehouseId && l.variantId === key.variantId);

  const prisma: Row = {
    productVariant: {
      findFirst: jest.fn(
        async ({ where }: Row) =>
          db.variants.find((v) => v.id === where.id && v.organizationId === where.product.organizationId) ?? null,
      ),
    },
    warehouse: {
      findFirst: jest.fn(async ({ where }: Row) => db.warehouses.find((w) => w.organizationId === where.organizationId) ?? null),
    },
    inventoryLevel: {
      upsert: jest.fn(async ({ where, create, update }: Row) => {
        const row = levelOf(where.warehouseId_variantId);
        if (!row) {
          db.levels.push({ ...create });
          return { ...create };
        }
        row.onHand += update.onHand.increment;
        return { ...row };
      }),
      create: jest.fn(async ({ data }: Row) => {
        db.levels.push({ ...data });
        return { ...data };
      }),
    },
    stockMovement: {
      create: jest.fn(async ({ data }: Row) => {
        const row = { id: `mv-${db.movements.length + 1}`, ...data };
        db.movements.push(row);
        return row;
      }),
    },
    product: {
      create: jest.fn(async ({ data }: Row) => ({
        id: 'p-new',
        name: data.name,
        variants: data.variants.create.map((v: Row, i: number) => ({ id: `v-new-${i + 1}`, ...v })),
      })),
    },
    syncJobLog: {
      create: jest.fn(async ({ data }: Row) => {
        const row = { id: `log-${db.logs.length + 1}`, ...data };
        db.logs.push(row);
        return row;
      }),
    },
    channelConnection: {
      findMany: jest.fn(async ({ where }: Row) => {
        const some = where.listings.some;
        return db.connections
          .filter((c) => SHOP_FILTER_KEYS.every((k) => filterHolds(c[k], where[k])))
          .filter((c) =>
            db.listings.some(
              (l) =>
                l.channelConnectionId === c.id &&
                some.variantId.in.includes(l.variantId) &&
                orgOf(l.variantId) === some.variant.product.organizationId,
            ),
          )
          .map((c) => ({ id: c.id }));
      }),
    },
  };
  prisma.$transaction = jest.fn(async (cb: (tx: Row) => unknown) => {
    const snapshot = structuredClone({ levels: db.levels, movements: db.movements });
    try {
      const result = await cb(prisma);
      trace.push('commit');
      return result;
    } catch (err) {
      db.levels.splice(0, db.levels.length, ...snapshot.levels);
      db.movements.splice(0, db.movements.length, ...snapshot.movements);
      throw err;
    }
  });

  const queue = {
    add: jest.fn(async (_name: string, _data: Row, opts: Row) => ({ id: opts.jobId ?? 'auto-job' })),
  };
  const service = new ChannelSyncService(
    prisma as unknown as PrismaService,
    { decrypt: jest.fn() } as unknown as CryptoService,
    { client: { isConfigured: true } } as unknown as ShopeeAdapter,
    {} as TikTokShopAdapter,
    {} as LazadaAdapter,
    queue as unknown as Queue,
  );
  const controller = new ProductsController(prisma as unknown as PrismaService, service);
  return { db, trace, prisma, queue, service, controller };
}

const loggerOutput: string[] = [];
let warn: jest.SpyInstance;

beforeEach(() => {
  loggerOutput.length = 0;
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    const spy = jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      loggerOutput.push(args.map(String).join(' '));
    });
    if (level === 'warn') warn = spy;
  }
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe('automatic stock push after a stock adjustment', () => {
  it('schedules the push for the adjusted variant after the commit and still queues the sandbox broadcast', async () => {
    const t = setup();
    const schedule = jest.spyOn(t.service, 'scheduleAutomaticStockPush');
    schedule.mockImplementation(async (...args) => {
      t.trace.push('schedule');
      return ChannelSyncService.prototype.scheduleAutomaticStockPush.apply(t.service, args);
    });

    const answer = await t.controller.adjustStock(user, 'v-1', { delta: 3 });

    expect(answer).toEqual({ warehouseId: 'wh-1', variantId: 'v-1', onHand: 8, reserved: 2, available: 6 });
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith(ORG, ['v-1']);
    expect(t.trace).toEqual(['commit', 'schedule']);

    expect(t.db.logs).toEqual([
      expect.objectContaining({
        organizationId: ORG,
        channelConnectionId: null,
        jobType: 'PUSH_INVENTORY',
        summary: 'Queued stock broadcast for variant v-1',
        payload: { variantId: 'v-1' },
      }),
    ]);
    const logId = t.db.logs[0].id;
    const broadcast = t.queue.add.mock.calls.filter(([name]) => name === 'push-inventory');
    expect(broadcast).toEqual([
      [
        'push-inventory',
        { logId, organizationId: ORG, variantId: 'v-1' },
        { jobId: logId, attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: true, removeOnFail: 20 },
      ],
    ]);
    expect(broadcast[0][2]).not.toHaveProperty('deduplication');
    expect(t.queue.add.mock.calls.filter(([name]) => name === AUTO_PUSH_INVENTORY_JOB)).toEqual([
      [AUTO_PUSH_INVENTORY_JOB, { organizationId: ORG, channelConnectionId: 'shop-live' }, expect.any(Object)],
    ]);
    expect(t.db.movements).toEqual([
      expect.objectContaining({ variantId: 'v-1', type: StockMovementType.ADJUSTMENT, quantity: 3 }),
    ]);
    expect(loggerOutput).toEqual([]);
  });

  it('also schedules the push of a live TikTok shop with the switch on that lists the adjusted variant', async () => {
    const t = setup();
    t.db.connections.push({
      id: 'tiktok-live',
      organizationId: ORG,
      channel: SalesChannel.TIKTOK_SHOP,
      isSandbox: false,
      status: ConnectionStatus.CONNECTED,
      autoPushStock: true,
    });
    t.db.listings.push({ channelConnectionId: 'tiktok-live', variantId: 'v-1' });

    await t.controller.adjustStock(user, 'v-1', { delta: 3 });

    expect(t.queue.add.mock.calls.filter(([name]) => name === AUTO_PUSH_INVENTORY_JOB)).toEqual([
      [AUTO_PUSH_INVENTORY_JOB, { organizationId: ORG, channelConnectionId: 'shop-live' }, expect.any(Object)],
      [AUTO_PUSH_INVENTORY_JOB, { organizationId: ORG, channelConnectionId: 'tiktok-live' }, expect.any(Object)],
    ]);
    expect(loggerOutput).toEqual([]);
  });

  it.each([
    ['an unknown variant', 'v-missing', 'Variant not found'],
    ["another organization's variant", 'v-foreign', 'Variant not found'],
  ])('schedules nothing and queues no broadcast for %s', async (_label, variantId, message) => {
    const t = setup();
    const schedule = jest.spyOn(t.service, 'scheduleAutomaticStockPush');
    const error = await t.controller.adjustStock(user, variantId, { delta: 3 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toBe(message);
    expect(schedule).not.toHaveBeenCalled();
    expect(t.prisma.syncJobLog.create).not.toHaveBeenCalled();
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it('schedules nothing when the organization has no warehouse', async () => {
    const t = setup();
    t.db.warehouses = [];
    const schedule = jest.spyOn(t.service, 'scheduleAutomaticStockPush');
    const error = await t.controller.adjustStock(user, 'v-1', { delta: 3 }).catch((e: unknown) => e);
    expect((error as Error).message).toBe('Warehouse not found');
    expect(schedule).not.toHaveBeenCalled();
    expect(t.prisma.syncJobLog.create).not.toHaveBeenCalled();
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it('schedules nothing and rolls back when on hand would fall below reserved', async () => {
    const t = setup();
    const schedule = jest.spyOn(t.service, 'scheduleAutomaticStockPush');
    const error = await t.controller.adjustStock(user, 'v-1', { delta: -4 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toBe('On-hand stock cannot be lower than reserved stock');
    expect(t.db.levels).toEqual([{ warehouseId: 'wh-1', variantId: 'v-1', onHand: 5, reserved: 2 }]);
    expect(t.db.movements).toEqual([]);
    expect(schedule).not.toHaveBeenCalled();
    expect(t.prisma.syncJobLog.create).not.toHaveBeenCalled();
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it('schedules nothing and queues no broadcast when a product is created with initial stock', async () => {
    const t = setup();
    const schedule = jest.spyOn(t.service, 'scheduleAutomaticStockPush');
    const broadcast = jest.spyOn(t.service, 'enqueueInventoryPush');
    await t.controller.create(user, {
      name: 'New product',
      variants: [{ sku: 'new-1', name: 'New 1', costPrice: 10, sellPrice: 20, initialStock: 7 }],
    });
    expect(t.db.levels).toContainEqual(expect.objectContaining({ variantId: 'v-new-1', onHand: 7 }));
    expect(schedule).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
    expect(t.prisma.syncJobLog.create).not.toHaveBeenCalled();
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it.each([
    ['an Error', () => new Error(REDIS_ERROR), 'Error'],
    ['a non-Error', () => REDIS_ERROR, 'UnknownError'],
  ])('answers with the committed level and warns only the type when both queue adds throw %s', async (_label, thrown, reason) => {
    const t = setup();
    t.queue.add.mockImplementation(async () => {
      throw thrown();
    });

    const answer = await t.controller.adjustStock(user, 'v-1', { delta: 3 });

    expect(answer).toEqual({ warehouseId: 'wh-1', variantId: 'v-1', onHand: 8, reserved: 2, available: 6 });
    expect(t.queue.add.mock.calls.map(([name]) => name).sort()).toEqual([AUTO_PUSH_INVENTORY_JOB, 'push-inventory']);
    expect(warn.mock.calls.map(([line]) => line).sort()).toEqual([
      `${SCHEDULE_WARNING}: ${reason}`,
      `${BROADCAST_WARNING}: ${reason}`,
    ]);
    expect(loggerOutput).toHaveLength(2);
    expect(loggerOutput.join('\n')).not.toMatch(/ECONNREFUSED|10\.1\.2\.3/);
  });

  it('answers once 2000 ms have passed after the commit when no queue add settles', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    const t = setup();
    t.queue.add.mockImplementation(() => new Promise(() => undefined));
    let answered = false;
    const pending = t.controller.adjustStock(user, 'v-1', { delta: 3 }).then((answer) => {
      answered = true;
      return answer;
    });

    await settle();
    expect(t.trace).toEqual(['commit']);
    expect(t.queue.add).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS - 1);
    expect(answered).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(answered).toBe(true);

    await expect(pending).resolves.toEqual({ warehouseId: 'wh-1', variantId: 'v-1', onHand: 8, reserved: 2, available: 6 });
    expect(warn.mock.calls.map(([line]) => line).sort()).toEqual([
      `${SCHEDULE_WARNING}: timed out`,
      `${BROADCAST_WARNING}: timed out`,
    ]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('leaves no timer pending when both queue adds settle at once', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    const t = setup();

    await t.controller.adjustStock(user, 'v-1', { delta: 3 });

    expect(t.queue.add).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });
});
