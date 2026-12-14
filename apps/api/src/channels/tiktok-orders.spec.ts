import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { OrderStatus, PaymentMethod, SalesChannel } from '@oms/database';
import { TikTokApiError, TikTokShopClient } from './adapters/tiktok-client';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { TikTokOrder, normalizeTikTokOrder } from './adapters/tiktok-orders';

const APP_SECRET = 'tt-secret-not-real';
const CREDENTIALS = { TIKTOK_APP_KEY: 'tt-key-not-real', TIKTOK_APP_SECRET: APP_SECRET };
const TOKEN = 'tt-live-access-token-not-real';
const CIPHER = 'C-1';
const NOW_S = 1_760_000_000;
const NOW_MS = NOW_S * 1000 + 123;
const DAY = 86400;
const HOST = 'https://open-api.tiktokglobalshop.com';
const SHOPS = '/authorization/202309/shops';
const SEARCH = '/order/202309/orders/search';
const BUYER = { name: 'Nguyen Van Buyer', phone_number: '0912345678', full_address: '12 Secret Street, Ha Noi' };
const NOTE = 'Gọi trước';

function configOf(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
  } as unknown as ConfigService;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function line(sku: string, seller: string, product: string, name: string, variant: string, sale: string, original: string) {
  return {
    sku_id: sku, seller_sku: seller, product_id: product, product_name: name,
    sku_name: variant, sale_price: sale, original_price: original,
  };
}

const SHIRT = line('S1', 'SHIRT-RED-L', 'P1', 'Shirt', 'Red, L', '110000', '120000');
const CAP = line('S2', 'CAP', 'P2', 'Cap', 'Black', '0', '250000');

function orderOf(id: string | undefined, extra: Partial<TikTokOrder> = {}): TikTokOrder {
  return {
    id,
    status: 'AWAITING_SHIPMENT',
    is_cod: true,
    buyer_message: NOTE,
    shipping_provider: 'J&T Express',
    payment: { currency: 'VND', shipping_fee: '30000', total_amount: '450000' },
    recipient_address: { ...BUYER, district_info: [{ address_level: 'L0', address_name: 'Vietnam' }] } as TikTokOrder['recipient_address'],
    line_items: [SHIRT, SHIRT, CAP],
    ...extra,
  };
}

type Page = { orders: TikTokOrder[]; next?: string };

