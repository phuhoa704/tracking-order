import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { oneLine } from './shopee-values';

// The only Production host for business calls, also used by development (test) shops:
// https://partner.tiktokshop.com/docv2/page/678e3a40c0833b03100a46b1
// https://partner.tiktokshop.com/docv2/page/686da77ff3fa270492d63e5a
export const TIKTOK_API_HOST = 'https://open-api.tiktokglobalshop.com';
// Token endpoints for all markets: https://partner.tiktokshop.com/docv2/page/678e3a3292b0f40314a92d75
export const TIKTOK_AUTH_HOST = 'https://auth.tiktok-shops.com';
// Seller authorization link outside the US: https://partner.tiktokshop.com/docv2/page/67dcce3875141c049b7349a7
export const TIKTOK_AUTHORIZE_URL = 'https://services.tiktokshop.com/open/authorize';

// The webhook signature comes in the Authorization header, with no Bearer prefix:
// https://partner.tiktokshop.com/docv2/page/64f1997e93f5dc028e357341
export const TIKTOK_WEBHOOK_SIGNATURE_HEADER = 'authorization';

const REQUEST_TIMEOUT_MS = 15000;
const TOKEN_GET_PATH = '/api/v2/token/get';
const TOKEN_REFRESH_PATH = '/api/v2/token/refresh';
// Neither key nor the access token is signed: https://partner.tiktokshop.com/docv2/page/678e3a3d4ddec3030b238faf
const UNSIGNED_QUERY_KEYS = ['sign', 'access_token'];

// shop_cipher is "The encrypted shop identifier" and is never stored:
// https://partner.tiktokshop.com/docv2/page/678e3a4278f4c20311b8b57e
const SECRET_QUERY_PARAM = /\b(?:app_secret|access_token|refresh_token|auth_code|sign|shop_cipher)=[^&\s]*/g;

// Error codes: https://partner.tiktokshop.com/docv2/page/678e3a45786253031531b942
// Authorization code used, expired or invalid.
export const TIKTOK_AUTH_CODE_INVALID = '36004004';
// 36009002 is rate limiting and 36009007 a request timeout ("Please try again").
export const TIKTOK_TEMPORARY_CODES: readonly string[] = ['36009002', '36009007'];
// 36009004 is reused for several request-validation failures; these "Message keyword index for 36009004"
// keywords mean our own request or app setup is wrong, not the shop's authorization.
const SETUP_ERROR_CODE = '36009004';
const SETUP_ERROR_KEYWORDS = ['missing credentials', 'invalid credentials', 'signature', 'invalid app_key', 'timestamp'];

export type TikTokMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';
export type TikTokQuery = Record<string, string | number | undefined>;

export interface TikTokTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  refreshExpiresAt: Date;
  openId: string;
  sellerName: string;
  sellerBaseRegion: string;
  userType: number | null;
}

export class TikTokApiError extends Error {
  readonly code: string;

  constructor(
    path: string,
    code: string,
    message: string,
    readonly requestId?: string,
    readonly status?: number,
  ) {
    super(`TikTok ${oneLine(path)} failed: ${oneLine(code)} ${oneLine(message)}`.trim());
    this.code = oneLine(code);
    this.name = 'TikTokApiError';
  }
}

