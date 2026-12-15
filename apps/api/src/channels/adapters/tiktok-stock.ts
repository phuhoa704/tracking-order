import { TikTokApiError, TikTokShopClient } from './tiktok-client';
import { StockPushFailure, StockPushItem } from './channel-adapter.interface';
import { oneLine, shopeeId as id, shopeeText as text } from './shopee-values';

// Get Warehouse List, query shop_cipher and no body; data.warehouses is "omitted when the result contains no
// warehouse": https://partner.tiktokshop.com/docv2/page/650aa418defece02be6e66b6
export const TIKTOK_WAREHOUSE_LIST_PATH = '/logistics/202309/warehouses';
// The warehouse that ships products; the default one is used "if a product is listed with no designated warehouse"
// (same page).
const SALES_WAREHOUSE = 'SALES_WAREHOUSE';

// Update Inventory, query shop_cipher: https://partner.tiktokshop.com/docv2/page/6503068fc20ad60284b38858
// Without sku_warehouse_stock_update_mode the DEFAULT mode applies: the list must hold a warehouse already linked to
// the SKU and other links are kept. FULL unlinks every warehouse left out and is "not recommended for inventory
// synchronization". A product holds at most 100 SKUs (12052050), so one request per product needs no batching.
// The quantity is the OMS available stock as it is, 0 included. The page gives quantity "Valid range: [1, 99,999]"
// while its error 12052055 says 0 to 999,999; whether 0 is taken is unverified, so a refusal of it stays a failed
// listing with TikTok's code.
export function tiktokInventoryUpdatePath(productId: string): string {
  return `/product/202309/products/${productId}/inventory/update`;
}

// The product, SKU and warehouse codes of the Update Inventory error table are all 8 digits starting with 120.
const PRODUCT_REFUSAL_CODE = /^120\d{5}$/;

export const NOT_A_TIKTOK_ID = 'not a TikTok Shop product or SKU id';
export const TIKTOK_NO_DEFAULT_WAREHOUSE = 'TikTok Shop has no default sales warehouse';
export const TIKTOK_SEVERAL_DEFAULT_WAREHOUSES = 'TikTok Shop has more than one default sales warehouse';

const REASON_MAX = 100;
// Product and SKU ids have 19 digits (sample 1729382561353664372), beyond Number.MAX_SAFE_INTEGER: they stay strings.
const DIGITS_ONLY = /^\d+$/;

interface TikTokWarehouseEntry {
  id?: unknown;
  type?: unknown;
  is_default?: unknown;
}

export interface TikTokInventoryBody {
  skus: { id: string; inventory: { warehouse_id: string; quantity: number }[] }[];
}

// A code 0 answer "can still include" data.errors for single SKU and warehouse updates (Update Inventory page).
interface TikTokInventoryError {
  code?: unknown;
  message?: unknown;
  detail?: {
    sku_id?: unknown;
    extra_errors?: { warehouse_id?: unknown; code?: unknown; message?: unknown }[] | null;
  } | null;
}

interface TikTokInventoryAnswer {
  errors?: unknown;
}

export async function defaultSalesWarehouseId(
  client: TikTokShopClient,
  accessToken: string,
  shopCipher: string,
): Promise<string> {
  const data = await client.request<{ warehouses?: unknown } | undefined>(
    'GET',
    TIKTOK_WAREHOUSE_LIST_PATH,
    accessToken,
    { query: { shop_cipher: shopCipher } },
  );
  if (!data || typeof data !== 'object') {
    throw new TikTokApiError(TIKTOK_WAREHOUSE_LIST_PATH, 'invalid_response', 'warehouse list data missing');
  }
  const warehouses = Array.isArray(data.warehouses) ? (data.warehouses as TikTokWarehouseEntry[]) : [];
  const defaults = warehouses.filter(
    (entry) => !!entry && typeof entry === 'object' && id(entry.type) === SALES_WAREHOUSE && entry.is_default === true,
  );
  if (defaults.length === 0) throw new Error(TIKTOK_NO_DEFAULT_WAREHOUSE);
  if (defaults.length > 1) throw new Error(TIKTOK_SEVERAL_DEFAULT_WAREHOUSES);
  const warehouseId = id(defaults[0].id);
  if (!warehouseId) {
    throw new TikTokApiError(TIKTOK_WAREHOUSE_LIST_PATH, 'invalid_response', 'default sales warehouse id missing');
  }
  return warehouseId;
}

export function buildTikTokInventoryBody(
  warehouseId: string,
  skus: { skuId: string; quantity: number }[],
): TikTokInventoryBody {
  return {
    skus: skus.map((sku) => ({ id: sku.skuId, inventory: [{ warehouse_id: warehouseId, quantity: sku.quantity }] })),
  };
}

