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
import { ShopeeClient } from './shopee-client';
import { ShopeeListing, fetchShopeeListings } from './shopee-listings';
import { SHOPEE_ORDER_STATUS, fetchShopeeOrders } from './shopee-orders';
import { pushShopeeStock } from './shopee-stock';

@Injectable()
export class ShopeeAdapter implements IChannelAdapter {
  readonly channel = SalesChannel.SHOPEE;
  private readonly logger = new Logger(ShopeeAdapter.name);
  readonly client: ShopeeClient;
  private readonly partnerKey: string;
  private readonly redirectUrl: string;
  private readonly pushUrl: string;

  constructor(config: ConfigService) {
    this.client = new ShopeeClient(config);
    this.partnerKey = config.get<string>('SHOPEE_PARTNER_KEY', '');
    this.redirectUrl = config.get<string>(
      'SHOPEE_REDIRECT_URL',
      'http://localhost:3000/channels/callback/shopee',
    );
    this.pushUrl = config.get<string>('SHOPEE_PUSH_URL', '');
  }

  getAuthorizationUrl(state: string): string {
    return this.client.authorizationUrl(`${this.redirectUrl}?state=${encodeURIComponent(state)}`);
  }

  async exchangeAuthCode(code: string, shopId = '88201944'): Promise<OAuthTokenResult> {
    if (!this.client.isConfigured) return this.sandboxTokens(shopId);
    const tokens = await this.client.getAccessToken(code, shopId);
    return { ...tokens, shopId, shopName: `Shopee shop ${shopId}` };
  }

  async getShopName(accessToken: string, shopId: string): Promise<string> {
    const info = await this.client.shopRequest<{ shop_name?: unknown }>(
      'GET',
      '/api/v2/shop/get_shop_info',
      accessToken,
      shopId,
    );
    const name = typeof info.shop_name === 'string' ? info.shop_name.trim() : '';
    if (!name) throw new Error('Shopee get_shop_info returned no shop_name');
    return name;
  }

  async refreshAccessToken(refreshToken: string, shopId: string): Promise<OAuthTokenResult> {
    if (!this.client.isConfigured) return this.sandboxTokens(shopId);
    const tokens = await this.client.refreshAccessToken(refreshToken, shopId);
    return { ...tokens, shopId, shopName: `Shopee shop ${shopId}` };
  }

  private sandboxTokens(shopId: string): OAuthTokenResult {
    return {
      accessToken: `sp_access_${crypto.randomBytes(12).toString('hex')}`,
      refreshToken: `sp_refresh_${crypto.randomBytes(12).toString('hex')}`,
      expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000), // Shopee access tokens last 4h
      shopId,
      shopName: `Shopee Store #${shopId}`,
    };
  }

  async fetchRecentOrders(
    accessToken: string,
    shopId: string,
    isSandbox: boolean,
    since?: Date,
  ): Promise<NormalizedExternalOrder[]> {
    if (isSandbox) {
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

    if (!this.client.isConfigured) throw new Error('Shopee credentials are not configured');
    if (!accessToken) throw new Error('Shopee shop has no access token');
    const orders = await fetchShopeeOrders(this.client, accessToken, shopId, since, this.logger);
    this.logger.log(`Fetched ${orders.length} Shopee orders for shop ${shopId}`);
    return orders;
  }

  async fetchListings(accessToken: string, shopId: string): Promise<ShopeeListing[]> {
    if (!this.client.isConfigured) throw new Error('Shopee credentials are not configured');
    if (!accessToken) throw new Error('Shopee shop has no access token');
    const listings = await fetchShopeeListings(this.client, accessToken, shopId);
    this.logger.log(`Fetched ${listings.length} Shopee listings for shop ${shopId}`);
    return listings;
  }

  async pushInventory(
    accessToken: string,
    shopId: string,
    items: StockPushItem[],
    isSandbox: boolean,
  ): Promise<StockPushResult> {
    if (isSandbox) {
      this.logger.log(`[SANDBOX] Pushed ${items.length} SKU stock updates to Shopee shop ${shopId}`);
      return { updated: items.length, mode: 'SANDBOX' };
    }

    if (!this.client.isConfigured) throw new Error('Shopee credentials are not configured');
    if (!accessToken) throw new Error('Shopee shop has no access token');
    const { updated, failed } = await pushShopeeStock(this.client, accessToken, shopId, items);
    this.logger.log(`Pushed stock of ${updated} listing(s) to Shopee shop ${shopId}, ${failed.length} not taken`);
    return { updated, mode: 'LIVE', failed };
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
      status: SHOPEE_ORDER_STATUS[data.status] ?? OrderStatus.NEW,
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
