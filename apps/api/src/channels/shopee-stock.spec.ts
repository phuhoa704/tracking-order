import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { ConnectionStatus, SalesChannel, SyncJobStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';
import { SHOPEE_UPDATE_STOCK_PATH } from './adapters/shopee-stock';
import { ChannelSyncService, pushInventoryDeduplicationId } from './channel-sync.service';
import { CryptoService } from './crypto.service';

type Row = Record<string, any>;

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const SHOP_ID = '88201944';
const TOKEN = 'live-access-token-not-real';
const PARTNER_KEY = 'test-partner-key-not-real';
const CREDENTIALS = { SHOPEE_PARTNER_ID: '2001234', SHOPEE_PARTNER_KEY: PARTNER_KEY };
const JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 2000 },
  removeOnComplete: true,
  removeOnFail: 20,
};

function configOf(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
  } as unknown as ConfigService;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function connection(id: string, overrides: Row = {}): Row {
  return {
    id,
    organizationId: ORG,
    channel: SalesChannel.SHOPEE,
    shopId: SHOP_ID,
    isSandbox: false,
    status: ConnectionStatus.CONNECTED,
    accessTokenEnc: 'enc-live',
    ...overrides,
  };
}

interface Store {
  connections: Row[];
  variants: Row[];
  warehouses: Row[];
  levels: Row[];
  listings: Row[];
  logs: Row[];
}

function createPrisma(db: Store) {
  let nextLog = 1;
  const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => row[key] === value);

  return {
    syncJobLog: {
      create: jest.fn(async ({ data }: Row) => {
        const row = { id: `log-${nextLog++}`, ...data };
        db.logs.push(row);
        return row;
      }),
      delete: jest.fn(async ({ where }: Row) => {
        const index = db.logs.findIndex((log) => log.id === where.id);
        if (index < 0) throw new Error('Record to delete does not exist');
        return db.logs.splice(index, 1)[0];
      }),
      findFirst: jest.fn(async ({ where }: Row) => db.logs.find((log) => matches(log, where)) ?? null),
      update: jest.fn(async ({ where, data }: Row) => Object.assign(db.logs.find((log) => log.id === where.id)!, data)),
    },
    channelConnection: {
      findFirst: jest.fn(async ({ where }: Row) => db.connections.find((conn) => matches(conn, where)) ?? null),
    },
    channelListing: {
      findMany: jest.fn(async ({ where, include }: Row) => {
        const variantOrg = where.variant?.product?.organizationId;
        const levelOrg = include?.variant?.include?.inventoryLevels?.where?.warehouse?.organizationId;
        return db.listings
          .filter((listing) => {
            if (where.channelConnectionId !== undefined && listing.channelConnectionId !== where.channelConnectionId) {
              return false;
            }
            if (where.variantId !== undefined && listing.variantId !== where.variantId) return false;
            const conn = db.connections.find((c) => c.id === listing.channelConnectionId)!;
            if (where.channelConnection && !matches(conn, where.channelConnection)) return false;
            const variant = db.variants.find((v) => v.id === listing.variantId)!;
            return variantOrg === undefined || variant.organizationId === variantOrg;
          })
          .map((listing) => ({
            ...listing,
            ...(include?.channelConnection
              ? { channelConnection: db.connections.find((c) => c.id === listing.channelConnectionId) }
              : {}),
            variant: {
              id: listing.variantId,
              inventoryLevels: db.levels.filter(
                (level) =>
                  level.variantId === listing.variantId &&
                  (levelOrg === undefined ||
                    db.warehouses.find((w) => w.id === level.warehouseId)?.organizationId === levelOrg),
              ),
            },
          }));
      }),
      update: jest.fn(async ({ where, data }: Row) =>
        Object.assign(db.listings.find((listing) => listing.id === where.id)!, data),
      ),
    },
  };
}