// data.errors messages are not redacted by the client, and TikTok messages can echo request values.
function redactor(secrets: string[]): (value: string) => string {
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    forms.add(secret);
    forms.add(encodeURIComponent(secret));
    forms.add(new URLSearchParams({ v: secret }).toString().slice(2));
  }
  const ordered = [...forms].sort((a, b) => b.length - a.length);
  return (value) => ordered.reduce((result, form) => result.split(form).join('[redacted]'), value);
}

function refusalReason(code: unknown, message: unknown, redact: (value: string) => string): string {
  const joined = oneLine(`${text(code)} ${oneLine(text(message))}`);
  return redact(joined).slice(0, REASON_MAX).trim() || 'refused';
}

function hasText(value: unknown): boolean {
  return text(value) !== '';
}

function entryReason(entry: TikTokInventoryError, redact: (value: string) => string): string {
  const list = entry.detail?.extra_errors;
  const extras = Array.isArray(list) ? list : [];
  const extra = extras.find((e) => !!e && typeof e === 'object' && (hasText(e.code) || hasText(e.message)));
  if (extra) return refusalReason(extra.code, extra.message, redact);
  return refusalReason(entry.code, entry.message, redact);
}

// TikTokApiError carries "TikTok <path> failed: <code> <message>", the message already redacted by the client.
function productRefusalReason(err: TikTokApiError, redact: (value: string) => string): string {
  const marker = `failed: ${err.code}`;
  const at = err.message.indexOf(marker);
  const message = at >= 0 ? err.message.slice(at + marker.length) : '';
  return refusalReason(err.code, message, redact);
}

interface SendableListing {
  item: StockPushItem;
  skuId: string;
}

export async function pushTikTokStock(
  client: TikTokShopClient,
  accessToken: string,
  shopCipher: string,
  items: StockPushItem[],
): Promise<{ updated: number; failed: StockPushFailure[] }> {
  const failed: StockPushFailure[] = [];
  const byProduct = new Map<string, SendableListing[]>();

  for (const item of items) {
    const productId = (item.externalItemId ?? '').trim();
    const skuId = (item.externalModelId ?? '').trim();
    if (!DIGITS_ONLY.test(productId) || !DIGITS_ONLY.test(skuId)) {
      failed.push({ externalSku: item.externalSku, reason: NOT_A_TIKTOK_ID });
      continue;
    }
    const group = byProduct.get(productId) ?? [];
    // TikTok refuses a request naming one SKU twice (12052553 "Sku id duplicate").
    if (group.some((listing) => listing.skuId === skuId)) {
      failed.push({ externalSku: item.externalSku, reason: `TikTok Shop SKU ${skuId} mapped twice` });
      continue;
    }
    group.push({ item, skuId });
    byProduct.set(productId, group);
  }
  if (byProduct.size === 0) return { updated: 0, failed };

  const redact = redactor([accessToken, shopCipher]);
  const warehouseId = await defaultSalesWarehouseId(client, accessToken, shopCipher);

  let updated = 0;
  // One request at a time: "Avoid bursts", https://partner.tiktokshop.com/docv2/page/64f1991d64ed2e0295f3d2c0
  for (const [productId, listings] of byProduct) {
    const body = buildTikTokInventoryBody(
      warehouseId,
      listings.map((listing) => ({ skuId: listing.skuId, quantity: listing.item.availableStock })),
    );

    let answer: TikTokInventoryAnswer | undefined;
    try {
      answer = await client.request<TikTokInventoryAnswer | undefined>(
        'POST',
        tiktokInventoryUpdatePath(productId),
        accessToken,
        { query: { shop_cipher: shopCipher }, body },
      );
    } catch (err) {
      if (!(err instanceof TikTokApiError) || !PRODUCT_REFUSAL_CODE.test(err.code)) throw err;
      const reason = productRefusalReason(err, redact);
      for (const listing of listings) failed.push({ externalSku: listing.item.externalSku, reason });
      continue;
    }

    const sent = new Set(listings.map((listing) => listing.skuId));
    const refused = new Map<string, string>();
    let refusedWholeProduct: string | null = null;
    const errors = answer && typeof answer === 'object' && Array.isArray(answer.errors) ? answer.errors : [];
    for (const entry of errors as TikTokInventoryError[]) {
      if (!entry || typeof entry !== 'object') continue;
      const reason = entryReason(entry, redact);
      const skuId = id(entry.detail?.sku_id);
      // An entry naming none of the sent SKUs cannot be matched to one listing, so none of the product counts as taken.
      if (!sent.has(skuId)) refusedWholeProduct = refusedWholeProduct ?? reason;
      else if (!refused.has(skuId)) refused.set(skuId, reason);
    }

    for (const listing of listings) {
      const reason = refusedWholeProduct ?? refused.get(listing.skuId);
      if (reason) failed.push({ externalSku: listing.item.externalSku, reason });
      else updated++;
    }
  }

  return { updated, failed };
}
