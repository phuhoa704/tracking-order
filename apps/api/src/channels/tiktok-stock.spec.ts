import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { ConnectionStatus, SalesChannel, SyncJobStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';
import { TikTokShopClient } from './adapters/tiktok-client';
import { TIKTOK_WAREHOUSE_LIST_PATH, tiktokInventoryUpdatePath } from './adapters/tiktok-stock';
import { ChannelSyncService } from './channel-sync.service';
import { CryptoService } from './crypto.service';

type Row = Record<string, any>;

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const SHOP_ID = '7495102883';
const TOKEN = 'tt-live-access-token-not-real';
const CIPHER = 'ROW_RHk+DD/AB==';
const CREDENTIALS = { TIKTOK_APP_KEY: 'tt-key-not-real', TIKTOK_APP_SECRET: 'tt-secret-not-real' };
const NOW_S = 1_760_000_000;
const HOST = 'https://open-api.tiktokglobalshop.com';
const SHOPS_PATH = '/authorization/202309/shops';
const INVENTORY_PATH = /^\/product\/202309\/products\/([^/]+)\/inventory\/update$/;

const PRODUCT_A = '1729382561353664372';
const PRODUCT_B = '1729382561353664999';
const PRODUCT_C = '1729382561353665000';
const SKU_1 = '1729592969712207013';
const SKU_2 = '1729592969712207014';
const SKU_3 = '1729592969712207015';
const SKU_4 = '1729592969712207016';
const SALES_DEFAULT = '7000714532876273410';

const WAREHOUSES = [
  { id: '7000714532876273401', type: 'RETURN_WAREHOUSE', is_default: true, effect_status: 'ENABLED' },
  { id: '7000714532876273402', type: 'SALES_WAREHOUSE', is_default: false, effect_status: 'ENABLED' },
  { id: SALES_DEFAULT, type: 'SALES_WAREHOUSE', is_default: true, effect_status: 'ENABLED' },
];

function configOf(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
  } as unknown as ConfigService;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const ok = (data: unknown = {}) => json({ code: 0, message: 'Success', data, request_id: 'req-1' });

function connection(id: string, overrides: Row = {}): Row {
  return {
    id,
    organizationId: ORG,
    channel: SalesChannel.TIKTOK_SHOP,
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
  const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => row[key] === value);
  return {
    syncJobLog: {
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
            if (listing.channelConnectionId !== where.channelConnectionId) return false;
            const variant = db.variants.find((v) => v.id === listing.variantId)!;
            return variantOrg === undefined || variant.organizationId === variantOrg;
          })
          .map((listing) => ({
            ...listing,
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

function setup(options: { credentials?: Record<string, string> } = {}) {
  const db: Store = {
    connections: [connection('conn-tt')],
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
  const crypto = { encrypt: jest.fn(), decrypt: jest.fn((value: string) => (value === 'enc-live' ? TOKEN : 'other')) };
  const tiktok = new TikTokShopAdapter(configOf(options.credentials ?? CREDENTIALS));
  const service = new ChannelSyncService(
    prisma as unknown as PrismaService,
    crypto as unknown as CryptoService,
    {} as ShopeeAdapter,
    tiktok,
    {} as LazadaAdapter,
    { add: jest.fn() } as unknown as Queue,
  );

  let listingSeq = 0;
  const addListing = (variantId: string, externalItemId: string, externalModelId: string | null, externalSku: string) => {
    const row = {
      id: `listing-${++listingSeq}`,
      channelConnectionId: 'conn-tt',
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

  const run = async (organizationId = ORG) => {
    const log: Row = { id: `run-${db.logs.length + 1}`, organizationId, status: SyncJobStatus.QUEUED };
    db.logs.push(log);
    const error = await service
      .executeInventoryPush(log.id, organizationId, 'conn-tt')
      .then(() => undefined)
      .catch((e: unknown) => e as Error);
    return { log, error };
  };

  return { db, crypto, service, addListing, addLevel, run };
}

describe('TikTok Shop stock push', () => {
  let fetchSpy: jest.SpyInstance;
  let shops: () => Response | Promise<Response>;
  let warehouses: () => Response | Promise<Response>;
  let inventory: (productId: string, body: Row, call: number) => Response | Promise<Response>;
  let inFlight: number;
  let maxInFlight: number;
  let logged: jest.SpyInstance[];

  const requests = () =>
    (fetchSpy.mock.calls as [string, RequestInit][]).map(([input, init]) => ({
      url: new URL(input),
      path: new URL(input).pathname,
      method: init.method,
      headers: init.headers,
      body: init.body as string | undefined,
    }));
  const inventoryRequests = () => requests().filter((request) => INVENTORY_PATH.test(request.path));
  const warehouseRequests = () => requests().filter((request) => request.path === TIKTOK_WAREHOUSE_LIST_PATH);
  const loggerOutput = () => JSON.stringify(logged.flatMap((spy) => spy.mock.calls));

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW_S * 1000);
    logged = [
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined),
    ];
    shops = () =>
      ok({
        shops: [
          { id: 'shop-0', cipher: 'C-0', region: 'VN' },
          { id: SHOP_ID, cipher: CIPHER, region: 'VN' },
        ],
      });
    warehouses = () => ok({ warehouses: WAREHOUSES });
    inventory = () => ok({});
    inFlight = 0;
    maxInFlight = 0;
    let inventoryCall = 0;
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== HOST) throw new Error(`unexpected request to ${url.origin}`);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        if (url.pathname === SHOPS_PATH) return await shops();
        if (url.pathname === TIKTOK_WAREHOUSE_LIST_PATH) return await warehouses();
        const match = INVENTORY_PATH.exec(url.pathname);
        if (match) return await inventory(match[1], JSON.parse(String(init?.body)), inventoryCall++);
        throw new Error(`unexpected path ${url.pathname}`);
      } finally {
        inFlight--;
      }
    });
  });

  afterEach(() => jest.restoreAllMocks());

  describe('a live shop', () => {
    it('sets the available stock of every SKU in the default sales warehouse, one signed request per product in turn', async () => {
      const t = setup();
      t.addLevel('v-1', 10, 3);
      t.addLevel('v-1', 5, 0, 'wh-second');
      t.addLevel('v-1', 40, 0, 'wh-foreign');
      t.addLevel('v-2', 2, 5);
      const a = t.addListing('v-1', PRODUCT_A, SKU_1, 'SKU-A');
      const b = t.addListing('v-2', PRODUCT_B, SKU_3, 'SKU-B');
      const c = t.addListing('v-3', ` ${PRODUCT_A} `, SKU_2, 'SKU-C');
      const before = NOW_S * 1000;

      const { log, error } = await t.run();

      expect(error).toBeUndefined();
      const all = requests();
      expect(all.map((request) => [request.method, request.path])).toEqual([
        ['GET', SHOPS_PATH],
        ['GET', TIKTOK_WAREHOUSE_LIST_PATH],
        ['POST', tiktokInventoryUpdatePath(PRODUCT_A)],
        ['POST', tiktokInventoryUpdatePath(PRODUCT_B)],
      ]);
      expect(maxInFlight).toBe(1);
      expect(all[1].body).toBeUndefined();
      expect(inventoryRequests().map((request) => request.body)).toEqual([
        `{"skus":[{"id":"${SKU_1}","inventory":[{"warehouse_id":"${SALES_DEFAULT}","quantity":12}]},` +
          `{"id":"${SKU_2}","inventory":[{"warehouse_id":"${SALES_DEFAULT}","quantity":0}]}]}`,
        `{"skus":[{"id":"${SKU_3}","inventory":[{"warehouse_id":"${SALES_DEFAULT}","quantity":0}]}]}`,
      ]);
      const client = new TikTokShopClient(configOf(CREDENTIALS));
      for (const request of all.slice(1)) {
        const { sign, ...query } = Object.fromEntries(request.url.searchParams);
        expect(query).toEqual({ app_key: CREDENTIALS.TIKTOK_APP_KEY, timestamp: String(NOW_S), shop_cipher: CIPHER });
        expect(sign).toBe(client.sign(request.path, query, request.body));
      }
      for (const request of all) {
        expect(request.headers).toEqual({ 'x-tts-access-token': TOKEN, 'content-type': 'application/json' });
        expect(request.url.toString()).not.toContain(TOKEN);
        expect(request.body ?? '').not.toContain(TOKEN);
      }
      expect([a.lastPushedStock, b.lastPushedStock, c.lastPushedStock]).toEqual([12, 0, 0]);
      for (const listing of [a, b, c]) expect(listing.lastPushedAt!.getTime()).toBeGreaterThanOrEqual(before);
      expect(log).toMatchObject({ status: SyncJobStatus.COMPLETED, summary: 'Pushed stock for 3 mapped listing(s)' });
      expect(loggerOutput()).toContain(`Pushed stock of 3 listing(s) to TikTok Shop ${SHOP_ID}, 0 not taken`);
      expect(loggerOutput()).not.toContain(TOKEN);
    });

    it.each([
      ['an answer without warehouses', () => ok({}), 'TikTok Shop has no default sales warehouse'],
      ['an empty warehouse list', () => ok({ warehouses: [] }), 'TikTok Shop has no default sales warehouse'],
      [
        'no default sales warehouse',
        () => ok({ warehouses: [WAREHOUSES[0], WAREHOUSES[1], { ...WAREHOUSES[2], is_default: 'true' }] }),
        'TikTok Shop has no default sales warehouse',
      ],
      [
        'two default sales warehouses',
        () => ok({ warehouses: [...WAREHOUSES, { ...WAREHOUSES[2], id: '7000714532876273499' }] }),
        'TikTok Shop has more than one default sales warehouse',
      ],
      [
        'an answer without data',
        () => json({ code: 0, message: 'Success' }),
        `TikTok ${TIKTOK_WAREHOUSE_LIST_PATH} failed: invalid_response warehouse list data missing`,
      ],
      [
        'a default sales warehouse without id',
        () => ok({ warehouses: [WAREHOUSES[0], { ...WAREHOUSES[2], id: '' }] }),
        `TikTok ${TIKTOK_WAREHOUSE_LIST_PATH} failed: invalid_response default sales warehouse id missing`,
      ],
    ])('fails before any inventory request on %s', async (_label, answer, message) => {
      const t = setup();
      t.addLevel('v-1', 4, 0);
      t.addListing('v-1', PRODUCT_A, SKU_1, 'SKU-A');
      warehouses = answer;

      const { log, error } = await t.run();

      expect(warehouseRequests()).toHaveLength(1);
      expect(inventoryRequests()).toHaveLength(0);
      expect(log).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: message });
      expect(error).toBeInstanceOf(Error);
      expect(error!.message).toBe(message);
      for (const listing of t.db.listings) expect(listing).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
    });

    it('keeps a SKU refused in data.errors, updates the others and fails the log without throwing', async () => {
      const t = setup();
      t.addLevel('v-1', 4, 0);
      const a = t.addListing('v-1', PRODUCT_A, SKU_1, 'SKU-A');
      const b = t.addListing('v-1', PRODUCT_A, SKU_2, 'SKU-B');
      const c = t.addListing('v-1', PRODUCT_B, SKU_3, 'SKU-C');
      inventory = (productId) =>
        productId === PRODUCT_A
          ? ok({
              errors: [
                {
                  code: 12052990,
                  message: 'Batch update inventory error.',
                  detail: {
                    sku_id: SKU_2,
                    extra_errors: [{ warehouse_id: SALES_DEFAULT, code: 12052097, message: 'The warehouse does not exist' }],
                  },
                },
              ],
            })
          : ok({});

      const { log, error } = await t.run();

      expect(error).toBeUndefined();
      expect(inventoryRequests()).toHaveLength(2);
      expect([a.lastPushedStock, c.lastPushedStock]).toEqual([4, 4]);
      expect(b).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
      expect(log).toMatchObject({
        status: SyncJobStatus.FAILED,
        summary: 'Pushed stock for 2 of 3 mapped listing(s)',
        errorMessage: 'TikTok Shop did not take stock for 1 listing(s): SKU-B (12052097 The warehouse does not exist)',
      });
    });

    it('names the entry itself without extra errors and fails a whole product for an entry naming no sent SKU', async () => {
      const t = setup();
      t.addLevel('v-1', 4, 0);
      t.addListing('v-1', PRODUCT_A, SKU_1, 'SKU-A1');
      t.addListing('v-1', PRODUCT_A, SKU_2, 'SKU-A2');
      t.addListing('v-1', PRODUCT_B, SKU_3, 'SKU-B1');
      t.addListing('v-1', PRODUCT_B, SKU_4, 'SKU-B2');
      t.addListing('v-1', PRODUCT_C, SKU_1, 'SKU-C1');
      const ok1 = t.addListing('v-1', PRODUCT_C, SKU_2, 'SKU-C2');
      inventory = (productId) => {
        if (productId === PRODUCT_A) {
          return ok({
            errors: [
              { code: 12052556, message: 'The SKU id not exist.', detail: { sku_id: SKU_1, extra_errors: [] } },
              { code: 12052990, message: 'later', detail: { sku_id: SKU_1, extra_errors: [{ code: 1, message: 'x' }] } },
              { code: '12052990', message: 'empty extras', detail: { sku_id: SKU_2, extra_errors: [{ warehouse_id: '1' }] } },
            ],
          });
        }
        if (productId === PRODUCT_B) return ok({ errors: [{ code: 12052990, message: 'no sku named' }] });
        return ok({ errors: [{ code: 12052990, message: 'other sku', detail: { sku_id: SKU_4 } }] });
      };

      const { log, error } = await t.run();

      expect(error).toBeUndefined();
      expect(t.db.listings.map((listing) => listing.lastPushedStock)).toEqual([null, null, null, null, null, null]);
      expect(ok1.lastPushedAt).toBeNull();
      expect(log).toMatchObject({
        status: SyncJobStatus.FAILED,
        summary: 'Pushed stock for 0 of 6 mapped listing(s)',
        errorMessage:
          'TikTok Shop did not take stock for 6 listing(s): SKU-A1 (12052556 The SKU id not exist.), ' +
          'SKU-A2 (12052990 empty extras), SKU-B1 (12052990 no sku named), SKU-B2 (12052990 no sku named), ' +
          'SKU-C1 (12052990 other sku), SKU-C2 (12052990 other sku)',
      });
    });

    it('writes each SKU reason on one line of at most 100 characters without the token or the shop cipher', async () => {
      const t = setup();
      t.addListing('v-1', PRODUCT_A, SKU_1, 'SKU-A');
      t.addListing('v-1', PRODUCT_A, SKU_2, 'SKU-B');
      const echo = `bad\r\ntoken ${TOKEN} cipher ${encodeURIComponent(CIPHER)} ${new URLSearchParams({ v: CIPHER }).toString().slice(2)}`;
      inventory = () =>
        ok({
          errors: [
            { code: 12052990, message: 'x', detail: { sku_id: SKU_1, extra_errors: [{ code: 12052037, message: echo }] } },
            { code: 12052990, message: `${CIPHER} ${'y'.repeat(150)}`, detail: { sku_id: SKU_2 } },
          ],
        });

      const { log } = await t.run();

      const first = '12052037 bad token [redacted] cipher [redacted] [redacted]';
      const second = `12052990 [redacted] ${'y'.repeat(150)}`.slice(0, 100);
      expect(log.errorMessage).toBe(
        `TikTok Shop did not take stock for 2 listing(s): SKU-A (${first}), SKU-B (${second})`,
      );
      expect(log.errorMessage).not.toContain(TOKEN);
      expect(log.errorMessage).not.toContain(CIPHER);
      expect(log.errorMessage).not.toContain(encodeURIComponent(CIPHER));
      expect(loggerOutput()).not.toContain(TOKEN);
    });

    it('redacts the app secret, the request sign, the token and the shop cipher echoed in data.errors', async () => {
      const secret = 'tt sec+ret/not real';
      const t = setup({ credentials: { TIKTOK_APP_KEY: 'tt-key-not-real', TIKTOK_APP_SECRET: secret } });
      t.addLevel('v-1', 4, 0);
      for (const skuId of [SKU_1, SKU_2, SKU_3, SKU_4]) t.addListing('v-1', PRODUCT_A, skuId, `SKU-${skuId.slice(-2)}`);
      const encoded = encodeURIComponent(secret);
      const formEncoded = new URLSearchParams({ v: secret }).toString().slice(2);
      expect(new Set([secret, encoded, formEncoded]).size).toBe(3);
      let sign = '';
      inventory = () => {
        const [input] = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1] as [string];
        sign = new URL(input).searchParams.get('sign')!;
        return ok({
          errors: [
            { code: 12052990, message: 'x', detail: { sku_id: SKU_1, extra_errors: [{ code: 12052037, message: `s ${secret} e ${encoded}` }] } },
            { code: secret, message: `f ${formEncoded}`, detail: { sku_id: SKU_2 } },
            { code: 12052990, message: `g ${sign}`, detail: { sku_id: SKU_3, extra_errors: [] } },
            { code: 12052990, message: `q?sign=${sign}&t ${TOKEN} c ${CIPHER}`, detail: { sku_id: SKU_4 } },
          ],
        });
      };

      const { log, error } = await t.run();

      expect(error).toBeUndefined();
      expect(sign).toMatch(/^[0-9a-f]{64}$/);
      const reasons = [
        '12052037 s [redacted] e [redacted]',
        '[redacted] f [redacted]',
        '12052990 g [redacted]',
        '12052990 q?[redacted]&t [redacted] c [redacted]',
      ];
      expect(log).toMatchObject({ status: SyncJobStatus.FAILED });
      expect(log.errorMessage).toBe(
        'TikTok Shop did not take stock for 4 listing(s): ' +
          `SKU-13 (${reasons[0]}), SKU-14 (${reasons[1]}), SKU-15 (${reasons[2]}), SKU-16 (${reasons[3]})`,
      );
      for (const reason of reasons) expect(reason.length).toBeLessThanOrEqual(100);
      for (const value of [secret, encoded, formEncoded, sign, `sign=${sign}`, TOKEN, CIPHER]) {
        expect(log.errorMessage).not.toContain(value);
        expect(loggerOutput()).not.toContain(value);
      }
    });

    it.each([
      ['a code 0 answer', 200],
      ['a non-2xx answer', 400],
    ])('fails every listing of a product refused with a 120 code on %s and still sends the next', async (_label, status) => {
      const t = setup();
      t.addLevel('v-1', 4, 0);
      const a1 = t.addListing('v-1', PRODUCT_A, SKU_1, 'SKU-A1');
      const a2 = t.addListing('v-1', PRODUCT_A, SKU_2, 'SKU-A2');
      const b = t.addListing('v-1', PRODUCT_B, SKU_3, 'SKU-B');
      inventory = (productId) =>
        productId === PRODUCT_A
          ? json({ code: 12052032, message: `The product does not exist ${TOKEN}`, request_id: 'req-2' }, status)
          : ok({});

      const { log, error } = await t.run();

      expect(error).toBeUndefined();
      expect(inventoryRequests().map((request) => request.path)).toEqual([
        tiktokInventoryUpdatePath(PRODUCT_A),
        tiktokInventoryUpdatePath(PRODUCT_B),
      ]);
      expect(b.lastPushedStock).toBe(4);
      for (const listing of [a1, a2]) expect(listing).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
      expect(log).toMatchObject({
        status: SyncJobStatus.FAILED,
        summary: 'Pushed stock for 1 of 3 mapped listing(s)',
        errorMessage:
          'TikTok Shop did not take stock for 2 listing(s): ' +
          'SKU-A1 (12052032 The product does not exist [redacted]), SKU-A2 (12052032 The product does not exist [redacted])',
      });
    });

    it('sends no listing without TikTok ids or with a SKU mapped twice', async () => {
      const t = setup();
      t.addLevel('v-1', 4, 0);
      t.addListing('v-1', 'TT-PROD-20001', SKU_1, 'SKU-TEXT');
      t.addListing('v-1', PRODUCT_A, null, 'SKU-NOSKU');
      t.addListing('v-1', PRODUCT_A, '  ', 'SKU-BLANK');
      t.addListing('v-1', PRODUCT_A, 'red', 'SKU-RED');
      const taken = t.addListing('v-1', PRODUCT_A, SKU_1, 'SKU-OK');
      t.addListing('v-1', PRODUCT_A, ` ${SKU_1} `, 'SKU-TWICE');
      const other = t.addListing('v-1', PRODUCT_B, SKU_1, 'SKU-OTHER');

      const { log, error } = await t.run();

      expect(error).toBeUndefined();
      expect(inventoryRequests().map((request) => JSON.parse(request.body!).skus.map((sku: Row) => sku.id))).toEqual([
        [SKU_1],
        [SKU_1],
      ]);
      expect([taken.lastPushedStock, other.lastPushedStock]).toEqual([4, 4]);
      expect(log).toMatchObject({
        status: SyncJobStatus.FAILED,
        summary: 'Pushed stock for 2 of 7 mapped listing(s)',
        errorMessage:
          'TikTok Shop did not take stock for 5 listing(s): SKU-TEXT (not a TikTok Shop product or SKU id), ' +
          'SKU-NOSKU (not a TikTok Shop product or SKU id), SKU-BLANK (not a TikTok Shop product or SKU id), ' +
          `SKU-RED (not a TikTok Shop product or SKU id), SKU-TWICE (TikTok Shop SKU ${SKU_1} mapped twice)`,
      });
    });

    it('requests neither warehouses nor inventory when no listing is sendable', async () => {
      const t = setup();
      t.addListing('v-1', 'TT-PROD-20001', 'TT-SKU-1', 'SKU-TEXT');

      const { log, error } = await t.run();

      expect(error).toBeUndefined();
      expect(warehouseRequests()).toHaveLength(0);
      expect(inventoryRequests()).toHaveLength(0);
      expect(log).toMatchObject({
        status: SyncJobStatus.FAILED,
        errorMessage: 'TikTok Shop did not take stock for 1 listing(s): SKU-TEXT (not a TikTok Shop product or SKU id)',
      });
    });

    // Get Authorized Shops is sent without a shop cipher, so only later requests can echo it.
    const fail = (code: number, status = 200, echo = `${TOKEN} ${CIPHER}`) => () =>
      json({ code, message: `Please retry ${echo}`, request_id: `req ${TOKEN}` }, status);
    const timeout = () => {
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    };
    it.each([
      ['Get Authorized Shops failing', 'shops', fail(36009003, 200, TOKEN), SHOPS_PATH, '36009003', 0],
      ['Get Warehouse List failing', 'warehouses', fail(36009003), TIKTOK_WAREHOUSE_LIST_PATH, '36009003', 0],
      ['a rate limit', 'inventory', fail(36009002, 429), '', '36009002', 2],
      ['an internal error', 'inventory', fail(36009003), '', '36009003', 2],
      ['HTTP 500 without a code', 'inventory', () => json({ message: `down ${TOKEN}` }, 500), '', 'http_500', 2],
      ['a timeout', 'inventory', timeout, '', 'timeout', 2],
    ] as const)('stops on %s, marks no listing and throws for a retry', async (_label, step, answer, path, code, sent) => {
      const t = setup();
      t.addLevel('v-1', 4, 0);
      t.addListing('v-1', PRODUCT_A, SKU_1, 'SKU-A');
      t.addListing('v-1', PRODUCT_B, SKU_3, 'SKU-B');
      t.addListing('v-1', PRODUCT_C, SKU_4, 'SKU-C');
      if (step === 'shops') shops = answer;
      if (step === 'warehouses') warehouses = answer;
      if (step === 'inventory') inventory = (_id, _body, call) => (call === 1 ? answer() : ok({}));

      const { log, error } = await t.run();

      const failedPath = path || tiktokInventoryUpdatePath(PRODUCT_B);
      expect(inventoryRequests()).toHaveLength(sent);
      for (const listing of t.db.listings) expect(listing).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
      expect(log.status).toBe(SyncJobStatus.FAILED);
      expect(log.errorMessage).toContain(`TikTok ${failedPath} failed: ${code}`);
      expect(error).toBeInstanceOf(Error);
      expect(error!.message).toBe(log.errorMessage);
      for (const request of requests()) expect(log.errorMessage).not.toContain(request.url.searchParams.get('sign'));
      expect(log.errorMessage).not.toContain(TOKEN);
      expect(log.errorMessage).not.toContain(CIPHER);
      expect(loggerOutput()).not.toContain(TOKEN);
    });

    it('fails without an access token before any request', async () => {
      const t = setup();
      t.db.connections[0].accessTokenEnc = null;
      const listing = t.addListing('v-1', PRODUCT_A, SKU_1, 'SKU-A');

      const { log, error } = await t.run();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(error!.message).toBe('TikTok shop has no access token');
      expect(log).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: 'TikTok shop has no access token' });
      expect(listing).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
    });

    it('fails for a shop the authorization does not cover before any warehouse or inventory request', async () => {
      const t = setup();
      const listing = t.addListing('v-1', PRODUCT_A, SKU_1, 'SKU-A');
      shops = () => ok({ shops: [{ id: 'shop-0', cipher: 'C-0', region: 'VN' }] });

      const { log, error } = await t.run();

      const message = 'TikTok Shop authorization does not cover this shop. Reconnect the shop.';
      expect(requests().map((request) => request.path)).toEqual([SHOPS_PATH]);
      expect(error!.message).toBe(message);
      expect(log).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: message });
      expect(listing).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
    });

    it.each([
      ['an expired shop', ConnectionStatus.EXPIRED, 'Shop authorization expired. Reconnect the shop.'],
      ['a disconnected shop', ConnectionStatus.DISCONNECTED, 'Shop is disconnected.'],
    ])('fails %s without calling TikTok', async (_label, status, message) => {
      const t = setup();
      t.db.connections[0].status = status;
      const listing = t.addListing('v-1', PRODUCT_A, SKU_1, 'SKU-A');

      const { log, error } = await t.run();

      expect(error).toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(t.crypto.decrypt).not.toHaveBeenCalled();
      expect(log).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: message });
      expect(listing).toMatchObject({ lastPushedStock: null, lastPushedAt: null });
    });
  });

  describe('a shop pushed in sandbox mode', () => {
    it.each([
      ['a sandbox shop with key and secret', CREDENTIALS, true],
      ['a live shop without key and secret', {}, false],
    ])('updates every listing of %s without a request', async (_label, credentials, isSandbox) => {
      const t = setup({ credentials });
      t.db.connections[0].isSandbox = isSandbox;
      t.addLevel('v-1', 9, 2);
      const a = t.addListing('v-1', 'TT-PROD-20001', null, 'BTL-500-BLK');
      const b = t.addListing('v-2', PRODUCT_A, SKU_1, 'BTL-500-WHT');

      const { log, error } = await t.run();

      expect(error).toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect([a.lastPushedStock, b.lastPushedStock]).toEqual([7, 0]);
      expect(log).toMatchObject({ status: SyncJobStatus.COMPLETED, summary: 'Pushed stock for 2 mapped listing(s)' });
    });
  });
});
