import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { ConflictException, ExecutionContext, Global, INestApplication, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { UnrecoverableError } from 'bullmq';
import { ConnectionStatus, Prisma, Role, SalesChannel, SyncJobStatus, WebhookStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { JwtAuthGuard } from '../auth/auth.decorators';
import { AuthModule } from '../auth/auth.module';
import { JwtStrategy, resolveJwtSecret } from '../auth/jwt.strategy';
import { LoginThrottleService } from '../auth/login-throttle';
import { RolesGuard } from '../auth/roles.guard';
import { SHOPEE_LIVE_HOST, SHOPEE_TEST_HOST, ShopeeApiError, ShopeeClient } from './adapters/shopee-client';
import { CryptoService } from './crypto.service';
import { ChannelSyncService, safeErrorText } from './channel-sync.service';
import { ChannelsController, CONNECTION_PUBLIC_SELECT } from './channels.controller';
import { ShopeeOAuthService } from './shopee-oauth.controller';

type Row = Record<string, any>;

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const HELD_MESSAGE = 'This shop is already connected by another organization';
const TOKEN_KEYS = ['accessTokenEnc', 'refreshTokenEnc'];
const FORMER_DEFAULT = 'dev-oms-vietnam-super-secret-jwt-key-32chars';
const EXAMPLE_SECRET = 'change-me-in-production-super-secret-jwt-key-32chars';
const BUYER = { name: 'Nguyen Buyer', phone: '0912345678', address: '12 Secret Street' };

function configOf(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
  } as unknown as ConfigService;
}

function uniqueError() {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`channel`,`shopId`)', {
    code: 'P2002',
    clientVersion: 'test',
  });
}

function buyerPrismaError() {
  return new Prisma.PrismaClientValidationError(
    `Invalid \`prisma.order.create()\` invocation:\n{ recipientName: "${BUYER.name}", recipientPhone: "${BUYER.phone}", shippingAddress: "${BUYER.address}" }`,
    { clientVersion: 'test' },
  );
}

function applySelect(row: Row, select: Row | undefined): Row {
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).filter((key) => select[key]).map((key) => [key, row[key]]));
}

function connectionRow(overrides: Row = {}): Row {
  return {
    id: 'conn-a',
    organizationId: ORG,
    channel: SalesChannel.SHOPEE,
    shopId: 'shop-a',
    shopName: 'Shop A',
    status: ConnectionStatus.CONNECTED,
    isSandbox: true,
    accessTokenEnc: 'enc-access',
    refreshTokenEnc: 'enc-refresh',
    tokenExpiresAt: new Date('2027-01-01T00:00:00.000Z'),
    lastSyncedAt: new Date('2026-06-01T00:00:00.000Z'),
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    _count: { listings: 1 },
    listings: [
      { id: 'listing-a', externalSku: 'TEE-1', variantId: 'v-own' },
    ],
    ...overrides,
  };
}

