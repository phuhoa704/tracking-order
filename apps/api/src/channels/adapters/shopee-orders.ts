import { Logger } from '@nestjs/common';
import { OrderStatus, PaymentMethod, SalesChannel } from '@oms/database';
import { NormalizedExternalOrder } from './channel-adapter.interface';
import { ShopeeApiError, ShopeeClient } from './shopee-client';
import { oneLine, shopeeText as text } from './shopee-values';

const ORDER_LIST_PATH = '/api/v2/order/get_order_list';
const ORDER_DETAIL_PATH = '/api/v2/order/get_order_detail';

export const SHOPEE_ORDER_WINDOW_SECONDS = 15 * 86400;
export const SHOPEE_ORDER_PAGE_SIZE = 100;
export const SHOPEE_ORDER_DETAIL_BATCH = 50;
export const SHOPEE_ORDER_DETAIL_FIELDS =
  'recipient_address,item_list,total_amount,estimated_shipping_fee,shipping_carrier,payment_method';

export const SHOPEE_ORDER_STATUS: Record<string, OrderStatus> = {
  UNPAID: OrderStatus.NEW,
  READY_TO_SHIP: OrderStatus.CONFIRMED,
  PROCESSED: OrderStatus.READY_TO_SHIP,
  RETRY_SHIP: OrderStatus.READY_TO_SHIP,
  SHIPPED: OrderStatus.SHIPPING,
  TO_CONFIRM_RECEIVE: OrderStatus.SHIPPING,
  COMPLETED: OrderStatus.DELIVERED,
  IN_CANCEL: OrderStatus.CANCELLED,
  CANCELLED: OrderStatus.CANCELLED,
  TO_RETURN: OrderStatus.RETURNING,
};

interface ShopeeOrderListAnswer {
  response?: {
    more?: unknown;
    next_cursor?: unknown;
    order_list?: { order_sn?: unknown }[];
  };
}

interface ShopeeOrderItem {
  item_id?: unknown;
  item_name?: unknown;
  item_sku?: unknown;
  model_name?: unknown;
  model_sku?: unknown;
  model_quantity_purchased?: unknown;
  model_original_price?: unknown;
  model_discounted_price?: unknown;
}

export interface ShopeeOrderDetail {
  order_sn?: unknown;
  order_status?: unknown;
  cod?: unknown;
  currency?: unknown;
  total_amount?: unknown;
  estimated_shipping_fee?: unknown;
  shipping_carrier?: unknown;
  message_to_seller?: unknown;
  recipient_address?: {
    name?: unknown;
    phone?: unknown;
    full_address?: unknown;
    state?: unknown;
    city?: unknown;
    district?: unknown;
    town?: unknown;
  } | null;
  item_list?: ShopeeOrderItem[] | null;
}

interface ShopeeOrderDetailAnswer {
  response?: { order_list?: ShopeeOrderDetail[] };
}

export async function fetchShopeeOrders(
  client: ShopeeClient,
  accessToken: string,
  shopId: string,
  since: Date | undefined,
  logger: Logger,
): Promise<NormalizedExternalOrder[]> {
  const now = Math.floor(Date.now() / 1000);
  const from = since ? Math.floor(since.getTime() / 1000) : now - SHOPEE_ORDER_WINDOW_SECONDS;
  if (from >= now) return [];

  const orderSns = new Set<string>();
  for (let start = from; start < now; start += SHOPEE_ORDER_WINDOW_SECONDS) {
    const end = Math.min(start + SHOPEE_ORDER_WINDOW_SECONDS, now);
    await collectWindow(client, accessToken, shopId, start, end, orderSns);
  }

  const wanted = [...orderSns];
  const orders: NormalizedExternalOrder[] = [];
  for (let i = 0; i < wanted.length; i += SHOPEE_ORDER_DETAIL_BATCH) {
    const batch = wanted.slice(i, i + SHOPEE_ORDER_DETAIL_BATCH);
    const answer = await client.shopRequest<ShopeeOrderDetailAnswer>(
      'GET',
      ORDER_DETAIL_PATH,
      accessToken,
      shopId,
      { order_sn_list: batch, response_optional_fields: SHOPEE_ORDER_DETAIL_FIELDS },
    );
    const details = answer?.response?.order_list;
    if (!Array.isArray(details)) {
      throw new ShopeeApiError(ORDER_DETAIL_PATH, 'invalid_response', 'order detail list missing');
    }
    for (const detail of details) {
      const result = normalizeShopeeOrder(detail);
      if ('skip' in result) {
        logger.warn(
          `Skipped Shopee order ${oneLine(text(detail?.order_sn)) || '(none)'} status ${oneLine(text(detail?.order_status)) || '(none)'}: ${result.skip}`,
        );
        continue;
      }
      if (text(detail.currency) && text(detail.currency) !== 'VND') {
        logger.warn(
          `Shopee order ${oneLine(result.order.externalOrderId)} status ${oneLine(text(detail.order_status))}: currency ${oneLine(text(detail.currency))} is not VND`,
        );
      }
      orders.push(result.order);
    }
    const returned = new Set(details.map((detail) => text(detail?.order_sn)));
    for (const sn of batch) {
      if (!returned.has(sn)) {
        logger.warn(`Skipped Shopee order ${oneLine(sn)}: missing from the order detail answer`);
      }
    }
  }
  return orders;
}

