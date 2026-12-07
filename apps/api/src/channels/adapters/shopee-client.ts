import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { oneLine } from './shopee-values';

export const SHOPEE_TEST_HOST = 'https://partner.test-stable.shopeemobile.com';
export const SHOPEE_LIVE_HOST = 'https://partner.shopeemobile.com';

const REQUEST_TIMEOUT_MS = 15000;
const SHOP_ID_PATTERN = /^\d+$/;

export interface ShopeeTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
}

export class ShopeeApiError extends Error {
  readonly code: string;

  constructor(
    path: string,
    code: string,
    message: string,
    readonly requestId?: string,
    readonly status?: number,
  ) {
    super(`Shopee ${path} failed: ${oneLine(code)} ${oneLine(message)}`.trim());
    this.code = oneLine(code);
    this.name = 'ShopeeApiError';
  }
}

type ShopeeParams = Record<string, unknown>;

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

interface ShopeeTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expire_in?: number;
}

export class ShopeeClient {
  readonly host: string;
  private readonly partnerId: string;
  private readonly partnerKey: string;

  constructor(config: ConfigService) {
    this.partnerId = (config.get<string>('SHOPEE_PARTNER_ID', '') ?? '').trim();
    this.partnerKey = (config.get<string>('SHOPEE_PARTNER_KEY', '') ?? '').trim();

    const rawEnv = config.get<string>('SHOPEE_ENV', '') ?? '';
    const env = rawEnv.trim().toLowerCase();
    let host: string;
    if (env === '' || env === 'test') host = SHOPEE_TEST_HOST;
    else if (env === 'live') host = SHOPEE_LIVE_HOST;
    else throw new Error(`Invalid SHOPEE_ENV "${rawEnv}": use test or live`);

    const override = (config.get<string>('SHOPEE_API_HOST', '') ?? '').trim();
    if (override && !isHttpsUrl(override)) throw new Error('SHOPEE_API_HOST must be an https:// URL');
    this.host = override ? override.replace(/\/+$/, '') : host;
  }

  get isConfigured(): boolean {
    return this.partnerId !== '' && this.partnerKey !== '';
  }

  sign(path: string, timestamp: number, accessToken = '', shopId = ''): string {
    return crypto
      .createHmac('sha256', this.partnerKey)
      .update(`${this.partnerId}${path}${timestamp}${accessToken}${shopId}`)
      .digest('hex');
  }

  authorizationUrl(redirectUrl: string): string {
    this.assertConfigured();
    const path = '/api/v2/shop/auth_partner';
    const timestamp = this.now();
    const query = new URLSearchParams({
      partner_id: this.partnerId,
      timestamp: String(timestamp),
      sign: this.sign(path, timestamp),
      redirect: redirectUrl,
    });
    return `${this.host}${path}?${query.toString()}`;
  }

  async getAccessToken(code: string, shopId: string): Promise<ShopeeTokens> {
    this.assertConfigured();
    this.assertShopId(shopId);
    const path = '/api/v2/auth/token/get';
    const data = await this.publicPost<ShopeeTokenResponse>(
      path,
      { code, shop_id: Number(shopId), partner_id: Number(this.partnerId) },
      [code],
    );
    return this.toTokens(path, data);
  }

  async refreshAccessToken(refreshToken: string, shopId: string): Promise<ShopeeTokens> {
    this.assertConfigured();
    this.assertShopId(shopId);
    const path = '/api/v2/auth/access_token/get';
    const data = await this.publicPost<ShopeeTokenResponse>(
      path,
      { refresh_token: refreshToken, shop_id: Number(shopId), partner_id: Number(this.partnerId) },
      [refreshToken],
    );
    return this.toTokens(path, data);
  }

  async shopRequest<T>(
    method: 'GET' | 'POST',
    path: string,
    accessToken: string,
    shopId: string,
    params: ShopeeParams = {},
  ): Promise<T> {
    this.assertConfigured();
    this.assertShopId(shopId);
    const timestamp = this.now();
    const sign = this.sign(path, timestamp, accessToken, shopId);
    const query = new URLSearchParams({
      partner_id: this.partnerId,
      timestamp: String(timestamp),
      access_token: accessToken,
      shop_id: shopId,
      sign,
    });
    const secrets = [accessToken, sign];
    if (method === 'GET') {
      for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) continue;
        query.append(key, Array.isArray(value) ? value.join(',') : String(value));
      }
      return this.send<T>(path, `${this.host}${path}?${query.toString()}`, { method: 'GET' }, secrets);
    }
    return this.send<T>(
      path,
      `${this.host}${path}?${query.toString()}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) },
      secrets,
    );
  }

  private publicPost<T>(path: string, body: ShopeeParams, secrets: string[]): Promise<T> {
    const timestamp = this.now();
    const sign = this.sign(path, timestamp);
    const query = new URLSearchParams({
      partner_id: this.partnerId,
      timestamp: String(timestamp),
      sign,
    });
    return this.send<T>(
      path,
      `${this.host}${path}?${query.toString()}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      [...secrets, sign],
    );
  }

  private async send<T>(path: string, url: string, init: RequestInit, secrets: string[]): Promise<T> {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      const code = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error';
      throw new ShopeeApiError(path, code, 'request did not complete');
    }

    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = await response.json();
      if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }

    const error = typeof payload.error === 'string' ? payload.error : '';
    const requestId = typeof payload.request_id === 'string' ? payload.request_id : undefined;
    const message = typeof payload.message === 'string' ? payload.message : '';
    if (!response.ok || error) {
      throw new ShopeeApiError(
        path,
        error || `http_${response.status}`,
        this.redact(message, secrets),
        requestId,
        response.status,
      );
    }
    return payload as T;
  }

  private toTokens(path: string, data: ShopeeTokenResponse): ShopeeTokens {
    if (!data.access_token || !data.refresh_token || typeof data.expire_in !== 'number') {
      throw new ShopeeApiError(path, 'invalid_response', 'token fields missing');
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: new Date(Date.now() + data.expire_in * 1000),
    };
  }

  // Shopee messages can echo request values; keep keys, signs, codes and tokens out of errors and logs.
  private redact(message: string, secrets: string[]): string {
    return [this.partnerKey, ...secrets]
      .filter((secret) => secret.length > 0)
      .reduce((text, secret) => text.split(secret).join('[redacted]'), message);
  }

  private assertConfigured(): void {
    if (!this.isConfigured) throw new Error('Shopee credentials are not configured');
  }

  private assertShopId(shopId: string): void {
    if (!SHOP_ID_PATTERN.test(shopId)) throw new Error('Shopee shop id must contain digits only');
  }

  private now(): number {
    return Math.floor(Date.now() / 1000);
  }
}