describe('channel endpoints', () => {
  let app: INestApplication;
  let baseUrl: string;
  let store: { listings: Row[]; variants: Row[] };
  let prisma: Row;
  let sync: Row;
  let seq = 0;

  function createPrisma() {
    return {
      membership: { findUnique: jest.fn(async () => ({ role: Role.OWNER })) },
      channelConnection: {
        findMany: jest.fn(async (args: Row) => [applySelect(connectionRow(), args.select)]),
        findFirst: jest.fn(async (args: Row) => {
          const where = args.where ?? {};
          if (where.organizationId?.not !== undefined) return null;
          return where.id === 'conn-a' && where.organizationId === ORG ? connectionRow() : null;
        }),
        upsert: jest.fn(async (args: Row) => applySelect(connectionRow({ ...args.create, id: 'conn-new' }), args.select)),
      },
      productVariant: {
        findFirst: jest.fn(
          async (args: Row) =>
            store.variants.find(
              (v) => v.id === args.where.id && v.organizationId === args.where.product?.organizationId,
            ) ?? null,
        ),
        findMany: jest.fn(async (args: Row) =>
          store.variants
            .filter(
              (v) => args.where.id.in.includes(v.id) && v.organizationId === args.where.product?.organizationId,
            )
            .map(({ organizationId: _org, productName, ...variant }) =>
              args.include?.product ? { ...variant, product: { name: productName } } : variant,
            ),
        ),
      },
      channelListing: {
        findFirst: jest.fn(async (args: Row) => {
          const { channelConnectionId, externalSku } = args.where;
          return (
            store.listings.find(
              (l) =>
                l.channelConnectionId === channelConnectionId &&
                (externalSku.mode === 'insensitive'
                  ? l.externalSku.toLowerCase() === externalSku.equals.toLowerCase()
                  : l.externalSku === externalSku.equals),
            ) ?? null
          );
        }),
        upsert: jest.fn(async (args: Row) => {
          const key = args.where.channelConnectionId_externalSku;
          const found = args.where.id
            ? store.listings.find((l) => l.id === args.where.id)
            : store.listings.find(
                (l) => l.channelConnectionId === key.channelConnectionId && l.externalSku === key.externalSku,
              );
          if (found) return Object.assign(found, args.update);
          const row = { id: `listing-${++seq}`, ...args.create };
          store.listings.push(row);
          return row;
        }),
      },
    };
  }

  beforeAll(async () => {
    prisma = createPrisma();
    sync = {
      getAdapter: jest.fn(() => ({
        exchangeAuthCode: jest.fn(async () => ({
          accessToken: 'plain-access',
          refreshToken: 'plain-refresh',
          expiresAt: new Date('2027-01-01T00:00:00.000Z'),
        })),
      })),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [ChannelsController],
      providers: [
        RolesGuard,
        { provide: PrismaService, useValue: prisma },
        { provide: CryptoService, useValue: { encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v } },
        { provide: ChannelSyncService, useValue: sync },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          ctx.switchToHttp().getRequest().user = {
            userId: 'owner',
            email: 'owner@example.com',
            organizationId: ORG,
            role: Role.OWNER,
          };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}/api`;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    seq = 0;
    store = {
      listings: [],
      variants: [
        { id: 'v-own', organizationId: ORG, sku: 'TEE-1', name: 'Tee', costPrice: 1000, productName: 'Shirt' },
        {
          id: 'v-foreign',
          organizationId: OTHER_ORG,
          sku: 'OTHER-1',
          name: 'Other',
          costPrice: 50000,
          productName: 'Foreign Product',
        },
      ],
    };
  });

  function call(method: string, urlPath: string, body?: Row) {
    return fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  describe('answers without token fields', () => {
    it('lists connections through the public select with listing counts and mapped products', async () => {
      const failedAt = new Date('2026-12-01T03:04:00.000Z');
      const refreshLog = (tokenExpiresAt: string) => ({
        status: SyncJobStatus.FAILED,
        errorMessage: 'Error',
        payload: { tokenExpiresAt },
        createdAt: failedAt,
      });
      prisma.channelConnection.findMany.mockImplementationOnce(async (args: Row) => [
        applySelect(
          connectionRow({
            syncJobLogs: [refreshLog('2027-01-01T00:00:00.000Z')],
            refreshTokenExpiresAt: new Date('2027-06-01T00:00:00.000Z'),
            lastAuthorizedAt: new Date('2026-12-01T00:00:00.000Z'),
          }),
          args.select,
        ),
        applySelect(
          connectionRow({ id: 'conn-b', syncJobLogs: [refreshLog('2026-12-31T00:00:00.000Z')] }),
          args.select,
        ),
      ]);
      const res = await call('GET', '/channels');
      expect(res.status).toBe(200);
      const [conn, refreshed] = await res.json();

      const args = prisma.channelConnection.findMany.mock.calls[0][0];
      expect(args.include).toBeUndefined();
      expect(args.select).toEqual({
        ...CONNECTION_PUBLIC_SELECT,
        refreshTokenExpiresAt: true,
        _count: { select: { listings: true } },
        listings: { orderBy: { createdAt: 'desc' } },
        syncJobLogs: {
          where: { organizationId: ORG, jobType: 'REFRESH_TOKEN' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 1,
          select: { status: true, errorMessage: true, payload: true, createdAt: true },
        },
      });
      expect(prisma.productVariant.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.productVariant.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['v-own'] }, product: { organizationId: ORG } },
        include: { product: { select: { name: true } } },
      });
      expect(conn.tokenRefreshFailure).toEqual({ errorMessage: 'Error', createdAt: failedAt.toISOString() });
      expect(refreshed.id).toBe('conn-b');
      expect(refreshed.tokenRefreshFailure).toBeNull();
      for (const item of [conn, refreshed]) {
        for (const key of [...TOKEN_KEYS, 'syncJobLogs', 'payload', 'refreshTokenExpiresAt', 'lastAuthorizedAt']) {
          expect(item).not.toHaveProperty(key);
        }
        expect(item.authorizationEndsAt).toBeNull();
      }
      expect(conn).toMatchObject({
        id: 'conn-a',
        channel: SalesChannel.SHOPEE,
        shopId: 'shop-a',
        shopName: 'Shop A',
        status: ConnectionStatus.CONNECTED,
        isSandbox: true,
        tokenExpiresAt: '2027-01-01T00:00:00.000Z',
        lastSyncedAt: '2026-06-01T00:00:00.000Z',
        _count: { listings: 1 },
        listings: [
          expect.objectContaining({
            variantId: 'v-own',
            variant: expect.objectContaining({ id: 'v-own', sku: 'TEE-1', product: { name: 'Shirt' } }),
          }),
        ],
      });
      for (const item of [conn, refreshed]) {
        for (const listing of item.listings) expect(listing.variant.product).not.toHaveProperty('organizationId');
      }
    });

    it('answers the authorization end only for a live connected TikTok shop ending within 30 days', async () => {
      const inTenDays = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
      const inThirtyOneDays = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000);
      const tiktok = { channel: SalesChannel.TIKTOK_SHOP, isSandbox: false, status: ConnectionStatus.CONNECTED };
      prisma.channelConnection.findMany.mockImplementationOnce(async (args: Row) =>
        [
          connectionRow({ ...tiktok, id: 'tt-soon', refreshTokenExpiresAt: inTenDays }),
          connectionRow({ ...tiktok, id: 'tt-later', refreshTokenExpiresAt: inThirtyOneDays }),
          connectionRow({ ...tiktok, id: 'tt-sandbox', isSandbox: true, refreshTokenExpiresAt: inTenDays }),
          connectionRow({ id: 'shopee-soon', isSandbox: false, refreshTokenExpiresAt: inTenDays }),
        ].map((row) => applySelect(row, args.select)),
      );

      const res = await call('GET', '/channels');
      expect(res.status).toBe(200);
      const items = await res.json();

      expect(items.map((item: Row) => [item.id, item.authorizationEndsAt])).toEqual([
        ['tt-soon', inTenDays.toISOString()],
        ['tt-later', null],
        ['tt-sandbox', null],
        ['shopee-soon', null],
      ]);
      for (const item of items) {
        for (const key of [...TOKEN_KEYS, 'refreshTokenExpiresAt']) expect(item).not.toHaveProperty(key);
      }
    });

    it('answers a listing whose variant belongs to another organization without that variant or product', async () => {
      prisma.channelConnection.findMany.mockImplementationOnce(async (args: Row) => [
        applySelect(
          connectionRow({
            _count: { listings: 2 },
            listings: [
              { id: 'listing-own', externalSku: 'TEE-1', externalItemId: 'item-own', variantId: 'v-own' },
              { id: 'listing-foreign', externalSku: 'STALE-1', externalItemId: 'item-foreign', variantId: 'v-foreign' },
            ],
          }),
          args.select,
        ),
      ]);
      const res = await call('GET', '/channels');
      expect(res.status).toBe(200);
      const text = await res.text();
      const [conn] = JSON.parse(text);

      expect(conn._count).toEqual({ listings: 2 });
      expect(conn.listings).toHaveLength(2);
      const [own, foreign] = conn.listings;
      expect(own.id).toBe('listing-own');
      expect(own.variant.product).toEqual({ name: 'Shirt' });
      expect(own.variant.sku).toBe('TEE-1');
      expect(own.variantId).toBe('v-own');
      expect(foreign).toEqual({
        id: 'listing-foreign',
        externalSku: 'STALE-1',
        externalItemId: 'item-foreign',
        variantId: null,
        variant: null,
      });
      expect(prisma.productVariant.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.productVariant.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['v-own', 'v-foreign'] }, product: { organizationId: ORG } },
        include: { product: { select: { name: true } } },
      });
      for (const leaked of ['Foreign Product', 'OTHER-1', '50000', 'v-foreign', OTHER_ORG]) {
        expect(text).not.toContain(leaked);
      }
      for (const key of [...TOKEN_KEYS, 'syncJobLogs', 'payload']) expect(conn).not.toHaveProperty(key);
      expect(conn.tokenRefreshFailure).toBeNull();
    });

    it('does not read variants when no connection lists a listing', async () => {
      prisma.channelConnection.findMany.mockImplementationOnce(async (args: Row) => [
        applySelect(connectionRow({ _count: { listings: 0 }, listings: [] }), args.select),
      ]);
      const res = await call('GET', '/channels');
      expect(res.status).toBe(200);
      const [conn] = await res.json();

      expect(conn.listings).toEqual([]);
      expect(prisma.productVariant.findMany).not.toHaveBeenCalled();
    });

    it('connects a shop and answers the public fields only', async () => {
      const res = await call('POST', '/channels/connect', {
        channel: SalesChannel.SHOPEE,
        shopId: 'shop-new',
        shopName: 'New',
        isSandbox: true,
      });
      expect(res.status).toBe(201);
      const conn = await res.json();

      expect(prisma.channelConnection.upsert.mock.calls[0][0].select).toEqual(CONNECTION_PUBLIC_SELECT);
      expect(prisma.channelConnection.upsert.mock.calls[0][0].update).not.toHaveProperty('lastAuthorizedAt');
      expect(prisma.channelConnection.upsert.mock.calls[0][0].create).not.toHaveProperty('lastAuthorizedAt');
      for (const key of [...TOKEN_KEYS, 'organizationId']) expect(conn).not.toHaveProperty(key);
      expect(conn).toMatchObject({
        id: 'conn-new',
        channel: SalesChannel.SHOPEE,
        shopId: 'shop-new',
        shopName: 'New',
        status: ConnectionStatus.CONNECTED,
        isSandbox: true,
        tokenExpiresAt: '2027-01-01T00:00:00.000Z',
        lastSyncedAt: '2026-06-01T00:00:00.000Z',
      });
      expect(JSON.stringify(conn)).not.toContain('plain-access');
    });

    it('answers 409 when the connection write hits the unique shop key', async () => {
      prisma.channelConnection.upsert.mockRejectedValueOnce(uniqueError());
      const res = await call('POST', '/channels/connect', {
        channel: SalesChannel.SHOPEE,
        shopId: 'shop-race',
        shopName: 'Race',
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.message).toBe(HELD_MESSAGE);
      expect(JSON.stringify(body)).not.toMatch(/accessToken|refreshToken|enc:/);
    });

    it('does not turn another write error into 409', async () => {
      prisma.channelConnection.upsert.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Foreign key failed', { code: 'P2003', clientVersion: 'test' }),
      );
      const res = await call('POST', '/channels/connect', {
        channel: SalesChannel.SHOPEE,
        shopId: 'shop-fk',
        shopName: 'Fk',
      });
      expect(res.status).toBe(500);
    });

    describe('a TikTok shop', () => {
      function tiktokAdapter() {
        return {
          sandboxConnectTokens: jest.fn((shopId: string) => ({
            accessToken: 'tt_access_sandbox',
            refreshToken: 'tt_refresh_sandbox',
            expiresAt: new Date('2027-01-01T00:00:00.000Z'),
            shopId,
            shopName: `TikTok Shop #${shopId}`,
          })),
          exchangeAuthCode: jest.fn(async () => {
            throw new Error('exchangeAuthCode must not be called for a sandbox TikTok shop');
          }),
        };
      }

      it.each([
        ['isSandbox true', { isSandbox: true }],
        ['isSandbox missing', {}],
      ])('writes a sandbox shop with the adapter sandbox tokens (%s)', async (_label, extra) => {
        const adapter = tiktokAdapter();
        sync.getAdapter.mockImplementationOnce(() => adapter);
        const res = await call('POST', '/channels/connect', {
          channel: SalesChannel.TIKTOK_SHOP,
          shopId: 'tt-shop',
          shopName: 'TikTok sandbox',
          ...extra,
        });

        expect(res.status).toBe(201);
        expect(sync.getAdapter).toHaveBeenCalledWith(SalesChannel.TIKTOK_SHOP);
        expect(adapter.sandboxConnectTokens).toHaveBeenCalledWith('tt-shop');
        expect(adapter.exchangeAuthCode).not.toHaveBeenCalled();
        const args = prisma.channelConnection.upsert.mock.calls[0][0];
        for (const part of [args.update, args.create]) {
          expect(part).toMatchObject({
            isSandbox: true,
            accessTokenEnc: 'enc:tt_access_sandbox',
            refreshTokenEnc: 'enc:tt_refresh_sandbox',
          });
          expect(part).not.toHaveProperty('refreshTokenExpiresAt');
          expect(part).not.toHaveProperty('lastAuthorizedAt');
        }
        expect(JSON.stringify(await res.json())).not.toContain('tt_access_sandbox');
      });

      it('refuses a live shop before reading or writing the database', async () => {
        const res = await call('POST', '/channels/connect', {
          channel: SalesChannel.TIKTOK_SHOP,
          shopId: 'tt-live',
          shopName: 'TikTok live',
          isSandbox: false,
        });

        expect(res.status).toBe(400);
        expect((await res.json()).message).toBe('Live TikTok shops are connected with Connect TikTok Shop');
        expect(sync.getAdapter).not.toHaveBeenCalled();
        expect(prisma.channelConnection.findFirst).not.toHaveBeenCalled();
        expect(prisma.channelConnection.upsert).not.toHaveBeenCalled();
      });

      it('keeps exchanging the code for a Shopee shop', async () => {
        const res = await call('POST', '/channels/connect', {
          channel: SalesChannel.SHOPEE,
          shopId: 'shop-exchange',
          shopName: 'Shopee',
          isSandbox: true,
        });

        expect(res.status).toBe(201);
        const adapter = sync.getAdapter.mock.results[0].value;
        expect(adapter.exchangeAuthCode).toHaveBeenCalledWith('sandbox_code', 'shop-exchange');
      });
    });
  });

  describe('mapping a listing', () => {
    it.each([
      ['unknown', 'v-missing'],
      ['of another organization', 'v-foreign'],
    ])('answers 400 for a variant %s and writes nothing', async (_label, variantId) => {
      const res = await call('POST', '/channels/conn-a/listings', {
        variantId,
        externalItemId: 'item-1',
        externalSku: 'TEE-1',
      });
      expect(res.status).toBe(400);
      expect((await res.json()).message).toBe('Product variant not found');
      expect(prisma.productVariant.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: variantId, product: { organizationId: ORG } } }),
      );
      expect(prisma.channelListing.upsert).not.toHaveBeenCalled();
      expect(store.listings).toEqual([]);
    });

    it('updates the listing whose SKU matches ignoring case and spaces and keeps its SKU', async () => {
      store.listings.push({
        id: 'l-imported',
        channelConnectionId: 'conn-a',
        externalSku: 'abc-1',
        variantId: 'v-old',
        externalItemId: 'old-item',
        externalModelId: null,
        externalName: null,
      });

      const res = await call('POST', '/channels/conn-a/listings', {
        variantId: 'v-own',
        externalItemId: 'item-9',
        externalModelId: 'model-9',
        externalSku: ' ABC-1 ',
        externalName: 'Tee ABC',
      });

      expect(res.status).toBe(201);
      expect(store.listings).toEqual([
        {
          id: 'l-imported',
          channelConnectionId: 'conn-a',
          externalSku: 'abc-1',
          variantId: 'v-own',
          externalItemId: 'item-9',
          externalModelId: 'model-9',
          externalName: 'Tee ABC',
        },
      ]);
      expect(prisma.channelListing.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { channelConnectionId: 'conn-a', externalSku: { equals: 'ABC-1', mode: 'insensitive' } },
        }),
      );
      expect(prisma.channelListing.upsert.mock.calls[0][0].update).not.toHaveProperty('externalSku');
    });

    it('creates one listing with the trimmed uppercased SKU when none matches', async () => {
      const res = await call('POST', '/channels/conn-a/listings', {
        variantId: 'v-own',
        externalItemId: 'item-2',
        externalSku: ' tee-blk-m ',
      });
      expect(res.status).toBe(201);
      expect(store.listings).toEqual([
        expect.objectContaining({ channelConnectionId: 'conn-a', variantId: 'v-own', externalSku: 'TEE-BLK-M' }),
      ]);
    });
  });
});

