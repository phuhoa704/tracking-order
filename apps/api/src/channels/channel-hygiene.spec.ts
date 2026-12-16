import 'reflect-metadata';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { Queue, UnrecoverableError } from 'bullmq';
import { ConnectionStatus, OrderStatus, PaymentMethod, Prisma, SalesChannel } from '@oms/database';
import {
  SeedRefusal,
  parseSeedDemo,
  parseSeedOwner,
  seed,
  seedFailureText,
} from '../../../../packages/database/prisma/seed';
import { PrismaService } from '../prisma/prisma.module';
import { ShopeeApiError, ShopeeClient } from './adapters/shopee-client';
import { ShopeeOrderDetail, fetchShopeeOrders, normalizeShopeeOrder } from './adapters/shopee-orders';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { ChannelSyncService, safeErrorText, safeJobError } from './channel-sync.service';
import { WebhooksController, webhookBodyEventId } from './channels.controller';
import { CryptoService } from './crypto.service';
import { ShopeeTokenRefreshService } from './shopee-token-refresh.service';

type Row = Record<string, any>;

const PARTNER_KEY = 'test-partner-key-not-real';
const CREDENTIALS = { SHOPEE_PARTNER_ID: '2001234', SHOPEE_PARTNER_KEY: PARTNER_KEY };
const SHOP_ID = '88201944';
const REFRESH_PATH = '/api/v2/auth/access_token/get';
const DETAIL_PATH = '/api/v2/order/get_order_detail';
const LINE_BREAK = /[\r\n]/;
const EMPTY_OBJECT_BODY_ID = 'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';

function configOf(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
  } as unknown as ConfigService;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function loggedArgs(spy: jest.SpyInstance): string[] {
  return spy.mock.calls.flatMap((call) => call.map((arg: unknown) => String(arg)));
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Shopee error codes and messages stay on one line', () => {
  it('flattens control characters in the code and message of a Shopee error answer', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ error: 'error_auth\r\nFAKE LOG', message: 'bad\nline' }, 400));
    const client = new ShopeeClient(configOf(CREDENTIALS));

    const err = await client.refreshAccessToken('refresh-token-value', SHOP_ID).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ShopeeApiError);
    expect((err as ShopeeApiError).code).toBe('error_auth FAKE LOG');
    expect((err as ShopeeApiError).message).toBe(`Shopee ${REFRESH_PATH} failed: error_auth FAKE LOG bad line`);
    expect((err as ShopeeApiError).status).toBe(400);
  });

  it('turns each run of control characters into one space and trims', () => {
    const err = new ShopeeApiError('/p', 'x\ny', 'a\u0000\u001b\tb c ');

    expect(err.code).toBe('x y');
    expect(err.message).toBe('Shopee /p failed: x y a b c');
  });

  it('keeps codes and messages without control characters and still redacts secrets', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ error: 'error_param', message: 'refresh-token-value is invalid' }, 403));
    const client = new ShopeeClient(configOf(CREDENTIALS));

    const err = (await client.refreshAccessToken('refresh-token-value', SHOP_ID).catch((e: unknown) => e)) as ShopeeApiError;

    expect(err.code).toBe('error_param');
    expect(err.message).not.toContain('refresh-token-value');
    expect(err.message.startsWith(`Shopee ${REFRESH_PATH} failed: error_param `)).toBe(true);
    expect(new ShopeeApiError('/p', 'http_403', '').code).toBe('http_403');
  });
});