// The runtime wording is unverified; the docs show parameter names in backticks.
export function isTikTokSetupError(err: TikTokApiError): boolean {
  if (err.code !== SETUP_ERROR_CODE) return false;
  const message = err.message.toLowerCase().replace(/`/g, '');
  return SETUP_ERROR_KEYWORDS.some((keyword) => message.includes(keyword));
}

interface TikTokTokenData {
  access_token?: unknown;
  access_token_expire_in?: unknown;
  refresh_token?: unknown;
  refresh_token_expire_in?: unknown;
  open_id?: unknown;
  seller_name?: unknown;
  seller_base_region?: unknown;
  user_type?: unknown;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export class TikTokShopClient {
  private readonly appKey: string;
  private readonly appSecret: string;
  private readonly serviceId: string;

  constructor(config: ConfigService) {
    this.appKey = (config.get<string>('TIKTOK_APP_KEY', '') ?? '').trim();
    this.appSecret = (config.get<string>('TIKTOK_APP_SECRET', '') ?? '').trim();
    this.serviceId = (config.get<string>('TIKTOK_SERVICE_ID', '') ?? '').trim();
    if ((this.appKey === '') !== (this.appSecret === '')) {
      throw new Error('TIKTOK_APP_KEY and TIKTOK_APP_SECRET must be set together');
    }
  }

  get isConfigured(): boolean {
    return this.appKey !== '' && this.appSecret !== '';
  }

  // HMAC-SHA256 keyed by the app secret over secret + path + sorted {key}{value} + body + secret, lowercase hex:
  // https://partner.tiktokshop.com/docv2/page/678e3a3d4ddec3030b238faf
  // https://partner.tiktokshop.com/docv2/page/686da77d813b8f0491e0e29f
  sign(path: string, query: TikTokQuery, body?: string): string {
    const params = Object.keys(query)
      .filter((key) => !UNSIGNED_QUERY_KEYS.includes(key) && query[key] !== undefined)
      .sort()
      .map((key) => `${key}${query[key]}`)
      .join('');
    const base = `${path}${params}${body ?? ''}`;
    return crypto
      .createHmac('sha256', this.appSecret)
      .update(`${this.appSecret}${base}${this.appSecret}`)
      .digest('hex');
  }

  // Lowercase hex HMAC-SHA256 of app key + raw body keyed by the app secret, compared in constant time:
  // https://partner.tiktokshop.com/docv2/page/64f1997e93f5dc028e357341
  webhookSignatureMatches(rawBody: string, signature: string): boolean {
    const expected = Buffer.from(
      crypto.createHmac('sha256', this.appSecret).update(`${this.appKey}${rawBody}`, 'utf8').digest('hex'),
      'utf8',
    );
    const received = Buffer.from(signature, 'utf8');
    if (expected.length !== received.length) return false;
    return crypto.timingSafeEqual(expected, received);
  }

  // The redirect URL is configured on the app in Partner Center, not sent in the link:
  // https://partner.tiktokshop.com/docv2/page/67dcce3875141c049b7349a7
  authorizationUrl(state: string): string {
    this.assertConfigured();
    if (this.serviceId === '') throw new Error('TikTok Shop service id is not configured');
    const query = new URLSearchParams({ service_id: this.serviceId, state });
    return `${TIKTOK_AUTHORIZE_URL}?${query.toString()}`;
  }

  // grant_type is exactly authorized_code, not authorization_code:
  // https://partner.tiktokshop.com/docv2/page/678e3a3292b0f40314a92d75
  getAccessToken(authCode: string): Promise<TikTokTokens> {
    return this.tokenGet(TOKEN_GET_PATH, { auth_code: authCode, grant_type: 'authorized_code' }, authCode);
  }

  refreshAccessToken(refreshToken: string): Promise<TikTokTokens> {
    return this.tokenGet(
      TOKEN_REFRESH_PATH,
      { refresh_token: refreshToken, grant_type: 'refresh_token' },
      refreshToken,
    );
  }

  // Common query app_key, timestamp, sign; the access token goes in x-tts-access-token (202309 and later):
  // https://partner.tiktokshop.com/docv2/page/678e3a4278f4c20311b8b57e
  async request<T>(
    method: TikTokMethod,
    path: string,
    accessToken: string,
    options: { query?: TikTokQuery; body?: unknown } = {},
  ): Promise<T> {
    return (await this.requestWithRedaction<T>(method, path, accessToken, options)).data;
  }

  // A code 0 answer is not redacted, and only the client knows the request's sign and the app secret.
  async requestWithRedaction<T>(
    method: TikTokMethod,
    path: string,
    accessToken: string,
    options: { query?: TikTokQuery; body?: unknown } = {},
  ): Promise<{ data: T; redact: (value: string) => string }> {
    this.assertConfigured();
    if (!path.startsWith('/') || path.includes('?')) {
      throw new Error('TikTok Shop request path must start with / and carry no query');
    }
    const signed: TikTokQuery = {};
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && !UNSIGNED_QUERY_KEYS.includes(key)) signed[key] = value;
    }
    signed.app_key = this.appKey;
    signed.timestamp = this.now();
    // The signed body must be the exact string that is sent.
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const sign = this.sign(path, signed, body);

    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(signed)) query.append(key, String(value));
    query.append('sign', sign);

    const init: RequestInit = {
      method,
      headers: { 'x-tts-access-token': accessToken, 'content-type': 'application/json' },
    };
    if (body !== undefined) init.body = body;
    const shopCipher = options.query?.shop_cipher;
    const secrets = [accessToken, sign];
    if (typeof shopCipher === 'string' && shopCipher.length > 0) secrets.push(shopCipher);
    const data = await this.send<T>(path, `${TIKTOK_API_HOST}${path}?${query.toString()}`, init, secrets);
    return { data, redact: (value: string) => this.redact(value, secrets) };
  }

  private async tokenGet(path: string, params: Record<string, string>, secret: string): Promise<TikTokTokens> {
    this.assertConfigured();
    const query = new URLSearchParams({ app_key: this.appKey, app_secret: this.appSecret, ...params });
    const data = await this.send<TikTokTokenData>(
      path,
      `${TIKTOK_AUTH_HOST}${path}?${query.toString()}`,
      { method: 'GET' },
      [secret],
    );
    return this.toTokens(path, data);
  }

  // HTTP status first, then code and message; code 0 means success:
  // https://partner.tiktokshop.com/docv2/page/678e3a45786253031531b942
  // The URL is never thrown or logged: token URLs carry app_secret in the query
  // (https://partner.tiktokshop.com/docv2/page/686da77b1aa957049adb3410).
  private async send<T>(path: string, url: string, init: RequestInit, secrets: string[]): Promise<T> {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      const code = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error';
      throw new TikTokApiError(path, code, 'request did not complete');
    }

    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = await response.json();
      if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }

    const code = typeof payload.code === 'number' && Number.isFinite(payload.code) ? payload.code : null;
    const requestId = typeof payload.request_id === 'string' ? this.redact(payload.request_id, secrets) : undefined;
    const message = this.redact(text(payload.message), secrets);
    if (!response.ok) {
      throw new TikTokApiError(
        path,
        code !== null && code !== 0 ? String(code) : `http_${response.status}`,
        message,
        requestId,
        response.status,
      );
    }
    if (code === null) {
      throw new TikTokApiError(path, 'invalid_response', 'response code missing', requestId, response.status);
    }
    if (code !== 0) {
      throw new TikTokApiError(path, String(code), message, requestId, response.status);
    }
    return payload.data as T;
  }

  // Expiry fields are absolute Unix timestamps in seconds, not durations:
  // https://partner.tiktokshop.com/docv2/page/678e3a3292b0f40314a92d75
  private toTokens(path: string, data: TikTokTokenData | undefined): TikTokTokens {
    const accessToken = text(data?.access_token);
    const refreshToken = text(data?.refresh_token);
    const accessExpiry = data?.access_token_expire_in;
    const refreshExpiry = data?.refresh_token_expire_in;
    if (
      !accessToken ||
      !refreshToken ||
      typeof accessExpiry !== 'number' ||
      !Number.isFinite(accessExpiry) ||
      typeof refreshExpiry !== 'number' ||
      !Number.isFinite(refreshExpiry)
    ) {
      throw new TikTokApiError(path, 'invalid_response', 'token fields missing');
    }
    const userType = data?.user_type;
    return {
      accessToken,
      refreshToken,
      expiresAt: new Date(accessExpiry * 1000),
      refreshExpiresAt: new Date(refreshExpiry * 1000),
      openId: text(data?.open_id),
      sellerName: text(data?.seller_name),
      sellerBaseRegion: text(data?.seller_base_region),
      userType: typeof userType === 'number' && Number.isFinite(userType) ? userType : null,
    };
  }

  // TikTok messages can echo request values; keep the secret, tokens, codes and signs out of errors and logs.
  // Query values are echoed URL-encoded too; longest first so no encoded remains of a value are left behind.
  private redact(message: string, secrets: string[]): string {
    const forms = new Set<string>();
    for (const secret of [this.appSecret, ...secrets]) {
      if (secret.length === 0) continue;
      forms.add(secret);
      forms.add(encodeURIComponent(secret));
      forms.add(new URLSearchParams({ v: secret }).toString().slice(2));
    }
    return [...forms]
      .sort((a, b) => b.length - a.length)
      .reduce((value, form) => value.split(form).join('[redacted]'), message)
      .replace(SECRET_QUERY_PARAM, '[redacted]');
  }

  private assertConfigured(): void {
    if (!this.isConfigured) throw new Error('TikTok Shop credentials are not configured');
  }

  private now(): number {
    return Math.floor(Date.now() / 1000);
  }
}