describe('Shopee callback', () => {
  function createService(upsertError: unknown) {
    const prisma = {
      channelConnection: {
        findFirst: jest.fn(async () => null),
        upsert: jest.fn(async () => {
          throw upsertError;
        }),
      },
    };
    const store = {
      getdel: jest.fn(async () => JSON.stringify({ organizationId: ORG, userId: 'owner' })),
    };
    const shopee = {
      client: { isConfigured: true },
      exchangeAuthCode: jest.fn(async () => ({
        accessToken: 'plain-access',
        refreshToken: 'plain-refresh',
        expiresAt: new Date('2027-01-01T00:00:00.000Z'),
      })),
      getShopName: jest.fn(async () => 'Live shop'),
    };
    const service = new ShopeeOAuthService(
      prisma as any,
      { encrypt: (v: string) => `enc:${v}` } as any,
      shopee as any,
      { client: Promise.resolve(store) } as any,
    );
    const user = { userId: 'owner', email: 'owner@example.com', organizationId: ORG, role: Role.OWNER };
    return service.completeCallback(user, { code: 'code', shopId: '777', state: 'state' });
  }

  it('answers 409 when the connection write hits the unique shop key', async () => {
    const error = await createService(uniqueError()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictException);
    const response = (error as ConflictException).getResponse();
    expect(response).toMatchObject({ statusCode: 409, message: HELD_MESSAGE });
    expect(JSON.stringify(response)).not.toMatch(/accessToken|refreshToken|enc:/);
  });

  it('rethrows another write error unchanged', async () => {
    const failure = new Error('connection lost');
    await expect(createService(failure)).rejects.toBe(failure);
  });
});

