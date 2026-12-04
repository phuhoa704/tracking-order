import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { ShopeeApiError } from './adapters/shopee-client';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { ShopeeItemBaseInfo, ShopeeModelList, normalizeShopeeItem } from './adapters/shopee-listings';

const PARTNER_KEY = 'test-partner-key-not-real';
const SHOP_ID = '88201944';
const TOKEN = 'live-access-token-not-real';
const LIST = '/api/v2/product/get_item_list';
const BASE = '/api/v2/product/get_item_base_info';
const MODELS = '/api/v2/product/get_model_list';
const CREDENTIALS = { SHOPEE_PARTNER_ID: '2001234', SHOPEE_PARTNER_KEY: PARTNER_KEY };

function configOf(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
  } as unknown as ConfigService;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

type ListPage = { ids: number[]; more?: boolean; next?: unknown };

function baseOf(id: string, extra: Partial<ShopeeItemBaseInfo> = {}): ShopeeItemBaseInfo {
  return {
    item_id: Number(id),
    item_name: `Item ${id}`,
    item_sku: `SKU-${id}`,
    has_model: false,
    weight: 0.25,
    price_info: [{ original_price: 100000 }],
    stock_info_v2: { summary_info: { total_available_stock: 7 } },
    ...extra,
  };
}