describe('Shopee token refresh log lines', () => {
  function build() {
    const rows: Row[] = [
      {
        id: 'conn-1',
        organizationId: 'org-a',
        channel: SalesChannel.SHOPEE,
        shopId: SHOP_ID,
        isSandbox: false,
        status: ConnectionStatus.CONNECTED,
        refreshTokenEnc: 'enc(refresh-token-value)',
        tokenExpiresAt: null,
      },
    ];
    const logs: Row[] = [];
    const prisma = {
      channelConnection: {
        findMany: jest.fn(async () => rows.map((row) => ({ ...row }))),
        updateMany: jest.fn(async (args: Row) => {
          Object.assign(rows[0], args.data);
          return { count: 1 };
        }),
      },
      syncJobLog: {
        create: jest.fn(async (args: Row) => {
          logs.push(args.data);
          return args.data;
        }),
      },
    };
    const crypto = { encrypt: jest.fn((v: string) => `enc(${v})`), decrypt: jest.fn((v: string) => v.slice(4, -1)) };
    const service = new ShopeeTokenRefreshService(
      prisma as unknown as PrismaService,
      crypto as unknown as CryptoService,
      new ShopeeAdapter(configOf(CREDENTIALS)),
      { upsertJobScheduler: jest.fn() } as unknown as Queue,
    );
    return { service, rows, logs };
  }

  it.each([
    ['refused', 400, 'Shopee refused the token refresh of connection conn-1: error_auth FAKE LOG'],
    ['temporary', 503, 'Shopee token refresh of connection conn-1 will retry: error_auth FAKE LOG'],
  ])('writes the %s warn line without CR or LF', async (_kind, status, line) => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ error: 'error_auth\r\nFAKE LOG', message: 'bad\nline' }, status));
    const { service, logs } = build();

    await service.refreshDueTokens();

    expect(warn).toHaveBeenCalledWith(line);
    for (const text of [...loggedArgs(warn), ...loggedArgs(error)]) {
      expect(text).not.toMatch(LINE_BREAK);
    }
    for (const log of logs) {
      expect(String(log.errorMessage)).not.toMatch(LINE_BREAK);
    }
  });
});

describe('Shopee order fetch warn lines', () => {
  function detail(sn: string, extra: Partial<ShopeeOrderDetail> = {}): ShopeeOrderDetail {
    return {
      order_sn: sn,
      order_status: 'READY_TO_SHIP',
      cod: true,
      currency: 'VND',
      total_amount: 230000,
      estimated_shipping_fee: 30000,
      recipient_address: { name: 'Buyer', phone: '0912345678', full_address: '12 Street' },
      item_list: [
        {
          item_id: 501,
          item_name: 'Shirt',
          model_sku: 'SHIRT-RED-L',
          model_name: 'Red / L',
          model_quantity_purchased: 2,
          model_original_price: 120000,
          model_discounted_price: 110000,
        },
      ],
      ...extra,
    };
  }

  it('prints order numbers, statuses and currencies with line breaks as one space', async () => {
    const skipped = detail('SP1\nINJECT', { order_status: 'X\r\nY' });
    const foreign = detail('SP2\nNEXT', { currency: 'US\nD' });
    const shopRequest = jest.fn(async (_method: string, path: string) => {
      if (path === DETAIL_PATH) return { response: { order_list: [skipped, foreign] } };
      return {
        response: {
          more: false,
          order_list: [{ order_sn: 'SP1\nINJECT' }, { order_sn: 'SP2\nNEXT' }, { order_sn: 'GONE\r\n3' }],
        },
      };
    });
    const warn = jest.fn();
    const logger = { warn, log: jest.fn(), error: jest.fn() } as unknown as Logger;

    const orders = await fetchShopeeOrders(
      { shopRequest } as unknown as ShopeeClient,
      'token',
      SHOP_ID,
      undefined,
      logger,
    );

    const lines = loggedArgs(warn as unknown as jest.SpyInstance);
    expect(lines).toEqual([
      'Skipped Shopee order SP1 INJECT status X Y: order status not mapped',
      'Shopee order SP2 NEXT status READY_TO_SHIP: currency US D is not VND',
      'Skipped Shopee order GONE 3: missing from the order detail answer',
    ]);
    for (const line of lines) expect(line).not.toMatch(LINE_BREAK);
    const expected = normalizeShopeeOrder(foreign);
    expect('order' in expected).toBe(true);
    expect(orders).toEqual([(expected as { order: unknown }).order]);
    expect(orders[0].externalOrderId).toBe('SP2\nNEXT');
  });
});

