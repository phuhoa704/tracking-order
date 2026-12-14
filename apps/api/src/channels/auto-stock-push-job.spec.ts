import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { ConnectionStatus, SalesChannel, SyncJobStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';
import {
  AUTO_PUSH_INVENTORY_JOB,
  AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS,
  ChannelSyncService,
  autoPushInventoryDeduplicationId,
} from './channel-sync.service';
import { ChannelSyncProcessor } from './channel-sync.processor';
import { CryptoService } from './crypto.service';
import { ListingImportService } from './listing-import.service';
import { ShopeeTokenRefreshService } from './shopee-token-refresh.service';
import { TikTokTokenRefreshService } from './tiktok-token-refresh.service';

type Row = Record<string, any>;

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const REDIS_URL = 'redis://user:pw@10.0.0.5:6379';
const SCHEDULE_WARNING = 'Automatic stock push could not be scheduled';
const SHOP_FILTER_KEYS = ['organizationId', 'channel', 'isSandbox', 'status', 'autoPushStock'];
const AUTO_PUSH_SHOP_CHANNELS = { in: [SalesChannel.SHOPEE, SalesChannel.TIKTOK_SHOP] };

function filterHolds(value: unknown, filter: unknown): boolean {
  if (filter !== null && typeof filter === 'object' && Array.isArray((filter as Row).in)) {
    return (filter as Row).in.includes(value);
  }
  return value === filter;
}

function jobOptions(id: string) {
  return {
    delay: 60000,
    deduplication: { id: `auto-push-inventory-${id}`, keepLastIfActive: true },
    attempts: 1,
    removeOnComplete: true,
    removeOnFail: 20,
  };
}

function shop(id: string, overrides: Row = {}): Row {
  return {
    id,
    organizationId: ORG,
    channel: SalesChannel.SHOPEE,
    shopId: `shop-${id}`,
    isSandbox: false,
    status: ConnectionStatus.CONNECTED,
    autoPushStock: true,
    accessTokenEnc: 'enc-live',
    ...overrides,
  };
}

function setup(options: { configured?: boolean; tiktokConfigured?: boolean } = {}) {
  const db = {
    connections: [shop('conn-x')] as Row[],
    variants: [
      { id: 'v-1', organizationId: ORG },
      { id: 'v-2', organizationId: ORG },
      { id: 'v-foreign', organizationId: OTHER_ORG },
    ],
    warehouses: [
      { id: 'wh-1', organizationId: ORG },
      { id: 'wh-2', organizationId: ORG },
      { id: 'wh-foreign', organizationId: OTHER_ORG },
    ],
    levels: [] as Row[],
    listings: [] as Row[],
    logs: [] as Row[],
  };
  const orgOf = (variantId: string) => db.variants.find((v) => v.id === variantId)?.organizationId;
  const prisma = {
    syncJobLog: {
      create: jest.fn(async ({ data }: Row) => {
        const row = { id: `log-${db.logs.length + 1}`, ...data };
        db.logs.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: Row) => Object.assign(db.logs.find((l) => l.id === where.id)!, data)),
    },
    channelConnection: {
      findFirst: jest.fn(async ({ where }: Row) =>
        db.connections.find((c) => c.id === where.id && c.organizationId === where.organizationId) ?? null,
      ),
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
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((c) => ({ id: c.id }));
      }),
    },
    channelListing: {
      findMany: jest.fn(async ({ where, include }: Row) => {
        const levelOrg = include.variant.include.inventoryLevels.where.warehouse.organizationId;
        return db.listings
          .filter((l) => l.channelConnectionId === where.channelConnectionId)
          .filter((l) => orgOf(l.variantId) === where.variant.product.organizationId)
          .map((l) => ({
            ...l,
            variant: {
              id: l.variantId,
              inventoryLevels: db.levels.filter(
                (lv) =>
                  lv.variantId === l.variantId &&
                  db.warehouses.find((w) => w.id === lv.warehouseId)?.organizationId === levelOrg,
              ),
            },
          }));
      }),
      update: jest.fn(async ({ where, data }: Row) => Object.assign(db.listings.find((l) => l.id === where.id)!, data)),
    },
  };
  const queue = { add: jest.fn(async (name: string, data: Row) => ({ id: '1', name, data })) };
  const crypto = { encrypt: jest.fn(), decrypt: jest.fn(() => 'access-token') };
  const shopee = {
    client: { isConfigured: options.configured ?? true },
    pushInventory: jest.fn(async () => ({ failed: [] as Row[] })),
  };
  const tiktok = {
    client: { isConfigured: options.tiktokConfigured ?? true },
    pushInventory: jest.fn(async () => ({ failed: [] as Row[] })),
  };
  const service = new ChannelSyncService(
    prisma as unknown as PrismaService,
    crypto as unknown as CryptoService,
    shopee as unknown as ShopeeAdapter,
    tiktok as unknown as TikTokShopAdapter,
    {} as LazadaAdapter,
    queue as unknown as Queue,
  );
  const addListing = (id: string, variantId: string, lastPushedStock: number | null, conn = 'conn-x') => {
    const row = {
      id,
      channelConnectionId: conn,
      variantId,
      externalItemId: `item-${id}`,
      externalModelId: null,
      externalSku: `SKU-${id}`,
      lastPushedStock,
      lastPushedAt: null,
    };
    db.listings.push(row);
    return row;
  };
  const addLevel = (variantId: string, warehouseId: string, onHand: number, reserved: number) =>
    db.levels.push({ variantId, warehouseId, onHand, reserved });
  return { db, prisma, queue, crypto, shopee, tiktok, service, addListing, addLevel };
}

