import { ShopeeApiError, ShopeeClient } from './shopee-client';

// Paths, parameters and answer fields of the Shopee product API are unverified against open.shopee.com.
const ITEM_LIST_PATH = '/api/v2/product/get_item_list';
const BASE_INFO_PATH = '/api/v2/product/get_item_base_info';
const MODEL_LIST_PATH = '/api/v2/product/get_model_list';

export const SHOPEE_ITEM_PAGE_SIZE = 100;
export const SHOPEE_BASE_INFO_BATCH = 50;
// Unverified whether item_status accepts several values in one request, so each status is listed on its own.
export const SHOPEE_IMPORTED_ITEM_STATUSES = ['NORMAL', 'UNLIST'];

export interface ShopeeListing {
  externalItemId: string;
  externalModelId?: string;
  sellerSku: string;
  itemName: string;
  modelName: string;
  price: number;
  stock: number;
  weightGrams?: number;
}

interface PriceAndStock {
  price_info?: { original_price?: unknown }[] | null;
  stock_info_v2?: { summary_info?: { total_available_stock?: unknown } | null } | null;
}

interface ShopeeItemListAnswer {
  response?: {
    item?: { item_id?: unknown }[] | null;
    has_next_page?: unknown;
    next_offset?: unknown;
  };
}

export interface ShopeeItemBaseInfo extends PriceAndStock {
  item_id?: unknown;
  item_name?: unknown;
  item_sku?: unknown;
  has_model?: unknown;
  weight?: unknown;
}

interface ShopeeBaseInfoAnswer {
  response?: { item_list?: ShopeeItemBaseInfo[] | null };
}

export interface ShopeeModel extends PriceAndStock {
  model_id?: unknown;
  model_sku?: unknown;
  model_name?: unknown;
  tier_index?: unknown;
}

export interface ShopeeModelList {
  tier_variation?: { option_list?: { option?: unknown }[] | null }[] | null;
  model?: ShopeeModel[] | null;
}

interface ShopeeModelListAnswer {
  response?: ShopeeModelList;
}

export async function fetchShopeeListings(
  client: ShopeeClient,
  accessToken: string,
  shopId: string,
): Promise<ShopeeListing[]> {
  const itemIds = new Set<string>();
  for (const status of SHOPEE_IMPORTED_ITEM_STATUSES) {
    await collectItemIds(client, accessToken, shopId, status, itemIds);
  }

  const wanted = [...itemIds];
  const listings: ShopeeListing[] = [];
  for (let i = 0; i < wanted.length; i += SHOPEE_BASE_INFO_BATCH) {
    const batch = wanted.slice(i, i + SHOPEE_BASE_INFO_BATCH);
    const answer = await client.shopRequest<ShopeeBaseInfoAnswer>('GET', BASE_INFO_PATH, accessToken, shopId, {
      item_id_list: batch,
    });
    const items = answer?.response?.item_list;
    if (!Array.isArray(items)) {
      throw new ShopeeApiError(BASE_INFO_PATH, 'invalid_response', 'item base info list missing');
    }
    for (const item of items) {
      const itemId = text(item?.item_id);
      if (!itemId) continue;
      let models: ShopeeModelList | undefined;
      if (item.has_model === true) {
        const modelAnswer = await client.shopRequest<ShopeeModelListAnswer>(
          'GET',
          MODEL_LIST_PATH,
          accessToken,
          shopId,
          { item_id: itemId },
        );
        models = modelAnswer?.response;
        if (!models || typeof models !== 'object') {
          throw new ShopeeApiError(MODEL_LIST_PATH, 'invalid_response', 'model list response missing');
        }
      }
      listings.push(...normalizeShopeeItem(item, models));
    }
  }
  return listings;
}

async function collectItemIds(
  client: ShopeeClient,
  accessToken: string,
  shopId: string,
  status: string,
  itemIds: Set<string>,
): Promise<void> {
  let offset = 0;
  for (;;) {
    const answer = await client.shopRequest<ShopeeItemListAnswer>('GET', ITEM_LIST_PATH, accessToken, shopId, {
      offset,
      page_size: SHOPEE_ITEM_PAGE_SIZE,
      item_status: status,
    });
    const response = answer?.response;
    if (!response || typeof response !== 'object') {
      throw new ShopeeApiError(ITEM_LIST_PATH, 'invalid_response', 'item list response missing');
    }
    for (const row of Array.isArray(response.item) ? response.item : []) {
      const id = text(row?.item_id);
      if (id) itemIds.add(id);
    }
    if (response.has_next_page !== true) return;
    const next = num(response.next_offset);
    if (!(next > offset)) {
      throw new ShopeeApiError(ITEM_LIST_PATH, 'invalid_response', 'item list paging did not advance');
    }
    offset = next;
  }
}

export function normalizeShopeeItem(item: ShopeeItemBaseInfo, models?: ShopeeModelList): ShopeeListing[] {
  const externalItemId = text(item.item_id);
  const itemSku = text(item.item_sku);
  const itemName = text(item.item_name);
  const grams = Math.round(num(item.weight) * 1000);
  const weight = grams > 0 ? { weightGrams: grams } : {};
  const rows = Array.isArray(models?.model) ? models.model : [];

  if (rows.length === 0) {
    return [
      { externalItemId, sellerSku: itemSku, itemName, modelName: '', price: price(item), stock: stock(item), ...weight },
    ];
  }

  const tiers = Array.isArray(models?.tier_variation) ? models.tier_variation : [];
  return rows.map((model) => {
    const picked = (Array.isArray(model.tier_index) ? model.tier_index : [])
      .map((index, tier) => {
        const options = tiers[tier]?.option_list;
        return Array.isArray(options) && typeof index === 'number' ? text(options[index]?.option) : '';
      })
      .filter((option) => option !== '');
    const modelId = text(model.model_id);
    return {
      externalItemId,
      ...(modelId ? { externalModelId: modelId } : {}),
      sellerSku: text(model.model_sku) || itemSku,
      itemName,
      modelName: picked.length > 0 ? picked.join(' / ') : text(model.model_name),
      price: price(model),
      stock: stock(model),
      ...weight,
    };
  });
}

function price(source: PriceAndStock): number {
  const info = Array.isArray(source.price_info) ? source.price_info[0] : undefined;
  return Math.round(num(info?.original_price));
}

function stock(source: PriceAndStock): number {
  return Math.round(num(source.stock_info_v2?.summary_info?.total_available_stock));
}

function text(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : 0;
}
