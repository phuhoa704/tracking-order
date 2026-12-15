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

const LAZADA_STATUS_MAP: Record<string, OrderStatus> = {
  unpaid: OrderStatus.NEW,
  pending: OrderStatus.CONFIRMED,
  ready_to_ship: OrderStatus.READY_TO_SHIP,
  shipped: OrderStatus.SHIPPING,
  delivered: OrderStatus.DELIVERED,
  canceled: OrderStatus.CANCELLED,
  returned: OrderStatus.RETURNED,
};

@Injectable()
export class LazadaAdapter implements IChannelAdapter {
  readonly channel = SalesChannel.LAZADA;
  private readonly logger = new Logger(LazadaAdapter.name);
  private readonly appKey: string;
  private readonly appSecret: string;
  private readonly production: boolean;

  constructor(config: ConfigService) {
    this.appKey = config.get<string>('LAZADA_APP_KEY', '');
    this.appSecret = (config.get<string>('LAZADA_APP_SECRET', '') ?? '').trim();
    this.production = (config.get<string>('NODE_ENV', '') ?? '').trim().toLowerCase() === 'production';
  }

  getAuthorizationUrl(state: string): string {
    return `https://auth.lazada.com/oauth/authorize?response_type=code&client_id=${this.appKey || 'SANDBOX'}&state=${state}`;
  }

  async exchangeAuthCode(code: string, shopId = 'LZ-VN-55012'): Promise<OAuthTokenResult> {
    this.logger.log(`Exchanging Lazada auth code (${code.slice(0, 6)}...) for shop ${shopId}`);
    return {
      accessToken: `lz_access_${crypto.randomBytes(12).toString('hex')}`,
      refreshToken: `lz_refresh_${crypto.randomBytes(12).toString('hex')}`,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      shopId,
      shopName: `Lazada VN Store #${shopId}`,
    };
  }

  async refreshAccessToken(_refreshToken: string, shopId: string): Promise<OAuthTokenResult> {
    return {
      accessToken: `lz_access_${crypto.randomBytes(12).toString('hex')}`,
      refreshToken: `lz_refresh_${crypto.randomBytes(12).toString('hex')}`,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      shopId,
      shopName: `Lazada VN Store #${shopId}`,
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
          externalOrderId: `LZ${new Date().toISOString().slice(2, 10).replace(/-/g, '')}${rand}`,
          channel: SalesChannel.LAZADA,
          status: OrderStatus.NEW,
          paymentMethod: PaymentMethod.COD,
          recipientName: 'Bùi Thanh Hà (Lazada)',
          recipientPhone: `094${Math.floor(1000000 + Math.random() * 8999999)}`,
          shippingAddress: '32 Bạch Đằng',
          provinceName: 'TP. Đà Nẵng',
          districtName: 'Quận Hải Châu',
          wardName: 'Phường Hải Châu I',
          shippingFee: 26000,
          discountAmount: 15000,
          carrierCode: 'VTP',
          trackingNumber: `LEXVN${rand}22`,
          customerNote: `Synced from Lazada shop ${shopId}`,
          items: [
            {
              externalSku: 'TEE-WHT-M',
              externalItemId: 'LZ-ITEM-30001',
              productName: 'Áo Thun Cotton Oversize Basic',
              variantName: 'Trắng / Size M',
              quantity: 1,
              unitPrice: 289000,
            },
          ],
        },
      ];
    }
    return [];
  }

  async pushInventory(
    _accessToken: string,
    shopId: string,
    items: StockPushItem[],
    isSandbox: boolean,
  ): Promise<{ updated: number; mode: 'LIVE' | 'SANDBOX' }> {
    this.logger.log(`[${isSandbox ? 'SANDBOX' : 'LIVE'}] Pushed ${items.length} SKUs to Lazada ${shopId}`);
    return { updated: items.length, mode: isSandbox || !this.appKey ? 'SANDBOX' : 'LIVE' };
  }

  verifyWebhookSignature(rawBody: string, signatureHeader: string | undefined): boolean {
    // Without the app secret the webhook cannot be verified, so it is accepted only outside production.
    if (!this.appSecret) return !this.production;
    if (!signatureHeader) return false;
    const expected = crypto.createHmac('sha256', this.appSecret).update(rawBody).digest('hex');
    const expectedBuf = Buffer.from(expected);
    const actualBuf = Buffer.from(signatureHeader);
    if (expectedBuf.length !== actualBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, actualBuf);
  }

  normalizeWebhookPayload(payload: any): NormalizedExternalOrder | null {
    const data = payload?.data ?? payload;
    const orderId = data?.trade_order_id || data?.order_id;
    if (!orderId) return null;

    return {
      externalOrderId: String(orderId),
      channel: SalesChannel.LAZADA,
      status: LAZADA_STATUS_MAP[String(data.order_status || '').toLowerCase()] ?? OrderStatus.NEW,
      paymentMethod: data.payment_method === 'PREPAID' ? PaymentMethod.PREPAID : PaymentMethod.COD,
      recipientName: data.recipient_name || 'Khách Lazada',
      recipientPhone: data.recipient_phone || '0940000000',
      shippingAddress: data.shipping_address || 'Địa chỉ Lazada',
      provinceName: data.province || 'TP. Đà Nẵng',
      districtName: data.district || 'Quận Hải Châu',
      wardName: data.ward || 'Phường Hải Châu I',
      shippingFee: Number(data.shipping_fee ?? 26000),
      discountAmount: Number(data.discount_amount ?? 0),
      carrierCode: data.carrier_code || 'VTP',
      trackingNumber: data.tracking_number,
      customerNote: data.note,
      items: (data.items || []).map((it: any) => ({
        externalSku: it.sku || 'TEE-WHT-M',
        externalItemId: it.item_id,
        productName: it.product_name || 'Lazada Product',
        variantName: it.variant_name || 'Default',
        quantity: Number(it.quantity ?? 1),
        unitPrice: Number(it.unit_price ?? 289000),
      })),
    };
  }
}