describe('channel job error text on one line', () => {
  const RAW = 'first\tsecond\u2028third\u001b[31mfourth\u0085fifth';
  const FLAT = 'first second third [31mfourth fifth';

  function withMessage<T extends Error>(err: T, message: string): T {
    return Object.assign(err, { message });
  }

  it.each([
    ['Error', new Error(RAW)],
    ['ShopeeApiError', withMessage(new ShopeeApiError('/p', 'code', 'm'), RAW)],
    ['UnrecoverableError', new UnrecoverableError(RAW)],
  ])('turns every run of control characters in a kept %s message into one space', (_name, err) => {
    expect(safeErrorText(err)).toBe(FLAT);
  });

  it('gives the job the same one-line text', () => {
    expect(safeJobError(new Error(RAW)).message).toBe(FLAT);
  });

  it('answers Unknown error for a message of only control characters', () => {
    expect(safeErrorText(new Error('\n\t\u2029'))).toBe('Unknown error');
  });

  it('flattens a long message before cutting it to 300 characters', () => {
    const message = 'x'.repeat(150) + '\t\t' + 'y'.repeat(248);

    expect(message).toHaveLength(400);
    expect(safeErrorText(new Error(message))).toBe('x'.repeat(150) + ' ' + 'y'.repeat(149));
  });

  it('flattens the name of another error type and the name and code of a Prisma error', () => {
    const typeError = Object.assign(new TypeError('secret detail'), { name: 'Bad\nName' });
    const prismaError = Object.assign(new Error('query args'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2\r\n002',
    });
    const controlOnlyName = Object.assign(new TypeError('secret detail'), { name: '\u0000\t' });

    expect(safeErrorText(typeError)).toBe('Bad Name');
    expect(safeErrorText(prismaError)).toBe('Database error PrismaClientKnownRequestError P2 002');
    expect(safeErrorText(controlOnlyName)).toBe('Unknown error');
  });
});

