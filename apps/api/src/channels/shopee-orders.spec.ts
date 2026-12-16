import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { OrderStatus, PaymentMethod, SalesChannel } from '@oms/database';
import { ShopeeApiError } from './adapters/shopee-client';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { ShopeeOrderDetail, normalizeShopeeOrder } from './adapters/shopee-orders';

const PARTNER_KEY = 'test-partner-key-not-real';
const SHOP_ID = '88201944';
const TOKEN = 'live-access-token-not-real';
const NOW_MS = 1_760_000_000_123;
const NOW_S = Math.floor(NOW_MS / 1000);
const DAY = 86400;
const LIST = '/api/v2/order/get_order_list';
const DETAIL = '/api/v2/order/get_order_detail';
const BUYER = { name: 'Nguyen Van Buyer', phone: '0912345678', full_address: '12 Secret Street' };

function configOf(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
  } as unknown as ConfigService;
}

const CREDENTIALS = { SHOPEE_PARTNER_ID: '2001234', SHOPEE_PARTNER_KEY: PARTNER_KEY };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function detailOf(sn: string, extra: Partial<ShopeeOrderDetail> = {}): ShopeeOrderDetail {
  return {
    order_sn: sn,
    order_status: 'READY_TO_SHIP',
    cod: true,
    currency: 'VND',
    total_amount: 230000,
    estimated_shipping_fee: 30000,
    shipping_carrier: 'Nhanh',
    message_to_seller: 'Call first',
    recipient_address: { ...BUYER, state: 'Ha Noi', city: 'Cau Giay', district: 'Dich Vong' },
    item_list: [
      {
        item_id: 501,
        item_name: 'Shirt',
        item_sku: 'SHIRT',
        model_name: 'Red / L',
        model_sku: 'SHIRT-RED-L',
        model_quantity_purchased: 2,
        model_original_price: 120000,
        model_discounted_price: 110000,
      },
    ],
    ...extra,
  };
}

type ListPage = { sns: string[]; more?: boolean; next?: string };

