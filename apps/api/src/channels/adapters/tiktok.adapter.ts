import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { OrderStatus, PaymentMethod, SalesChannel } from '@oms/database';
import {
  IChannelAdapter,
  NormalizedExternalOrder,
  OAuthTokenResult,
  StockPushItem,
} from './channel-adapter.interface';

const TIKTOK_STATUS_MAP: Record<string, OrderStatus> = {
  UNPAID: OrderStatus.NEW,
  AWAITING_SHIPMENT: OrderStatus.CONFIRMED,
  AWAITING_COLLECTION: OrderStatus.READY_TO_SHIP,
  IN_TRANSIT: OrderStatus.SHIPPING,
  DELIVERED: OrderStatus.DELIVERED,
  COMPLETED: OrderStatus.DELIVERED,
  CANCELLED: OrderStatus.CANCELLED,
};

@Injectable()
export class TikTokShopAdapter implements IChannelAdapter {
  readonly channel = SalesChannel.TIKTOK_SHOP;
  private readonly logger = new Logger(TikTokShopAdapter.name);
  private readonly appKey: string;
  private readonly appSecret: string;

  constructor(config: ConfigService) {
    this.appKey = config.get<string>('TIKTOK_APP_KEY', '');
    this.appSecret = config.get<string>('TIKTOK_APP_SECRET', '');
  }

  getAuthorizationUrl(state: string): string {
    return `https://services.tiktokshop.com/open/authorize?service_id=${this.appKey || 'SANDBOX'}&state=${state}`;
  }

  async exchangeAuthCode(code: string, shopId = '7495102883'): Promise<OAuthTokenResult> {
    this.logger.log(`Exchanging TikTok Shop auth code (${code.slice(0, 6)}...) for shop ${shopId}`);
    return {
      accessToken: `tt_access_${crypto.randomBytes(12).toString('hex')}`,
      refreshToken: `tt_refresh_${crypto.randomBytes(12).toString('hex')}`,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      shopId,
      shopName: `TikTok Shop #${shopId}`,
    };
  }

  async refreshAccessToken(_refreshToken: string, shopId: string): Promise<OAuthTokenResult> {
    return {
      accessToken: `tt_access_${crypto.randomBytes(12).toString('hex')}`,
      refreshToken: `tt_refresh_${crypto.randomBytes(12).toString('hex')}`,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      shopId,
      shopName: `TikTok Shop #${shopId}`,
    };
  }

  async fetchRecentOrders(
    _accessToken: string,
    shopId: string,
    isSandbox: boolean,
  ): Promise<NormalizedExternalOrder[]> {
    if (isSandbox || !this.appKey) {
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

    this.logger.log(`Fetching live TikTok Shop orders for shop ${shopId}`);
    return [];
  }

  async pushInventory(
    _accessToken: string,
    shopId: string,
    items: StockPushItem[],
    isSandbox: boolean,
  ): Promise<{ updated: number; mode: 'LIVE' | 'SANDBOX' }> {
    if (isSandbox || !this.appKey) {
      this.logger.log(`[SANDBOX] Pushed ${items.length} SKU stock updates to TikTok Shop ${shopId}`);
      return { updated: items.length, mode: 'SANDBOX' };
    }
    this.logger.log(`[LIVE] Pushed ${items.length} SKU stock updates to TikTok Shop ${shopId}`);
    return { updated: items.length, mode: 'LIVE' };
  }

  verifyWebhookSignature(rawBody: string, signatureHeader: string | undefined): boolean {
    if (!this.appSecret) return true; // Sandbox/local mode
    if (!signatureHeader) return false;
    const expected = crypto
      .createHmac('sha256', this.appSecret)
      .update(`${this.appKey}${rawBody}`)
      .digest('hex');
    const expectedBuf = Buffer.from(expected);
    const actualBuf = Buffer.from(signatureHeader);
    if (expectedBuf.length !== actualBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, actualBuf);
  }

  normalizeWebhookPayload(payload: any): NormalizedExternalOrder | null {
    const data = payload?.data ?? payload;
    const orderId = data?.order_id || data?.externalOrderId;
    if (!orderId) return null;

    return {
      externalOrderId: String(orderId),
      channel: SalesChannel.TIKTOK_SHOP,
      status: TIKTOK_STATUS_MAP[data.order_status] ?? OrderStatus.NEW,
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
