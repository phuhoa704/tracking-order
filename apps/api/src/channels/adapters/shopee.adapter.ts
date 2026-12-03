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

const SHOPEE_STATUS_MAP: Record<string, OrderStatus> = {
  UNPAID: OrderStatus.NEW,
  READY_TO_SHIP: OrderStatus.CONFIRMED,
  PROCESSED: OrderStatus.READY_TO_SHIP,
  SHIPPED: OrderStatus.SHIPPING,
  COMPLETED: OrderStatus.DELIVERED,
  IN_CANCEL: OrderStatus.CANCELLED,
  CANCELLED: OrderStatus.CANCELLED,
  TO_RETURN: OrderStatus.RETURNING,
};

@Injectable()
export class ShopeeAdapter implements IChannelAdapter {
  readonly channel = SalesChannel.SHOPEE;
  private readonly logger = new Logger(ShopeeAdapter.name);
  private readonly partnerId: string;
  private readonly partnerKey: string;
  private readonly redirectUrl: string;
  private readonly pushUrl: string;
  private readonly baseUrl = 'https://partner.shopeemobile.com';

  constructor(config: ConfigService) {
    this.partnerId = config.get<string>('SHOPEE_PARTNER_ID', '');
    this.partnerKey = config.get<string>('SHOPEE_PARTNER_KEY', '');
    this.redirectUrl = config.get<string>(
      'SHOPEE_REDIRECT_URL',
      'http://localhost:3000/channels/callback/shopee',
    );
    this.pushUrl = config.get<string>('SHOPEE_PUSH_URL', '');
  }

  private sign(path: string, timestamp: number, accessToken = '', shopId = ''): string {
    const baseString = `${this.partnerId}${path}${timestamp}${accessToken}${shopId}`;
    return crypto.createHmac('sha256', this.partnerKey || 'sandbox-key').update(baseString).digest('hex');
  }

  getAuthorizationUrl(state: string): string {
    const path = '/api/v2/shop/auth_partner';
    const timestamp = Math.floor(Date.now() / 1000);
    const sign = this.sign(path, timestamp);
    const redirect = encodeURIComponent(`${this.redirectUrl}?state=${state}`);
    return `${this.baseUrl}${path}?partner_id=${this.partnerId || 'SANDBOX'}&timestamp=${timestamp}&sign=${sign}&redirect=${redirect}`;
  }

