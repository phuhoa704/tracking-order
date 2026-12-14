import { Logger } from '@nestjs/common';
import { OrderStatus, PaymentMethod, SalesChannel } from '@oms/database';
import { NormalizedExternalOrder } from './channel-adapter.interface';
import { TikTokApiError, TikTokShopClient } from './tiktok-client';
import { oneLine, shopeeText as text } from './shopee-values';

// Get Order List: https://partner.tiktokshop.com/docv2/page/650aa8094a0bb702c06df242
const ORDER_SEARCH_PATH = '/order/202309/orders/search';

// page_size "Valid range: [1-100]" (Get Order List).
export const TIKTOK_ORDER_PAGE_SIZE = 100;
export const TIKTOK_ORDER_DEFAULT_LOOKBACK_SECONDS = 15 * 86400;

// Documented status values: Get Order List `status` and "Order Status Definition" in
// https://partner.tiktokshop.com/docv2/page/650b1b4bbace3e02b76d1011
// ON_HOLD orders are paid but may not be fulfilled yet; PARTIALLY_SHIPPING reaches
// AWAITING_COLLECTION only once every item has shipment arranged.
export const TIKTOK_ORDER_STATUS: Record<string, OrderStatus> = {
  UNPAID: OrderStatus.NEW,
  ON_HOLD: OrderStatus.NEW,
  AWAITING_SHIPMENT: OrderStatus.CONFIRMED,
  PARTIALLY_SHIPPING: OrderStatus.CONFIRMED,
  AWAITING_COLLECTION: OrderStatus.READY_TO_SHIP,
  IN_TRANSIT: OrderStatus.SHIPPING,
  DELIVERED: OrderStatus.DELIVERED,
  COMPLETED: OrderStatus.DELIVERED,
  CANCELLED: OrderStatus.CANCELLED,
};

interface TikTokLineItem {
  sku_id?: unknown;
  seller_sku?: unknown;
  product_id?: unknown;
  product_name?: unknown;
  sku_name?: unknown;
  sale_price?: unknown;
  original_price?: unknown;
}

export interface TikTokOrder {
  id?: unknown;
  status?: unknown;
  is_cod?: unknown;
  buyer_message?: unknown;
  shipping_provider?: unknown;
  tracking_number?: unknown;
  payment?: {
    currency?: unknown;
    shipping_fee?: unknown;
    total_amount?: unknown;
  } | null;
  // Left out while the order is UNPAID, ON_HOLD or CANCELLED (Get Order List).
  recipient_address?: {
    name?: unknown;
    phone_number?: unknown;
    full_address?: unknown;
  } | null;
  line_items?: TikTokLineItem[] | null;
}

interface TikTokOrderListData {
  next_page_token?: unknown;
  orders?: unknown;
}