describe('TikTok Shop order fetch', () => {
  let fetchSpy: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let log: jest.SpyInstance;
  let shops: { id: string; cipher: string; region: string }[];
  let pages: Record<string, Page>;
  const adapter = () => new TikTokShopAdapter(configOf(CREDENTIALS));
  const fetchOrders = (since?: Date, token = TOKEN) => adapter().fetchRecentOrders(token, 'shop-1', false, since);

  const urls = () => fetchSpy.mock.calls.map(([input]) => new URL(String(input)));
  const calls = (path: string) => fetchSpy.mock.calls.filter(([input]) => new URL(String(input)).pathname === path);
  const signs = () => urls().map((url) => url.searchParams.get('sign')!);

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    shops = [
      { id: 'shop-0', cipher: 'C-0', region: 'VN' },
      { id: 'shop-1', cipher: CIPHER, region: 'VN' },
    ];
    pages = {};
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.origin !== HOST) throw new Error(`unexpected request to ${url.origin}`);
      if (url.pathname === SHOPS) return json({ code: 0, message: 'Success', data: { shops } });
      if (url.pathname === SEARCH) {
        const page = pages[url.searchParams.get('page_token') ?? ''] ?? { orders: [] };
        return json({ code: 0, message: 'Success', data: { next_page_token: page.next ?? '', orders: page.orders } });
      }
      throw new Error(`unexpected path ${url.pathname}`);
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('reads the shop cipher, then searches orders by update time with the signed request', async () => {
    pages[''] = { orders: [orderOf('A')] };
    await fetchOrders(new Date((NOW_S - 3600) * 1000 + 999));

    const [first, second, ...rest] = fetchSpy.mock.calls as [string, RequestInit][];
    expect(rest).toHaveLength(0);
    const shopsUrl = new URL(first[0]);
    expect([first[1].method, `${shopsUrl.origin}${shopsUrl.pathname}`]).toEqual(['GET', `${HOST}${SHOPS}`]);
    expect(shopsUrl.searchParams.has('shop_cipher')).toBe(false);

    const url = new URL(second[0]);
    expect([second[1].method, `${url.origin}${url.pathname}`]).toEqual(['POST', `${HOST}${SEARCH}`]);
    const { sign, ...query } = Object.fromEntries(url.searchParams);
    expect(query).toEqual({
      app_key: CREDENTIALS.TIKTOK_APP_KEY,
      timestamp: String(NOW_S),
      shop_cipher: CIPHER,
      page_size: '100',
      sort_field: 'update_time',
      sort_order: 'ASC',
    });
    expect(second[1].body).toBe(`{"update_time_ge":${NOW_S - 3600},"update_time_lt":${NOW_S}}`);
    expect(sign).toBe(new TikTokShopClient(configOf(CREDENTIALS)).sign(SEARCH, query, String(second[1].body)));
    expect(second[1].headers).toEqual({ 'x-tts-access-token': TOKEN, 'content-type': 'application/json' });
  });

  it('follows next_page_token with the same body and keeps a repeated order once with its later content', async () => {
    pages[''] = { orders: [orderOf('A'), orderOf('B')], next: 'P2' };
    pages.P2 = { orders: [orderOf('C')], next: '' };
    expect((await fetchOrders()).map((o) => o.externalOrderId)).toEqual(['A', 'B', 'C']);
    const searches = calls(SEARCH) as [string, RequestInit][];
    expect(searches.map(([u]) => new URL(u).searchParams.get('page_token'))).toEqual([null, 'P2']);
    expect(searches[1][1].body).toBe(searches[0][1].body);

    fetchSpy.mockClear();
    pages.P2 = { orders: [orderOf('B', { status: 'IN_TRANSIT' }), orderOf('C')] };
    const orders = await fetchOrders();
    expect(orders.map((o) => [o.externalOrderId, o.status])).toEqual([
      ['A', OrderStatus.CONFIRMED],
      ['B', OrderStatus.SHIPPING],
      ['C', OrderStatus.CONFIRMED],
    ]);
  });

  it('stops at a page with no orders even when it carries a token', async () => {
    pages[''] = { orders: [], next: 'P2' };
    pages.P2 = { orders: [orderOf('X')] };
    expect(await fetchOrders()).toEqual([]);
    expect(calls(SEARCH)).toHaveLength(1);
  });

  it('rejects a page token that was already used without a partial list', async () => {
    pages[''] = { orders: [orderOf('A')], next: 'P2' };
    pages.P2 = { orders: [orderOf('B')], next: 'P2' };
    const error = await fetchOrders().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TikTokApiError);
    expect(error).toMatchObject({ code: 'invalid_response' });
  });

  it('defaults to the last 15 days and sends no search when since is not before now', async () => {
    await fetchOrders();
    expect(JSON.parse(String((calls(SEARCH)[0][1] as RequestInit).body))).toEqual({
      update_time_ge: NOW_S - 15 * DAY,
      update_time_lt: NOW_S,
    });

    fetchSpy.mockClear();
    expect(await fetchOrders(new Date(NOW_S * 1000))).toEqual([]);
    expect(calls(SEARCH)).toHaveLength(0);
  });

  it('fails without an access token, an authorized shop or its cipher before any search', async () => {
    await expect(fetchOrders(undefined, '')).rejects.toThrow('TikTok shop has no access token');
    expect(fetchSpy).not.toHaveBeenCalled();

    shops = [{ id: 'shop-0', cipher: 'C-0', region: 'VN' }];
    const notCovered = await fetchOrders().catch((e: unknown) => e);
    expect(notCovered).toEqual(new Error('TikTok Shop authorization does not cover this shop. Reconnect the shop.'));
    expect(notCovered).not.toBeInstanceOf(TikTokApiError);

    shops = [{ id: 'shop-1', cipher: '', region: 'VN' }];
    await expect(fetchOrders()).rejects.toMatchObject({ name: 'TikTokApiError', code: 'invalid_response' });
    expect(calls(SEARCH)).toHaveLength(0);
  });

  it.each([
    ['TikTok code 36009003', () => json({ code: 36009003, message: `Internal error ${TOKEN} ${APP_SECRET}` }), '36009003', true],
    ['HTTP 503 without a code', () => json({}, 503), 'http_503', true],
    ['HTTP 429 with code 36009002', () => json({ code: 36009002, message: 'Too many requests' }, 429), '36009002', true],
    ['code 0 without data', () => json({ code: 0, message: 'Success' }), 'invalid_response', false],
    ['a timeout', () => Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' })), 'timeout', true],
    ['a network failure', () => Promise.reject(new TypeError('fetch failed')), 'network_error', true],
  ])('rejects on %s without a partial list or secrets', async (_label, answer, code, onShops) => {
    pages[''] = { orders: [orderOf('A')] };
    const base = fetchSpy.getMockImplementation()!;
    for (const failing of onShops ? [SHOPS, SEARCH] : [SEARCH]) {
      fetchSpy.mockImplementation(async (input: string | URL | Request, init?: RequestInit) =>
        new URL(String(input)).pathname === failing ? answer() : base(input, init),
      );
      const error = await fetchOrders().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TikTokApiError);
      expect(error).toMatchObject({ code });
      const message = (error as Error).message;
      for (const secret of [TOKEN, APP_SECRET, CIPHER, ...signs()]) expect(message).not.toContain(secret);
    }
  });

  it.each([
    ['no order id', { id: undefined }, 'no order id', '(none)'],
    ['an unmapped status', { status: 'MYSTERY' }, 'order status not mapped', 'BAD'],
    ['an object key as status', { status: 'constructor' }, 'order status not mapped', 'BAD'],
    ['no line items', { line_items: [] }, 'no line items', 'BAD'],
  ])('leaves out an order with %s and warns without buyer data', async (_label, extra, reason, named) => {
    pages[''] = { orders: [orderOf('GOOD'), { ...orderOf('BAD'), ...extra }] };
    const orders = await fetchOrders();

    expect(orders.map((o) => o.externalOrderId)).toEqual(['GOOD']);
    const warnings = warn.mock.calls.map((c) => String(c[0]));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(new RegExp(`order ${named.replace(/[()]/g, '\\$&')} status \\S+: ${reason}$`));
    expect(log.mock.calls.map((c) => String(c[0]))).toEqual(['Fetched 1 TikTok Shop orders for shop shop-1']);
  });

  it('keeps an order in another currency with one warn line and logs no secret or buyer data', async () => {
    pages[''] = { orders: [orderOf('USD1', { payment: { currency: 'USD', total_amount: '1' } })] };
    expect(await fetchOrders()).toHaveLength(1);
    const logged = [...warn.mock.calls, ...log.mock.calls].map((c) => String(c[0]));
    expect(logged.filter((w) => w.includes('currency USD is not VND'))).toHaveLength(1);
    const text = logged.join('\n');
    for (const secret of [TOKEN, APP_SECRET, CIPHER, ...signs(), ...Object.values(BUYER), NOTE]) {
      expect(text).not.toContain(secret);
    }
  });

  it('normalizes an order from its documented fields only, one item per SKU and price', () => {
    const result = normalizeTikTokOrder(orderOf('O-1'));
    expect(result).toEqual({
      order: {
        externalOrderId: 'O-1',
        channel: SalesChannel.TIKTOK_SHOP,
        status: OrderStatus.CONFIRMED,
        paymentMethod: PaymentMethod.COD,
        recipientName: BUYER.name,
        recipientPhone: BUYER.phone_number,
        shippingAddress: BUYER.full_address,
        shippingFee: 30000,
        discountAmount: 220000 + 250000 + 30000 - 450000,
        carrierCode: 'J&T Express',
        customerNote: NOTE,
        items: [
          { externalSku: 'SHIRT-RED-L', externalItemId: 'P1', productName: 'Shirt', variantName: 'Red, L', quantity: 2, unitPrice: 110000 },
          { externalSku: 'CAP', externalItemId: 'P2', productName: 'Cap', variantName: 'Black', quantity: 1, unitPrice: 250000 },
        ],
      },
    });
    const order = (result as unknown as { order: Record<string, unknown> }).order;
    for (const key of ['provinceName', 'districtName', 'wardName', 'trackingNumber']) expect(order[key]).toBeUndefined();
    expect(JSON.stringify(result)).not.toMatch(/"TT\d|BTL-500|245000|28000|Nguyễn|Trần|JNT|Phường/);
  });

  it('reads payment, tracking, price groups and amounts as given', () => {
    const order = (extra: Partial<TikTokOrder>) => {
      const result = normalizeTikTokOrder(orderOf('O-2', extra));
      if ('skip' in result) throw new Error(result.skip);
      return result.order;
    };
    expect(order({ is_cod: false }).paymentMethod).toBe(PaymentMethod.PREPAID);
    expect(order({ is_cod: undefined }).paymentMethod).toBe(PaymentMethod.PREPAID);
    expect(order({ tracking_number: 'JX1' }).trackingNumber).toBe('JX1');
    expect(order({ line_items: [SHIRT, { ...SHIRT, sale_price: '100000' }] }).items.map((i) => [i.quantity, i.unitPrice])).toEqual([
      [1, 110000],
      [1, 100000],
    ]);
    expect(order({ payment: { currency: 'VND', shipping_fee: '30000' } }).discountAmount).toBe(0);
    expect(order({ payment: { currency: 'VND', shipping_fee: '30000', total_amount: '999999' } }).discountAmount).toBe(0);
    const junk = order({
      payment: { shipping_fee: 'free', total_amount: 'n/a' },
      line_items: [line('S9', 'X', '', '', '', 'abc', 'def')],
    });
    expect([junk.shippingFee, junk.discountAmount, junk.items[0].unitPrice, junk.items[0].externalItemId]).toEqual([0, 0, 0, undefined]);
  });

  it.each([
    ['UNPAID', OrderStatus.NEW],
    ['ON_HOLD', OrderStatus.NEW],
    ['AWAITING_SHIPMENT', OrderStatus.CONFIRMED],
    ['PARTIALLY_SHIPPING', OrderStatus.CONFIRMED],
    ['AWAITING_COLLECTION', OrderStatus.READY_TO_SHIP],
    ['IN_TRANSIT', OrderStatus.SHIPPING],
    ['DELIVERED', OrderStatus.DELIVERED],
    ['COMPLETED', OrderStatus.DELIVERED],
    ['CANCELLED', OrderStatus.CANCELLED],
  ])('maps TikTok status %s to %s', (tiktok, status) => {
    expect(normalizeTikTokOrder(orderOf('S', { status: tiktok }))).toMatchObject({ order: { status } });
  });

  it.each(['UNPAID', 'ON_HOLD'])('imports a %s order without a recipient address with an empty recipient', (status) => {
    expect(normalizeTikTokOrder(orderOf('H', { status, recipient_address: undefined }))).toMatchObject({
      order: { recipientName: '', recipientPhone: '', shippingAddress: '', items: [{ quantity: 2 }, { quantity: 1 }] },
    });
  });
});