describe('JWT secret', () => {
  const SECRET_16 = 'abcdefghijklmnop';
  const SECRET_31 = 'abcdefghijklmnopqrstuvwxyz01234';
  const SECRET_32 = 'abcdefghijklmnopqrstuvwxyz012345';
  const LENGTH_MESSAGE = 'JWT_SECRET must be at least 32 characters when Shopee credentials are set';
  const SHORT_LABEL = '31 characters with a Shopee partner id';
  const PADDED_SHORT_LABEL = '31 characters padded with spaces to 40 and a Shopee partner key';
  const PRODUCTION_SHOPEE_SHORT_LABEL = '31 characters in production with a Shopee partner id';
  const PRODUCTION_LENGTH_MESSAGE = 'JWT_SECRET must be at least 32 characters when NODE_ENV=production';
  const PRODUCTION_SHORT_LABEL = '16 characters in production without Shopee credentials';
  const PRODUCTION_PADDED_SHORT_LABEL = '31 characters padded with spaces to 40 in production without Shopee credentials';
  const PRODUCTION_SPACED_SHORT_LABEL = '16 characters with NODE_ENV " Production " without Shopee credentials';
  const TIKTOK_LENGTH_MESSAGE = 'JWT_SECRET must be at least 32 characters when TikTok Shop credentials are set';
  const SECRET_MESSAGE = 'JWT_SECRET must be set to a secret value';
  const TIKTOK_SHORT_LABEL = '31 characters with a TikTok app key and secret';
  const TIKTOK_SECRET_SHORT_LABEL = '31 characters with only a TikTok app secret';
  const TIKTOK_SHOPEE_SHORT_LABEL = '31 characters with TikTok and Shopee credentials';
  const TIKTOK_EXAMPLE_LABEL = 'the example value with a TikTok app key and secret';
  const TIKTOK_SPACED_EXAMPLE_LABEL = 'the example value with surrounding spaces and a TikTok app key';
  const REFUSED: [string, Record<string, string | undefined>][] = [
    ['unset', {}],
    ['empty', { JWT_SECRET: '' }],
    ['blank', { JWT_SECRET: '   ' }],
    ['the former built-in default', { JWT_SECRET: FORMER_DEFAULT }],
    ['the example value with a Shopee partner id', { JWT_SECRET: EXAMPLE_SECRET, SHOPEE_PARTNER_ID: '123' }],
    ['the example value with a Shopee partner key', { JWT_SECRET: EXAMPLE_SECRET, SHOPEE_PARTNER_KEY: 'k' }],
    ['the former built-in default with surrounding whitespace', { JWT_SECRET: `  ${FORMER_DEFAULT}	
` }],
    [
      'the example value with surrounding spaces and a Shopee partner id',
      { JWT_SECRET: `  ${EXAMPLE_SECRET}  `, SHOPEE_PARTNER_ID: '123' },
    ],
    [SHORT_LABEL, { JWT_SECRET: SECRET_31, SHOPEE_PARTNER_ID: '123' }],
    [PADDED_SHORT_LABEL, { JWT_SECRET: `${' '.repeat(4)}${SECRET_31}${' '.repeat(5)}`, SHOPEE_PARTNER_KEY: 'k' }],
    [PRODUCTION_SHOPEE_SHORT_LABEL, { JWT_SECRET: SECRET_31, SHOPEE_PARTNER_ID: '123', NODE_ENV: 'production' }],
    [PRODUCTION_SHORT_LABEL, { JWT_SECRET: SECRET_16, NODE_ENV: 'production' }],
    [
      PRODUCTION_PADDED_SHORT_LABEL,
      { JWT_SECRET: `${' '.repeat(4)}${SECRET_31}${' '.repeat(5)}`, NODE_ENV: 'production', SHOPEE_PARTNER_ID: ' ' },
    ],
    [PRODUCTION_SPACED_SHORT_LABEL, { JWT_SECRET: SECRET_16, NODE_ENV: ' Production ' }],
    ['the example value in production without Shopee credentials', { JWT_SECRET: EXAMPLE_SECRET, NODE_ENV: 'production' }],
    [
      'the example value with surrounding spaces in production without Shopee credentials',
      { JWT_SECRET: `  ${EXAMPLE_SECRET}  `, NODE_ENV: 'production' },
    ],
    ['blank in production', { JWT_SECRET: '   ', NODE_ENV: 'production' }],
    ['the former built-in default in production', { JWT_SECRET: FORMER_DEFAULT, NODE_ENV: 'production' }],
    [TIKTOK_EXAMPLE_LABEL, { JWT_SECRET: EXAMPLE_SECRET, TIKTOK_APP_KEY: 'tt-key', TIKTOK_APP_SECRET: 'tt-secret' }],
    [TIKTOK_SPACED_EXAMPLE_LABEL, { JWT_SECRET: `  ${EXAMPLE_SECRET}  `, TIKTOK_APP_KEY: ' tt-key ' }],
    [TIKTOK_SHORT_LABEL, { JWT_SECRET: SECRET_31, TIKTOK_APP_KEY: 'tt-key', TIKTOK_APP_SECRET: 'tt-secret' }],
    [TIKTOK_SECRET_SHORT_LABEL, { JWT_SECRET: SECRET_31, TIKTOK_APP_KEY: ' ', TIKTOK_APP_SECRET: 'tt-secret' }],
    [
      TIKTOK_SHOPEE_SHORT_LABEL,
      { JWT_SECRET: SECRET_31, TIKTOK_APP_KEY: 'tt-key', TIKTOK_APP_SECRET: 'tt-secret', SHOPEE_PARTNER_ID: '123' },
    ],
  ];
  const TOO_SHORT = new Set([SHORT_LABEL, PADDED_SHORT_LABEL, PRODUCTION_SHOPEE_SHORT_LABEL, TIKTOK_SHOPEE_SHORT_LABEL]);
  const TOO_SHORT_WITH_TIKTOK = new Set([TIKTOK_SHORT_LABEL, TIKTOK_SECRET_SHORT_LABEL]);
  const EXAMPLE_WITH_TIKTOK = new Set([TIKTOK_EXAMPLE_LABEL, TIKTOK_SPACED_EXAMPLE_LABEL]);
  const TOO_SHORT_IN_PRODUCTION = new Set([
    PRODUCTION_SHORT_LABEL,
    PRODUCTION_PADDED_SHORT_LABEL,
    PRODUCTION_SPACED_SHORT_LABEL,
  ]);
  const ACCEPTED: [string, Record<string, string | undefined>, string][] = [
    [
      'a 32-character secret with surrounding spaces and a Shopee partner id',
      { JWT_SECRET: ` ${SECRET_32} `, SHOPEE_PARTNER_ID: '123' },
      ` ${SECRET_32} `,
    ],
    ['exactly 32 characters with a Shopee partner key', { JWT_SECRET: SECRET_32, SHOPEE_PARTNER_KEY: 'k' }, SECRET_32],
    ['a 16-character secret without Shopee credentials', { JWT_SECRET: SECRET_16 }, SECRET_16],
    ['the example value without Shopee credentials', { JWT_SECRET: EXAMPLE_SECRET, SHOPEE_PARTNER_ID: ' ' }, EXAMPLE_SECRET],
    ['exactly 32 characters in production', { JWT_SECRET: SECRET_32, NODE_ENV: 'production' }, SECRET_32],
    [
      'a 32-character secret with surrounding spaces in production',
      { JWT_SECRET: ` ${SECRET_32} `, NODE_ENV: 'production' },
      ` ${SECRET_32} `,
    ],
    ['a 16-character secret in development', { JWT_SECRET: SECRET_16, NODE_ENV: 'development' }, SECRET_16],
    ['a 16-character secret in test', { JWT_SECRET: SECRET_16, NODE_ENV: 'test' }, SECRET_16],
    ['the example value in development', { JWT_SECRET: EXAMPLE_SECRET, NODE_ENV: 'development' }, EXAMPLE_SECRET],
    [
      'the example value in test with a blank Shopee partner key',
      { JWT_SECRET: EXAMPLE_SECRET, NODE_ENV: 'test', SHOPEE_PARTNER_KEY: '' },
      EXAMPLE_SECRET,
    ],
    [
      'exactly 32 characters with a TikTok app key and secret',
      { JWT_SECRET: SECRET_32, TIKTOK_APP_KEY: 'tt-key', TIKTOK_APP_SECRET: 'tt-secret' },
      SECRET_32,
    ],
    [
      'the example value with blank TikTok credentials',
      { JWT_SECRET: EXAMPLE_SECRET, TIKTOK_APP_KEY: ' ', TIKTOK_APP_SECRET: '' },
      EXAMPLE_SECRET,
    ],
    [
      'a 16-character secret with blank TikTok credentials',
      { JWT_SECRET: SECRET_16, TIKTOK_APP_KEY: '', TIKTOK_APP_SECRET: '  ' },
      SECRET_16,
    ],
  ];

  function expectSecretFreeMessage(error: unknown, values: Record<string, string | undefined>) {
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('JWT_SECRET');
    const trimmed = values.JWT_SECRET?.trim();
    if (trimmed) {
      expect(message).not.toContain(values.JWT_SECRET);
      expect(message).not.toContain(trimmed);
    }
    return message;
  }

  function expectRefused(build: () => unknown, values: Record<string, string | undefined>) {
    let error: unknown;
    try {
      build();
    } catch (e) {
      error = e;
    }
    return expectSecretFreeMessage(error, values);
  }

  async function compileAuthModule(values: Record<string, string | undefined>) {
    @Global()
    @Module({
      providers: [
        { provide: ConfigService, useValue: configOf(values) },
        { provide: PrismaService, useValue: {} },
      ],
      exports: [ConfigService, PrismaService],
    })
    class TestGlobals {}

    return Test.createTestingModule({ imports: [TestGlobals, AuthModule] })
      .overrideProvider(JwtStrategy)
      .useValue({})
      .overrideProvider(LoginThrottleService)
      .useValue({})
      .compile();
  }

  it.each(REFUSED)('refuses a secret that is %s', (label, values) => {
    const messages = [
      expectRefused(() => resolveJwtSecret(configOf(values)), values),
      expectRefused(() => new JwtStrategy(configOf(values)), values),
    ];
    if (TOO_SHORT.has(label)) for (const message of messages) expect(message).toBe(LENGTH_MESSAGE);
    if (TOO_SHORT_IN_PRODUCTION.has(label)) for (const message of messages) expect(message).toBe(PRODUCTION_LENGTH_MESSAGE);
    if (TOO_SHORT_WITH_TIKTOK.has(label)) for (const message of messages) expect(message).toBe(TIKTOK_LENGTH_MESSAGE);
    if (EXAMPLE_WITH_TIKTOK.has(label)) for (const message of messages) expect(message).toBe(SECRET_MESSAGE);
  });

  it.each(REFUSED)('stops the JwtModule factory with a secret that is %s', async (label, values) => {
    const error = await compileAuthModule(values).catch((e: unknown) => e);
    const message = expectSecretFreeMessage(error, values);
    if (TOO_SHORT.has(label)) expect(message).toContain(LENGTH_MESSAGE);
    if (TOO_SHORT_IN_PRODUCTION.has(label)) expect(message).toContain(PRODUCTION_LENGTH_MESSAGE);
    if (TOO_SHORT_WITH_TIKTOK.has(label)) expect(message).toContain(TIKTOK_LENGTH_MESSAGE);
    if (EXAMPLE_WITH_TIKTOK.has(label)) expect(message).toContain(SECRET_MESSAGE);
  });

  it.each(ACCEPTED)('uses %s exactly as given', async (_label, values, secret) => {
    expect(resolveJwtSecret(configOf(values))).toBe(secret);
    expect(() => new JwtStrategy(configOf(values))).not.toThrow();

    const moduleRef = await compileAuthModule(values);
    const jwt = moduleRef.get(JwtService);
    const token = jwt.sign({ userId: 'u' });
    expect(jwt.verify(token, { secret })).toMatchObject({ userId: 'u' });
    expect(() => jwt.verify(token, { secret: `${secret}x` })).toThrow();
  });
});

