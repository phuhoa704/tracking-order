import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { OrderStatus, PaymentMethod, SalesChannel } from '@oms/database';
import {
  IChannelAdapter,
  NormalizedExternalOrder,
  OAuthTokenResult,
  StockPushItem,
  StockPushResult,
} from './channel-adapter.interface';
import { TikTokApiError, TikTokShopClient } from './tiktok-client';
import { fetchTikTokOrders } from './tiktok-orders';
import { TikTokListing, fetchTikTokListings } from './tiktok-listings';
import { pushTikTokStock } from './tiktok-stock';
import { oneLine, shopeeId } from './shopee-values';

// Vietnam's country code: https://partner.tiktokshop.com/docv2/page/678e3a47bae28f030a8c7523
export const TIKTOK_VIETNAM_REGION = 'VN';
const AUTHORIZED_SHOPS_PATH = '/authorization/202309/shops';
const SANDBOX_SHOP_ID = '7495102883';

export interface TikTokAuthorizedShop {
  id: string;
  name: string;
  region: string;
  sellerType: string;
  cipher: string;
  vietnamese: boolean;
}

interface TikTokShopEntry {
  id?: unknown;
  name?: unknown;
  region?: unknown;
  seller_type?: unknown;
  cipher?: unknown;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

// The order status change webhook's order_status values:
// https://partner.tiktokshop.com/docv2/page/650300b8a57708028b430b4a
const TIKTOK_STATUS_MAP: Record<string, OrderStatus> = {
  UNPAID: OrderStatus.NEW,
  ON_HOLD: OrderStatus.NEW,
  AWAITING_SHIPMENT: OrderStatus.CONFIRMED,
  AWAITING_COLLECTION: OrderStatus.READY_TO_SHIP,
  IN_TRANSIT: OrderStatus.SHIPPING,
  DELIVERED: OrderStatus.DELIVERED,
  COMPLETED: OrderStatus.DELIVERED,
  CANCEL: OrderStatus.CANCELLED,
};

function webhookOrderStatus(status: unknown): OrderStatus {
  return typeof status === 'string' && Object.hasOwn(TIKTOK_STATUS_MAP, status)
    ? TIKTOK_STATUS_MAP[status]
    : OrderStatus.NEW;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// tts_notification_id is the documented idempotency key: https://partner.tiktokshop.com/docv2/page/64f1997e93f5dc028e357341
// Only a string is taken: 19-digit ids lose digits as JS numbers.
export function tiktokWebhookEventId(body: unknown): string {
  if (!isRecord(body)) return '';
  const notificationId = typeof body.tts_notification_id === 'string' ? oneLine(body.tts_notification_id) : '';
  if (!notificationId) return '';
  const shopId = shopeeId(body.shop_id);
  return shopId ? `${shopId}:${notificationId}` : notificationId;
}

// Order status change is type 1 with data.order_id and data.order_status:
// https://partner.tiktokshop.com/docv2/page/650300b8a57708028b430b4a
export function tiktokOrderStatusChange(payload: unknown): { orderId: string; orderStatus: string } | null {
  if (!isRecord(payload)) return null;
  if (payload.type !== 1 && payload.type !== '1') return null;
  const data = payload.data;
  if (!isRecord(data)) return null;
  const orderId = typeof data.order_id === 'string' ? oneLine(data.order_id) : '';
  const orderStatus = typeof data.order_status === 'string' ? oneLine(data.order_status) : '';
  if (!orderId || !orderStatus) return null;
  return { orderId, orderStatus };
}

// Seller deauthorization is type 6 (https://partner.tiktokshop.com/docv2/page/65095746defece02be4d749d) or event_type
// SELLER_DEAUTHORIZATION (https://partner.tiktokshop.com/docv2/page/64f1997e93f5dc028e357341, where the numeric type
// mapping is not published for every topic); which form a live delivery carries is unverified.
export function tiktokSellerDeauthorization(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  return payload.type === 6 || payload.type === '6' || payload.event_type === 'SELLER_DEAUTHORIZATION';
}

// Upcoming authorization expiration is type 7 with data.expiration_time a string in seconds, sent 30 days before the end
// and then daily (https://partner.tiktokshop.com/docv2/page/6509579c0fcef602bf11312c), or event_type
// UPCOMING_AUTHORIZATION_EXPIRATION with expiration_time an integer in Unix epoch seconds and data.message not the source
// of truth (https://partner.tiktokshop.com/docv2/page/reauthorize-shops). Which form a live delivery carries, and whether
// expiration_time always equals the refresh token expiry, are unverified.
export function tiktokUpcomingAuthorizationExpiration(payload: unknown): { expiresAt: Date | null } | null {
  if (!isRecord(payload)) return null;
  if (payload.type !== 7 && payload.type !== '7' && payload.event_type !== 'UPCOMING_AUTHORIZATION_EXPIRATION') {
    return null;
  }
  const data = payload.data;
  if (!isRecord(data)) return { expiresAt: null };
  const seconds = unixSeconds(data.expiration_time);
  if (seconds === null) return { expiresAt: null };
  const expiresAt = new Date(seconds * 1000);
  return { expiresAt: Number.isNaN(expiresAt.getTime()) ? null : expiresAt };
}

// The body's top-level timestamp is "Unix timestamp, in seconds, when the notification was pushed"
// (https://partner.tiktokshop.com/docv2/page/64f1997e93f5dc028e357341), an integer in the type 6 and type 7 samples
// (https://partner.tiktokshop.com/docv2/page/65095746defece02be4d749d,
// https://partner.tiktokshop.com/docv2/page/6509579c0fcef602bf11312c), and "Time when the webhook event was generated"
// (https://partner.tiktokshop.com/docv2/page/reauthorize-shops). Whether a retry keeps the first value is unverified.
export function tiktokWebhookTimestamp(payload: unknown): number | null {
  if (!isRecord(payload)) return null;
  return unixSeconds(payload.timestamp);
}

function unixSeconds(raw: unknown): number | null {
  const seconds =
    typeof raw === 'number' ? raw : typeof raw === 'string' && /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
}

@Injectable()
export class TikTokShopAdapter implements IChannelAdapter {
  readonly channel = SalesChannel.TIKTOK_SHOP;
  readonly client: TikTokShopClient;
  private readonly logger = new Logger(TikTokShopAdapter.name);

  private readonly production: boolean;

  constructor(config: ConfigService) {
    this.client = new TikTokShopClient(config);
    this.production = (config.get<string>('NODE_ENV', '') ?? '').trim().toLowerCase() === 'production';
  }

  getAuthorizationUrl(state: string): string {
    return this.client.authorizationUrl(state);
  }

  /** Tokens for a sandbox shop; never calls TikTok. */
  sandboxConnectTokens(shopId = SANDBOX_SHOP_ID): OAuthTokenResult {
    return {
      accessToken: `tt_access_${crypto.randomBytes(12).toString('hex')}`,
      refreshToken: `tt_refresh_${crypto.randomBytes(12).toString('hex')}`,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      shopId,
      shopName: `TikTok Shop #${shopId}`,
    };
  }

  async exchangeAuthCode(code: string, shopId?: string): Promise<OAuthTokenResult> {
    if (!this.client.isConfigured) return this.sandboxConnectTokens(shopId);
    const tokens = await this.client.getAccessToken(code);
    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      refreshExpiresAt: tokens.refreshExpiresAt,
      shopId: shopId ?? '',
      shopName: oneLine(tokens.sellerName) || 'TikTok Shop',
    };
  }

  // No shop_cipher on this call; it answers each shop's id, name, region, seller_type and cipher:
  // https://partner.tiktokshop.com/docv2/page/6507ead7b99d5302be949ba9
  // https://partner.tiktokshop.com/docv2/page/67da496835f1b904aea9f063
  async getAuthorizedShops(accessToken: string): Promise<TikTokAuthorizedShop[]> {
    const data = await this.client.request<{ shops?: unknown } | undefined>('GET', AUTHORIZED_SHOPS_PATH, accessToken);
    const shops = data?.shops;
    if (!Array.isArray(shops)) {
      throw new TikTokApiError(AUTHORIZED_SHOPS_PATH, 'invalid_response', 'shops missing');
    }
    const result: TikTokAuthorizedShop[] = [];
    for (const entry of shops as TikTokShopEntry[]) {
      if (!entry || typeof entry !== 'object') continue;
      const id = textOf(entry.id).trim();
      if (!id) continue;
      const name = oneLine(textOf(entry.name));
      const region = textOf(entry.region);
      result.push({
        id,
        name: name || `TikTok Shop ${id}`,
        region,
        sellerType: textOf(entry.seller_type),
        cipher: textOf(entry.cipher),
        vietnamese: region.trim().toUpperCase() === TIKTOK_VIETNAM_REGION,
      });
    }
    return result;
  }

  async refreshAccessToken(refreshToken: string, shopId: string): Promise<OAuthTokenResult> {
    if (!this.client.isConfigured) return this.sandboxConnectTokens(shopId);
    const tokens = await this.client.refreshAccessToken(refreshToken);
    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      refreshExpiresAt: tokens.refreshExpiresAt,
      shopId,
      shopName: oneLine(tokens.sellerName) || 'TikTok Shop',
    };
  }