describe('webhook receive field coercion', () => {
  function build() {
    const created: Row[] = [];
    const prisma = {
      webhookEvent: {
        findUnique: jest.fn(async (args: Row): Promise<Row | null> => {
          const key = args.where.provider_externalEventId;
          return (
            created.find((row) => row.provider === key.provider && row.externalEventId === key.externalEventId) ?? null
          );
        }),
        create: jest.fn(async (args: Row) => {
          const row = { id: `evt-${created.length + 1}`, ...args.data };
          created.push(row);
          return row;
        }),
      },
    };
    const sync = {
      getAdapter: jest.fn(() => ({ verifyWebhookSignature: () => true })),
      queueReceivedWebhook: jest.fn(async () => undefined),
    };
    const controller = new WebhooksController(
      prisma as unknown as PrismaService,
      sync as unknown as ChannelSyncService,
    );
    const req = { rawBody: Buffer.from('{}') } as any;
    return { controller, created, req, prisma, sync };
  }

  const rawOf = (text: string) => ({ rawBody: Buffer.from(text) }) as any;
  const bodyId = (text: string) => `sha256:${createHash('sha256').update(Buffer.from(text)).digest('hex')}`;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(1_760_000_000_123);
  });

  it.each([
    ['an object', { a: 1 }],
    ['an array', ['x', 'y']],
    ['a boolean', true],
  ])('treats %s as a missing field', async (_kind, value) => {
    const { controller, created, req } = build();
    const body = { event_id: value, shop_id: value, type: value, data: { ordersn: value } };

    await controller.receiveShopee(req, body);

    expect(created[0]).toMatchObject({
      provider: SalesChannel.SHOPEE,
      externalEventId: EMPTY_OBJECT_BODY_ID,
      eventType: 'ORDER_EVENT',
      payload: body,
    });
    expect(created[0].shopId).toBeUndefined();
    expect(JSON.stringify(created[0].externalEventId + created[0].eventType)).not.toContain('[object');
  });

  it('takes the next field when the event id is not a scalar', async () => {
    const { controller, created, req } = build();

    await controller.receiveShopee(req, { event_id: { x: 1 }, msg_id: ['m'], data: { ordersn: 'SP-9' } });

    expect(created[0].externalEventId).toBe('SP-9');
  });

  it('stores numeric ids as text and line breaks as one space', async () => {
    const { controller, created, req } = build();
    const body = { event_id: 123, shop_id: 456, code: 3 };

    await controller.receiveShopee(req, body);
    await controller.receiveShopee(req, { event_id: 'E-1\nX', shop_id: ' 7\r\n8 ', type: 'ORDER\nSTATUS' });

    expect(created[0]).toMatchObject({ externalEventId: '123', shopId: '456', eventType: '3', payload: body });
    expect(created[1]).toMatchObject({ externalEventId: 'E-1 X', shopId: '7 8', eventType: 'ORDER STATUS' });
  });

  it('ids a body without an event id by the SHA-256 of its raw bytes, never the time', async () => {
    const { controller, created } = build();
    const shopee = '{"shop_id":1,"data":{"ordersn":""}}';
    const tiktok = '{"event_id":"","data":{"order_id":{"x":1}}}';
    const lazada = '{"msg_id":false,"data":[1]}';

    await controller.receiveShopee(rawOf(shopee), JSON.parse(shopee));
    await controller.receiveTikTok(rawOf(tiktok), JSON.parse(tiktok));
    await controller.receiveLazada(rawOf(lazada), JSON.parse(lazada));

    expect(created.map((row) => [row.provider, row.externalEventId])).toEqual([
      [SalesChannel.SHOPEE, bodyId(shopee)],
      [SalesChannel.TIKTOK_SHOP, bodyId(tiktok)],
      [SalesChannel.LAZADA, bodyId(lazada)],
    ]);
    for (const row of created) {
      expect(row.externalEventId).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(row.externalEventId).not.toContain('1760000000123');
    }
  });

  it('hashes the raw body bytes, and no body as empty bytes', () => {
    expect(webhookBodyEventId(Buffer.from('{}'))).toBe(EMPTY_OBJECT_BODY_ID);
    expect(webhookBodyEventId(undefined)).toBe(
      'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });

  it('stores the same raw body without an event id once and queues it once', async () => {
    const { controller, created, sync } = build();
    const raw = '{"shop_id":"7","data":{"status":"READY_TO_SHIP"}}';

    const first = await controller.receiveShopee(rawOf(raw), JSON.parse(raw));
    const second = await controller.receiveShopee(rawOf(raw), JSON.parse(raw));
    const other = await controller.receiveShopee(rawOf(`${raw} `), JSON.parse(raw));

    expect(first).toEqual({ ok: true, deduplicated: false, webhookEventId: 'evt-1' });
    expect(second).toEqual({ ok: true, deduplicated: true, webhookEventId: 'evt-1' });
    expect(other).toEqual({ ok: true, deduplicated: false, webhookEventId: 'evt-2' });
    expect(created).toHaveLength(2);
    expect(sync.queueReceivedWebhook.mock.calls).toEqual([['evt-1'], ['evt-2']]);
  });

  function uniqueKeyError() {
    return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
  }

  it('answers a unique-key race on the event write as deduplicated without queuing', async () => {
    const { controller, prisma, sync } = build();
    prisma.webhookEvent.create.mockRejectedValueOnce(uniqueKeyError());
    prisma.webhookEvent.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'evt-stored', provider: SalesChannel.SHOPEE, externalEventId: 'E-7' });

    const answer = await controller.receiveShopee(rawOf('{"event_id":"E-7"}'), { event_id: 'E-7' });

    expect(answer).toEqual({ ok: true, deduplicated: true, webhookEventId: 'evt-stored' });
    expect(prisma.webhookEvent.findUnique).toHaveBeenCalledTimes(2);
    expect(prisma.webhookEvent.findUnique).toHaveBeenLastCalledWith({
      where: { provider_externalEventId: { provider: SalesChannel.SHOPEE, externalEventId: 'E-7' } },
    });
    expect(sync.queueReceivedWebhook).not.toHaveBeenCalled();
  });

  it('rethrows the unique-key error unchanged when the re-read finds no event', async () => {
    const { controller, prisma, sync } = build();
    const raced = uniqueKeyError();
    prisma.webhookEvent.create.mockRejectedValueOnce(raced);

    const error = await controller
      .receiveShopee(rawOf('{"event_id":"E-8"}'), { event_id: 'E-8' })
      .catch((e: unknown) => e);

    expect(error).toBe(raced);
    expect(prisma.webhookEvent.findUnique).toHaveBeenCalledTimes(2);
    expect(sync.queueReceivedWebhook).not.toHaveBeenCalled();
  });

  it('rethrows another write error unchanged without a re-read', async () => {
    const { controller, prisma, sync } = build();
    const failure = new Prisma.PrismaClientKnownRequestError('Foreign key failed', {
      code: 'P2003',
      clientVersion: 'test',
    });
    prisma.webhookEvent.create.mockRejectedValueOnce(failure);

    const error = await controller
      .receiveShopee(rawOf('{"event_id":"E-9"}'), { event_id: 'E-9' })
      .catch((e: unknown) => e);

    expect(error).toBe(failure);
    expect(prisma.webhookEvent.findUnique).toHaveBeenCalledTimes(1);
    expect(sync.queueReceivedWebhook).not.toHaveBeenCalled();
  });

  it('applies the same coercion to TikTok Shop and Lazada', async () => {
    const { controller, created, req } = build();

    await controller.receiveTikTok(req, { event_id: { a: 1 }, shop_id: [1], data: { order_id: 'TT-1' } });
    await controller.receiveLazada(req, { msg_id: 99, shop_id: false });

    expect(created[0]).toMatchObject({
      provider: SalesChannel.TIKTOK_SHOP,
      externalEventId: EMPTY_OBJECT_BODY_ID,
      shopId: undefined,
    });
    expect(created[1]).toMatchObject({ provider: SalesChannel.LAZADA, externalEventId: '99', shopId: undefined });
  });
});

