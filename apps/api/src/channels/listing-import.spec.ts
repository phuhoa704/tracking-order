import 'reflect-metadata';
import { BadRequestException, Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { ConnectionStatus, Prisma, SalesChannel, StockMovementType, SyncJobStatus } from '@oms/database';
import { ShopeeApiError } from './adapters/shopee-client';
import { ShopeeListing } from './adapters/shopee-listings';
import { TikTokApiError } from './adapters/tiktok-client';
import { TikTokListing } from './adapters/tiktok-listings';
import { ChannelSyncService, listingImportDeduplicationId } from './channel-sync.service';
import { ListingImportService } from './listing-import.service';

type Row = Record<string, any>;

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const TOKEN = 'plain-access-token-xyz';
const REFUSAL = 'Import listings needs a live Shopee or TikTok shop';

function makeStore() {
  return {
    connections: [] as Row[],
    products: [] as Row[],
    variants: [] as Row[],
    levels: [] as Row[],
    movements: [] as Row[],
    listings: [] as Row[],
    warehouses: [] as Row[],
    logs: [] as Row[],
  };
}
type Store = ReturnType<typeof makeStore>;

function matches(value: unknown, cond: unknown): boolean {
  if (cond && typeof cond === 'object' && 'equals' in cond) {
    const { equals, mode } = cond as { equals: string; mode?: string };
    return mode === 'insensitive'
      ? String(value).toLowerCase() === equals.toLowerCase()
      : value === equals;
  }
  if (cond && typeof cond === 'object' && 'in' in cond) return (cond as { in: unknown[] }).in.includes(value);
  return value === cond;
}

function createPrisma(db: Store) {
  let seq = 0;
  const nextId = (p: string) => `${p}-${++seq}`;
  const productOf = (variantId: string) => {
    const variant = db.variants.find((v) => v.id === variantId)!;
    return db.products.find((p) => p.id === variant.productId)!;
  };
  const insert = (rows: Row[], prefix: string) =>
    jest.fn(async ({ data }: Row) => {
      const row = { id: nextId(prefix), ...data };
      rows.push(row);
      return row;
    });
  const update = (rows: Row[]) =>
    jest.fn(async ({ where, data }: Row) => Object.assign(rows.find((r) => r.id === where.id)!, data));

  const prisma: Row = {
    channelConnection: {
      findUnique: jest.fn(async ({ where }: Row) => db.connections.find((c) => c.id === where.id) ?? null),
    },
    syncJobLog: {
      update: update(db.logs),
      create: insert(db.logs, 'log'),
      delete: jest.fn(async ({ where }: Row) => db.logs.splice(db.logs.findIndex((l) => l.id === where.id), 1)[0]),
      findFirst: jest.fn(
        async ({ where }: Row) =>
          db.logs.find((l) => Object.entries(where).every(([k, v]) => matches(l[k], v))) ?? null,
      ),
    },
    warehouse: {
      findFirst: jest.fn(async ({ where }: Row) => {
        const rows = db.warehouses.filter((w) => w.organizationId === where.organizationId);
        return rows.find((w) => w.isDefault) ?? rows[0] ?? null;
      }),
    },
    channelListing: {
      findFirst: jest.fn(async ({ where }: Row) => {
        const listing = db.listings.find(
          (l) => l.channelConnectionId === where.channelConnectionId && matches(l.externalSku, where.externalSku),
        );
        if (!listing) return null;
        const variant = db.variants.find((v) => v.id === listing.variantId)!;
        return { ...listing, variant: { ...variant, product: productOf(variant.id) } };
      }),
      findUnique: jest.fn(async ({ where }: Row) => {
        const key = where.channelConnectionId_externalSku;
        const listing = db.listings.find(
          (l) => l.channelConnectionId === key.channelConnectionId && l.externalSku === key.externalSku,
        );
        if (!listing) return null;
        const variant = db.variants.find((v) => v.id === listing.variantId)!;
        return { ...listing, variant: { ...variant, product: productOf(variant.id) } };
      }),
      update: update(db.listings),
      create: insert(db.listings, 'listing'),
    },
    productVariant: {
      findMany: jest.fn(async ({ where, take }: Row) =>
        db.variants
          .filter(
            (v) => matches(v.sku, where.sku) && productOf(v.id).organizationId === where.product.organizationId,
          )
          .slice(0, take)
          .map((v) => ({ ...v, product: productOf(v.id) })),
      ),
      findFirst: jest.fn(async ({ where }: Row) => {
        const v = db.variants.find(
          (x) => x.sku === where.sku && productOf(x.id).organizationId === where.product.organizationId,
        );
        return v ? { ...v, product: productOf(v.id) } : null;
      }),
      create: insert(db.variants, 'variant'),
    },
    product: { create: insert(db.products, 'product') },
    inventoryLevel: { create: insert(db.levels, 'level') },
    stockMovement: { create: insert(db.movements, 'move') },
  };
  prisma.$transaction = jest.fn(async (cb: (tx: Row) => unknown) => cb(prisma));
  return prisma;
}

function seedVariant(db: Store, id: string, sku: string, organizationId = ORG) {
  const productId = `p-${id}`;
  db.products.push({ id: productId, organizationId, name: `Product ${id}` });
  db.variants.push({ id, productId, sku, name: `Variant ${id}` });
  db.levels.push({ id: `lvl-${id}`, warehouseId: 'wh-main', variantId: id, onHand: 9, reserved: 0 });
}

function listing(item: string, model: string | undefined, sku: string, extra: Partial<ShopeeListing> = {}): ShopeeListing {
  return {
    externalItemId: item,
    ...(model ? { externalModelId: model } : {}),
    sellerSku: sku,
    itemName: `Shirt ${item}`,
    modelName: model ? `Model ${model}` : '',
    price: 150000,
    stock: 5,
    weightGrams: 300,
    ...extra,
  };
}

function setup(conn: Row = {}) {
  const db = makeStore();
  db.connections.push({
    id: 'conn-1',
    organizationId: ORG,
    channel: SalesChannel.SHOPEE,
    shopId: '88201944',
    isSandbox: false,
    status: ConnectionStatus.CONNECTED,
    accessTokenEnc: 'enc',
    ...conn,
  });
  db.warehouses.push(
    { id: 'wh-other', organizationId: ORG, isDefault: false },
    { id: 'wh-main', organizationId: ORG, isDefault: true },
    { id: 'wh-foreign', organizationId: OTHER_ORG, isDefault: true },
  );
  const prisma = createPrisma(db);
  const crypto = { decrypt: jest.fn(() => TOKEN) };
  const shopee = { fetchListings: jest.fn(async () => [] as ShopeeListing[]) };
  const tiktok = { fetchListings: jest.fn(async () => [] as TikTokListing[]) };
  const importer = new ListingImportService(prisma as any, crypto as any, shopee as any, tiktok as any);
  const queue = { add: jest.fn(async (_name: string, _data: Row, opts: Row) => ({ id: opts.jobId })) };
  const sync = new ChannelSyncService(prisma as any, crypto as any, shopee as any, {} as any, {} as any, queue as any);

  let runs = 0;
  const run = async (rows?: ShopeeListing[], organizationId = ORG) => {
    if (rows) {
      shopee.fetchListings.mockResolvedValue(rows);
      tiktok.fetchListings.mockResolvedValue(rows);
    }
    const log = { id: `import-log-${++runs}`, jobType: 'IMPORT_LISTINGS', status: SyncJobStatus.QUEUED };
    db.logs.push(log);
    await importer.importListings(log.id, organizationId, 'conn-1');
    return log as Row;
  };
  const catalogSize = () =>
    [db.products, db.variants, db.levels, db.movements, db.listings].map((rows) => rows.length);
  return { db, prisma, shopee, tiktok, crypto, sync, queue, run, catalogSize };
}

let logged: jest.SpyInstance[];
beforeEach(() => {
  logged = (['log', 'warn', 'error'] as const).map((level) =>
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
  );
});
afterEach(() => jest.restoreAllMocks());

const loggerOutput = () => logged.flatMap((spy) => spy.mock.calls.map((c) => String(c[0]))).join('\n');

describe('queueing a listing import', () => {
  it.each([
    ['a sandbox shop', { isSandbox: true }, REFUSAL],
    ['a sandbox TikTok shop', { channel: SalesChannel.TIKTOK_SHOP, isSandbox: true }, REFUSAL],
    ['a Lazada shop', { channel: SalesChannel.LAZADA }, REFUSAL],
    ['an expired TikTok shop', { channel: SalesChannel.TIKTOK_SHOP, status: ConnectionStatus.EXPIRED }, 'Shop authorization expired. Reconnect the shop.'],
    ['a disconnected TikTok shop', { channel: SalesChannel.TIKTOK_SHOP, status: ConnectionStatus.DISCONNECTED }, 'Shop is disconnected.'],
    ['an expired shop', { status: ConnectionStatus.EXPIRED }, 'Shop authorization expired. Reconnect the shop.'],
    ['a disconnected shop', { status: ConnectionStatus.DISCONNECTED }, 'Shop is disconnected.'],
  ])('refuses %s with 400 and creates no log or job', async (_label, conn, message) => {
    const { db, sync, queue } = setup(conn);
    const error = await sync.enqueueListingImport(ORG, db.connections[0] as any).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toBe(message);
    expect(db.logs).toHaveLength(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('creates one QUEUED log and one import-listings job keyed by the log and deduplicated per shop', async () => {
    const { db, sync, queue } = setup();
    const log = (await sync.enqueueListingImport(ORG, db.connections[0] as any))!;
    expect(log).toMatchObject({
      organizationId: ORG,
      channelConnectionId: 'conn-1',
      jobType: 'IMPORT_LISTINGS',
      status: SyncJobStatus.QUEUED,
      summary: 'Queued listing import from marketplace',
    });
    expect(queue.add).toHaveBeenCalledWith(
      'import-listings',
      { logId: log.id, organizationId: ORG, channelConnectionId: 'conn-1' },
      {
        jobId: log.id,
        deduplication: { id: 'import-listings-conn-1' },
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: true,
        removeOnFail: 20,
      },
    );
    expect(listingImportDeduplicationId('conn-1')).toBe('import-listings-conn-1');
    expect(db.logs).toEqual([log]);
  });

  it('deletes the new log and returns the pending import when the queue keeps the pending job of the shop', async () => {
    const { db, sync, queue } = setup();
    const pending = { id: 'pending', organizationId: ORG, channelConnectionId: 'conn-1', jobType: 'IMPORT_LISTINGS', status: SyncJobStatus.QUEUED };
    queue.add.mockImplementationOnce(async () => {
      db.logs.push(pending);
      return { id: 'pending' };
    });

    const answer = await sync.enqueueListingImport(ORG, db.connections[0] as any);

    expect(answer).toEqual(pending);
    expect(db.logs).toEqual([pending]);
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it.each([SyncJobStatus.QUEUED, SyncJobStatus.RUNNING])('returns the %s import instead of queueing another', async (status) => {
    const { db, sync, queue } = setup();
    db.logs.push({ id: 'pending', organizationId: ORG, channelConnectionId: 'conn-1', jobType: 'IMPORT_LISTINGS', status });
    expect(await sync.enqueueListingImport(ORG, db.connections[0] as any)).toMatchObject({ id: 'pending' });
    expect(db.logs).toHaveLength(1);
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('importing listings', () => {
  it('creates one product per item with its variants, stock in the default warehouse and listings', async () => {
    const t = setup();
    const log = await t.run([
      listing('100', '1', 'tee-blk-m', { stock: 5 }),
      listing('100', '2', 'tee-blk-l', { stock: 0, modelName: '' }),
      listing('200', undefined, 'Cap-1', { itemName: '', weightGrams: undefined, price: 90000 }),
    ]);

    expect(t.db.products.map((p) => [p.organizationId, p.name])).toEqual([
      [ORG, 'Shirt 100'],
      [ORG, 'Shopee item 200'],
    ]);
    expect(t.db.variants.map((v) => [v.sku, v.name, v.sellPrice, v.costPrice, v.weightGrams])).toEqual([
      ['TEE-BLK-M', 'Model 1', 150000, 0, 300],
      ['TEE-BLK-L', 'tee-blk-l', 150000, 0, 300],
      ['CAP-1', 'Default', 90000, 0, 200],
    ]);
    expect(t.db.variants[0].productId).toBe(t.db.variants[1].productId);
    expect(t.db.levels.map((l) => [l.warehouseId, l.onHand, l.reserved])).toEqual([
      ['wh-main', 5, 0],
      ['wh-main', 0, 0],
      ['wh-main', 5, 0],
    ]);
    expect(t.db.movements).toEqual([
      expect.objectContaining({ warehouseId: 'wh-main', variantId: t.db.variants[0].id, type: StockMovementType.ADJUSTMENT, quantity: 5, note: 'Imported from Shopee' }),
      expect.objectContaining({ variantId: t.db.variants[2].id, quantity: 5 }),
    ]);
    expect(t.db.listings.map((l) => [l.externalItemId, l.externalModelId, l.externalSku, l.externalName])).toEqual([
      ['100', '1', 'tee-blk-m', 'Shirt 100 / Model 1'],
      ['100', '2', 'tee-blk-l', 'Shirt 100'],
      ['200', null, 'Cap-1', null],
    ]);
    expect(log).toMatchObject({
      status: SyncJobStatus.COMPLETED,
      summary: 'Created 2 product(s) and 3 variant(s), mapped 0 existing SKU(s), 0 already mapped, 0 need manual mapping',
      payload: { needsMapping: [] },
    });
    expect(t.crypto.decrypt).toHaveBeenCalledWith('enc');
    expect(t.shopee.fetchListings).toHaveBeenCalledWith(TOKEN, '88201944');
    expect(t.tiktok.fetchListings).not.toHaveBeenCalled();

    const resolved = await (t.sync as any).resolveVariant(ORG, 'conn-1', 'tee-blk-m');
    expect(resolved.id).toBe(t.db.variants[0].id);
  });

  it('only maps a SKU that matches exactly one organization variant, ignoring case, and never a foreign variant', async () => {
    const t = setup();
    seedVariant(t.db, 'v-own', 'TEE-RED-M');
    seedVariant(t.db, 'v-foreign', 'TEE-RED-M', OTHER_ORG);
    seedVariant(t.db, 'v-foreign-only', 'HAT-1', OTHER_ORG);
    const before = t.catalogSize();
    const log = await t.run([listing('300', '1', 'tee-red-m'), listing('300', '2', 'TEE-RED-L'), listing('400', undefined, 'hat-1')]);

    expect(t.db.listings.map((l) => [l.externalSku, l.variantId])).toEqual([
      ['tee-red-m', 'v-own'],
      ['TEE-RED-L', t.db.variants[3].id],
      ['hat-1', t.db.variants[4].id],
    ]);
    expect(t.db.variants[3]).toMatchObject({ productId: 'p-v-own', sku: 'TEE-RED-L' });
    expect(t.db.products.slice(before[0]).map((p) => p.organizationId)).toEqual([ORG]);
    expect(t.db.listings.some((l) => l.variantId.startsWith('v-foreign'))).toBe(false);
    expect(t.db.levels.find((l) => l.variantId === 'v-own')!.onHand).toBe(9);
    expect(t.db.movements.some((m) => m.variantId === 'v-own')).toBe(false);
    expect(log.summary).toMatch(/^Created 1 product\(s\) and 2 variant\(s\), mapped 1 existing SKU\(s\), 0 already mapped, 0 need/);
  });

  it('refreshes an existing listing, keeps its variant and is idempotent on re-import', async () => {
    const t = setup();
    seedVariant(t.db, 'v-mapped', 'OLD-SKU');
    t.db.listings.push({ id: 'l-old', channelConnectionId: 'conn-1', variantId: 'v-mapped', externalSku: 'SHOP-SKU', externalItemId: 'manual', externalModelId: null, externalName: null });
    const rows = [listing('500', '7', 'shop-sku'), listing('500', '8', 'SHOP-NEW')];
    await t.run(rows);
    expect(t.db.listings[0]).toMatchObject({ id: 'l-old', variantId: 'v-mapped', externalItemId: '500', externalModelId: '7', externalName: 'Shirt 500 / Model 7' });
    expect(t.db.variants.find((v) => v.sku === 'SHOP-NEW')!.productId).toBe('p-v-mapped');

    const after = t.catalogSize();
    const second = await t.run(rows);
    expect(t.catalogSize()).toEqual(after);
    expect(second.summary).toBe(
      'Created 0 product(s) and 0 variant(s), mapped 0 existing SKU(s), 2 already mapped, 0 need manual mapping',
    );
  });

  it('never refreshes or reuses a listing whose variant belongs to another organization', async () => {
    const t = setup();
    seedVariant(t.db, 'v-foreign', 'SHOP-SKU', OTHER_ORG);
    const foreignListing = { id: 'l-foreign', channelConnectionId: 'conn-1', variantId: 'v-foreign', externalSku: 'SHOP-SKU', externalItemId: 'old-item', externalModelId: 'old-model', externalName: 'Old name' };
    t.db.listings.push({ ...foreignListing });
    const log = await t.run([listing('600', '1', 'shop-sku'), listing('601', undefined, 'NEW-1')]);

    const reason = 'SKU shop-sku mapped to a variant outside this organization';
    expect(t.db.listings[0]).toEqual(foreignListing);
    expect(t.db.listings.filter((l) => l.variantId === 'v-foreign')).toHaveLength(1);
    expect(t.db.variants.some((v) => v.sku.toUpperCase() === 'SHOP-SKU' && v.id !== 'v-foreign')).toBe(false);
    expect(t.db.products.filter((p) => p.organizationId === ORG).map((p) => p.name)).toEqual(['Shirt 601']);
    expect(t.db.movements.some((m) => m.variantId === 'v-foreign')).toBe(false);
    expect(log.status).toBe(SyncJobStatus.COMPLETED);
    expect(log.summary).toBe(
      'Created 1 product(s) and 1 variant(s), mapped 0 existing SKU(s), 0 already mapped, 1 need manual mapping. ' +
        `Need manual mapping: Shirt 600 / Model 1 (item 600, model 1): ${reason}. ` +
        'Set a seller SKU on Shopee and import again, or map them by hand.',
    );
    expect(log.payload.needsMapping).toEqual([
      { externalItemId: '600', externalModelId: '1', name: 'Shirt 600 / Model 1', reason },
    ]);
    const created = t.db.variants.find((v) => v.sku === 'NEW-1')!;
    expect(t.db.listings.find((l) => l.externalSku === 'NEW-1')).toMatchObject({ variantId: created.id, externalItemId: '601' });
  });

  it('lists SKU-less and ambiguous listings for manual mapping without writing them', async () => {
    const t = setup();
    seedVariant(t.db, 'v-a', 'DUP-CAT');
    seedVariant(t.db, 'v-b', 'dup-cat');
    const before = t.catalogSize();
    const log = await t.run([
      listing('600', '1', ''),
      listing('600', '2', 'TWIN'),
      listing('601', undefined, 'twin', { itemName: '' }),
      listing('602', '3', 'dup-cat'),
    ]);

    expect(t.catalogSize()).toEqual(before);
    expect(log.status).toBe(SyncJobStatus.COMPLETED);
    expect(log.summary).toBe(
      'Created 0 product(s) and 0 variant(s), mapped 0 existing SKU(s), 0 already mapped, 4 need manual mapping. ' +
        'Need manual mapping: Shirt 600 / Model 1 (item 600, model 1): no seller SKU, ' +
        'Shirt 600 / Model 2 (item 600, model 2): SKU TWIN on several Shopee models, ' +
        '(item 601): SKU twin on several Shopee models, ' +
        'Shirt 602 / Model 3 (item 602, model 3): SKU dup-cat on several catalog variants. ' +
        'Set a seller SKU on Shopee and import again, or map them by hand.',
    );
    expect(log.payload.needsMapping[0]).toEqual({ externalItemId: '600', externalModelId: '1', name: 'Shirt 600 / Model 1', reason: 'no seller SKU' });
    expect(log.payload.needsMapping[2]).toEqual({ externalItemId: '601', externalModelId: null, name: '', reason: 'SKU twin on several Shopee models' });
  });

  it('caps the manual list in the summary at 20 and keeps the full list in the payload', async () => {
    const t = setup();
    const log = await t.run(Array.from({ length: 23 }, (_, i) => listing(String(700 + i), undefined, '')));
    expect(log.summary).toContain('(item 719): no seller SKU (+3 more). Set a seller SKU');
    expect(log.summary).not.toContain('item 720');
    expect(log.payload.needsMapping).toHaveLength(23);
  });

  it('writes nothing, fails the log and rethrows when the Shopee fetch fails', async () => {
    const t = setup();
    const before = t.catalogSize();
    t.shopee.fetchListings.mockRejectedValue(
      new ShopeeApiError('/api/v2/product/get_item_list', 'error_auth', 'Invalid access token [redacted]'),
    );
    const log = { id: 'log-fail', status: SyncJobStatus.QUEUED } as Row;
    t.db.logs.push(log);
    const error = await new ListingImportService(t.prisma as any, { decrypt: () => TOKEN } as any, t.shopee as any, t.tiktok as any)
      .importListings('log-fail', ORG, 'conn-1')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('error_auth');
    expect((error as Error).message).toBe(log.errorMessage);
    expect((error as Error).message).not.toContain(TOKEN);

    expect(t.catalogSize()).toEqual(before);
    expect(log.status).toBe(SyncJobStatus.FAILED);
    expect(log.errorMessage).toContain('error_auth');
    expect(log.errorMessage).not.toContain(TOKEN);
    expect(loggerOutput()).not.toContain(TOKEN);
  });

  it('fails without a write or a retry when the organization has no warehouse', async () => {
    const t = setup();
    t.db.warehouses.length = 0;
    t.shopee.fetchListings.mockResolvedValue([listing('800', undefined, 'NEW')]);
    t.db.logs.push({ id: 'log-wh', status: SyncJobStatus.QUEUED });
    const error = await new ListingImportService(t.prisma as any, t.crypto as any, t.shopee as any, t.tiktok as any)
      .importListings('log-wh', ORG, 'conn-1')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnrecoverableError);
    expect((error as Error).message).toBe('Organization has no warehouse');
    expect(t.shopee.fetchListings).not.toHaveBeenCalled();
    expect(t.catalogSize()).toEqual([0, 0, 0, 0, 0]);
    expect(t.db.logs[0]).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: 'Organization has no warehouse' });
  });

  it.each([
    ['an expired shop', { status: ConnectionStatus.EXPIRED }, ORG, 'Shop authorization expired. Reconnect the shop.'],
    ['a disconnected shop', { status: ConnectionStatus.DISCONNECTED }, ORG, 'Shop is disconnected.'],
    ['a sandbox shop', { isSandbox: true }, ORG, REFUSAL],
    ['a Lazada shop', { channel: SalesChannel.LAZADA }, ORG, REFUSAL],
    ['a sandbox TikTok shop', { channel: SalesChannel.TIKTOK_SHOP, isSandbox: true }, ORG, REFUSAL],
    ['an expired TikTok shop', { channel: SalesChannel.TIKTOK_SHOP, status: ConnectionStatus.EXPIRED }, ORG, 'Shop authorization expired. Reconnect the shop.'],
    ['a disconnected TikTok shop', { channel: SalesChannel.TIKTOK_SHOP, status: ConnectionStatus.DISCONNECTED }, ORG, 'Shop is disconnected.'],
    ['a TikTok shop of another organization', { channel: SalesChannel.TIKTOK_SHOP }, OTHER_ORG, 'Channel connection not found'],
    ['another organization', {}, OTHER_ORG, 'Channel connection not found'],
  ])('fails the log without calling Shopee or throwing for %s', async (_label, conn, organizationId, message) => {
    const t = setup(conn);
    const log = await t.run([listing('900', undefined, 'X')], organizationId);
    expect(t.shopee.fetchListings).not.toHaveBeenCalled();
    expect(t.tiktok.fetchListings).not.toHaveBeenCalled();
    expect(t.crypto.decrypt).not.toHaveBeenCalled();
    expect(log).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: message });
    expect(t.catalogSize()).toEqual([0, 0, 0, 0, 0]);
  });

  it.each([
    [
      'a Prisma error',
      new Prisma.PrismaClientKnownRequestError('Invalid `create()` invocation: phone "0912345678" at 12 Secret Street', {
        code: 'P2002',
        clientVersion: 'test',
      }),
      'Database error PrismaClientKnownRequestError P2002',
    ],
    ['a TypeError', new TypeError('Cannot read 0912345678 of 12 Secret Street'), 'TypeError'],
  ])('stores and logs only the name of %s', async (_label, failure, text) => {
    const t = setup();
    t.prisma.product.create.mockRejectedValueOnce(failure);
    t.db.logs.push({ id: 'log-db', status: SyncJobStatus.QUEUED });
    t.shopee.fetchListings.mockResolvedValue([listing('810', undefined, 'NEW-1')]);
    const error = await new ListingImportService(t.prisma as any, t.crypto as any, t.shopee as any, t.tiktok as any)
      .importListings('log-db', ORG, 'conn-1')
      .catch((e: unknown) => e);
    expect(error).not.toBe(failure);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('Error');
    expect((error as Error).message).toBe(text);
    expect(t.db.logs[0]).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: text });
    expect(loggerOutput()).toContain(text);
    for (const secret of ['0912345678', '12 Secret Street']) {
      expect(t.db.logs[0].errorMessage).not.toContain(secret);
      expect(loggerOutput()).not.toContain(secret);
      expect(String((error as Error).stack)).not.toContain(secret);
    }
  });

  describe('when the failure record cannot be written', () => {
    const BUYER_TEXTS = ['Nguyen Buyer', '0912345678', '12 Secret Street'];

    function failFailedWrite(t: ReturnType<typeof setup>) {
      const write = t.prisma.syncJobLog.update.getMockImplementation();
      t.prisma.syncJobLog.update.mockImplementation(async (args: Row) => {
        if (args.data.status === SyncJobStatus.FAILED) {
          throw new Prisma.PrismaClientKnownRequestError(
            'Record to update not found: Nguyen Buyer, 0912345678, 12 Secret Street',
            { code: 'P2025', clientVersion: 'test' },
          );
        }
        return write(args);
      });
    }

    function expectNoBuyerData(texts: unknown[]) {
      const joined = [...texts, loggerOutput()].map(String).join('\n');
      for (const secret of BUYER_TEXTS) expect(joined).not.toContain(secret);
    }

    const recordLine = 'Could not record the failure of job log log-db: PrismaClientKnownRequestError';

    it('rejects with the safe error of a Prisma failure and logs only the write error name', async () => {
      const t = setup();
      failFailedWrite(t);
      t.prisma.product.create.mockRejectedValueOnce(
        new Prisma.PrismaClientValidationError(
          'Invalid `create()` invocation: { name: "Nguyen Buyer", phone: "0912345678", address: "12 Secret Street" }',
          { clientVersion: 'test' },
        ),
      );
      t.db.logs.push({ id: 'log-db', status: SyncJobStatus.QUEUED });
      t.shopee.fetchListings.mockResolvedValue([listing('820', undefined, 'NEW-2')]);
      const error = await new ListingImportService(t.prisma as any, t.crypto as any, t.shopee as any, t.tiktok as any)
        .importListings('log-db', ORG, 'conn-1')
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).name).toBe('Error');
      expect((error as Error).message).toBe('Database error PrismaClientValidationError');
      const lines = logged[2].mock.calls.map((c) => String(c[0]));
      expect(lines.filter((line) => line.startsWith('Could not record'))).toEqual([recordLine]);
      expectNoBuyerData([(error as Error).message, (error as Error).stack]);
    });

    it('rethrows the same UnrecoverableError when the organization has no warehouse', async () => {
      const t = setup();
      failFailedWrite(t);
      t.db.warehouses.length = 0;
      t.db.logs.push({ id: 'log-db', status: SyncJobStatus.QUEUED });
      const run = new ListingImportService(t.prisma as any, t.crypto as any, t.shopee as any, t.tiktok as any).importListings(
        'log-db',
        ORG,
        'conn-1',
      );
      const error = await run.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UnrecoverableError);
      expect((error as Error).message).toBe('Organization has no warehouse');
      expect(loggerOutput()).toContain(recordLine);
      expectNoBuyerData([(error as Error).message, (error as Error).stack]);
    });
  });

  it('keeps tokens out of summaries, errors and logger output', async () => {
    const t = setup();
    const log = await t.run([listing('950', undefined, 'SAFE'), listing('951', undefined, '')]);
    expect(JSON.stringify(log)).not.toContain(TOKEN);
    expect(loggerOutput()).not.toContain(TOKEN);
    expect(loggerOutput()).toContain('Created 1 product(s)');
  });
});