describe('Shopee order fetch', () => {
  let fetchSpy: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let log: jest.SpyInstance;
  let pages: Record<string, ListPage>;
  let details: (sns: string[]) => ShopeeOrderDetail[];
  const adapter = () => new ShopeeAdapter(configOf(CREDENTIALS));

  const calls = (path: string) =>
    fetchSpy.mock.calls.map(([input]) => new URL(String(input))).filter((url) => url.pathname === path);

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    pages = {};
    details = (sns) => sns.map((sn) => detailOf(sn));
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      const q = url.searchParams;
      if (url.pathname === LIST) {
        const page = pages[`${q.get('time_from')}|${q.get('cursor')}`] ?? { sns: [] };
        return json({
          response: {
            more: page.more ?? false,
            next_cursor: page.next ?? '',
            order_list: page.sns.map((order_sn) => ({ order_sn })),
          },
        });
      }
      return json({ response: { order_list: details((q.get('order_sn_list') ?? '').split(',')) } });
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('requests the order list by update time from since to now through the signed shop request', async () => {
    const since = new Date((NOW_S - 3600) * 1000 + 999);
    pages[`${NOW_S - 3600}|`] = { sns: ['A1'] };
    const orders = await adapter().fetchRecentOrders(TOKEN, SHOP_ID, false, since);

    const [list] = calls(LIST);
    expect(Object.fromEntries(list.searchParams)).toMatchObject({
      access_token: TOKEN,
      shop_id: SHOP_ID,
      time_range_field: 'update_time',
      time_from: String(NOW_S - 3600),
      time_to: String(NOW_S),
      page_size: '100',
      cursor: '',
    });
    expect(list.searchParams.get('sign')).toMatch(/^[0-9a-f]{64}$/);
    expect(orders.map((o) => o.externalOrderId)).toEqual(['A1']);
  });

  it('defaults to the last 15 days and splits longer ranges into 15-day windows, oldest first', async () => {
    await adapter().fetchRecentOrders(TOKEN, SHOP_ID, false);
    expect(calls(LIST).map((u) => [u.searchParams.get('time_from'), u.searchParams.get('time_to')])).toEqual([
      [String(NOW_S - 15 * DAY), String(NOW_S)],
    ]);

    fetchSpy.mockClear();
    await adapter().fetchRecentOrders(TOKEN, SHOP_ID, false, new Date((NOW_S - 40 * DAY) * 1000));
    expect(calls(LIST).map((u) => [Number(u.searchParams.get('time_from')), Number(u.searchParams.get('time_to'))])).toEqual([
      [NOW_S - 40 * DAY, NOW_S - 25 * DAY],
      [NOW_S - 25 * DAY, NOW_S - 10 * DAY],
      [NOW_S - 10 * DAY, NOW_S],
    ]);
  });

  it('sends no request when since is not before now', async () => {
    expect(await adapter().fetchRecentOrders(TOKEN, SHOP_ID, false, new Date(NOW_MS + 5000))).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('follows the cursor and returns an order seen on several pages or windows once', async () => {
    const w1 = NOW_S - 20 * DAY;
    const w2 = w1 + 15 * DAY;
    pages[`${w1}|`] = { sns: ['A', 'B'], more: true, next: 'c1' };
    pages[`${w1}|c1`] = { sns: ['B', 'C'] };
    pages[`${w2}|`] = { sns: ['C', 'D'] };
    const orders = await adapter().fetchRecentOrders(TOKEN, SHOP_ID, false, new Date(w1 * 1000));

    expect(calls(LIST).map((u) => u.searchParams.get('cursor'))).toEqual(['', 'c1', '']);
    expect(calls(DETAIL).map((u) => u.searchParams.get('order_sn_list'))).toEqual(['A,B,C,D']);
    expect(orders.map((o) => o.externalOrderId)).toEqual(['A', 'B', 'C', 'D']);
  });

  it.each([
    ['an empty next_cursor', { '|': { sns: ['A'], more: true, next: '' } }],
    ['a used next_cursor', { '|': { sns: ['A'], more: true, next: 'c1' }, '|c1': { sns: ['B'], more: true, next: 'c1' } }],
  ])('throws invalid_response on %s', async (_label, table) => {
    for (const [key, page] of Object.entries(table)) pages[`${NOW_S - 15 * DAY}${key}`] = page;
    const error = await adapter().fetchRecentOrders(TOKEN, SHOP_ID, false).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShopeeApiError);
    expect(error).toMatchObject({ code: 'invalid_response' });
    expect(calls(DETAIL)).toHaveLength(0);
  });

  it('requests details in sequential batches of at most 50 with the optional fields', async () => {
    const sns = Array.from({ length: 120 }, (_, i) => `SN${i}`);
    pages[`${NOW_S - 15 * DAY}|`] = { sns };
    const orders = await adapter().fetchRecentOrders(TOKEN, SHOP_ID, false);

    const detailCalls = calls(DETAIL);
    expect(detailCalls.map((u) => u.searchParams.get('order_sn_list')!.split(',').length)).toEqual([50, 50, 20]);
    expect(detailCalls[0].searchParams.get('response_optional_fields')).toEqual(
      expect.stringContaining('recipient_address'),
    );
    expect(detailCalls[0].searchParams.get('response_optional_fields')).toContain('item_list');
    expect(orders).toHaveLength(120);
  });

  it('makes no detail request when no order is listed', async () => {
    expect(await adapter().fetchRecentOrders(TOKEN, SHOP_ID, false)).toEqual([]);
    expect(calls(DETAIL)).toHaveLength(0);
  });

  it.each([
    ['UNPAID', OrderStatus.NEW],
    ['READY_TO_SHIP', OrderStatus.CONFIRMED],
    ['PROCESSED', OrderStatus.READY_TO_SHIP],
    ['RETRY_SHIP', OrderStatus.READY_TO_SHIP],
    ['SHIPPED', OrderStatus.SHIPPING],
    ['TO_CONFIRM_RECEIVE', OrderStatus.SHIPPING],
    ['COMPLETED', OrderStatus.DELIVERED],
    ['IN_CANCEL', OrderStatus.CANCELLED],
    ['CANCELLED', OrderStatus.CANCELLED],
    ['TO_RETURN', OrderStatus.RETURNING],
  ])('maps Shopee status %s to %s', (shopee, status) => {
    expect(normalizeShopeeOrder(detailOf('S', { order_status: shopee }))).toMatchObject({ order: { status } });
  });

  it('normalizes an order detail without sample values', () => {
    const result = normalizeShopeeOrder(
      detailOf('S1', {
        total_amount: 250000.4,
        item_list: [
          { item_id: 501, item_name: 'Shirt', item_sku: 'SHIRT', model_name: 'Red', model_sku: ' SHIRT-RED ', model_quantity_purchased: 2, model_original_price: 120000, model_discounted_price: 110000.6 },
          { item_id: 502, item_name: 'Cap', item_sku: ' CAP ', model_sku: '', model_quantity_purchased: 1, model_original_price: 50000, model_discounted_price: 0 },
        ],
      }),
    );
    expect(result).toEqual({
      order: {
        externalOrderId: 'S1',
        channel: SalesChannel.SHOPEE,
        status: OrderStatus.CONFIRMED,
        paymentMethod: PaymentMethod.COD,
        recipientName: BUYER.name,
        recipientPhone: BUYER.phone,
        shippingAddress: BUYER.full_address,
        provinceName: 'Ha Noi',
        districtName: 'Cau Giay',
        wardName: 'Dich Vong',
        shippingFee: 30000,
        discountAmount: 2 * 110001 + 50000 + 30000 - 250000,
        carrierCode: 'Nhanh',
        trackingNumber: undefined,
        customerNote: 'Call first',
        items: [
          { externalSku: 'SHIRT-RED', externalItemId: '501', productName: 'Shirt', variantName: 'Red', quantity: 2, unitPrice: 110001 },
          { externalSku: 'CAP', externalItemId: '502', productName: 'Cap', variantName: '', quantity: 1, unitPrice: 50000 },
        ],
      },
    });
  });

  it('leaves missing fields empty, pays PREPAID without cod and never lowers the discount below 0', () => {
    const result = normalizeShopeeOrder({
      order_sn: 'S2',
      order_status: 'UNPAID',
      cod: false,
      total_amount: 999999,
      recipient_address: { town: 'Town' },
      item_list: [{ item_id: 1, model_quantity_purchased: 1, model_original_price: 1000 }],
    });
    expect(result).toMatchObject({
      order: {
        paymentMethod: PaymentMethod.PREPAID,
        recipientName: '',
        recipientPhone: '',
        shippingAddress: '',
        provinceName: undefined,
        districtName: undefined,
        wardName: 'Town',
        shippingFee: 0,
        discountAmount: 0,
        carrierCode: undefined,
        customerNote: undefined,
        items: [{ externalSku: '', productName: '', variantName: '', quantity: 1, unitPrice: 1000 }],
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/TEE-BLK-M|289000|SPX|Nguyễn|Phường/);
  });

  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'])(
    'does not map the object key %s as an order status',
    (key) => {
      expect(normalizeShopeeOrder(detailOf('S', { order_status: key }))).toEqual({ skip: 'order status not mapped' });
    },
  );

  it.each([
    ['no order number', { order_sn: '' }, 'no order number'],
    ['an unmapped status', { order_status: 'MYSTERY' }, 'order status not mapped'],
    ['an object key as status', { order_status: 'constructor' }, 'order status not mapped'],
    ['no item rows', { item_list: [] }, 'no item rows'],
  ])('leaves out an order with %s and warns without buyer data', async (_label, extra, reason) => {
    pages[`${NOW_S - 15 * DAY}|`] = { sns: ['GOOD', 'BAD', 'GONE'] };
    details = (sns) =>
      sns.filter((sn) => sn !== 'GONE').map((sn) => (sn === 'BAD' ? detailOf(sn, extra) : detailOf(sn)));
    const orders = await adapter().fetchRecentOrders(TOKEN, SHOP_ID, false);

    expect(orders.map((o) => o.externalOrderId)).toEqual(['GOOD']);
    const warnings = warn.mock.calls.map((c) => String(c[0]));
    expect(warnings.length).toBeGreaterThanOrEqual(2);
    expect(warnings.some((w) => w.includes('GONE'))).toBe(true);
    expect(warnings.some((w) => w.endsWith(`: ${reason}`))).toBe(true);
    const logged = [...warnings, ...log.mock.calls.map((c) => String(c[0]))].join('\n');
    for (const secret of [TOKEN, PARTNER_KEY, BUYER.name, BUYER.phone, BUYER.full_address]) {
      expect(logged).not.toContain(secret);
    }
    const signs = calls(LIST).map((u) => u.searchParams.get('sign')!);
    for (const sign of signs) expect(logged).not.toContain(sign);
  });

  it.each([
    ['a Shopee error code', () => json({ error: 'error_auth', message: `bad ${TOKEN}`, request_id: 'r1' }), 'error_auth'],
    ['a non-2xx answer', () => json({}, 502), 'http_502'],
    ['an answer without response', () => json({}), 'invalid_response'],
    ['a timeout', () => Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' })), 'timeout'],
    ['a network failure', () => Promise.reject(new TypeError('fetch failed')), 'network_error'],
  ])('throws on %s from list or detail without a partial list', async (_label, answer, code) => {
    pages[`${NOW_S - 15 * DAY}|`] = { sns: ['A'] };
    const base = fetchSpy.getMockImplementation()!;
    for (const failing of [LIST, DETAIL]) {
      fetchSpy.mockImplementation(async (input: string | URL | Request, init?: RequestInit) =>
        new URL(String(input)).pathname === failing ? answer() : base(input, init),
      );
      const error = await adapter().fetchRecentOrders(TOKEN, SHOP_ID, false).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ShopeeApiError);
      expect(error).toMatchObject({ code });
      const message = (error as Error).message;
      expect(message).not.toContain(TOKEN);
      for (const [input] of fetchSpy.mock.calls) {
        expect(message).not.toContain(new URL(String(input)).searchParams.get('sign'));
      }
    }
  });

  it('fails a live shop without credentials or access token before any request', async () => {
    await expect(new ShopeeAdapter(configOf({})).fetchRecentOrders(TOKEN, SHOP_ID, false)).rejects.toThrow(
      'Shopee credentials are not configured',
    );
    await expect(adapter().fetchRecentOrders('', SHOP_ID, false)).rejects.toThrow('Shopee shop has no access token');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['without credentials', {}],
    ['with credentials', CREDENTIALS],
  ])('returns the sample order for a sandbox shop %s with no request', async (_label, values) => {
    const orders = await new ShopeeAdapter(configOf(values)).fetchRecentOrders(TOKEN, SHOP_ID, true);
    expect(orders).toHaveLength(1);
    expect(orders[0].items[0].externalSku).toBe('TEE-BLK-M');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