// Mirrors BullMQ simple-mode deduplication: the key holds the first job id until that job finishes.
function createQueue() {
  const jobs: { name: string; data: Row; opts: Row }[] = [];
  const dedup = new Map<string, string>();
  const add = jest.fn(async (name: string, data: Row, opts: Row) => {
    const key = opts.deduplication?.id as string | undefined;
    if (key && dedup.has(key)) return { id: dedup.get(key), name, data };
    if (key) dedup.set(key, opts.jobId);
    jobs.push({ name, data, opts });
    return { id: opts.jobId, name, data };
  });
  return {
    jobs,
    add,
    finish(channelConnectionId: string) {
      dedup.delete(pushInventoryDeduplicationId(channelConnectionId));
    },
  };
}

function setup(options: { credentials?: Record<string, string> } = {}) {
  const db: Store = {
    connections: [connection('conn-live')],
    variants: [
      { id: 'v-1', organizationId: ORG },
      { id: 'v-2', organizationId: ORG },
      { id: 'v-3', organizationId: ORG },
      { id: 'v-foreign', organizationId: OTHER_ORG },
    ],
    warehouses: [
      { id: 'wh-main', organizationId: ORG },
      { id: 'wh-second', organizationId: ORG },
      { id: 'wh-foreign', organizationId: OTHER_ORG },
    ],
    levels: [],
    listings: [],
    logs: [],
  };
  const prisma = createPrisma(db);
  const queue = createQueue();
  const crypto = { encrypt: jest.fn(), decrypt: jest.fn((value: string) => (value === 'enc-live' ? TOKEN : 'other')) };
  const shopee = new ShopeeAdapter(configOf(options.credentials ?? CREDENTIALS));
  const service = new ChannelSyncService(
    prisma as unknown as PrismaService,
    crypto as unknown as CryptoService,
    shopee,
    {} as TikTokShopAdapter,
    {} as LazadaAdapter,
    queue as unknown as Queue,
  );

  let listingSeq = 0;
  const addListing = (
    variantId: string,
    externalItemId: string,
    externalModelId: string | null,
    externalSku: string,
    channelConnectionId = 'conn-live',
  ) => {
    const row = {
      id: `listing-${++listingSeq}`,
      channelConnectionId,
      variantId,
      externalItemId,
      externalModelId,
      externalSku,
      lastPushedStock: null as number | null,
      lastPushedAt: null as Date | null,
    };
    db.listings.push(row);
    return row;
  };
  const addLevel = (variantId: string, onHand: number, reserved: number, warehouseId = 'wh-main') =>
    db.levels.push({ variantId, warehouseId, onHand, reserved });

  const run = async (channelConnectionId?: string, variantId?: string, organizationId = ORG) => {
    const log = { id: `run-${db.logs.length + 1}`, organizationId, status: SyncJobStatus.QUEUED };
    db.logs.push(log);
    await service.executeInventoryPush(log.id, organizationId, channelConnectionId, variantId);
    return log as Row;
  };

  return { db, prisma, queue, crypto, shopee, service, addListing, addLevel, run };
}

