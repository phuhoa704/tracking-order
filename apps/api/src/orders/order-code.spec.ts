import 'reflect-metadata';
import { ConflictException } from '@nestjs/common';
import { OrderStatus, PaymentMethod, Prisma, SalesChannel } from '@oms/database';
import { OrdersController } from './orders.module';
import {
  createWithOrderCode,
  isOrderCodeClash,
  newOrderCode,
  ORDER_CODE_ATTEMPTS,
  ORDER_CODE_CLASH_MESSAGE,
} from './order-code';

type Row = Record<string, any>;

const ORG = 'org-a';
const USER = { userId: 'user-1', organizationId: ORG, email: 'staff@example.test', role: 'OWNER' } as any;
const ORDER_CODE = /^OMS-\d{8}-\d{4}$/;

function uniqueError(meta?: Record<string, unknown>, code = 'P2002') {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code, clientVersion: 'test', meta });
}
const clash = () => uniqueError({ target: ['organizationId', 'orderCode'] });

afterEach(() => jest.restoreAllMocks());

describe('isOrderCodeClash', () => {
  it.each<[string, unknown, boolean]>([
    ['an array target naming orderCode', clash(), true],
    ['a constraint name target', uniqueError({ target: 'Order_organizationId_orderCode_key' }), true],
    ['no target', uniqueError(), false],
    ['another array target', uniqueError({ target: ['organizationId', 'phone'] }), false],
    ['another constraint name', uniqueError({ target: 'Order_organizationId_channel_externalOrderId_key' }), false],
    ['another error code', uniqueError({ target: ['organizationId', 'orderCode'] }, 'P2025'), false],
    ['a plain error', new Error('orderCode'), false],
    ['a non-error value', { code: 'P2002', meta: { target: ['orderCode'] } }, false],
  ])('%s -> %s', (_name, err, expected) => {
    expect(isOrderCodeClash(err)).toBe(expected);
  });
});

describe('newOrderCode', () => {
  it('builds OMS-<UTC yyyyMMdd>-<1000..9999>', () => {
    const date = new Date('2026-06-01T23:30:00.000Z');
    jest.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.999999);
    expect(newOrderCode(date)).toBe('OMS-20260601-1000');
    expect(newOrderCode(date)).toBe('OMS-20260601-9999');
  });
});