  async fetchRecentOrders(
    accessToken: string,
    shopId: string,
    isSandbox: boolean,
    since?: Date,
  ): Promise<NormalizedExternalOrder[]> {
    if (isSandbox || !this.client.isConfigured) {
      const rand = Math.floor(1000 + Math.random() * 9000);
      return [
        {
          externalOrderId: `TT${new Date().toISOString().slice(2, 10).replace(/-/g, '')}${rand}`,
          channel: SalesChannel.TIKTOK_SHOP,
          status: OrderStatus.NEW,
          paymentMethod: PaymentMethod.COD,
          recipientName: 'Nguyễn Ngọc Hân (TikTok)',
          recipientPhone: `098${Math.floor(1000000 + Math.random() * 8999999)}`,
          shippingAddress: '15 Trần Duy Hưng',
          provinceName: 'TP. Hà Nội',
          districtName: 'Quận Cầu Giấy',
          wardName: 'Phường Dịch Vọng',
          shippingFee: 28000,
          discountAmount: 20000,
          carrierCode: 'JNT',
          trackingNumber: `JNTVN${rand}55`,
          customerNote: `Synced from TikTok Shop ${shopId}`,
          items: [
            {
              externalSku: 'BTL-500-BLK',
              externalItemId: 'TT-PROD-20001',
              productName: 'Bình Giữ Nhiệt Inox 304 500ml',
              variantName: 'Đen Nhám 500ml',
              quantity: 2,
              unitPrice: 245000,
            },
          ],
        },
      ];
    }

    if (!accessToken) throw new Error('TikTok shop has no access token');
    const cipher = await this.shopCipher(accessToken, shopId);
    const orders = await fetchTikTokOrders(this.client, accessToken, cipher, since, this.logger);
    this.logger.log(`Fetched ${orders.length} TikTok Shop orders for shop ${oneLine(shopId)}`);
    return orders;
  }

