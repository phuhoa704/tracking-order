import { OrderStatus, PaymentMethod, SalesChannel } from '@oms/database';

export interface OAuthTokenResult {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  /** TikTok only: absolute date the refresh token, and so the shop's authorization, ends. */
  refreshExpiresAt?: Date;
  shopId: string;
  shopName: string;
}

export interface NormalizedExternalOrder {
  externalOrderId: string;
  channel: SalesChannel;
  status: OrderStatus;
  paymentMethod: PaymentMethod;
  recipientName: string;
  recipientPhone: string;
  shippingAddress: string;
  provinceName?: string;
  districtName?: string;
  wardName?: string;
  shippingFee: number;
  discountAmount: number;
  carrierCode?: string;
  trackingNumber?: string;
  customerNote?: string;
  items: {
    externalSku: string;
    externalItemId?: string;
    productName: string;
    variantName: string;
    quantity: number;
    unitPrice: number;
  }[];
}

export interface StockPushItem {
  externalItemId: string;
  externalModelId?: string | null;
  externalSku: string;
  availableStock: number;
}

export interface StockPushFailure {
  externalSku: string;
  reason: string;
}

export interface StockPushResult {
  updated: number;
  mode: 'LIVE' | 'SANDBOX';
  /** Listings the marketplace did not take; their last pushed stock stays as it was. */
  failed?: StockPushFailure[];
}

export interface IChannelAdapter {
  readonly channel: SalesChannel;
  getAuthorizationUrl(state: string): string;
  exchangeAuthCode(code: string, shopId?: string): Promise<OAuthTokenResult>;
  /** Tokens for a sandbox shop; never calls the marketplace. */
  sandboxConnectTokens?(shopId: string): OAuthTokenResult;
  refreshAccessToken(refreshToken: string, shopId: string): Promise<OAuthTokenResult>;
  /** `since`: only orders updated at or after this time; adapters without a time filter ignore it. */
  fetchRecentOrders(
    accessToken: string,
    shopId: string,
    isSandbox: boolean,
    since?: Date,
  ): Promise<NormalizedExternalOrder[]>;
  pushInventory(
    accessToken: string,
    shopId: string,
    items: StockPushItem[],
    isSandbox: boolean,
  ): Promise<StockPushResult>;
  verifyWebhookSignature(rawBody: string, signatureHeader: string | undefined): boolean;
  normalizeWebhookPayload(payload: any): NormalizedExternalOrder | null;
}