describe('Stock push', () => {
  let fetchSpy: jest.SpyInstance;
  let answer: (body: Row, call: number) => Promise<Response> | Response;
  let inFlight: number;
  let maxInFlight: number;
  let logged: jest.SpyInstance[];

  const pushCalls = () =>
    fetchSpy.mock.calls.map(([input, init]) => ({
      url: new URL(String(input)),
      method: (init as RequestInit).method,
      body: JSON.parse(String((init as RequestInit).body)) as Row,
    }));

  beforeEach(() => {
    logged = [
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined),
    ];
    answer = () => json({ error: '', message: '', response: { failure_list: [] } });
    inFlight = 0;
    maxInFlight = 0;
    let call = 0;
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (_input, init) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      try {
        return await answer(JSON.parse(String((init as RequestInit).body)), call++);
      } finally {
        inFlight--;
      }
    });
  });

  afterEach(() => jest.restoreAllMocks());

  const loggerOutput = () => JSON.stringify(logged.flatMap((spy) => spy.mock.calls));

  describe('queueing', () => {
    it('creates one QUEUED log and one push-inventory job keyed by the log and deduplicated per shop', async () => {
      const { db, service, queue } = setup();
      const log = (await service.enqueueInventoryPush(ORG, 'conn-live'))!;

      expect(log).toMatchObject({
        organizationId: ORG,
        channelConnectionId: 'conn-live',
        jobType: 'PUSH_INVENTORY',
        status: SyncJobStatus.QUEUED,
      });
      expect(queue.add).toHaveBeenCalledTimes(1);
      expect(queue.add.mock.calls[0]).toEqual([
        'push-inventory',
        { logId: log.id, organizationId: ORG, channelConnectionId: 'conn-live' },
        { jobId: log.id, deduplication: { id: 'push-inventory-conn-live' }, ...JOB_OPTIONS },
      ]);
      expect(pushInventoryDeduplicationId('conn-live')).toBe('push-inventory-conn-live');
      expect(db.logs).toEqual([log]);
    });

    it('answers the pending push of a shop, queues another shop on its own and queues again once the job finished', async () => {
      const { db, service, queue } = setup();
      const first = (await service.enqueueInventoryPush(ORG, 'conn-live'))!;

      const again = await service.enqueueInventoryPush(ORG, 'conn-live');
      expect(again).toEqual(first);
      expect(queue.jobs).toHaveLength(1);
      expect(db.logs.filter((log) => log.channelConnectionId === 'conn-live')).toEqual([first]);

      const other = (await service.enqueueInventoryPush(ORG, 'conn-other'))!;
      expect(other.id).not.toBe(first.id);
      expect(queue.jobs.map((job) => job.opts.deduplication.id)).toEqual([
        'push-inventory-conn-live',
        'push-inventory-conn-other',
      ]);

      queue.finish('conn-live');
      const later = (await service.enqueueInventoryPush(ORG, 'conn-live'))!;
      expect(later.id).not.toBe(first.id);
      expect(queue.jobs).toHaveLength(3);
    });

    it('answers only a pending push log of the same organization', async () => {
      const { db, service, queue } = setup();
      db.logs.push({ id: 'foreign', organizationId: OTHER_ORG, jobType: 'PUSH_INVENTORY' });
      queue.add.mockImplementationOnce(async () => ({ id: 'foreign', name: 'push-inventory', data: {} }));
      expect(await service.enqueueInventoryPush(ORG, 'conn-live')).toBeNull();
      expect(db.logs).toEqual([{ id: 'foreign', organizationId: OTHER_ORG, jobType: 'PUSH_INVENTORY' }]);
    });

    it.each([
      ['a stock adjustment broadcast', 'v-1'],
      ['a retry without a shop', undefined],
    ])('queues %s without a deduplication id', async (_label, variantId) => {
      const { service, queue } = setup();
      await service.enqueueInventoryPush(ORG, undefined, variantId);
      await service.enqueueInventoryPush(ORG, undefined, variantId);
      expect(queue.jobs).toHaveLength(2);
      for (const job of queue.jobs) {
        expect(job.opts).not.toHaveProperty('deduplication');
        expect(job.opts).toMatchObject(JOB_OPTIONS);
        expect(job.data).not.toHaveProperty('channelConnectionId');
      }
    });
  });

  describe('a shop that cannot be pushed', () => {
    it.each([
      ['an expired shop', { status: ConnectionStatus.EXPIRED }, ORG, 'Shop authorization expired. Reconnect the shop.'],
      ['a disconnected shop', { status: ConnectionStatus.DISCONNECTED }, ORG, 'Shop is disconnected.'],
      ['a shop of another organization', {}, OTHER_ORG, 'Channel connection not found'],
    ])('fails %s without decrypting, calling Shopee or throwing', async (_label, overrides, organizationId, message) => {
      const t = setup();
      Object.assign(t.db.connections[0], overrides);
      const listing = t.addListing('v-1', '100', null, 'SKU-1');
      t.addLevel('v-1', 5, 0);

      const log = await t.run('conn-live', undefined, organizationId);

      expect(log).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: message });
      expect(t.crypto.decrypt).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(listing).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
      expect(t.prisma.channelConnection.findFirst).toHaveBeenCalledWith({ where: { id: 'conn-live', organizationId } });
    });
  });

  describe('a live Shopee shop', () => {
    it('pushes on hand minus reserved over the organization warehouses, never below 0, and skips foreign variants', async () => {
      const t = setup();
      t.addLevel('v-1', 10, 3);
      t.addLevel('v-1', 5, 0, 'wh-second');
      t.addLevel('v-1', 40, 0, 'wh-foreign');
      t.addLevel('v-2', 2, 5);
      const a = t.addListing('v-1', '100', null, 'SKU-A');
      const b = t.addListing('v-2', '200', null, 'SKU-B');
      const c = t.addListing('v-3', '300', null, 'SKU-C');
      const foreign = t.addListing('v-foreign', '400', null, 'SKU-F');

      const log = await t.run('conn-live');

      expect(pushCalls().map((call) => call.body)).toEqual([
        { item_id: 100, stock_list: [{ model_id: 0, seller_stock: [{ stock: 12 }] }] },
        { item_id: 200, stock_list: [{ model_id: 0, seller_stock: [{ stock: 0 }] }] },
        { item_id: 300, stock_list: [{ model_id: 0, seller_stock: [{ stock: 0 }] }] },
      ]);
      expect([a.lastPushedStock, b.lastPushedStock, c.lastPushedStock]).toEqual([12, 0, 0]);
      expect(foreign).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
      expect(log).toMatchObject({ status: SyncJobStatus.COMPLETED, summary: 'Pushed stock for 3 mapped listing(s)' });
      expect(t.prisma.channelListing.findMany.mock.calls[0][0].where).toEqual({
        channelConnectionId: 'conn-live',
        variant: { product: { organizationId: ORG } },
      });
    });

    it('sends one signed update_stock POST per item, one after another, with every listing of the item', async () => {
      const t = setup();
      t.addLevel('v-1', 7, 1);
      t.addLevel('v-2', 3, 0);
      t.addListing('v-1', '555', '9001', 'SKU-RED');
      t.addListing('v-3', '777', null, 'SKU-SOLO');
      t.addListing('v-2', '555', '9002', 'SKU-BLUE');
      const before = Date.now();

      const log = await t.run('conn-live');

      const calls = pushCalls();
      expect(calls).toHaveLength(2);
      expect(maxInFlight).toBe(1);
      expect(calls.map((call) => call.body)).toEqual([
        {
          item_id: 555,
          stock_list: [
            { model_id: 9001, seller_stock: [{ stock: 6 }] },
            { model_id: 9002, seller_stock: [{ stock: 3 }] },
          ],
        },
        { item_id: 777, stock_list: [{ model_id: 0, seller_stock: [{ stock: 0 }] }] },
      ]);
      for (const call of calls) {
        expect(call.method).toBe('POST');
        expect(call.url.pathname).toBe(SHOPEE_UPDATE_STOCK_PATH);
        const q = call.url.searchParams;
        expect(q.get('partner_id')).toBe(CREDENTIALS.SHOPEE_PARTNER_ID);
        expect(q.get('shop_id')).toBe(SHOP_ID);
        expect(q.get('access_token')).toBe(TOKEN);
        const timestamp = Number(q.get('timestamp'));
        expect(q.get('sign')).toBe(t.shopee.client.sign(SHOPEE_UPDATE_STOCK_PATH, timestamp, TOKEN, SHOP_ID));
      }
      expect(t.crypto.decrypt).toHaveBeenCalledWith('enc-live');
      expect(t.db.listings.map((listing) => listing.lastPushedStock)).toEqual([6, 0, 3]);
      for (const listing of t.db.listings) expect(listing.lastPushedAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(log).toMatchObject({ status: SyncJobStatus.COMPLETED, summary: 'Pushed stock for 3 mapped listing(s)' });
      expect(loggerOutput()).not.toContain(TOKEN);
    });

    it('keeps refused and unsendable listings, updates the rest and fails the log without throwing', async () => {
      const t = setup();
      t.addLevel('v-1', 4, 0);
      const taken = t.addListing('v-1', '555', '9001', 'SKU-OK');
      const refused = t.addListing('v-1', '555', '9002', 'SKU-NO');
      const blank = t.addListing('v-1', '555', '9003', 'SKU-BLANK');
      const freeText = t.addListing('v-1', 'SP-ITEM-1', null, 'SKU-TEXT');
      const badModel = t.addListing('v-1', '600', 'red', 'SKU-MODEL');
      answer = () =>
        json({
          error: '',
          response: {
            failure_list: [
              { model_id: 9002, failed_reason: `stock\nlocked ${'x'.repeat(120)}` },
              { model_id: 9003, failed_reason: '  ' },
            ],
          },
        });

      const log = await t.run('conn-live');

      expect(pushCalls().map((call) => call.body.item_id)).toEqual([555]);
      expect(taken.lastPushedStock).toBe(4);
      for (const listing of [refused, blank, freeText, badModel]) {
        expect(listing).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
      }
      const reason = `stock locked ${'x'.repeat(120)}`.slice(0, 100);
      expect(log).toMatchObject({
        status: SyncJobStatus.FAILED,
        summary: 'Pushed stock for 1 of 5 mapped listing(s)',
        errorMessage:
          'Shopee did not take stock for 4 listing(s): SKU-TEXT (not a Shopee item or model id), ' +
          `SKU-MODEL (not a Shopee item or model id), SKU-NO (${reason}), SKU-BLANK (refused)`,
      });
    });

    it('lists at most 20 refused listings in the error', async () => {
      const t = setup();
      for (let i = 1; i <= 23; i++) t.addListing('v-1', `item-${i}`, null, `SKU-${i}`);

      const log = await t.run('conn-live');

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(log.summary).toBe('Pushed stock for 0 of 23 mapped listing(s)');
      expect(log.errorMessage).toMatch(/^Shopee did not take stock for 23 listing\(s\): SKU-1 \(/);
      expect(log.errorMessage).toContain('SKU-20 (not a Shopee item or model id) (+3 more)');
      expect(log.errorMessage).not.toContain('SKU-21');
    });

    it.each([
      ['an HTTP error', () => json({ message: 'server down' }, 500), 'http_500'],
      ['a Shopee error field', () => json({ error: 'error_param', message: `bad ${TOKEN}` }), 'error_param'],
      [
        'a timeout',
        () => {
          throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        },
        'timeout',
      ],
    ])('stops at %s, updates no listing and throws for a retry', async (_label, failure, code) => {
      const t = setup();
      t.addLevel('v-1', 4, 0);
      t.addListing('v-1', '100', null, 'SKU-1');
      t.addListing('v-1', '200', null, 'SKU-2');
      t.addListing('v-1', '300', null, 'SKU-3');
      answer = (_body, call) => (call === 1 ? failure() : json({ error: '', response: { failure_list: [] } }));
      const log = { id: 'run-x', organizationId: ORG, status: SyncJobStatus.QUEUED } as Row;
      t.db.logs.push(log);

      const error = await t.service.executeInventoryPush('run-x', ORG, 'conn-live').catch((e: unknown) => e);

      expect(pushCalls().map((call) => call.body.item_id)).toEqual([100, 200]);
      for (const listing of t.db.listings) expect(listing).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
      expect(log.status).toBe(SyncJobStatus.FAILED);
      expect(log.errorMessage).toContain(`Shopee ${SHOPEE_UPDATE_STOCK_PATH} failed: ${code}`);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(log.errorMessage);
      for (const call of pushCalls()) expect(log.errorMessage).not.toContain(call.url.searchParams.get('sign'));
      expect(log.errorMessage).not.toContain(TOKEN);
      expect(loggerOutput()).not.toContain(TOKEN);
    });

    it.each([
      ['without Shopee credentials', {}, 'enc-live', 'Shopee credentials are not configured'],
      ['without an access token', CREDENTIALS, null, 'Shopee shop has no access token'],
    ])('sends nothing %s', async (_label, credentials, accessTokenEnc, message) => {
      const t = setup({ credentials });
      t.db.connections[0].accessTokenEnc = accessTokenEnc;
      const listing = t.addListing('v-1', '100', null, 'SKU-1');

      const error = await t.run('conn-live').catch((e: unknown) => e);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect((error as Error).message).toBe(message);
      expect(t.db.logs[0]).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: message });
      expect(listing).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
    });

    it('completes without a request when the shop has no mapped listing', async () => {
      const t = setup();
      const log = await t.run('conn-live');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(t.crypto.decrypt).not.toHaveBeenCalled();
      expect(log).toMatchObject({ status: SyncJobStatus.COMPLETED, summary: 'Pushed stock for 0 mapped listing(s)' });
    });
  });

  describe('a sandbox shop', () => {
    it('updates every listing without a request', async () => {
      const t = setup({ credentials: {} });
      Object.assign(t.db.connections[0], { isSandbox: true });
      t.addLevel('v-1', 9, 2);
      const a = t.addListing('v-1', 'SP-ITEM-10001', null, 'TEE-BLK-M');
      const b = t.addListing('v-2', 'SP-ITEM-10002', 'm', 'TEE-WHT-M');

      const log = await t.run('conn-live');

      expect(fetchSpy).not.toHaveBeenCalled();
      expect([a.lastPushedStock, b.lastPushedStock]).toEqual([7, 0]);
      expect(log).toMatchObject({ status: SyncJobStatus.COMPLETED, summary: 'Pushed stock for 2 mapped listing(s)' });
    });
  });

  describe('the stock broadcast', () => {
    function broadcastSetup() {
      const t = setup();
      t.db.connections.push(
        connection('conn-sandbox', { isSandbox: true }),
        connection('conn-sandbox-off', { isSandbox: true, status: ConnectionStatus.DISCONNECTED }),
        connection('conn-sandbox-foreign', { isSandbox: true, organizationId: OTHER_ORG }),
      );
      t.addLevel('v-1', 6, 1);
      t.addLevel('v-2', 3, 0);
      const listings = {
        live: t.addListing('v-1', '100', null, 'SKU-LIVE', 'conn-live'),
        sandbox: t.addListing('v-1', 'SP-1', null, 'SKU-SB', 'conn-sandbox'),
        sandboxOther: t.addListing('v-2', 'SP-2', null, 'SKU-SB2', 'conn-sandbox'),
        off: t.addListing('v-1', 'SP-3', null, 'SKU-OFF', 'conn-sandbox-off'),
        foreign: t.addListing('v-1', 'SP-4', null, 'SKU-FOREIGN', 'conn-sandbox-foreign'),
      };
      return { ...t, listings };
    }

    it('pushes a stock adjustment only to listings of connected sandbox shops of the organization', async () => {
      const t = broadcastSetup();

      const log = await t.run(undefined, 'v-1');

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(t.listings.sandbox.lastPushedStock).toBe(5);
      for (const key of ['live', 'sandboxOther', 'off', 'foreign'] as const) {
        expect(t.listings[key]).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
      }
      expect(log).toMatchObject({ status: SyncJobStatus.COMPLETED, summary: 'Pushed stock for 1 mapped listing(s)' });
    });

    it('pushes a retry without a shop to every listing of connected sandbox shops of the organization only', async () => {
      const t = broadcastSetup();

      const log = await t.run();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect([t.listings.sandbox.lastPushedStock, t.listings.sandboxOther.lastPushedStock]).toEqual([5, 3]);
      for (const key of ['live', 'off', 'foreign'] as const) {
        expect(t.listings[key]).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
      }
      expect(log).toMatchObject({ status: SyncJobStatus.COMPLETED, summary: 'Pushed stock for 2 mapped listing(s)' });
    });
  });
});