  async fetchListings(accessToken: string, shopId: string): Promise<TikTokListing[]> {
    if (!this.client.isConfigured) throw new Error('TikTok Shop credentials are not configured');
    if (!accessToken) throw new Error('TikTok shop has no access token');
    const cipher = await this.shopCipher(accessToken, shopId);
    const listings = await fetchTikTokListings(this.client, accessToken, cipher);
    this.logger.log(`Fetched ${listings.length} TikTok Shop listings for shop ${oneLine(shopId)}`);
    return listings;
  }

  // Order and product endpoints need the shop's cipher (shop_cipher), answered only by Get Authorized Shops:
  // https://partner.tiktokshop.com/docv2/page/650aa8094a0bb702c06df242
  private async shopCipher(accessToken: string, shopId: string): Promise<string> {
    const shop = (await this.getAuthorizedShops(accessToken)).find((entry) => entry.id === shopId);
    if (!shop) throw new Error('TikTok Shop authorization does not cover this shop. Reconnect the shop.');
    if (!shop.cipher) {
      throw new TikTokApiError(AUTHORIZED_SHOPS_PATH, 'invalid_response', 'shop cipher missing');
    }
    return shop.cipher;
  }

  async pushInventory(
    accessToken: string,
    shopId: string,
    items: StockPushItem[],
    isSandbox: boolean,
  ): Promise<StockPushResult> {
    if (isSandbox || !this.client.isConfigured) {
      this.logger.log(`[SANDBOX] Pushed ${items.length} SKU stock updates to TikTok Shop ${shopId}`);
      return { updated: items.length, mode: 'SANDBOX' };
    }
    if (!accessToken) throw new Error('TikTok shop has no access token');
    const cipher = await this.shopCipher(accessToken, shopId);
    const { updated, failed } = await pushTikTokStock(this.client, accessToken, cipher, items);
    this.logger.log(
      `Pushed stock of ${updated} listing(s) to TikTok Shop ${oneLine(shopId)}, ${failed.length} not taken`,
    );
    return { updated, mode: 'LIVE', failed };
  }

  verifyWebhookSignature(rawBody: string, signatureHeader: string | undefined): boolean {
    // Without the app secret the webhook cannot be verified, so it is accepted only outside production.
    if (!this.client.isConfigured) return !this.production;
    if (!signatureHeader) return false;
    return this.client.webhookSignatureMatches(rawBody, signatureHeader);
  }

  normalizeWebhookPayload(payload: any): NormalizedExternalOrder | null {
    const data = payload?.data ?? payload;
    const orderId = data?.order_id || data?.externalOrderId;
    if (!orderId) return null;

    return {
      externalOrderId: String(orderId),
      channel: SalesChannel.TIKTOK_SHOP,
      status: webhookOrderStatus(data.order_status),
      paymentMethod: data.payment_method === 'PREPAID' ? PaymentMethod.PREPAID : PaymentMethod.COD,
      recipientName: data.recipient_name || 'Khách TikTok Shop',
      recipientPhone: data.recipient_phone || '0980000000',
      shippingAddress: data.shipping_address || 'Địa chỉ TikTok Shop',
      provinceName: data.province || 'TP. Hà Nội',
      districtName: data.district || 'Quận Ba Đình',
      wardName: data.ward || 'Phường Phúc Xá',
      shippingFee: Number(data.shipping_fee ?? 28000),
      discountAmount: Number(data.discount_amount ?? 0),
      carrierCode: data.carrier_code || 'JNT',
      trackingNumber: data.tracking_number,
      customerNote: data.note,
      items: (data.items || []).map((it: any) => ({
        externalSku: it.sku || 'BTL-500-BLK',
        externalItemId: it.product_id,
        productName: it.product_name || 'TikTok Product',
        variantName: it.variant_name || 'Default',
        quantity: Number(it.quantity ?? 1),
        unitPrice: Number(it.unit_price ?? 245000),
      })),
    };
  }
}