describe('ENCRYPTION_KEY start check', () => {
  const EXAMPLE_KEY = 'dev-oms-aes256-encryption-secret-key-32bytes';
  const TIKTOK_MESSAGE = 'ENCRYPTION_KEY must be set to a secret value when TikTok Shop credentials are configured';
  const SHOPEE_MESSAGE = 'ENCRYPTION_KEY must be set to a secret value when Shopee credentials are configured';
  const KEYS: [string, Record<string, string | undefined>][] = [
    ['missing', {}],
    ['blank', { ENCRYPTION_KEY: '   ' }],
    ['the example value', { ENCRYPTION_KEY: EXAMPLE_KEY }],
    ['the example value with surrounding spaces', { ENCRYPTION_KEY: ` ${EXAMPLE_KEY} ` }],
  ];
  const TIKTOK_CREDENTIALS: [string, Record<string, string>][] = [
    ['a TikTok app key and secret', { TIKTOK_APP_KEY: 'tt-key', TIKTOK_APP_SECRET: 'tt-secret' }],
    ['only a TikTok app key', { TIKTOK_APP_KEY: ' tt-key ' }],
    ['only a TikTok app secret', { TIKTOK_APP_KEY: ' ', TIKTOK_APP_SECRET: 'tt-secret' }],
  ];

  function startError(values: Record<string, string | undefined>): Error {
    let error: unknown;
    try {
      new CryptoService(configOf(values));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }

  describe.each(TIKTOK_CREDENTIALS)('with %s', (_credentialsLabel, credentials) => {
    it.each(KEYS)('refuses a %s ENCRYPTION_KEY', (_label, key) => {
      const error = startError({ ...credentials, ...key });
      expect(error.message).toBe(TIKTOK_MESSAGE);
      for (const value of Object.values(credentials)) {
        if (value.trim()) expect(error.message).not.toContain(value.trim());
      }
    });

    it('keeps the Shopee message when Shopee credentials are also set', () => {
      expect(startError({ ...credentials, SHOPEE_PARTNER_ID: '123', ENCRYPTION_KEY: EXAMPLE_KEY }).message).toBe(
        SHOPEE_MESSAGE,
      );
    });

    it('round-trips a token with a secret ENCRYPTION_KEY', () => {
      const service = new CryptoService(configOf({ ...credentials, ENCRYPTION_KEY: 'unit-test-secret-key' }));
      expect(service.decrypt(service.encrypt('token-value'))).toBe('token-value');
    });
  });

  it('accepts the example ENCRYPTION_KEY with blank TikTok credentials', () => {
    const service = new CryptoService(configOf({ TIKTOK_APP_KEY: ' ', TIKTOK_APP_SECRET: '' }));
    expect(service.decrypt(service.encrypt('token-value'))).toBe('token-value');
  });
});

describe('SHOPEE_API_HOST', () => {
  it.each(['http://partner.example.com', 'partner.example.com', 'not a url'])('refuses %p', (host) => {
    let error: unknown;
    try {
      new ShopeeClient(configOf({ SHOPEE_API_HOST: host }));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('SHOPEE_API_HOST');
    expect((error as Error).message).not.toContain(host);
  });

  it('uses an https host without its trailing slash', () => {
    expect(new ShopeeClient(configOf({ SHOPEE_API_HOST: ' https://partner.example.com/ ' })).host).toBe(
      'https://partner.example.com',
    );
  });

  it('uses the SHOPEE_ENV host when empty', () => {
    expect(new ShopeeClient(configOf({ SHOPEE_API_HOST: '', SHOPEE_ENV: 'live' })).host).toBe(SHOPEE_LIVE_HOST);
    expect(new ShopeeClient(configOf({ SHOPEE_API_HOST: '  ' })).host).toBe(SHOPEE_TEST_HOST);
  });
});

describe('unique keys in the schema', () => {
  const schema = fs.readFileSync(path.join(__dirname, '../../../../packages/database/prisma/schema.prisma'), 'utf8');
  const model = (name: string) => {
    const match = schema.match(new RegExp(`^model ${name} \\{([\\s\\S]*?)^\\}`, 'm'));
    expect(match).not.toBeNull();
    return match![1];
  };

  it('keeps a shop once per channel next to the organization key', () => {
    const block = model('ChannelConnection');
    expect(block).toMatch(/^\s*@@unique\(\[channel, shopId\]\)\s*$/m);
    expect(block).toMatch(/^\s*@@unique\(\[organizationId, channel, shopId\]\)\s*$/m);
  });

  it('keeps a marketplace order once per organization and channel', () => {
    expect(model('Order')).toMatch(/^\s*@@unique\(\[organizationId, channel, externalOrderId\]\)\s*$/m);
  });
});

describe('job error text', () => {
  it.each([
    [buyerPrismaError(), 'Database error PrismaClientValidationError'],
    [
      new Prisma.PrismaClientKnownRequestError(`Unique failed for ${BUYER.phone}`, { code: 'P2002', clientVersion: 't' }),
      'Database error PrismaClientKnownRequestError P2002',
    ],
    [new TypeError(`Cannot read ${BUYER.phone}`), 'TypeError'],
    [new SyntaxError(`Unexpected token in ${BUYER.address}`), 'SyntaxError'],
    ['a string', 'Unknown error'],
    [{ message: BUYER.name }, 'Unknown error'],
    [null, 'Unknown error'],
  ])('keeps only the name of %p', (err, text) => {
    expect(safeErrorText(err)).toBe(text);
  });

  it.each([
    new Error('first line\nsecond line\r\nthird'),
    new ShopeeApiError('/api/v2/order/get_order_list', 'error_auth', 'Invalid\naccess'),
    new UnrecoverableError('Organization has\nno warehouse'),
  ])('keeps the message of %p on one line', (err) => {
    const text = safeErrorText(err);
    expect(text).not.toMatch(/[\r\n]/);
    expect(text).toBe(err.message.replace(/[\r\n]+/g, ' '));
  });

  it('cuts a kept message to 300 characters', () => {
    expect(safeErrorText(new Error('x'.repeat(400)))).toBe('x'.repeat(300));
  });

  describe('channel job catch paths', () => {
    const logged: string[] = [];
    beforeEach(() => {
      logged.length = 0;
      for (const level of ['log', 'warn', 'error'] as const) {
        jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
          logged.push(args.map(String).join(' '));
        });
      }
    });
    afterEach(() => jest.restoreAllMocks());

    function createSync() {
      const logs: Row[] = [{ id: 'log-1', status: SyncJobStatus.QUEUED }];
      const events: Row[] = [];
      const queue = { add: jest.fn(async (_name: string, _data: Row, opts: Row) => ({ id: opts?.jobId })) };
      const prisma = {
        syncJobLog: {
          update: jest.fn(async ({ where, data }: Row) => Object.assign(logs.find((l) => l.id === where.id)!, data)),
        },
        channelConnection: {
          findUniqueOrThrow: jest.fn(async () => connectionRow({ isSandbox: false, lastSyncedAt: null })),
          findFirst: jest.fn(async ({ where }: Row) =>
            where.id === 'conn-a' && where.organizationId === ORG ? connectionRow({ isSandbox: false }) : null,
          ),
        },
        channelListing: { findMany: jest.fn(async () => Promise.reject(buyerPrismaError())) },
        webhookEvent: {
          findUnique: jest.fn(async ({ where }: Row) => events.find((e) => e.id === where.id) ?? null),
          update: jest.fn(async ({ where, data }: Row) => Object.assign(events.find((e) => e.id === where.id)!, data)),
        },
      };
      const shopee = {
        fetchRecentOrders: jest.fn(async () => Promise.reject(buyerPrismaError())),
        normalizeWebhookPayload: jest.fn(() => {
          throw buyerPrismaError();
        }),
      };
      const service = new ChannelSyncService(
        prisma as any,
        { decrypt: () => 'plain' } as any,
        shopee as any,
        {} as any,
        {} as any,
        queue as any,
      );
      return { service, logs, events, prisma, queue };
    }

    function expectNoBuyerData(texts: unknown[]) {
      const joined = [...texts, ...logged].map(String).join('\n');
      for (const secret of [BUYER.name, BUYER.phone, BUYER.address]) expect(joined).not.toContain(secret);
    }

    async function thrownBy(run: Promise<unknown>): Promise<Error> {
      const error = await run.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      return error as Error;
    }

    function expectSafeJobError(error: Error, stored: string) {
      expect(error).not.toBeInstanceOf(Prisma.PrismaClientValidationError);
      expect(error.name).toBe('Error');
      expect(error.message).toBe(stored);
      expectNoBuyerData([error.message, error.stack]);
    }

    it('stores and logs only the error name of a failed order sync', async () => {
      const { service, logs } = createSync();
      const error = await thrownBy(service.executeOrderSync('log-1', 'conn-a'));
      expect(logs[0]).toMatchObject({
        status: SyncJobStatus.FAILED,
        errorMessage: 'Database error PrismaClientValidationError',
      });
      expect(logged.join('\n')).toContain('Database error PrismaClientValidationError');
      expectNoBuyerData([logs[0].errorMessage]);
      expectSafeJobError(error, 'Database error PrismaClientValidationError');
    });

    it('stores and logs only the error name of a failed stock push', async () => {
      const { service, logs } = createSync();
      const error = await thrownBy(service.executeInventoryPush('log-1', ORG, 'conn-a'));
      expect(logs[0]).toMatchObject({
        status: SyncJobStatus.FAILED,
        errorMessage: 'Database error PrismaClientValidationError',
      });
      expectNoBuyerData([logs[0].errorMessage]);
      expectSafeJobError(error, 'Database error PrismaClientValidationError');
    });

    it('rethrows an UnrecoverableError of a failed stock push unchanged', async () => {
      const { service, logs, prisma } = createSync();
      const failure = new UnrecoverableError('Organization has no warehouse');
      prisma.channelListing.findMany.mockImplementationOnce(async () => Promise.reject(failure));
      await expect(service.executeInventoryPush('log-1', ORG, 'conn-a')).rejects.toBe(failure);
      expect(logs[0]).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: 'Organization has no warehouse' });
    });

    it('stores only the error name of a failed webhook event', async () => {
      const { service, events } = createSync();
      events.push({ id: 'evt-1', provider: SalesChannel.SHOPEE, shopId: 'shop-a', status: WebhookStatus.PENDING, payload: {} });
      const error = await thrownBy(service.executeWebhookEvent('evt-1'));
      expect(events[0]).toMatchObject({
        status: WebhookStatus.FAILED,
        errorMessage: 'Database error PrismaClientValidationError',
      });
      expectNoBuyerData([events[0].errorMessage]);
      expectSafeJobError(error, 'Database error PrismaClientValidationError');
    });

    describe('when the failure record cannot be written', () => {
      function buyerWriteError() {
        return new Prisma.PrismaClientKnownRequestError(
          `Record to update not found for ${BUYER.name}, ${BUYER.phone}, ${BUYER.address}`,
          { code: 'P2025', clientVersion: 'test' },
        );
      }

      function failRecordWrites(sync: ReturnType<typeof createSync>) {
        const { prisma, logs, events } = sync;
        prisma.syncJobLog.update.mockImplementation(async ({ where, data }: Row) => {
          if (data.status === SyncJobStatus.FAILED) throw buyerWriteError();
          return Object.assign(logs.find((l) => l.id === where.id)!, data);
        });
        prisma.webhookEvent.update.mockImplementation(async ({ where, data }: Row) => {
          if (data.status === WebhookStatus.FAILED) throw buyerWriteError();
          return Object.assign(events.find((e) => e.id === where.id)!, data);
        });
      }

      function automaticPushSync() {
        const sync = createSync();
        const { prisma } = sync;
        prisma.channelConnection.findFirst.mockImplementation(async ({ where }: Row) =>
          where.id === 'conn-a' && where.organizationId === ORG
            ? connectionRow({ isSandbox: false, autoPushStock: true })
            : null,
        );
        (prisma.channelListing.findMany as jest.Mock).mockImplementation(async () => [
          {
            id: 'listing-a',
            externalItemId: 'item-a',
            externalModelId: null,
            externalSku: 'TEE-1',
            lastPushedStock: null,
            variant: { inventoryLevels: [{ onHand: 3, reserved: 0 }] },
          },
        ]);
        (prisma as Row).syncJobLog.create = jest.fn(async () => {
          sync.logs.push({ id: 'log-auto', status: SyncJobStatus.RUNNING });
          return { id: 'log-auto' };
        });
        return sync;
      }

      function recordLines(subject: string): string[] {
        return logged.filter((line) => line.startsWith(`Could not record the failure of ${subject}`));
      }

      it('rejects a failed order sync with the safe error of its failure', async () => {
        const sync = createSync();
        failRecordWrites(sync);
        const error = await thrownBy(sync.service.executeOrderSync('log-1', 'conn-a'));
        expectSafeJobError(error, 'Database error PrismaClientValidationError');
        expect(recordLines('job log log-1')).toEqual([
          'Could not record the failure of job log log-1: PrismaClientKnownRequestError',
        ]);
        expect(logged.findIndex((l) => l.includes('Order sync failed (log-1)'))).toBeLessThan(
          logged.findIndex((l) => l.startsWith('Could not record')),
        );
        expectNoBuyerData([error.message, error.stack]);
      });

      it('rejects a failed stock push with the safe error of its failure', async () => {
        const sync = createSync();
        failRecordWrites(sync);
        const error = await thrownBy(sync.service.executeInventoryPush('log-1', ORG, 'conn-a'));
        expectSafeJobError(error, 'Database error PrismaClientValidationError');
        expect(recordLines('job log log-1')).toEqual([
          'Could not record the failure of job log log-1: PrismaClientKnownRequestError',
        ]);
        expectNoBuyerData([error.message, error.stack]);
      });

      it('rethrows the UnrecoverableError of a stock push unchanged', async () => {
        const sync = createSync();
        failRecordWrites(sync);
        const failure = new UnrecoverableError('Organization has no warehouse');
        sync.prisma.channelListing.findMany.mockImplementationOnce(async () => Promise.reject(failure));
        await expect(sync.service.executeInventoryPush('log-1', ORG, 'conn-a')).rejects.toBe(failure);
        expect(recordLines('job log log-1')).toHaveLength(1);
        expectNoBuyerData([]);
      });

      it('rejects a failed automatic stock push with the safe error of its failure', async () => {
        const sync = automaticPushSync();
        failRecordWrites(sync);
        const service = new ChannelSyncService(
          sync.prisma as any,
          { decrypt: () => 'plain' } as any,
          {
            client: { isConfigured: true },
            pushInventory: jest.fn(async () => Promise.reject(buyerPrismaError())),
          } as any,
          {} as any,
          {} as any,
          sync.queue as any,
        );
        const error = await thrownBy(service.executeAutomaticStockPush(ORG, 'conn-a'));
        expectSafeJobError(error, 'Database error PrismaClientValidationError');
        expect(recordLines('job log log-auto')).toEqual([
          'Could not record the failure of job log log-auto: PrismaClientKnownRequestError',
        ]);
        expectNoBuyerData([error.message, error.stack]);
      });

      it('rejects a failed webhook event with the safe error of its failure', async () => {
        const sync = createSync();
        failRecordWrites(sync);
        sync.events.push({ id: 'evt-1', provider: SalesChannel.SHOPEE, shopId: 'shop-a', status: WebhookStatus.PENDING, payload: {} });
        const error = await thrownBy(sync.service.executeWebhookEvent('evt-1'));
        expectSafeJobError(error, 'Database error PrismaClientValidationError');
        expect(recordLines('webhook event evt-1')).toEqual([
          'Could not record the failure of webhook event evt-1: PrismaClientKnownRequestError',
        ]);
        expectNoBuyerData([error.message, error.stack]);
      });
    });

    it('trims finished and failed webhook jobs', async () => {
      const { service, queue } = createSync();
      await service.enqueueWebhookProcessing('evt-1');
      expect(queue.add).toHaveBeenCalledWith(
        'process-webhook',
        { webhookEventId: 'evt-1' },
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: true,
          removeOnFail: 20,
          deduplication: { id: 'process-webhook-evt-1' },
        },
      );
    });
  });
});
