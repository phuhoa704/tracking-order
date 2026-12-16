import { ShopeeClient } from './shopee-client';
import { StockPushFailure, StockPushItem } from './channel-adapter.interface';

// Unverified against open.shopee.com: the path, every body and answer field name below, the use of model id 0
// for an item without models, whether location_id is needed for multi-warehouse sellers, and any per-request
// model limit or rate limit. Items are sent one request at a time with no batching or pause of our own.
export const SHOPEE_UPDATE_STOCK_PATH = '/api/v2/product/update_stock';
// Unverified: model id sent for a listing that has no Shopee model.
export const SHOPEE_NO_MODEL_ID = 0;

export const NOT_A_SHOPEE_ID = 'not a Shopee item or model id';
const REASON_MAX = 100;
const DIGITS = /^\d+$/;

// Unverified field names: item_id, stock_list, model_id, seller_stock, stock.
export interface ShopeeUpdateStockBody {
  item_id: number;
  stock_list: { model_id: number; seller_stock: { stock: number }[] }[];
}

// Unverified field names: response.failure_list[].model_id and failed_reason.
interface ShopeeUpdateStockAnswer {
  response?: {
    failure_list?: { model_id?: unknown; failed_reason?: unknown }[] | null;
  } | null;
}

export function buildUpdateStockBody(itemId: number, models: { modelId: number; stock: number }[]): ShopeeUpdateStockBody {
  return {
    item_id: itemId,
    stock_list: models.map((model) => ({ model_id: model.modelId, seller_stock: [{ stock: model.stock }] })),
  };
}

export function shopeeRefusalReason(value: unknown): string {
  const text = typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim().slice(0, REASON_MAX).trim() : '';
  return text || 'refused';
}

function shopeeNumber(value: string | null | undefined): number | null {
  const text = (value ?? '').trim();
  if (!DIGITS.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

interface SendableListing {
  item: StockPushItem;
  modelId: number;
}

export async function pushShopeeStock(
  client: ShopeeClient,
  accessToken: string,
  shopId: string,
  items: StockPushItem[],
): Promise<{ updated: number; failed: StockPushFailure[] }> {
  const failed: StockPushFailure[] = [];
  const byItem = new Map<number, SendableListing[]>();

  for (const item of items) {
    const itemId = shopeeNumber(item.externalItemId);
    const hasModel = (item.externalModelId ?? '').trim() !== '';
    const modelId = hasModel ? shopeeNumber(item.externalModelId) : SHOPEE_NO_MODEL_ID;
    if (itemId === null || modelId === null) {
      failed.push({ externalSku: item.externalSku, reason: NOT_A_SHOPEE_ID });
      continue;
    }
    const group = byItem.get(itemId) ?? [];
    group.push({ item, modelId });
    byItem.set(itemId, group);
  }

  let updated = 0;
  for (const [itemId, listings] of byItem) {
    const body = buildUpdateStockBody(
      itemId,
      listings.map((listing) => ({ modelId: listing.modelId, stock: listing.item.availableStock })),
    );
    const answer = await client.shopRequest<ShopeeUpdateStockAnswer>(
      'POST',
      SHOPEE_UPDATE_STOCK_PATH,
      accessToken,
      shopId,
      { ...body },
    );

    const refused = new Map<number, string>();
    let refusedWholeItem: string | null = null;
    const failures = answer?.response?.failure_list;
    for (const entry of Array.isArray(failures) ? failures : []) {
      const reason = shopeeRefusalReason(entry?.failed_reason);
      const raw = entry?.model_id;
      const modelId = typeof raw === 'number' ? raw : shopeeNumber(typeof raw === 'string' ? raw : null);
      // An entry that names no model cannot be matched to one listing, so none of the item's listings count as taken.
      if (modelId === null || !Number.isSafeInteger(modelId)) refusedWholeItem = refusedWholeItem ?? reason;
      else if (!refused.has(modelId)) refused.set(modelId, reason);
    }

    for (const listing of listings) {
      const reason = refusedWholeItem ?? refused.get(listing.modelId);
      if (reason) failed.push({ externalSku: listing.item.externalSku, reason });
      else updated++;
    }
  }

  return { updated, failed };
}
