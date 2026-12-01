export enum OrderStatus {
  NEW = 'NEW',
  CONFIRMED = 'CONFIRMED',
  PACKING = 'PACKING',
  READY_TO_SHIP = 'READY_TO_SHIP',
  SHIPPING = 'SHIPPING',
  DELIVERED = 'DELIVERED',
  DELIVERY_FAILED = 'DELIVERY_FAILED',
  RETURNING = 'RETURNING',
  RETURNED = 'RETURNED',
  CANCELLED = 'CANCELLED',
}

export enum SalesChannel {
  MANUAL = 'MANUAL',
  FACEBOOK = 'FACEBOOK',
  ZALO = 'ZALO',
  SHOPEE = 'SHOPEE',
  TIKTOK_SHOP = 'TIKTOK_SHOP',
  LAZADA = 'LAZADA',
  POS = 'POS',
}

export enum PaymentMethod {
  COD = 'COD',
  BANK_TRANSFER = 'BANK_TRANSFER',
  PREPAID = 'PREPAID',
}

export enum PaymentStatus {
  UNPAID = 'UNPAID',
  PAID = 'PAID',
  COD_PENDING = 'COD_PENDING',
  COD_SETTLED = 'COD_SETTLED',
  REFUNDED = 'REFUNDED',
}

export enum Role {
  OWNER = 'OWNER',
  MANAGER = 'MANAGER',
  ORDER_STAFF = 'ORDER_STAFF',
  WAREHOUSE_STAFF = 'WAREHOUSE_STAFF',
  ACCOUNTANT = 'ACCOUNTANT',
}

export const ORDER_STATUS_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  [OrderStatus.NEW]: [OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
  [OrderStatus.CONFIRMED]: [OrderStatus.PACKING, OrderStatus.CANCELLED],
  [OrderStatus.PACKING]: [OrderStatus.READY_TO_SHIP, OrderStatus.CANCELLED],
  [OrderStatus.READY_TO_SHIP]: [OrderStatus.SHIPPING, OrderStatus.CANCELLED],
  [OrderStatus.SHIPPING]: [OrderStatus.DELIVERED, OrderStatus.DELIVERY_FAILED],
  [OrderStatus.DELIVERY_FAILED]: [OrderStatus.SHIPPING, OrderStatus.RETURNING],
  [OrderStatus.RETURNING]: [OrderStatus.RETURNED],
  [OrderStatus.DELIVERED]: [],
  [OrderStatus.RETURNED]: [],
  [OrderStatus.CANCELLED]: [],
};

export function canTransitionOrderStatus(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_STATUS_TRANSITIONS[from]?.includes(to) ?? false;
}

export const ORDER_STATUS_LABELS: Record<OrderStatus, { en: string; vi: string }> = {
  [OrderStatus.NEW]: { en: 'New', vi: 'Mới tạo' },
  [OrderStatus.CONFIRMED]: { en: 'Confirmed', vi: 'Đã xác nhận' },
  [OrderStatus.PACKING]: { en: 'Packing', vi: 'Đang đóng gói' },
  [OrderStatus.READY_TO_SHIP]: { en: 'Ready to Ship', vi: 'Chờ lấy hàng' },
  [OrderStatus.SHIPPING]: { en: 'Shipping', vi: 'Đang giao hàng' },
  [OrderStatus.DELIVERED]: { en: 'Delivered', vi: 'Giao thành công' },
  [OrderStatus.DELIVERY_FAILED]: { en: 'Delivery Failed', vi: 'Giao thất bại' },
  [OrderStatus.RETURNING]: { en: 'Returning', vi: 'Đang hoàn hàng' },
  [OrderStatus.RETURNED]: { en: 'Returned', vi: 'Đã hoàn hàng' },
  [OrderStatus.CANCELLED]: { en: 'Cancelled', vi: 'Đã hủy' },
};

export const CHANNEL_LABELS: Record<SalesChannel, string> = {
  [SalesChannel.MANUAL]: 'Manual',
  [SalesChannel.FACEBOOK]: 'Facebook',
  [SalesChannel.ZALO]: 'Zalo',
  [SalesChannel.SHOPEE]: 'Shopee',
  [SalesChannel.TIKTOK_SHOP]: 'TikTok Shop',
  [SalesChannel.LAZADA]: 'Lazada',
  [SalesChannel.POS]: 'POS',
};

export function formatVND(amount: number): string {
  return new Intl.NumberFormat('vi-VN', {
    style: 'currency',
    currency: 'VND',
    maximumFractionDigits: 0,
  }).format(Math.round(amount));
}

export function formatVNDateTime(date: string | Date): string {
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(date));
}