let warn: jest.SpyInstance;
let error: jest.SpyInstance;

beforeEach(() => {
  warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('scheduling an automatic stock push', () => {
  it('adds one coalescing job per live connected Shopee or TikTok shop with the switch on that lists a changed variant', async () => {
    const t = setup();
    t.db.connections = [
      shop('s-2'),
      shop('s-1'),
      shop('off', { autoPushStock: false }),
      shop('sandbox', { isSandbox: true }),
      shop('tiktok', { channel: SalesChannel.TIKTOK_SHOP }),
      shop('tiktok-sandbox', { channel: SalesChannel.TIKTOK_SHOP, isSandbox: true }),
      shop('tiktok-expired', { channel: SalesChannel.TIKTOK_SHOP, status: ConnectionStatus.EXPIRED }),
      shop('tiktok-off', { channel: SalesChannel.TIKTOK_SHOP, autoPushStock: false }),
      shop('lazada', { channel: SalesChannel.LAZADA }),
      shop('expired', { status: ConnectionStatus.EXPIRED }),
      shop('disconnected', { status: ConnectionStatus.DISCONNECTED }),
      shop('unlisted'),
      shop('foreign', { organizationId: OTHER_ORG }),
      shop('foreign-tiktok', { organizationId: OTHER_ORG, channel: SalesChannel.TIKTOK_SHOP }),
    ];
    for (const id of [
      's-1',
      'off',
      'sandbox',
      'tiktok',
      'tiktok-sandbox',
      'tiktok-expired',
      'tiktok-off',
      'lazada',
      'expired',
      'disconnected',
      'foreign',
      'foreign-tiktok',
    ]) {
      t.addListing(`l-${id}`, 'v-1', null, id);
    }
    t.addListing('l-s-2', 'v-2', null, 's-2');
    t.addListing('l-unlisted', 'v-foreign', null, 'unlisted');

    await t.service.scheduleAutomaticStockPush(ORG, ['v-1', 'v-2', 'v-1']);

    expect(t.prisma.channelConnection.findMany).toHaveBeenCalledTimes(1);
    expect(t.prisma.channelConnection.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: ORG,
        channel: AUTO_PUSH_SHOP_CHANNELS,
        isSandbox: false,
        status: ConnectionStatus.CONNECTED,
        autoPushStock: true,
        listings: { some: { variantId: { in: ['v-1', 'v-2'] }, variant: { product: { organizationId: ORG } } } },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    expect(t.queue.add.mock.calls).toEqual([
      [AUTO_PUSH_INVENTORY_JOB, { organizationId: ORG, channelConnectionId: 's-1' }, jobOptions('s-1')],
      [AUTO_PUSH_INVENTORY_JOB, { organizationId: ORG, channelConnectionId: 's-2' }, jobOptions('s-2')],
      [AUTO_PUSH_INVENTORY_JOB, { organizationId: ORG, channelConnectionId: 'tiktok' }, jobOptions('tiktok')],
    ]);
    expect(autoPushInventoryDeduplicationId('s-1')).toBe('auto-push-inventory-s-1');
    expect(t.prisma.syncJobLog.create).not.toHaveBeenCalled();
  });

  it('makes no query and adds nothing for an empty variant list', async () => {
    const t = setup();
    await t.service.scheduleAutomaticStockPush(ORG, []);
    expect(t.prisma.channelConnection.findMany).not.toHaveBeenCalled();
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it('adds one job for a shop whose switch was turned on without reading anything', async () => {
    const t = setup();
    await t.service.scheduleShopAutomaticStockPush(ORG, 'conn-x');
    expect(t.queue.add.mock.calls).toEqual([
      [AUTO_PUSH_INVENTORY_JOB, { organizationId: ORG, channelConnectionId: 'conn-x' }, jobOptions('conn-x')],
    ]);
    expect(t.prisma.channelConnection.findFirst).not.toHaveBeenCalled();
    expect(t.prisma.channelConnection.findMany).not.toHaveBeenCalled();
    expect(t.prisma.channelListing.findMany).not.toHaveBeenCalled();
    expect(t.prisma.syncJobLog.create).not.toHaveBeenCalled();
  });

  it.each([
    ['an Error', new Error(`connect ECONNREFUSED ${REDIS_URL}`), 'Error'],
    ['a non-Error', REDIS_URL, 'UnknownError'],
  ])('resolves with one warning naming only the type when the query throws %s', async (_label, thrown, reason) => {
    const t = setup();
    t.prisma.channelConnection.findMany.mockRejectedValueOnce(thrown);
    await expect(t.service.scheduleAutomaticStockPush(ORG, ['v-1'])).resolves.toBeUndefined();
    expect(warn.mock.calls).toEqual([[`${SCHEDULE_WARNING}: ${reason}`]]);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/redis|10\.0\.0\.5|ECONNREFUSED|pw/);
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it('stops at the first failing add with one warning', async () => {
    const t = setup();
    t.db.connections = [shop('s-1'), shop('s-2')];
    t.addListing('a', 'v-1', null, 's-1');
    t.addListing('b', 'v-1', null, 's-2');
    t.queue.add.mockRejectedValueOnce(new Error(REDIS_URL));
    await expect(t.service.scheduleAutomaticStockPush(ORG, ['v-1'])).resolves.toBeUndefined();
    expect(t.queue.add).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([[`${SCHEDULE_WARNING}: Error`]]);

    warn.mockClear();
    t.queue.add.mockRejectedValueOnce('down');
    await expect(t.service.scheduleShopAutomaticStockPush(ORG, 'conn-x')).resolves.toBeUndefined();
    expect(warn.mock.calls).toEqual([[`${SCHEDULE_WARNING}: UnknownError`]]);
  });

  it('gives up after the time limit when the shop query never settles', async () => {
    const t = setup();
    t.prisma.channelConnection.findMany.mockImplementationOnce(() => new Promise(() => undefined));
    const started = Date.now();
    await t.service.scheduleAutomaticStockPush(ORG, ['v-1']);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS - 50);
    expect(elapsed).toBeLessThan(4000);
    expect(warn.mock.calls).toEqual([[`${SCHEDULE_WARNING}: timed out`]]);
  });

  it('gives up after the time limit when an add never settles, and clears the limit when the add settles first', async () => {
    jest.useFakeTimers();
    const t = setup();
    t.queue.add.mockImplementationOnce(() => new Promise(() => undefined));
    const pending = t.service.scheduleShopAutomaticStockPush(ORG, 'conn-x');
    await jest.advanceTimersByTimeAsync(AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS);
    await expect(pending).resolves.toBeUndefined();
    expect(warn.mock.calls).toEqual([[`${SCHEDULE_WARNING}: timed out`]]);

    await t.service.scheduleShopAutomaticStockPush(ORG, 'conn-x');
    expect(jest.getTimerCount()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('running an automatic stock push', () => {
  it('sends only never-pushed and changed listings with their available stock and logs the push as automatic', async () => {
    const t = setup();
    const l1 = t.addListing('L1', 'v-1', null);
    const l2 = t.addListing('L2', 'v-2', 4);
    const l3 = t.addListing('L3', 'v-1', 99);
    t.addListing('L4', 'v-foreign', null);
    t.addLevel('v-1', 'wh-1', 5, 1);
    t.addLevel('v-1', 'wh-2', 3, 0);
    t.addLevel('v-1', 'wh-foreign', 50, 0);
    t.addLevel('v-2', 'wh-1', 6, 2);
    t.addLevel('v-foreign', 'wh-foreign', 9, 0);

    await t.service.executeAutomaticStockPush(ORG, 'conn-x');

    expect(t.shopee.pushInventory).toHaveBeenCalledTimes(1);
    const call = t.shopee.pushInventory.mock.calls[0] as unknown as [string, string, Row[], boolean];
    const [token, shopId, items, sandbox] = call;
    expect([token, shopId, sandbox]).toEqual(['access-token', 'shop-conn-x', false]);
    expect(items.map((i) => [i.externalSku, i.availableStock])).toEqual([['SKU-L1', 7], ['SKU-L3', 7]]);
    expect([l1.lastPushedStock, l3.lastPushedStock, l2.lastPushedStock]).toEqual([7, 7, 4]);
    expect(l1.lastPushedAt).toBeInstanceOf(Date);
    expect(l2.lastPushedAt).toBeNull();
    expect(t.db.listings.find((l) => l.id === 'L4')).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
    expect(t.db.logs).toHaveLength(1);
    expect(t.db.logs[0]).toMatchObject({
      organizationId: ORG,
      channelConnectionId: 'conn-x',
      jobType: 'PUSH_INVENTORY',
      payload: { automatic: true },
      status: SyncJobStatus.COMPLETED,
      summary: 'Automatic push: pushed stock for 2 mapped listing(s)',
    });
    expect(t.db.logs[0].startedAt).toBeInstanceOf(Date);
    expect(t.db.logs[0].finishedAt).toBeInstanceOf(Date);
  });

  it('sends a negative available stock as 0', async () => {
    const t = setup();
    t.addListing('L1', 'v-1', 3);
    t.addLevel('v-1', 'wh-1', 1, 4);
    await t.service.executeAutomaticStockPush(ORG, 'conn-x');
    expect((t.shopee.pushInventory.mock.calls[0] as unknown as Row[])[2]).toMatchObject([{ availableStock: 0 }]);
  });

  const changed = (t: ReturnType<typeof setup>) => t.addListing('L1', 'v-1', null);
  const connWith = (values: Row) => (t: ReturnType<typeof setup>) => {
    changed(t);
    Object.assign(t.db.connections[0], values);
  };
  const tiktokWith = (values: Row) => connWith({ channel: SalesChannel.TIKTOK_SHOP, ...values });
  it.each<[string, (t: ReturnType<typeof setup>) => void, Row?]>([
    ['every listing is unchanged', (t) => { t.addListing('L1', 'v-1', 2); t.addLevel('v-1', 'wh-1', 2, 0); }],
    ['the shop has no listing', () => undefined],
    ['the switch is off', connWith({ autoPushStock: false })],
    ['the shop is sandbox', connWith({ isSandbox: true })],
    ['the shop is Lazada', connWith({ channel: SalesChannel.LAZADA })],
    ['the shop is EXPIRED', connWith({ status: ConnectionStatus.EXPIRED })],
    ['the shop is DISCONNECTED', connWith({ status: ConnectionStatus.DISCONNECTED })],
    ['the connection belongs to another organization', connWith({ organizationId: OTHER_ORG })],
    ['the connection is gone', (t) => { changed(t); t.db.connections = []; }],
    ['Shopee credentials are not configured', changed, { configured: false }],
    ['Shopee credentials are not configured while TikTok is', changed, { configured: false, tiktokConfigured: true }],
    ['the TikTok shop is sandbox', tiktokWith({ isSandbox: true })],
    ['the TikTok shop is EXPIRED', tiktokWith({ status: ConnectionStatus.EXPIRED })],
    ['the TikTok shop is DISCONNECTED', tiktokWith({ status: ConnectionStatus.DISCONNECTED })],
    ['the TikTok shop switch is off', tiktokWith({ autoPushStock: false })],
    [
      'TikTok credentials are not configured while Shopee is',
      tiktokWith({}),
      { configured: true, tiktokConfigured: false },
    ],
  ])('sends and writes nothing when %s', async (_label, arrange, options = {}) => {
    const t = setup(options);
    arrange(t);
    await expect(t.service.executeAutomaticStockPush(ORG, 'conn-x')).resolves.toBeUndefined();
    expect(t.shopee.pushInventory).not.toHaveBeenCalled();
    expect(t.tiktok.pushInventory).not.toHaveBeenCalled();
    expect(t.crypto.decrypt).not.toHaveBeenCalled();
    expect(t.prisma.syncJobLog.create).not.toHaveBeenCalled();
    expect(t.prisma.channelListing.update).not.toHaveBeenCalled();
  });

  it('keeps a refused listing and ends the log FAILED naming it', async () => {
    const t = setup();
    const l1 = t.addListing('1', 'v-1', null);
    const l2 = t.addListing('2', 'v-2', 1);
    t.addLevel('v-2', 'wh-1', 5, 0);
    t.shopee.pushInventory.mockResolvedValueOnce({ failed: [{ externalSku: 'SKU-2', reason: 'item not found' }] });
    await t.service.executeAutomaticStockPush(ORG, 'conn-x');
    expect([l1.lastPushedStock, l2.lastPushedStock]).toEqual([0, 1]);
    expect(t.db.logs[0]).toMatchObject({
      status: SyncJobStatus.FAILED,
      summary: 'Automatic push: pushed stock for 1 of 2 mapped listing(s)',
      errorMessage: 'Shopee did not take stock for 1 listing(s): SKU-2 (item not found)',
    });
  });

  it.each([
    ['a Shopee failure', new Error('Shopee update_stock failed'), 'Shopee update_stock failed'],
    [
      'a database error',
      Object.assign(new Error('Unique constraint failed: phone 0901234567'), {
        name: 'PrismaClientKnownRequestError',
        code: 'P2002',
      }),
      'Database error PrismaClientKnownRequestError P2002',
    ],
  ])('ends the log FAILED and rejects with the safe text on %s', async (_label, thrown, text) => {
    const t = setup();
    t.addListing('1', 'v-1', null);
    t.shopee.pushInventory.mockRejectedValueOnce(thrown);
    const outcome = t.service.executeAutomaticStockPush(ORG, 'conn-x');
    await expect(outcome).rejects.toThrow(new Error(text));
    expect(t.db.logs[0]).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: text });
    expect(t.db.logs[0].finishedAt).toBeInstanceOf(Date);
    expect(error.mock.calls).toEqual([[`Automatic stock push of connection conn-x failed: ${text}`]]);
    const rejection = (await outcome.catch((e) => e)).message;
    expect(JSON.stringify([error.mock.calls, t.db.logs, rejection])).not.toContain('0901234567');
  });

  it('pushes only the changed listings of a live TikTok shop through the TikTok adapter', async () => {
    const t = setup();
    Object.assign(t.db.connections[0], { channel: SalesChannel.TIKTOK_SHOP });
    const l1 = t.addListing('L1', 'v-1', null);
    const l2 = t.addListing('L2', 'v-2', 4);
    const l3 = t.addListing('L3', 'v-1', 99);
    t.addLevel('v-1', 'wh-1', 5, 1);
    t.addLevel('v-2', 'wh-1', 6, 2);

    await t.service.executeAutomaticStockPush(ORG, 'conn-x');

    expect(t.shopee.pushInventory).not.toHaveBeenCalled();
    expect(t.tiktok.pushInventory).toHaveBeenCalledTimes(1);
    const [token, shopId, items, sandbox] = t.tiktok.pushInventory.mock.calls[0] as unknown as [
      string,
      string,
      Row[],
      boolean,
    ];
    expect([token, shopId, sandbox]).toEqual(['access-token', 'shop-conn-x', false]);
    expect(t.crypto.decrypt).toHaveBeenCalledWith('enc-live');
    expect(items.map((i) => [i.externalSku, i.availableStock])).toEqual([['SKU-L1', 4], ['SKU-L3', 4]]);
    expect([l1.lastPushedStock, l3.lastPushedStock, l2.lastPushedStock]).toEqual([4, 4, 4]);
    expect(l1.lastPushedAt).toBeInstanceOf(Date);
    expect(l3.lastPushedAt).toBeInstanceOf(Date);
    expect(l2.lastPushedAt).toBeNull();
    expect(t.db.logs).toHaveLength(1);
    expect(t.db.logs[0]).toMatchObject({
      organizationId: ORG,
      channelConnectionId: 'conn-x',
      jobType: 'PUSH_INVENTORY',
      payload: { automatic: true },
      status: SyncJobStatus.COMPLETED,
      summary: 'Automatic push: pushed stock for 2 mapped listing(s)',
    });
  });

  it('keeps a listing TikTok refuses and ends the log FAILED naming TikTok Shop', async () => {
    const t = setup();
    Object.assign(t.db.connections[0], { channel: SalesChannel.TIKTOK_SHOP });
    const l1 = t.addListing('1', 'v-1', null);
    const l2 = t.addListing('2', 'v-2', 1);
    t.addLevel('v-2', 'wh-1', 5, 0);
    t.tiktok.pushInventory.mockResolvedValueOnce({ failed: [{ externalSku: 'SKU-2', reason: 'sku not found' }] });

    await t.service.executeAutomaticStockPush(ORG, 'conn-x');

    expect(t.shopee.pushInventory).not.toHaveBeenCalled();
    expect([l1.lastPushedStock, l2.lastPushedStock]).toEqual([0, 1]);
    expect(t.db.logs[0]).toMatchObject({
      payload: { automatic: true },
      status: SyncJobStatus.FAILED,
      summary: 'Automatic push: pushed stock for 1 of 2 mapped listing(s)',
      errorMessage: 'TikTok Shop did not take stock for 1 listing(s): SKU-2 (sku not found)',
    });
  });

  it('ends the log FAILED and rejects without a retry when the TikTok push throws', async () => {
    const t = setup();
    Object.assign(t.db.connections[0], { channel: SalesChannel.TIKTOK_SHOP });
    const l1 = t.addListing('1', 'v-1', null);
    t.tiktok.pushInventory.mockRejectedValueOnce(new Error('TikTok Update Inventory failed'));

    const outcome = t.service.executeAutomaticStockPush(ORG, 'conn-x');

    await expect(outcome).rejects.toThrow(new Error('TikTok Update Inventory failed'));
    expect(t.tiktok.pushInventory).toHaveBeenCalledTimes(1);
    expect(l1.lastPushedStock).toBeNull();
    expect(t.db.logs).toHaveLength(1);
    expect(t.db.logs[0]).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: 'TikTok Update Inventory failed' });
    expect(t.db.logs[0].finishedAt).toBeInstanceOf(Date);
  });

  it('pushes a live Shopee shop with an empty TikTok adapter', async () => {
    const t = setup();
    const service = new ChannelSyncService(
      t.prisma as unknown as PrismaService,
      t.crypto as unknown as CryptoService,
      t.shopee as unknown as ShopeeAdapter,
      {} as TikTokShopAdapter,
      {} as LazadaAdapter,
      t.queue as unknown as Queue,
    );
    t.addListing('L1', 'v-1', null);

    await service.executeAutomaticStockPush(ORG, 'conn-x');

    expect(t.shopee.pushInventory).toHaveBeenCalledTimes(1);
    expect(t.db.logs[0]).toMatchObject({ status: SyncJobStatus.COMPLETED });
  });

  it('writes no log and rejects with the safe text when the connection read fails', async () => {
    const t = setup();
    t.prisma.channelConnection.findFirst.mockRejectedValueOnce(
      Object.assign(new Error('timeout reading phone 0901234567'), { name: 'PrismaClientUnknownRequestError' }),
    );
    await expect(t.service.executeAutomaticStockPush(ORG, 'conn-x')).rejects.toThrow(
      new Error('Database error PrismaClientUnknownRequestError'),
    );
    expect(t.db.logs).toHaveLength(0);
  });
});

describe('channel-sync processor', () => {
  it('runs only the automatic push of the job shop', async () => {
    const syncService = {
      executeAutomaticStockPush: jest.fn(async () => undefined),
      executeInventoryPush: jest.fn(),
      executeOrderSync: jest.fn(),
      executeWebhookEvent: jest.fn(),
      enqueueScheduledOrderSyncs: jest.fn(),
    };
    const listingImport = { importListings: jest.fn() };
    const tokenRefresh = { refreshDueTokens: jest.fn() };
    const processor = new ChannelSyncProcessor(
      syncService as unknown as ChannelSyncService,
      tokenRefresh as unknown as ShopeeTokenRefreshService,
      listingImport as unknown as ListingImportService,
      { refreshDueTokens: jest.fn() } as unknown as TikTokTokenRefreshService,
    );

    const data = { organizationId: ORG, channelConnectionId: 'conn-x' };
    await processor.process({ name: 'auto-push-inventory', id: '7', data } as Job);

    expect(syncService.executeAutomaticStockPush).toHaveBeenCalledTimes(1);
    expect(syncService.executeAutomaticStockPush).toHaveBeenCalledWith(ORG, 'conn-x');
    const others = [
      syncService.executeInventoryPush,
      syncService.executeOrderSync,
      syncService.executeWebhookEvent,
      syncService.enqueueScheduledOrderSyncs,
      listingImport.importListings,
      tokenRefresh.refreshDueTokens,
    ];
    for (const other of others) expect(other).not.toHaveBeenCalled();
  });
});