describe('importing TikTok Shop listings', () => {
  const TIKTOK = { channel: SalesChannel.TIKTOK_SHOP, shopId: '7495102883' };

  function sku(product: string, skuId: string, sellerSku: string, extra: Partial<TikTokListing> = {}): TikTokListing {
    return {
      externalItemId: product,
      externalModelId: skuId,
      sellerSku,
      itemName: `Bottle ${product}`,
      modelName: '',
      price: 245000,
      stock: 4,
      ...extra,
    };
  }

  it('queues one log and one deduplicated job for a live connected TikTok shop', async () => {
    const { db, sync, queue } = setup(TIKTOK);
    const log = (await sync.enqueueListingImport(ORG, db.connections[0] as any))!;
    expect(log).toMatchObject({ channelConnectionId: 'conn-1', jobType: 'IMPORT_LISTINGS', status: SyncJobStatus.QUEUED });
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(
      'import-listings',
      { logId: log.id, organizationId: ORG, channelConnectionId: 'conn-1' },
      expect.objectContaining({ jobId: log.id, deduplication: { id: 'import-listings-conn-1' } }),
    );
    expect(db.logs).toEqual([log]);

    queue.add.mockClear();
    expect(await sync.enqueueListingImport(ORG, db.connections[0] as any)).toMatchObject({ id: log.id });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('creates products, variants, stock and listings from the TikTok adapter only', async () => {
    const t = setup(TIKTOK);
    const log = await t.run([
      sku('1729', '11', 'btl-red-m', { modelName: 'Red / M', stock: 7 }),
      sku('1729', '12', 'BTL-RED-L', { stock: 0 }),
      sku('1730', '21', 'cap-1', { itemName: '', price: 90000 }),
    ]);

    expect(t.tiktok.fetchListings).toHaveBeenCalledWith(TOKEN, '7495102883');
    expect(t.shopee.fetchListings).not.toHaveBeenCalled();
    expect(t.db.products.map((p) => [p.organizationId, p.name])).toEqual([
      [ORG, 'Bottle 1729'],
      [ORG, 'TikTok product 1730'],
    ]);
    expect(t.db.variants.map((v) => [v.sku, v.name, v.sellPrice, v.costPrice, v.weightGrams])).toEqual([
      ['BTL-RED-M', 'Red / M', 245000, 0, 200],
      ['BTL-RED-L', 'BTL-RED-L', 245000, 0, 200],
      ['CAP-1', 'cap-1', 90000, 0, 200],
    ]);
    expect(t.db.levels.map((l) => [l.warehouseId, l.onHand])).toEqual([
      ['wh-main', 7],
      ['wh-main', 0],
      ['wh-main', 4],
    ]);
    expect(t.db.movements).toEqual([
      expect.objectContaining({ variantId: t.db.variants[0].id, type: StockMovementType.ADJUSTMENT, quantity: 7, note: 'Imported from TikTok Shop' }),
      expect.objectContaining({ variantId: t.db.variants[2].id, quantity: 4, note: 'Imported from TikTok Shop' }),
    ]);
    expect(t.db.listings.map((l) => [l.externalItemId, l.externalModelId, l.externalSku, l.externalName])).toEqual([
      ['1729', '11', 'btl-red-m', 'Bottle 1729 / Red / M'],
      ['1729', '12', 'BTL-RED-L', 'Bottle 1729'],
      ['1730', '21', 'cap-1', null],
    ]);
    expect(log).toMatchObject({
      status: SyncJobStatus.COMPLETED,
      summary: 'Created 2 product(s) and 3 variant(s), mapped 0 existing SKU(s), 0 already mapped, 0 need manual mapping',
    });
  });

  it('maps a SKU of one organization variant, refreshes an existing listing, skips a foreign one and is idempotent', async () => {
    const t = setup(TIKTOK);
    seedVariant(t.db, 'v-own', 'BTL-BLK');
    seedVariant(t.db, 'v-foreign', 'BTL-BLK', OTHER_ORG);
    seedVariant(t.db, 'v-mapped', 'OLD-SKU');
    seedVariant(t.db, 'v-alien', 'ALIEN', OTHER_ORG);
    t.db.listings.push(
      { id: 'l-old', channelConnectionId: 'conn-1', variantId: 'v-mapped', externalSku: 'HAND-SKU', externalItemId: 'manual', externalModelId: null, externalName: null },
      { id: 'l-alien', channelConnectionId: 'conn-1', variantId: 'v-alien', externalSku: 'ALIEN', externalItemId: 'x', externalModelId: 'y', externalName: 'Old' },
    );
    const rows = [
      sku('1800', '31', 'btl-blk', { modelName: 'Black' }),
      sku('1801', '41', 'hand-sku', { modelName: 'Blue' }),
      sku('1802', '51', 'alien'),
    ];
    const first = await t.run(rows);

    expect(t.db.listings.find((l) => l.externalSku === 'btl-blk')).toMatchObject({ variantId: 'v-own', externalItemId: '1800', externalModelId: '31' });
    expect(t.db.listings.find((l) => l.id === 'l-old')).toMatchObject({ variantId: 'v-mapped', externalItemId: '1801', externalModelId: '41', externalName: 'Bottle 1801 / Blue' });
    expect(t.db.listings.find((l) => l.id === 'l-alien')).toMatchObject({ variantId: 'v-alien', externalItemId: 'x', externalModelId: 'y' });
    expect(t.db.listings.some((l) => l.variantId === 'v-foreign')).toBe(false);
    expect(t.db.levels.find((l) => l.variantId === 'v-own')!.onHand).toBe(9);
    expect(first.summary).toBe(
      'Created 0 product(s) and 0 variant(s), mapped 1 existing SKU(s), 1 already mapped, 1 need manual mapping. ' +
        'Need manual mapping: Bottle 1802 (product 1802, SKU 51): SKU alien mapped to a variant outside this organization. ' +
        'Set a seller SKU on TikTok Shop and import again, or map them by hand.',
    );

    const after = t.catalogSize();
    const second = await t.run(rows);
    expect(t.catalogSize()).toEqual(after);
    expect(second.summary).toMatch(/^Created 0 product\(s\) and 0 variant\(s\), mapped 0 existing SKU\(s\), 2 already mapped, 1 need/);
  });

  it('lists TikTok SKUs without, sharing or with an ambiguous seller SKU in TikTok words without writing them', async () => {
    const t = setup(TIKTOK);
    seedVariant(t.db, 'v-a', 'DUP-CAT');
    seedVariant(t.db, 'v-b', 'dup-cat');
    const before = t.catalogSize();
    const log = await t.run([
      sku('1900', '61', '', { modelName: 'Red' }),
      sku('1900', '62', 'TWIN'),
      sku('1901', '71', 'twin', { itemName: '' }),
      sku('1902', '81', 'dup-cat'),
    ]);

    expect(t.catalogSize()).toEqual(before);
    expect(log.summary).toBe(
      'Created 0 product(s) and 0 variant(s), mapped 0 existing SKU(s), 0 already mapped, 4 need manual mapping. ' +
        'Need manual mapping: Bottle 1900 / Red (product 1900, SKU 61): no seller SKU, ' +
        'Bottle 1900 (product 1900, SKU 62): SKU TWIN on several TikTok Shop SKUs, ' +
        '(product 1901, SKU 71): SKU twin on several TikTok Shop SKUs, ' +
        'Bottle 1902 (product 1902, SKU 81): SKU dup-cat on several catalog variants. ' +
        'Set a seller SKU on TikTok Shop and import again, or map them by hand.',
    );
    expect(log.payload.needsMapping[0]).toEqual({ externalItemId: '1900', externalModelId: '61', name: 'Bottle 1900 / Red', reason: 'no seller SKU' });
    expect(Object.keys(log.payload.needsMapping[3]).sort()).toEqual(['externalItemId', 'externalModelId', 'name', 'reason']);
  });

  it('lists a SKU whose price or stock OMS cannot store for manual mapping and still imports its storable sibling', async () => {
    const t = setup(TIKTOK);
    seedVariant(t.db, 'v-mapped', 'OLD-SKU');
    seedVariant(t.db, 'v-own', 'BIG-VAR');
    t.db.listings.push({ id: 'l-big', channelConnectionId: 'conn-1', variantId: 'v-mapped', externalSku: 'BIG-LIST', externalItemId: 'manual', externalModelId: null, externalName: null });
    const listingBefore = { ...t.db.listings[0] };
    const variantBefore = { ...t.db.variants.find((v) => v.id === 'v-own')! };
    const before = t.catalogSize();

    const log = await t.run([
      sku('2000', '1', 'big-list', { price: 2_147_483_648 }),
      sku('2000', '2', 'big-var', { stock: 2_147_483_648 }),
      sku('2000', '3', 'INF', { price: Infinity }),
      sku('2000', '4', 'NEG', { price: -1 }),
      sku('2000', '5', 'MAX-OK', { price: 2_147_483_647, stock: 2_147_483_647 }),
    ]);

    expect(log.status).toBe(SyncJobStatus.COMPLETED);
    expect(t.catalogSize()).toEqual(before.map((n) => n + 1));
    expect(t.db.listings[0]).toEqual(listingBefore);
    expect(t.db.variants.find((v) => v.id === 'v-own')).toEqual(variantBefore);
    expect(t.db.listings.some((l) => l.variantId === 'v-own')).toBe(false);
    expect(t.db.levels.find((l) => l.variantId === 'v-own')!.onHand).toBe(9);
    const created = t.db.variants[t.db.variants.length - 1];
    expect(created).toMatchObject({ sku: 'MAX-OK', sellPrice: 2_147_483_647 });
    expect(t.db.products[t.db.products.length - 1]).toMatchObject({ id: created.productId, name: 'Bottle 2000' });
    expect(t.db.levels[t.db.levels.length - 1]).toMatchObject({ variantId: created.id, onHand: 2_147_483_647 });
    expect(t.db.movements).toEqual([expect.objectContaining({ variantId: created.id, quantity: 2_147_483_647 })]);
    expect(t.db.listings[t.db.listings.length - 1]).toMatchObject({ variantId: created.id, externalSku: 'MAX-OK' });

    const reason = 'TikTok stock or price cannot be stored';
    expect(log.summary).toBe(
      'Created 1 product(s) and 1 variant(s), mapped 0 existing SKU(s), 0 already mapped, 4 need manual mapping. ' +
        `Need manual mapping: Bottle 2000 (product 2000, SKU 1): ${reason}, ` +
        `Bottle 2000 (product 2000, SKU 2): ${reason}, ` +
        `Bottle 2000 (product 2000, SKU 3): ${reason}, ` +
        `Bottle 2000 (product 2000, SKU 4): ${reason}. ` +
        'Set a seller SKU on TikTok Shop and import again, or map them by hand.',
    );
    expect(log.payload.needsMapping).toEqual(
      ['1', '2', '3', '4'].map((model) => ({ externalItemId: '2000', externalModelId: model, name: 'Bottle 2000', reason })),
    );
  });

  it('lists a Shopee listing whose price or stock OMS cannot store for manual mapping and still imports its storable sibling', async () => {
    const t = setup();
    seedVariant(t.db, 'v-mapped', 'OLD-SKU');
    seedVariant(t.db, 'v-own', 'BIG-VAR');
    t.db.listings.push({ id: 'l-big', channelConnectionId: 'conn-1', variantId: 'v-mapped', externalSku: 'BIG-LIST', externalItemId: 'manual', externalModelId: null, externalName: null });
    const listingBefore = { ...t.db.listings[0] };
    const variantBefore = { ...t.db.variants.find((v) => v.id === 'v-own')! };
    const before = t.catalogSize();

    const log = await t.run([
      listing('2000', '1', 'big-list', { price: 2_147_483_648 }),
      listing('2000', '2', 'big-var', { stock: 2_147_483_648 }),
      listing('2000', '3', 'INF', { price: Infinity }),
      listing('2000', '4', 'NEG', { price: -1 }),
      listing('2000', '5', 'MAX-OK', { price: 2_147_483_647, stock: 2_147_483_647 }),
    ]);

    expect(log.status).toBe(SyncJobStatus.COMPLETED);
    expect(t.catalogSize()).toEqual(before.map((n) => n + 1));
    expect(t.db.listings[0]).toEqual(listingBefore);
    expect(t.db.variants.find((v) => v.id === 'v-own')).toEqual(variantBefore);
    expect(t.db.listings.some((l) => l.variantId === 'v-own')).toBe(false);
    expect(t.db.levels.find((l) => l.variantId === 'v-own')!.onHand).toBe(9);
    const created = t.db.variants[t.db.variants.length - 1];
    expect(created).toMatchObject({ sku: 'MAX-OK', sellPrice: 2_147_483_647 });
    expect(t.db.products[t.db.products.length - 1]).toMatchObject({ id: created.productId, name: 'Shirt 2000' });
    expect(t.db.levels[t.db.levels.length - 1]).toMatchObject({ variantId: created.id, onHand: 2_147_483_647 });
    expect(t.db.movements).toEqual([
      expect.objectContaining({ variantId: created.id, quantity: 2_147_483_647, note: 'Imported from Shopee' }),
    ]);
    expect(t.db.listings[t.db.listings.length - 1]).toMatchObject({ variantId: created.id, externalSku: 'MAX-OK' });

    const reason = 'Shopee stock or price cannot be stored';
    expect(log.summary).toBe(
      'Created 1 product(s) and 1 variant(s), mapped 0 existing SKU(s), 0 already mapped, 4 need manual mapping. ' +
        `Need manual mapping: Shirt 2000 / Model 1 (item 2000, model 1): ${reason}, ` +
        `Shirt 2000 / Model 2 (item 2000, model 2): ${reason}, ` +
        `Shirt 2000 / Model 3 (item 2000, model 3): ${reason}, ` +
        `Shirt 2000 / Model 4 (item 2000, model 4): ${reason}. ` +
        'Set a seller SKU on Shopee and import again, or map them by hand.',
    );
    expect(log.payload.needsMapping).toEqual(
      ['1', '2', '3', '4'].map((model) => ({
        externalItemId: '2000',
        externalModelId: model,
        name: `Shirt 2000 / Model ${model}`,
        reason,
      })),
    );
  });

  it.each([
    ['Shopee', {}, 'item', 'model'],
    ['TikTok', TIKTOK, 'product', 'SKU'],
  ])('puts each name and id of the %s manual list on one line and cuts names to 100 and ids to 64 characters', async (_channel, conn, itemLabel, modelLabel) => {
    const t = setup(conn);
    const itemId = `${'9'.repeat(30)}\n${'8'.repeat(49)}`;
    const modelId = `${'7'.repeat(40)}\n${'6'.repeat(39)}`;
    expect([itemId, modelId].map((id) => Array.from(id).length)).toEqual([80, 80]);
    const modelName = `${'M'.repeat(83)}\u{1F600}${'Z'.repeat(20)}`;

    const log = await t.run([
      listing(itemId, modelId, '', { itemName: 'Shirt\r\nRed\t\u0007Big', modelName }),
      listing('300', '5', ''),
    ]);

    const name = `Shirt Red Big / ${'M'.repeat(83)}\u{1F600}`;
    expect(Array.from(name)).toHaveLength(100);
    const shownItem = `${'9'.repeat(30)} ${'8'.repeat(33)}`;
    const shownModel = `${'7'.repeat(40)} ${'6'.repeat(23)}`;
    expect(log.payload.needsMapping).toEqual([
      { externalItemId: shownItem, externalModelId: shownModel, name, reason: 'no seller SKU' },
      { externalItemId: '300', externalModelId: '5', name: 'Shirt 300 / Model 5', reason: 'no seller SKU' },
    ]);
    expect(log.summary).toContain(
      `Need manual mapping: ${name} (${itemLabel} ${shownItem}, ${modelLabel} ${shownModel}): no seller SKU, ` +
        `Shirt 300 / Model 5 (${itemLabel} 300, ${modelLabel} 5): no seller SKU. `,
    );
    expect(log.summary).not.toMatch(/[\r\n\t\u0007]/);
  });

  it('names a seller SKU in the manual list on one line and cut to 64 characters', async () => {
    const long = `${'A'.repeat(63)}\u{1F600}${'B'.repeat(16)}`;
    expect(Array.from(long)).toHaveLength(80);
    const t = setup(TIKTOK);
    seedVariant(t.db, 'v-l1', long);
    seedVariant(t.db, 'v-l2', long.toLowerCase());
    seedVariant(t.db, 'v-alien', 'ALIEN', OTHER_ORG);
    t.db.listings.push({ id: 'l-alien', channelConnectionId: 'conn-1', variantId: 'v-alien', externalSku: ' FOREIGN\r\n\u0007X ', externalItemId: 'x', externalModelId: 'y', externalName: 'Old' });
    const before = t.catalogSize();

    const log = await t.run([
      sku('2100', '1', 'LINE\nBREAK\tSKU'),
      sku('2101', '2', 'line\nbreak\tsku'),
      sku('2102', '3', long),
      sku('2103', '4', ' FOREIGN\r\n\u0007X '),
    ]);

    expect(t.catalogSize()).toEqual(before);
    const shown = `${'A'.repeat(63)}\u{1F600}`;
    const reasons = [
      'SKU LINE BREAK SKU on several TikTok Shop SKUs',
      'SKU line break sku on several TikTok Shop SKUs',
      `SKU ${shown} on several catalog variants`,
      'SKU FOREIGN X mapped to a variant outside this organization',
    ];
    expect(log.payload.needsMapping.map((entry: Row) => entry.reason)).toEqual(reasons);
    expect(log.summary).toContain(
      `Need manual mapping: Bottle 2100 (product 2100, SKU 1): ${reasons[0]}, Bottle 2101 (product 2101, SKU 2): ${reasons[1]}, ` +
        `Bottle 2102 (product 2102, SKU 3): ${reasons[2]}, Bottle 2103 (product 2103, SKU 4): ${reasons[3]}. `,
    );
    expect(log.summary).not.toMatch(/[\r\n\t\u0007]/);

    const shopee = setup();
    seedVariant(shopee.db, 'v-l1', long);
    seedVariant(shopee.db, 'v-l2', long.toLowerCase());
    const fullName = 'Long name '.repeat(12);
    const keptSku = `KEEP-${'K'.repeat(75)}`;
    expect([fullName, keptSku].map((value) => Array.from(value).length)).toEqual([120, 80]);
    const shopeeLog = await shopee.run([
      listing('2200', '1', 'SHOP\nTWIN'),
      listing('2201', undefined, 'shop\ntwin'),
      listing('2202', '2', long),
      listing('2203', undefined, keptSku, { itemName: fullName }),
    ]);
    const shopeeReasons = [
      'SKU SHOP TWIN on several Shopee models',
      'SKU shop twin on several Shopee models',
      `SKU ${shown} on several catalog variants`,
    ];
    expect(shopeeLog.payload.needsMapping.map((entry: Row) => entry.reason)).toEqual(shopeeReasons);
    expect(shopeeLog.summary).toContain(
      `Need manual mapping: Shirt 2200 / Model 1 (item 2200, model 1): ${shopeeReasons[0]}, ` +
        `Shirt 2201 (item 2201): ${shopeeReasons[1]}, Shirt 2202 / Model 2 (item 2202, model 2): ${shopeeReasons[2]}. `,
    );
    expect(shopeeLog.summary).not.toMatch(/[\r\n\t\u0007]/);
    expect(shopee.db.listings).toEqual([
      expect.objectContaining({ externalItemId: '2203', externalSku: keptSku, externalName: fullName }),
    ]);
  });

  it('writes nothing, fails the log without secrets and rethrows when the TikTok fetch fails', async () => {
    const t = setup(TIKTOK);
    const before = t.catalogSize();
    t.tiktok.fetchListings.mockRejectedValue(
      new TikTokApiError('/product/202502/products/search', '36009003', 'Internal error [redacted]'),
    );
    t.db.logs.push({ id: 'log-tt', status: SyncJobStatus.QUEUED });
    const error = await new ListingImportService(t.prisma as any, t.crypto as any, t.shopee as any, t.tiktok as any)
      .importListings('log-tt', ORG, 'conn-1')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(t.catalogSize()).toEqual(before);
    const log = t.db.logs[0];
    expect(log.status).toBe(SyncJobStatus.FAILED);
    expect(log.errorMessage).toContain('/product/202502/products/search');
    expect(log.errorMessage).toContain('36009003');
    expect(log.errorMessage).not.toContain(TOKEN);
    expect((error as Error).message).toBe(log.errorMessage);
    expect(loggerOutput()).not.toContain(TOKEN);
    expect(t.shopee.fetchListings).not.toHaveBeenCalled();
  });
});