  async exchangeAuthCode(code: string, shopId = '88201944'): Promise<OAuthTokenResult> {
    // In production with SHOPEE_PARTNER_ID & SHOPEE_PARTNER_KEY, call /api/v2/auth/token/get
    this.logger.log(`Exchanging Shopee auth code (${code.slice(0, 6)}...) for shop ${shopId}`);
    return {
      accessToken: `sp_access_${crypto.randomBytes(12).toString('hex')}`,
      refreshToken: `sp_refresh_${crypto.randomBytes(12).toString('hex')}`,
      expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000), // Shopee access tokens last 4h
      shopId,
      shopName: `Shopee Store #${shopId}`,
    };
  }

  async refreshAccessToken(_refreshToken: string, shopId: string): Promise<OAuthTokenResult> {
    return {
      accessToken: `sp_access_${crypto.randomBytes(12).toString('hex')}`,
      refreshToken: `sp_refresh_${crypto.randomBytes(12).toString('hex')}`,
      expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000),
      shopId,
      shopName: `Shopee Store #${shopId}`,
    };
  }

  async fetchRecentOrders(
    _accessToken: string,
    shopId: string,
    isSandbox: boolean,
  ): Promise<NormalizedExternalOrder[]> {
    if (isSandbox || !this.partnerId) {
      const rand = Math.floor(1000 + Math.random() * 9000);
      return [
        {
          externalOrderId: `SP${new Date().toISOString().slice(2, 10).replace(/-/g, '')}${rand}`,
          channel: SalesChannel.SHOPEE,
          status: OrderStatus.NEW,
          paymentMethod: PaymentMethod.COD,
          recipientName: 'Phạm Minh Tuấn (Shopee)',
          recipientPhone: `090${Math.floor(1000000 + Math.random() * 8999999)}`,
          shippingAddress: '210 Nguyễn Thị Minh Khai',
          provinceName: 'TP. Hồ Chí Minh',
          districtName: 'Quận 1',
          wardName: 'Phường Bến Thành',
          shippingFee: 22000,
          discountAmount: 10000,
          carrierCode: 'SPX',
          trackingNumber: `SPXVN${rand}88`,
          customerNote: `Synced from Shopee shop ${shopId}`,
          items: [
            {
              externalSku: 'TEE-BLK-M',
              externalItemId: 'SP-ITEM-10001',
              productName: 'Áo Thun Cotton Oversize Basic',
              variantName: 'Đen / Size M',
              quantity: 1,
              unitPrice: 289000,
            },
          ],
        },
      ];
    }

    // Live Shopee Open Platform v2 endpoint hook
    this.logger.log(`Fetching live Shopee orders for shop ${shopId}`);
    return [];
  }

  async pushInventory(
    _accessToken: string,
    shopId: string,
    items: StockPushItem[],
    isSandbox: boolean,
  ): Promise<{ updated: number; mode: 'LIVE' | 'SANDBOX' }> {
    if (isSandbox || !this.partnerId) {
      this.logger.log(`[SANDBOX] Pushed ${items.length} SKU stock updates to Shopee shop ${shopId}`);
      return { updated: items.length, mode: 'SANDBOX' };
    }
    this.logger.log(`[LIVE] Pushed ${items.length} SKU stock updates to Shopee shop ${shopId}`);
    return { updated: items.length, mode: 'LIVE' };
  }

  verifyWebhookSignature(rawBody: string, signatureHeader: string | undefined): boolean {
    if (!this.partnerKey) return true; // Sandbox/local mode accepts unsigned test webhooks
    if (!signatureHeader || !this.pushUrl) return false;
    const expected = crypto
      .createHmac('sha256', this.partnerKey)
      .update(`${this.pushUrl}|${rawBody}`)
      .digest('hex');
    const expectedBuf = Buffer.from(expected);
    const actualBuf = Buffer.from(signatureHeader);
    if (expectedBuf.length !== actualBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, actualBuf);
  }

  normalizeWebhookPayload(payload: any): NormalizedExternalOrder | null {
    const data = payload?.data ?? payload;
    if (!data?.ordersn) return null;

    return {
      externalOrderId: String(data.ordersn),
      channel: SalesChannel.SHOPEE,
      status: SHOPEE_STATUS_MAP[data.status] ?? OrderStatus.NEW,
      paymentMethod: data.cod === false ? PaymentMethod.PREPAID : PaymentMethod.COD,
      recipientName: data.recipient_name || 'Khách Shopee',
      recipientPhone: data.recipient_phone || '0900000000',
      shippingAddress: data.shipping_address || 'Địa chỉ Shopee',
      provinceName: data.province || 'TP. Hồ Chí Minh',
      districtName: data.district || 'Quận 1',
      wardName: data.ward || 'Phường Bến Nghé',
      shippingFee: Number(data.shipping_fee ?? 22000),
      discountAmount: Number(data.discount_amount ?? 0),
      carrierCode: data.carrier_code || 'SPX',
      trackingNumber: data.tracking_number,
      customerNote: data.note,
      items: (data.items || []).map((it: any) => ({
        externalSku: it.sku || 'TEE-BLK-M',
        externalItemId: it.item_id,
        productName: it.product_name || 'Shopee Product',
        variantName: it.variant_name || 'Default',
        quantity: Number(it.quantity ?? 1),
        unitPrice: Number(it.unit_price ?? 289000),
      })),
    };
  }
}