describe('Shopee webhook payload normalization', () => {
  const adapter = () => new ShopeeAdapter(configOf({}));

  function simulated(): Row {
    return {
      event_id: 'SIM-SHOPEE-1-12345',
      shop_id: SHOP_ID,
      data: {
        ordersn: 'SPW12345',
        status: 'READY_TO_SHIP',
        cod: true,
        recipient_name: 'Võ Hoàng Yến (Webhook)',
        recipient_phone: '0931234567',
        shipping_address: '72 Lê Thánh Tôn',
        province: 'TP. Hồ Chí Minh',
        district: 'Quận 1',
        ward: 'Phường Bến Nghé',
        shipping_fee: 22000,
        carrier_code: 'SPX',
        tracking_number: 'SPXVN12345',
        items: [{ sku: 'TEE-BLK-M', quantity: 1, unit_price: 289000 }],
      },
    };
  }

  function withData(data: Row, item: Row = {}): Row {
    const payload = simulated();
    return { ...payload, data: { ...payload.data, items: [{ ...payload.data.items[0], ...item }], ...data } };
  }

  it('normalizes the simulated webhook payload to the same order as before', () => {
    expect(adapter().normalizeWebhookPayload(simulated())).toEqual({
      externalOrderId: 'SPW12345',
      channel: SalesChannel.SHOPEE,
      status: OrderStatus.CONFIRMED,
      paymentMethod: PaymentMethod.COD,
      recipientName: 'Võ Hoàng Yến (Webhook)',
      recipientPhone: '0931234567',
      shippingAddress: '72 Lê Thánh Tôn',
      provinceName: 'TP. Hồ Chí Minh',
      districtName: 'Quận 1',
      wardName: 'Phường Bến Nghé',
      shippingFee: 22000,
      discountAmount: 0,
      carrierCode: 'SPX',
      trackingNumber: 'SPXVN12345',
      customerNote: undefined,
      items: [
        {
          externalSku: 'TEE-BLK-M',
          externalItemId: undefined,
          productName: 'Shopee Product',
          variantName: 'Default',
          quantity: 1,
          unitPrice: 289000,
        },
      ],
    });
  });

  it('reads string-or-number fields trimmed, identifiers on one line, and keeps the defaults', () => {
    const order = adapter().normalizeWebhookPayload({
      ordersn: 987,
      status: ' SHIPPED ',
      recipient_name: '  An  ',
      recipient_phone: '',
      shipping_address: null,
      carrier_code: 'GH\nN',
      tracking_number: ' T\r\n1 ',
      note: ' note ',
      items: [{ sku: 'SK\nU', item_id: 42, product_name: ' Hat ', quantity: '2', unit_price: '1000' }],
    });

    expect(order).toMatchObject({
      externalOrderId: '987',
      status: OrderStatus.SHIPPING,
      recipientName: 'An',
      recipientPhone: '0900000000',
      shippingAddress: 'Địa chỉ Shopee',
      provinceName: 'TP. Hồ Chí Minh',
      districtName: 'Quận 1',
      wardName: 'Phường Bến Nghé',
      shippingFee: 22000,
      discountAmount: 0,
      carrierCode: 'GH N',
      trackingNumber: 'T 1',
      customerNote: 'note',
      items: [{ externalSku: 'SK U', externalItemId: '42', productName: 'Hat', variantName: 'Default', quantity: 2, unitPrice: 1000 }],
    });
  });

  it('keeps money whole and not below 0 and defaults a missing quantity to 1', () => {
    const order = adapter().normalizeWebhookPayload(
      withData({ shipping_fee: '22000.4', discount_amount: -5 }, { quantity: undefined, unit_price: 1999.6 }),
    );

    expect(order).toMatchObject({ shippingFee: 22000, discountAmount: 0, items: [{ quantity: 1, unitPrice: 2000 }] });
  });

  it.each(['constructor', '__proto__', 'toString', 'NOT_A_STATUS', ''])('maps the status %p to New', (status) => {
    expect(adapter().normalizeWebhookPayload(withData({ status }))?.status).toBe(OrderStatus.NEW);
  });

  it.each([
    ['an object recipient name', withData({ recipient_name: { first: 'A' } })],
    ['an array recipient name', withData({ recipient_name: ['A'] })],
    ['an object ordersn', withData({ ordersn: { id: 1 } })],
    ['an array ordersn', withData({ ordersn: ['SP1'] })],
    ['an object status', withData({ status: { toString: 'x' } })],
    ['a boolean status', withData({ status: true })],
    ['a text shipping fee', withData({ shipping_fee: 'free' })],
    ['an object shipping fee', withData({ shipping_fee: {} })],
    ['a text unit price', withData({}, { unit_price: 'abc' })],
    ['a text quantity', withData({}, { quantity: 'two' })],
    ['a zero quantity', withData({}, { quantity: 0 })],
    ['a negative quantity', withData({}, { quantity: -3 })],
    ['a quantity that rounds below 1', withData({}, { quantity: 0.4 })],
    ['items that are an object', withData({ items: { sku: 'A' } })],
    ['empty items', withData({ items: [] })],
    ['a non-object item', { data: { ...simulated().data, items: ['TEE-BLK-M'] } }],
    ['no items', { data: { ...simulated().data, items: undefined } }],
    ['a data field that is an array', { data: [simulated().data] }],
  ])('does not import a payload with %s', (_kind, payload) => {
    expect(adapter().normalizeWebhookPayload(payload)).toBeNull();
  });

  it('treats null fields as missing', () => {
    const order = adapter().normalizeWebhookPayload(
      withData({ recipient_name: null, shipping_fee: null, status: null }, { quantity: null }),
    );

    expect(order).toMatchObject({
      recipientName: 'Khách Shopee',
      shippingFee: 22000,
      status: OrderStatus.NEW,
      items: [{ quantity: 1 }],
    });
  });
});

