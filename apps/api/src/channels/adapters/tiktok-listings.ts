import { TikTokApiError, TikTokShopClient } from './tiktok-client';
import { oneLine, shopeeId as id, shopeeNumber as numberOf, shopeeText as text } from './shopee-values';

// Search Products: https://partner.tiktokshop.com/docv2/page/67b837b685619104a6846369
export const TIKTOK_PRODUCT_SEARCH_PATH = '/product/202502/products/search';
// Get Product: https://partner.tiktokshop.com/docv2/page/6509d85b4a0bb702c057fdda
const PRODUCT_DETAIL_PATH = '/product/202309/products';

// page_size "Valid range: [1-100]" (Search Products).
export const TIKTOK_PRODUCT_PAGE_SIZE = 100;

// ACTIVATE is live; SELLER_DEACTIVATED is taken off the shelf by the seller and can be reactivated
// at any time: https://partner.tiktokshop.com/docv2/page/650b23eef1fd3102b93d2326
// The Search Products body `status` takes one value, so each status is searched on its own.
// Search Products fails with 12052180 above 10000 results; whether that cap counts per status is unverified.
export const TIKTOK_IMPORTED_PRODUCT_STATUSES = ['ACTIVATE', 'SELLER_DEACTIVATED'];

const DIGITS_ONLY = /^\d+$/;

export interface TikTokListing {
  externalItemId: string;
  externalModelId?: string;
  sellerSku: string;
  itemName: string;
  modelName: string;
  price: number;
  stock: number;
  weightGrams?: number;
}

// Search Products answer fields; leaving out product_field_options and sku_field_options returns every field.
interface TikTokSearchSku {
  id?: unknown;
  seller_sku?: unknown;
  price?: { sale_price?: unknown; tax_exclusive_price?: unknown } | null;
  inventory?: { quantity?: unknown; backorder_quantity?: unknown }[] | null;
}

export interface TikTokSearchProduct {
  id?: unknown;
  title?: unknown;
  status?: unknown;
  skus?: TikTokSearchSku[] | null;
}

interface TikTokProductSearchData {
  products?: unknown;
  next_page_token?: unknown;
}

// Get Product answer: data.skus[] with id and sales_attributes[] (name, value_name).
interface TikTokProductDetailData {
  skus?: unknown;
}

interface TikTokDetailSku {
  id?: unknown;
  sales_attributes?: { name?: unknown; value_name?: unknown }[] | null;
}

// Pages and products are read one after another: rate-limits.md "Avoid bursts",
// https://partner.tiktokshop.com/docv2/page/64f1991d64ed2e0295f3d2c0
export async function fetchTikTokListings(
  client: TikTokShopClient,
  accessToken: string,
  shopCipher: string,
): Promise<TikTokListing[]> {
  // A product can show on two pages or under both statuses; the later copy wins, in first-seen order.
  const byId = new Map<string, TikTokSearchProduct>();
  for (const status of TIKTOK_IMPORTED_PRODUCT_STATUSES) {
    await collectProducts(client, accessToken, shopCipher, status, byId);
  }

  const listings: TikTokListing[] = [];
  for (const [productId, product] of byId) {
    const skus = Array.isArray(product.skus) ? product.skus : [];
    let skuNames: Map<string, string> | undefined;
    if (skus.length > 1 && DIGITS_ONLY.test(productId)) {
      skuNames = await fetchSkuNames(client, accessToken, shopCipher, productId);
    }
    listings.push(...normalizeTikTokProduct(product, skuNames));
  }
  return listings;
}