describe('Shopee listing fetch', () => {
  let fetchSpy: jest.SpyInstance;
  let pages: Record<string, ListPage>;
  let bases: (ids: string[]) => ShopeeItemBaseInfo[];
  let models: (id: string) => ShopeeModelList;
  const adapter = () => new ShopeeAdapter(configOf(CREDENTIALS));

  const calls = (path: string) =>
    fetchSpy.mock.calls.map(([input]) => new URL(String(input))).filter((url) => url.pathname === path);

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    pages = {};
    bases = (ids) => ids.map((id) => baseOf(id));
    models = () => ({ tier_variation: [], model: [] });
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      const q = url.searchParams;
      if (url.pathname === LIST) {
        const page = pages[`${q.get('item_status')}|${q.get('offset')}`] ?? { ids: [] };
        return json({
          response: {
            item: page.ids.map((item_id) => ({ item_id })),
            has_next_page: page.more ?? false,
            next_offset: page.next ?? 0,
          },
        });
      }
      if (url.pathname === BASE) {
        return json({ response: { item_list: bases((q.get('item_id_list') ?? '').split(',')) } });
      }
      return json({ response: models(q.get('item_id') ?? '') });
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('lists NORMAL then UNLIST items through the signed shop request and follows next_offset', async () => {
    pages['NORMAL|0'] = { ids: [1, 2], more: true, next: 100 };
    pages['NORMAL|100'] = { ids: [2, 3] };
    pages['UNLIST|0'] = { ids: [3, 4] };
    const listings = await adapter().fetchListings(TOKEN, SHOP_ID);

    const list = calls(LIST);
    expect(list.map((u) => [u.searchParams.get('item_status'), u.searchParams.get('offset')])).toEqual([
      ['NORMAL', '0'],
      ['NORMAL', '100'],
      ['UNLIST', '0'],
    ]);
    expect(Object.fromEntries(list[0].searchParams)).toMatchObject({
      access_token: TOKEN,
      shop_id: SHOP_ID,
      page_size: '100',
    });
    expect(list[0].searchParams.get('sign')).toMatch(/^[0-9a-f]{64}$/);
    expect(calls(BASE).map((u) => u.searchParams.get('item_id_list'))).toEqual(['1,2,3,4']);
    expect(listings.map((l) => l.externalItemId)).toEqual(['1', '2', '3', '4']);
  });

  it.each([
    ['a next_offset equal to the offset', 0],
    ['a smaller next_offset', -5],
    ['a missing next_offset', undefined],
  ])('throws invalid_response on %s while has_next_page is true', async (_label, next) => {
    pages['NORMAL|0'] = { ids: [1], more: true, next };
    const error = await adapter().fetchListings(TOKEN, SHOP_ID).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShopeeApiError);
    expect(error).toMatchObject({ code: 'invalid_response' });
    expect(calls(BASE)).toHaveLength(0);
  });

  it.each([
    [0, []],
    [50, [50]],
    [120, [50, 50, 20]],
  ])('reads %i items in sequential base-info batches of at most 50', async (count, sizes) => {
    pages['NORMAL|0'] = { ids: Array.from({ length: count }, (_, i) => i + 1) };
    const listings = await adapter().fetchListings(TOKEN, SHOP_ID);
    expect(calls(BASE).map((u) => u.searchParams.get('item_id_list')!.split(',').length)).toEqual(sizes);
    expect(listings).toHaveLength(count);
  });

  it('requests the model list once per item with models and gives one listing per model', async () => {
    pages['NORMAL|0'] = { ids: [10, 11] };
    bases = (ids) => ids.map((id) => baseOf(id, { has_model: id === '10' }));
    models = () => ({
      tier_variation: [
        { option_list: [{ option: 'Black' }, { option: 'White' }] },
        { option_list: [{ option: 'M' }, { option: 'L' }] },
      ],
      model: [
        { model_id: 901, model_sku: ' TEE-BLK-L ', tier_index: [0, 1], price_info: [{ original_price: 120000.6 }], stock_info_v2: { summary_info: { total_available_stock: 4 } } },
        { model_id: 902, model_sku: '', tier_index: [1, 0], price_info: [{ original_price: 99000 }], stock_info_v2: { summary_info: { total_available_stock: 0 } } },
      ],
    });
    const listings = await adapter().fetchListings(TOKEN, SHOP_ID);

    expect(calls(MODELS).map((u) => u.searchParams.get('item_id'))).toEqual(['10']);
    expect(listings).toEqual([
      { externalItemId: '10', externalModelId: '901', sellerSku: 'TEE-BLK-L', itemName: 'Item 10', modelName: 'Black / L', price: 120001, stock: 4, weightGrams: 250 },
      { externalItemId: '10', externalModelId: '902', sellerSku: 'SKU-10', itemName: 'Item 10', modelName: 'White / M', price: 99000, stock: 0, weightGrams: 250 },
      { externalItemId: '11', sellerSku: 'SKU-11', itemName: 'Item 11', modelName: '', price: 100000, stock: 7, weightGrams: 250 },
    ]);
  });

  it('falls back to model_name, then to an empty name, and keeps one row for an empty model list', () => {
    expect(
      normalizeShopeeItem(baseOf('5'), { model: [{ model_id: 1, model_name: ' Red ', tier_index: [] }, { model_id: 2 }] }).map(
        (l) => l.modelName,
      ),
    ).toEqual(['Red', '']);
    expect(normalizeShopeeItem(baseOf('6', { has_model: true }), { model: [] })).toEqual([
      { externalItemId: '6', sellerSku: 'SKU-6', itemName: 'Item 6', modelName: '', price: 100000, stock: 7, weightGrams: 250 },
    ]);
  });

  it('leaves missing fields empty or 0 without sample values', () => {
    const [listing] = normalizeShopeeItem({ item_id: 7 });
    expect(listing).toEqual({ externalItemId: '7', sellerSku: '', itemName: '', modelName: '', price: 0, stock: 0 });
    expect(normalizeShopeeItem({ item_id: 8, weight: -1 })[0]).not.toHaveProperty('weightGrams');
    expect(JSON.stringify(listing)).not.toMatch(/TEE-BLK-M|289000|Default/);
  });

  it.each([
    ['a Shopee error code', () => json({ error: 'error_auth', message: `bad ${TOKEN}`, request_id: 'r1' }), 'error_auth'],
    ['a non-2xx answer', () => json({}, 502), 'http_502'],
    ['an answer without response', () => json({}), 'invalid_response'],
    ['a timeout', () => Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' })), 'timeout'],
    ['a network failure', () => Promise.reject(new TypeError('fetch failed')), 'network_error'],
  ])('throws on %s from list, base info or model list without a partial list', async (_label, answer, code) => {
    pages['NORMAL|0'] = { ids: [1] };
    bases = (ids) => ids.map((id) => baseOf(id, { has_model: true }));
    const base = fetchSpy.getMockImplementation()!;
    for (const failing of [LIST, BASE, MODELS]) {
      fetchSpy.mockImplementation(async (input: string | URL | Request, init?: RequestInit) =>
        new URL(String(input)).pathname === failing ? answer() : base(input, init),
      );
      const error = await adapter().fetchListings(TOKEN, SHOP_ID).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ShopeeApiError);
      expect(error).toMatchObject({ code });
      const message = (error as Error).message;
      expect(message).not.toContain(TOKEN);
      expect(message).not.toContain(PARTNER_KEY);
      for (const [input] of fetchSpy.mock.calls) {
        expect(message).not.toContain(new URL(String(input)).searchParams.get('sign'));
      }
    }
  });

  it('fails without credentials or access token before any request', async () => {
    await expect(new ShopeeAdapter(configOf({})).fetchListings(TOKEN, SHOP_ID)).rejects.toThrow(
      'Shopee credentials are not configured',
    );
    await expect(adapter().fetchListings('', SHOP_ID)).rejects.toThrow('Shopee shop has no access token');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
