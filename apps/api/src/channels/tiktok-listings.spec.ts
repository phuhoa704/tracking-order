import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { TikTokApiError, TikTokShopClient } from './adapters/tiktok-client';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { TikTokSearchProduct, normalizeTikTokProduct } from './adapters/tiktok-listings';

const APP_SECRET = 'tt-secret-not-real';
const CREDENTIALS = { TIKTOK_APP_KEY: 'tt-key-not-real', TIKTOK_APP_SECRET: APP_SECRET };
const TOKEN = 'tt-live-access-token-not-real';
const CIPHER = 'C-1';
const NOW_S = 1_760_000_000;
const HOST = 'https://open-api.tiktokglobalshop.com';
const SHOPS = '/authorization/202309/shops';
const SEARCH = '/product/202502/products/search';
const DETAIL = '/product/202309/products/';

function configOf(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
  } as unknown as ConfigService;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function skuOf(id: string, sellerSku: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    seller_sku: sellerSku,
    price: { currency: 'VND', sale_price: '245000', tax_exclusive_price: '230000' },
    inventory: [{ warehouse_id: 'W1', quantity: 3, backorder_quantity: 50 }],
    ...extra,
  };
}

function productOf(id: string | undefined, skus: unknown[], extra: Record<string, unknown> = {}): TikTokSearchProduct {
  return { id, title: `Bottle ${id}`, status: 'ACTIVATE', skus, ...extra } as TikTokSearchProduct;
}

type Page = { products: TikTokSearchProduct[]; next?: string };