async function collectProducts(
  client: TikTokShopClient,
  accessToken: string,
  shopCipher: string,
  status: string,
  byId: Map<string, TikTokSearchProduct>,
): Promise<void> {
  const usedTokens = new Set<string>();
  let pageToken = '';
  for (;;) {
    const data = await client.request<TikTokProductSearchData | undefined>(
      'POST',
      TIKTOK_PRODUCT_SEARCH_PATH,
      accessToken,
      {
        query: {
          shop_cipher: shopCipher,
          page_size: TIKTOK_PRODUCT_PAGE_SIZE,
          page_token: pageToken || undefined,
        },
        body: { status },
      },
    );
    if (!data || typeof data !== 'object') {
      throw new TikTokApiError(TIKTOK_PRODUCT_SEARCH_PATH, 'invalid_response', 'product list data missing');
    }
    const rows = Array.isArray(data.products) ? (data.products as TikTokSearchProduct[]) : [];
    for (const row of rows) {
      const productId = id(row?.id);
      if (!productId) continue;
      byId.set(productId, row);
    }
    const next = text(data.next_page_token);
    if (rows.length === 0 || !next) return;
    usedTokens.add(pageToken);
    if (usedTokens.has(next)) {
      throw new TikTokApiError(TIKTOK_PRODUCT_SEARCH_PATH, 'invalid_response', 'product list paging did not advance');
    }
    pageToken = next;
  }
}

async function fetchSkuNames(
  client: TikTokShopClient,
  accessToken: string,
  shopCipher: string,
  productId: string,
): Promise<Map<string, string>> {
  const path = `${PRODUCT_DETAIL_PATH}/${productId}`;
  const data = await client.request<TikTokProductDetailData | undefined>('GET', path, accessToken, {
    query: { shop_cipher: shopCipher },
  });
  if (!data || typeof data !== 'object' || !Array.isArray(data.skus)) {
    throw new TikTokApiError(path, 'invalid_response', 'product detail missing');
  }
  const names = new Map<string, string>();
  for (const sku of data.skus as TikTokDetailSku[]) {
    const skuId = id(sku?.id);
    if (!skuId) continue;
    const attributes = Array.isArray(sku.sales_attributes) ? sku.sales_attributes : [];
    const name = attributes
      .map((attribute) => oneLine(text(attribute?.value_name)))
      .filter((value) => value !== '')
      .join(' / ');
    names.set(skuId, name);
  }
  return names;
}

export function normalizeTikTokProduct(
  product: TikTokSearchProduct,
  skuNames?: Map<string, string>,
): TikTokListing[] {
  const externalItemId = id(product?.id);
  if (!externalItemId) return [];
  const itemName = oneLine(text(product.title));
  const skus = Array.isArray(product.skus) ? product.skus : [];
  return skus.map((sku) => {
    const skuId = id(sku?.id);
    return {
      externalItemId,
      ...(skuId ? { externalModelId: skuId } : {}),
      sellerSku: text(sku?.seller_sku),
      itemName,
      modelName: (skuId && skuNames?.get(skuId)) || '',
      price: price(sku),
      stock: stock(sku),
    };
  });
}

// Search Products calls tax_exclusive_price a local seller's display price and sale_price a global
// seller's (https://partner.tiktokshop.com/docv2/page/67b837b685619104a6846369); Get Product calls
// sale_price every seller's display price (https://partner.tiktokshop.com/docv2/page/6509d85b4a0bb702c057fdda).
// sale_price first, then tax_exclusive_price, is the display price under both readings; unverified.
function price(sku: TikTokSearchSku | undefined): number {
  const sale = numberOf(sku?.price?.sale_price) ?? 0;
  if (sale > 0) return Math.round(sale);
  return Math.round(numberOf(sku?.price?.tax_exclusive_price) ?? 0);
}

// inventory[].quantity is per warehouse, "in-stock inventory that can be shipped immediately";
// backorder_quantity is not stock on hand (Search Products).
function stock(sku: TikTokSearchSku | undefined): number {
  const rows = Array.isArray(sku?.inventory) ? sku.inventory : [];
  let total = 0;
  for (const row of rows) {
    const quantity = numberOf(row?.quantity);
    if (quantity !== null && quantity > 0) total += quantity;
  }
  return Math.round(total);
}