async function collectWindow(
  client: ShopeeClient,
  accessToken: string,
  shopId: string,
  timeFrom: number,
  timeTo: number,
  orderSns: Set<string>,
): Promise<void> {
  const usedCursors = new Set<string>();
  let cursor = '';
  for (;;) {
    const answer = await client.shopRequest<ShopeeOrderListAnswer>(
      'GET',
      ORDER_LIST_PATH,
      accessToken,
      shopId,
      {
        time_range_field: 'update_time',
        time_from: timeFrom,
        time_to: timeTo,
        page_size: SHOPEE_ORDER_PAGE_SIZE,
        cursor,
      },
    );
    const response = answer?.response;
    if (!response || typeof response !== 'object') {
      throw new ShopeeApiError(ORDER_LIST_PATH, 'invalid_response', 'order list response missing');
    }
    for (const row of Array.isArray(response.order_list) ? response.order_list : []) {
      const sn = text(row?.order_sn);
      if (sn) orderSns.add(sn);
    }
    if (response.more !== true) return;
    const next = text(response.next_cursor);
    usedCursors.add(cursor);
    if (!next || usedCursors.has(next)) {
      throw new ShopeeApiError(ORDER_LIST_PATH, 'invalid_response', 'order list paging did not advance');
    }
    cursor = next;
  }
}

export function normalizeShopeeOrder(
  detail: ShopeeOrderDetail,
): { order: NormalizedExternalOrder } | { skip: string } {
  const orderSn = text(detail?.order_sn);
  if (!orderSn) return { skip: 'no order number' };
  const code = text(detail.order_status);
  const status = Object.hasOwn(SHOPEE_ORDER_STATUS, code) ? SHOPEE_ORDER_STATUS[code] : undefined;
  if (!status) return { skip: 'order status not mapped' };
  const rows = Array.isArray(detail.item_list) ? detail.item_list : [];
  if (rows.length === 0) return { skip: 'no item rows' };

  const items = rows.map((row) => {
    const discounted = amount(row.model_discounted_price);
    return {
      externalSku: text(row.model_sku) || text(row.item_sku),
      externalItemId: row.item_id === undefined || row.item_id === null ? undefined : String(row.item_id),
      productName: text(row.item_name),
      variantName: text(row.model_name),
      quantity: Math.round(num(row.model_quantity_purchased)),
      unitPrice: discounted > 0 ? discounted : amount(row.model_original_price),
    };
  });

  const shippingFee = amount(detail.estimated_shipping_fee);
  const subtotal = items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const hasTotal = typeof detail.total_amount === 'number' || typeof detail.total_amount === 'string';
  const discountAmount = hasTotal
    ? Math.max(0, subtotal + shippingFee - amount(detail.total_amount))
    : 0;
  const address = detail.recipient_address ?? {};

  return {
    order: {
      externalOrderId: orderSn,
      channel: SalesChannel.SHOPEE,
      status,
      paymentMethod: detail.cod === true ? PaymentMethod.COD : PaymentMethod.PREPAID,
      recipientName: text(address.name),
      recipientPhone: text(address.phone),
      shippingAddress: text(address.full_address),
      provinceName: text(address.state) || undefined,
      districtName: text(address.city) || undefined,
      wardName: text(address.district) || text(address.town) || undefined,
      shippingFee,
      discountAmount,
      carrierCode: text(detail.shipping_carrier) || undefined,
      trackingNumber: undefined,
      customerNote: text(detail.message_to_seller) || undefined,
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