describe('TikTok Shop listing fetch', () => {
  let fetchSpy: jest.SpyInstance;
  let log: jest.SpyInstance;
  let shops: { id: string; cipher: string; region: string }[];
  let pages: Record<string, Record<string, Page>>;
  let details: Record<string, unknown>;
  const adapter = (config = CREDENTIALS) => new TikTokShopAdapter(configOf(config));
  const fetchListings = (token = TOKEN) => adapter().fetchListings(token, 'shop-1');

  const calls = (path: string) =>
    (fetchSpy.mock.calls as [string, RequestInit][]).filter(([input]) => new URL(input).pathname.startsWith(path));
  const signs = () => fetchSpy.mock.calls.map(([input]) => new URL(String(input)).searchParams.get('sign')!);
  const searchTrace = () =>
    calls(SEARCH).map(([input, init]) => [JSON.parse(String(init.body)).status, new URL(input).searchParams.get('page_token')]);

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW_S * 1000);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    shops = [
      { id: 'shop-0', cipher: 'C-0', region: 'VN' },
      { id: 'shop-1', cipher: CIPHER, region: 'VN' },
    ];
    pages = { ACTIVATE: {}, SELLER_DEACTIVATED: {} };
    details = {};
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== HOST) throw new Error(`unexpected request to ${url.origin}`);
      if (url.pathname === SHOPS) return json({ code: 0, message: 'Success', data: { shops } });
      if (url.pathname === SEARCH) {
        const status = JSON.parse(String(init?.body)).status as string;
        const page = pages[status]?.[url.searchParams.get('page_token') ?? ''] ?? { products: [] };
        return json({ code: 0, message: 'Success', data: { next_page_token: page.next ?? '', products: page.products } });
      }
      if (url.pathname.startsWith(DETAIL)) {
        const id = url.pathname.slice(DETAIL.length);
        return json({ code: 0, message: 'Success', data: details[id] ?? { id, skus: [] } });
      }
      throw new Error(`unexpected path ${url.pathname}`);
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('reads the shop cipher, then searches ACTIVATE and SELLER_DEACTIVATED products with signed requests', async () => {
    pages.ACTIVATE[''] = { products: [productOf('100', [skuOf('11', 'CAP')])] };
    pages.SELLER_DEACTIVATED[''] = { products: [productOf('200', [skuOf('21', 'HAT')])] };
    const listings = await fetchListings();

    expect(listings.map((l) => l.externalItemId)).toEqual(['100', '200']);
    const all = fetchSpy.mock.calls as [string, RequestInit][];
    expect(all.map(([input, init]) => [init.method, new URL(input).pathname])).toEqual([
      ['GET', SHOPS],
      ['POST', SEARCH],
      ['POST', SEARCH],
    ]);
    const client = new TikTokShopClient(configOf(CREDENTIALS));
    for (const [input, init] of calls(SEARCH)) {
      const { sign, ...query } = Object.fromEntries(new URL(input).searchParams);
      expect(query).toEqual({
        app_key: CREDENTIALS.TIKTOK_APP_KEY,
        timestamp: String(NOW_S),
        shop_cipher: CIPHER,
        page_size: '100',
      });
      expect(sign).toBe(client.sign(SEARCH, query, String(init.body)));
      expect(init.headers).toEqual({ 'x-tts-access-token': TOKEN, 'content-type': 'application/json' });
      expect(input).not.toContain(TOKEN);
    }
    expect(calls(SEARCH).map(([, init]) => init.body)).toEqual(['{"status":"ACTIVATE"}', '{"status":"SELLER_DEACTIVATED"}']);
    expect(log.mock.calls.map((c) => String(c[0]))).toEqual(['Fetched 2 TikTok Shop listings for shop shop-1']);
  });

  it('follows next_page_token per status, one request at a time, and keeps a repeated product once with its later copy', async () => {
    pages.ACTIVATE[''] = { products: [productOf('100', [skuOf('11', 'A')]), productOf('200', [skuOf('21', 'B')])], next: 'P2' };
    pages.ACTIVATE.P2 = { products: [productOf('100', [skuOf('11', 'A-NEW')])], next: '' };
    pages.SELLER_DEACTIVATED[''] = { products: [productOf('300', [skuOf('31', 'C')])], next: 'Q2' };
    pages.SELLER_DEACTIVATED.Q2 = { products: [productOf('200', [skuOf('21', 'B-OFF')])] };
    let inFlight = 0;
    let most = 0;
    const base = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      return base(input, init);
    });

    const listings = await fetchListings();

    expect(most).toBe(1);
    expect(searchTrace()).toEqual([
      ['ACTIVATE', null],
      ['ACTIVATE', 'P2'],
      ['SELLER_DEACTIVATED', null],
      ['SELLER_DEACTIVATED', 'Q2'],
    ]);
    expect(listings.map((l) => [l.externalItemId, l.sellerSku])).toEqual([
      ['100', 'A-NEW'],
      ['200', 'B-OFF'],
      ['300', 'C'],
    ]);
  });

  it('stops a status at a page with no products even when it carries a token', async () => {
    pages.ACTIVATE[''] = { products: [], next: 'P2' };
    pages.ACTIVATE.P2 = { products: [productOf('100', [skuOf('11', 'A')])] };
    expect(await fetchListings()).toEqual([]);
    expect(searchTrace()).toEqual([
      ['ACTIVATE', null],
      ['SELLER_DEACTIVATED', null],
    ]);
  });

  it('names the SKUs of a multi-SKU product from Get Product after the searches, one product at a time', async () => {
    pages.ACTIVATE[''] = {
      products: [
        productOf('1729', [skuOf('11', 'RED-M'), skuOf('12', 'RED-L'), skuOf('13', 'BLUE')]),
        productOf('1730', [skuOf('21', 'SOLO')]),
        productOf('ab-1', [skuOf('31', 'X1'), skuOf('32', 'X2')]),
        productOf('1731', [skuOf('41', 'Y1'), skuOf('42', 'Y2')]),
      ],
    };
    details['1729'] = {
      skus: [
        { id: '11', sales_attributes: [{ name: 'Color', value_name: 'Red' }, { name: 'Size', value_name: 'M' }] },
        { id: '12', sales_attributes: [{ name: 'Color', value_name: 'Red' }, { name: 'Size', value_name: '' }, { name: 'Size', value_name: 'L' }] },
      ],
    };
    details['1731'] = { skus: [{ id: '41', sales_attributes: [{ name: 'Color', value_name: 'Black' }] }] };

    const listings = await fetchListings();

    const all = fetchSpy.mock.calls as [string, RequestInit][];
    expect(all.map(([input, init]) => [init.method, new URL(input).pathname])).toEqual([
      ['GET', SHOPS],
      ['POST', SEARCH],
      ['POST', SEARCH],
      ['GET', `${DETAIL}1729`],
      ['GET', `${DETAIL}1731`],
    ]);
    const client = new TikTokShopClient(configOf(CREDENTIALS));
    for (const [input, init] of calls(DETAIL)) {
      const url = new URL(input);
      const { sign, ...query } = Object.fromEntries(url.searchParams);
      expect(query).toEqual({ app_key: CREDENTIALS.TIKTOK_APP_KEY, timestamp: String(NOW_S), shop_cipher: CIPHER });
      expect(sign).toBe(client.sign(url.pathname, query, undefined));
      expect(init.body).toBeUndefined();
    }
    expect(listings.map((l) => [l.externalModelId, l.modelName])).toEqual([
      ['11', 'Red / M'],
      ['12', 'Red / L'],
      ['13', ''],
      ['21', ''],
      ['31', ''],
      ['32', ''],
      ['41', 'Black'],
      ['42', ''],
    ]);
  });

  it('normalizes a product from its documented fields, one listing per SKU, without sample values', () => {
    const listings = normalizeTikTokProduct(
      productOf(' 1729 ', [
        skuOf('11', '  BTL-RED  ', {
          price: { sale_price: '245000.4', tax_exclusive_price: '200000' },
          inventory: [
            { warehouse_id: 'W1', quantity: 3, backorder_quantity: 50 },
            { warehouse_id: 'W2', quantity: '4' },
            { warehouse_id: 'W3', quantity: -2 },
            { warehouse_id: 'W4', quantity: 'many' },
          ],
        }),
        skuOf('12', 'BTL-BLUE', { price: { sale_price: '0', tax_exclusive_price: '199999.6' } }),
        { id: '', seller_sku: undefined },
      ], { title: 'Bình\nGiữ Nhiệt' }),
      new Map([['11', 'Red']]),
    );
    expect(listings).toEqual([
      { externalItemId: '1729', externalModelId: '11', sellerSku: 'BTL-RED', itemName: 'Bình Giữ Nhiệt', modelName: 'Red', price: 245000, stock: 7 },
      { externalItemId: '1729', externalModelId: '12', sellerSku: 'BTL-BLUE', itemName: 'Bình Giữ Nhiệt', modelName: '', price: 200000, stock: 3 },
      { externalItemId: '1729', sellerSku: '', itemName: 'Bình Giữ Nhiệt', modelName: '', price: 0, stock: 0 },
    ]);
    for (const listing of listings) expect('weightGrams' in listing).toBe(false);
    expect(normalizeTikTokProduct(productOf(undefined, [skuOf('11', 'A')]))).toEqual([]);
    expect(normalizeTikTokProduct({ id: '5' })).toEqual([]);
    expect(normalizeTikTokProduct(productOf('6', [{ id: '61' }], { title: undefined }))).toEqual([
      { externalItemId: '6', externalModelId: '61', sellerSku: '', itemName: '', modelName: '', price: 0, stock: 0 },
    ]);
  });

  it('fails without credentials, an access token or an authorized shop before any product request', async () => {
    await expect(adapter({} as typeof CREDENTIALS).fetchListings(TOKEN, 'shop-1')).rejects.toThrow(
      'TikTok Shop credentials are not configured',
    );
    await expect(fetchListings('')).rejects.toThrow('TikTok shop has no access token');
    expect(fetchSpy).not.toHaveBeenCalled();

    shops = [{ id: 'shop-0', cipher: 'C-0', region: 'VN' }];
    await expect(fetchListings()).rejects.toEqual(
      new Error('TikTok Shop authorization does not cover this shop. Reconnect the shop.'),
    );
    shops = [{ id: 'shop-1', cipher: '', region: 'VN' }];
    await expect(fetchListings()).rejects.toMatchObject({ name: 'TikTokApiError', code: 'invalid_response' });
    expect(calls(SEARCH)).toHaveLength(0);
    expect(calls(DETAIL)).toHaveLength(0);
  });

  it.each([
    ['TikTok code 36009003', () => json({ code: 36009003, message: `Internal error ${TOKEN} ${APP_SECRET} ${CIPHER}` }), '36009003'],
    ['the 10000 result cap', () => json({ code: 12052180, message: 'The total number of search results can not exceed 10000.' }), '12052180'],
    ['HTTP 503 without a code', () => json({}, 503), 'http_503'],
    ['HTTP 429 with code 36009002', () => json({ code: 36009002, message: 'Too many requests' }, 429), '36009002'],
    ['code 0 without data', () => json({ code: 0, message: 'Success' }), 'invalid_response'],
    ['a timeout', () => Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' })), 'timeout'],
  ])('rejects on %s from a search or Get Product without a partial list or secrets', async (_label, answer, code) => {
    pages.ACTIVATE[''] = { products: [productOf('1729', [skuOf('11', 'A'), skuOf('12', 'B')])] };
    const base = fetchSpy.getMockImplementation()!;
    for (const failing of [SEARCH, DETAIL]) {
      fetchSpy.mockImplementation(async (input: string | URL | Request, init?: RequestInit) =>
        new URL(String(input)).pathname.startsWith(failing) ? answer() : base(input, init),
      );
      const error = await fetchListings().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TikTokApiError);
      expect(error).toMatchObject({ code });
      const texts = [(error as Error).message, String((error as TikTokApiError).requestId ?? '')];
      for (const secret of [TOKEN, APP_SECRET, CIPHER, ...signs()]) {
        for (const value of texts) expect(value).not.toContain(secret);
      }
    }
  });

  it('rejects a Get Product answer without skus and a repeated page token as invalid responses', async () => {
    pages.ACTIVATE[''] = { products: [productOf('1729', [skuOf('11', 'A'), skuOf('12', 'B')])] };
    details['1729'] = { id: '1729' };
    await expect(fetchListings()).rejects.toMatchObject({ name: 'TikTokApiError', code: 'invalid_response' });

    details['1729'] = { skus: [] };
    pages.SELLER_DEACTIVATED[''] = { products: [productOf('300', [skuOf('31', 'C')])], next: 'Q2' };
    pages.SELLER_DEACTIVATED.Q2 = { products: [productOf('301', [skuOf('32', 'D')])], next: 'Q2' };
    const error = await fetchListings().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TikTokApiError);
    expect(error).toMatchObject({ code: 'invalid_response' });
    expect((error as Error).message).toContain('paging did not advance');
  });
});