describe('createWithOrderCode', () => {
  it('tries again with a newly drawn code after a clash', async () => {
    jest.spyOn(Math, 'random').mockReturnValueOnce(0.1).mockReturnValueOnce(0.2);
    const create = jest.fn(async (code: string) => {
      if (create.mock.calls.length === 1) throw clash();
      return { orderCode: code };
    });
    const result = await createWithOrderCode(create);
    expect(create).toHaveBeenCalledTimes(2);
    const [[first], [second]] = create.mock.calls;
    expect(first).not.toBe(second);
    expect(first).toMatch(ORDER_CODE);
    expect(second).toMatch(ORDER_CODE);
    expect(result).toEqual({ orderCode: second });
  });

  it('answers 409 after 5 clashes in a row', async () => {
    const create = jest.fn(async () => {
      throw clash();
    });
    const error = await createWithOrderCode(create).catch((e: unknown) => e);
    expect(ORDER_CODE_ATTEMPTS).toBe(5);
    expect(create).toHaveBeenCalledTimes(5);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect((error as ConflictException).message).toBe(ORDER_CODE_CLASH_MESSAGE);
    expect(ORDER_CODE_CLASH_MESSAGE).toBe('Could not assign a unique order code. Try again.');
  });

  it.each<[string, unknown]>([
    ['a unique-key error without target', uniqueError()],
    ['a unique-key error on another key', uniqueError({ target: ['organizationId', 'phone'] })],
    ['another error', new Error('write failed')],
  ])('rethrows %s unchanged after one attempt', async (_name, err) => {
    const create = jest.fn(async () => {
      throw err;
    });
    await expect(createWithOrderCode(create)).rejects.toBe(err);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('POST /orders with a clashing order code', () => {
  function setup() {
    const db = { orders: [] as Row[], customers: [] as Row[] };
    let seq = 0;
    const tx: Row = {
      customer: {
        upsert: jest.fn(async ({ where, update, create }: Row) => {
          const key = where.organizationId_phone;
          const found = db.customers.find((c) => c.organizationId === key.organizationId && c.phone === key.phone);
          if (found) {
            found.totalOrders += update.totalOrders.increment;
            return { ...found };
          }
          const row = { id: `cust-${++seq}`, ...create };
          db.customers.push(row);
          return { ...row };
        }),
      },
      order: {
        create: jest.fn(async ({ data }: Row) => {
          const { items, statusHistory, ...fields } = data;
          const row = { id: `order-${++seq}`, ...fields, items: items.create };
          db.orders.push(row);
          return structuredClone(row);
        }),
      },
    };
    const prisma: Row = {
      productVariant: {
        findMany: jest.fn(async () => [
          { id: 'v-1', sku: 'SKU-1', name: 'M', sellPrice: 100, product: { name: 'Shirt' } },
        ]),
      },
      vnLocation: { findMany: jest.fn(async () => []) },
      $transaction: jest.fn(async (cb: (client: Row) => unknown) => {
        const snapshot = structuredClone(db);
        try {
          return await cb(tx);
        } catch (err) {
          db.orders.splice(0, db.orders.length, ...snapshot.orders);
          db.customers.splice(0, db.customers.length, ...snapshot.customers);
          throw err;
        }
      }),
    };
    const warehouses = { resolveOptimalWarehouse: jest.fn(async () => ({ warehouse: { id: 'wh-1' } })) };
    const channelSync = { scheduleAutomaticStockPush: jest.fn(async () => undefined) };
    const controller = new OrdersController(prisma as any, warehouses as any, channelSync as any);
    db.customers.push({ id: 'cust-0', organizationId: ORG, phone: '0912345678', totalOrders: 2 });
    const create = () =>
      controller.create(USER, {
        channel: SalesChannel.MANUAL,
        paymentMethod: PaymentMethod.COD,
        recipientName: 'Buyer',
        recipientPhone: '0912345678',
        shippingAddress: '1 Street',
        items: [{ variantId: 'v-1', quantity: 1 }],
      } as any);
    return { db, tx, prisma, channelSync, create };
  }

  it('creates a New order without scheduling an automatic stock push', async () => {
    const h = setup();
    const order = await h.create();
    expect(order).toMatchObject({ status: OrderStatus.NEW });
    expect(h.channelSync.scheduleAutomaticStockPush).not.toHaveBeenCalled();
  });

  it('creates one order with a newly drawn code and counts the customer order once', async () => {
    jest.spyOn(Math, 'random').mockReturnValueOnce(0.1).mockReturnValueOnce(0.2);
    const h = setup();
    h.tx.order.create.mockRejectedValueOnce(clash());

    const order = await h.create();

    const [first, second] = h.tx.order.create.mock.calls.map(([arg]: Row[]) => arg.data.orderCode);
    expect(first).not.toBe(second);
    expect(second).toMatch(ORDER_CODE);
    expect(order).toMatchObject({ orderCode: second, status: OrderStatus.NEW, customerId: 'cust-0' });
    expect(h.db.orders).toEqual([expect.objectContaining({ orderCode: second })]);
    expect(h.db.customers).toEqual([expect.objectContaining({ id: 'cust-0', totalOrders: 3 })]);
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it('answers 409 after 5 clashes and writes no order or customer change', async () => {
    const h = setup();
    for (let i = 0; i < 5; i++) h.tx.order.create.mockRejectedValueOnce(clash());
    const customersBefore = structuredClone(h.db.customers);

    const error = await h.create().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect((error as ConflictException).message).toBe('Could not assign a unique order code. Try again.');
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(5);
    expect(h.db.orders).toEqual([]);
    expect(h.db.customers).toEqual(customersBefore);
  });

  it('does not retry a unique-key error on another key', async () => {
    const h = setup();
    const err = uniqueError({ target: ['organizationId', 'phone'] });
    h.tx.order.create.mockRejectedValueOnce(err);
    await expect(h.create()).rejects.toBe(err);
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.db.orders).toEqual([]);
  });
});