describe('seed failure output', () => {
  it('prints only the name and code of a Prisma error', () => {
    const err = Object.assign(
      new Error('Unique constraint failed on owner@example.com with hash $2a$10$abcdef'),
      { name: 'PrismaClientKnownRequestError', code: 'P2002' },
    );

    const line = seedFailureText(err);

    expect(line).toBe('Seed failed: PrismaClientKnownRequestError P2002');
    expect(line).not.toContain('owner@example.com');
  });

  it('prints a Prisma error without a code by name only', () => {
    const err = Object.assign(new Error("Can't reach database server at db.internal:5432"), {
      name: 'PrismaClientInitializationError',
    });

    expect(seedFailureText(err)).toBe('Seed failed: PrismaClientInitializationError');
  });

  it('prints other error types, plain errors included, by name and non-errors generically', () => {
    expect(seedFailureText(new TypeError('secret detail'))).toBe('Seed failed: TypeError');
    expect(seedFailureText(new Error('SEED_OWNER_EMAIL is required'))).toBe('Seed failed: Error');
    expect(seedFailureText('owner@example.com')).toBe('Seed failed');
  });

  it('never prints the message of a plain error it did not write', () => {
    const line = seedFailureText(new Error('connect ECONNREFUSED db.internal:5432 owner@example.com'));

    expect(line).toBe('Seed failed: Error');
    expect(line).not.toContain('db.internal');
    expect(line).not.toContain('owner@example.com');
  });

  it('prints by name an error that only carries the refusal name', () => {
    const err = Object.assign(new Error('owner@example.com'), { name: 'SeedRefusal' });

    expect(seedFailureText(err)).toBe('Seed failed: SeedRefusal');
  });

  const OWNER = { email: 'owner@example.com', password: 'a-long-owner-password' };

  function refusalOf(fn: () => unknown): unknown {
    try {
      fn();
    } catch (err) {
      return err;
    }
    throw new Error('expected a refusal');
  }

  it.each<[string, () => unknown, string]>([
    ['an unknown SEED_DEMO', () => parseSeedDemo('flase'), 'SEED_DEMO must be true or false'],
    [
      'missing owner options',
      () => parseSeedOwner({}),
      'SEED_OWNER_EMAIL and SEED_OWNER_PASSWORD are required when SEED_DEMO=false',
    ],
    [
      'the demo email as owner',
      () => parseSeedOwner({ SEED_OWNER_EMAIL: 'admin@oms.vn', SEED_OWNER_PASSWORD: OWNER.password }),
      'SEED_OWNER_EMAIL must be an email address other than admin@oms.vn',
    ],
    [
      'a short owner password',
      () => parseSeedOwner({ SEED_OWNER_EMAIL: OWNER.email, SEED_OWNER_PASSWORD: 'elevenchars' }),
      'SEED_OWNER_PASSWORD must be at least 12 characters and differ from the demo password and the owner email',
    ],
  ])('refuses %s with its own message and prints it unchanged', (_name, fn, message) => {
    const err = refusalOf(fn);

    expect(err).toBeInstanceOf(SeedRefusal);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(message);
    expect(seedFailureText(err)).toBe(message);
  });

  it.each<[string, Row | null, Row | null, string]>([
    [
      'an existing account with the owner email',
      { id: 'user-1' },
      null,
      'SEED_OWNER_EMAIL already belongs to an account; the clean seed never changes an existing account',
    ],
    [
      'an existing organization',
      null,
      { id: 'org-1' },
      'Organization saigon-commerce already exists; the clean seed needs an empty database',
    ],
  ])('refuses a clean seed over %s with its own message before any write', async (_name, user, org, message) => {
    const prisma = {
      user: { findUnique: jest.fn(async () => user) },
      organization: { findUnique: jest.fn(async () => org) },
    };

    const err = await seed(prisma as any, { demo: false, owner: OWNER }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SeedRefusal);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(message);
    expect(seedFailureText(err)).toBe(message);
  });

  it('throws only its own refusals and prints every failure through the failure text', () => {
    const source = readFileSync(resolve(__dirname, '../../../../packages/database/prisma/seed.ts'), 'utf8');
    const errorCalls = source.match(/console\.error\([^\n]*/g) ?? [];

    expect(source).not.toContain('new Error(');
    expect(errorCalls.length).toBeGreaterThan(0);
    for (const call of errorCalls) expect(call.startsWith('console.error(seedFailureText(')).toBe(true);
  });
});