// One update-time range per run, pages read one after another: rate-limits.md 5.2 and 5.3,
// "Prefer incremental sync and avoid full pulls", "Avoid bursts":
// https://partner.tiktokshop.com/docv2/page/64f1991d64ed2e0295f3d2c0
export async function fetchTikTokOrders(
  client: TikTokShopClient,
  accessToken: string,
  shopCipher: string,
  since: Date | undefined,
  logger: Logger,
): Promise<NormalizedExternalOrder[]> {
  const now = Math.floor(Date.now() / 1000);
  const from = since ? Math.floor(since.getTime() / 1000) : now - TIKTOK_ORDER_DEFAULT_LOOKBACK_SECONDS;
  if (from >= now) return [];

  const body = { update_time_ge: from, update_time_lt: now };
  // Update times can move during the search, so an order may show on two pages; the later copy wins.
  const byId = new Map<unknown, TikTokOrder>();
  const usedTokens = new Set<string>();
  let pageToken = '';
  for (;;) {
    const data = await client.request<TikTokOrderListData | undefined>('POST', ORDER_SEARCH_PATH, accessToken, {
      query: {
        shop_cipher: shopCipher,
        page_size: TIKTOK_ORDER_PAGE_SIZE,
        sort_field: 'update_time',
        sort_order: 'ASC',
        page_token: pageToken || undefined,
      },
      body,
    });
    if (!data || typeof data !== 'object') {
      throw new TikTokApiError(ORDER_SEARCH_PATH, 'invalid_response', 'order list data missing');
    }
    const rows = Array.isArray(data.orders) ? (data.orders as TikTokOrder[]) : [];
    for (const row of rows) {
      const id = text(row?.id);
      byId.set(id || Symbol('no id'), row);
    }
    const next = text(data.next_page_token);
    if (rows.length === 0 || !next) break;
    usedTokens.add(pageToken);
    if (usedTokens.has(next)) {
      throw new TikTokApiError(ORDER_SEARCH_PATH, 'invalid_response', 'order list paging did not advance');
    }
    pageToken = next;
  }

  const orders: NormalizedExternalOrder[] = [];
  for (const row of byId.values()) {
    const result = normalizeTikTokOrder(row);
    if ('skip' in result) {
      logger.warn(
        `Skipped TikTok Shop order ${oneLine(text(row?.id)) || '(none)'} status ${oneLine(text(row?.status)) || '(none)'}: ${result.skip}`,
      );
      continue;
    }
    const currency = text(row.payment?.currency);
    if (currency && currency !== 'VND') {
      logger.warn(
        `TikTok Shop order ${oneLine(result.order.externalOrderId)} status ${oneLine(text(row.status))}: currency ${oneLine(currency)} is not VND`,
      );
    }
    orders.push(result.order);
  }
  return orders;
}

// Each line item is one unit and has no quantity field ("Order Structure"):
// https://partner.tiktokshop.com/docv2/page/650b1b4bbace3e02b76d1011
export function normalizeTikTokOrder(
  order: TikTokOrder,
): { order: NormalizedExternalOrder } | { skip: string } {
  const id = text(order?.id);
  if (!id) return { skip: 'no order id' };
  const code = text(order.status);
  const status = Object.hasOwn(TIKTOK_ORDER_STATUS, code) ? TIKTOK_ORDER_STATUS[code] : undefined;
  if (!status) return { skip: 'order status not mapped' };
  const lines = Array.isArray(order.line_items) ? order.line_items : [];
  if (lines.length === 0) return { skip: 'no line items' };

  const groups = new Map<string, NormalizedExternalOrder['items'][number]>();
  for (const line of lines) {
    const sale = amount(line?.sale_price);
    const unitPrice = sale > 0 ? sale : amount(line?.original_price);
    const key = JSON.stringify([text(line?.sku_id) || text(line?.seller_sku), unitPrice]);
    const group = groups.get(key);
    if (group) {
      group.quantity += 1;
      continue;
    }
    groups.set(key, {
      externalSku: text(line?.seller_sku),
      externalItemId: text(line?.product_id) || undefined,
      productName: text(line?.product_name),
      variantName: text(line?.sku_name),
      quantity: 1,
      unitPrice,
    });
  }
  const items = [...groups.values()];

  const payment = order.payment ?? {};
  const shippingFee = amount(payment.shipping_fee);
  const subtotal = items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const hasTotal = typeof payment.total_amount === 'number' || typeof payment.total_amount === 'string';
  const discountAmount = hasTotal ? Math.max(0, subtotal + shippingFee - amount(payment.total_amount)) : 0;
  const address = order.recipient_address ?? {};

  return {
    order: {
      externalOrderId: id,
      channel: SalesChannel.TIKTOK_SHOP,
      status,
      paymentMethod: order.is_cod === true ? PaymentMethod.COD : PaymentMethod.PREPAID,
      recipientName: text(address.name),
      recipientPhone: text(address.phone_number),
      shippingAddress: text(address.full_address),
      shippingFee,
      discountAmount,
      carrierCode: text(order.shipping_provider) || undefined,
      trackingNumber: text(order.tracking_number) || undefined,
      customerNote: text(order.buyer_message) || undefined,
      items,
    },
  };
}

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : 0;
}

function amount(value: unknown): number {
  return Math.round(num(value));
}
