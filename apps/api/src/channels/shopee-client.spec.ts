import * as crypto from 'crypto';
import { ConfigService } from '@nestjs/config';
import {
  SHOPEE_LIVE_HOST,
  SHOPEE_TEST_HOST,
  ShopeeApiError,
  ShopeeClient,
} from './adapters/shopee-client';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { CryptoService } from './crypto.service';

const PARTNER_ID = '2001234';
const PARTNER_KEY = 'test-partner-key-not-real';
const SHOP_ID = '88201944';
const NOW_MS = 1_760_000_000_123;
const NOW_S = Math.floor(NOW_MS / 1000);
const EXAMPLE_KEY = 'dev-oms-aes256-encryption-secret-key-32bytes';

function configOf(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
  } as unknown as ConfigService;
}

const CREDENTIALS = { SHOPEE_PARTNER_ID: PARTNER_ID, SHOPEE_PARTNER_KEY: PARTNER_KEY };

function hmac(base: string): string {
  return crypto.createHmac('sha256', PARTNER_KEY).update(base).digest('hex');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function lastCall(spy: jest.SpyInstance): { url: URL; init: RequestInit } {
  const [input, init] = spy.mock.calls[spy.mock.calls.length - 1];
  return { url: new URL(String(input)), init: init as RequestInit };
}

describe('ShopeeClient', () => {
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('host', () => {
    it.each([
      ['test', SHOPEE_TEST_HOST],
      ['', SHOPEE_TEST_HOST],
      [undefined, SHOPEE_TEST_HOST],
      ['TEST', SHOPEE_TEST_HOST],
      ['live', SHOPEE_LIVE_HOST],
      ['LIVE', SHOPEE_LIVE_HOST],
      ['Live', SHOPEE_LIVE_HOST],
    ])('uses the matching host for SHOPEE_ENV %p', (env, host) => {
      const values: Record<string, string | undefined> = { ...CREDENTIALS };
      if (env !== undefined) values.SHOPEE_ENV = env;
      expect(new ShopeeClient(configOf(values)).host).toBe(host);
    });

    it('prefers SHOPEE_API_HOST over the environment host', () => {
      const client = new ShopeeClient(
        configOf({ SHOPEE_ENV: 'live', SHOPEE_API_HOST: 'https://sandbox.example.com/' }),
      );
      expect(client.host).toBe('https://sandbox.example.com');
    });

    it('refuses an unknown SHOPEE_ENV', () => {
      expect(() => new ShopeeClient(configOf({ SHOPEE_ENV: 'staging' }))).toThrow(/SHOPEE_ENV/);
    });
  });

  describe('signing', () => {
    it('signs public calls over partner id, path and timestamp', () => {
      const client = new ShopeeClient(configOf(CREDENTIALS));
      const sign = client.sign('/api/v2/auth/token/get', NOW_S);
      expect(sign).toBe(hmac(`${PARTNER_ID}/api/v2/auth/token/get${NOW_S}`));
      expect(sign).toMatch(/^[0-9a-f]{64}$/);
    });

    it('signs shop calls over partner id, path, timestamp, access token and shop id', () => {
      const client = new ShopeeClient(configOf(CREDENTIALS));
      const sign = client.sign('/api/v2/shop/get_shop_info', NOW_S, 'access-1', SHOP_ID);
      expect(sign).toBe(hmac(`${PARTNER_ID}/api/v2/shop/get_shop_info${NOW_S}access-1${SHOP_ID}`));
    });

    it('builds a signed authorization URL with the encoded redirect', () => {
      const client = new ShopeeClient(configOf({ ...CREDENTIALS, SHOPEE_ENV: 'live' }));
      const redirect = 'http://localhost:3000/channels/callback/shopee?state=a%2Bb';
      const url = new URL(client.authorizationUrl(redirect));
      expect(`${url.origin}${url.pathname}`).toBe(`${SHOPEE_LIVE_HOST}/api/v2/shop/auth_partner`);
      expect(url.searchParams.get('partner_id')).toBe(PARTNER_ID);
      expect(url.searchParams.get('timestamp')).toBe(String(NOW_S));
      expect(url.searchParams.get('sign')).toBe(hmac(`${PARTNER_ID}/api/v2/shop/auth_partner${NOW_S}`));
      expect(url.searchParams.get('redirect')).toBe(redirect);
      expect(url.search).toContain(`redirect=${encodeURIComponent(redirect)}`);
    });
  });

  describe('tokens', () => {
    it('exchanges an authorization code for shop tokens', async () => {
      fetchSpy.mockResolvedValue(
        jsonResponse({ access_token: 'acc-1', refresh_token: 'ref-1', expire_in: 14400, error: '', request_id: 'r1' }),
      );
      const client = new ShopeeClient(configOf(CREDENTIALS));

      const tokens = await client.getAccessToken('auth-code-1', SHOP_ID);

      const { url, init } = lastCall(fetchSpy);
      expect(`${url.origin}${url.pathname}`).toBe(`${SHOPEE_TEST_HOST}/api/v2/auth/token/get`);
      expect(init.method).toBe('POST');
      expect(url.searchParams.get('partner_id')).toBe(PARTNER_ID);
      expect(url.searchParams.get('timestamp')).toBe(String(NOW_S));
      expect(url.searchParams.get('sign')).toBe(hmac(`${PARTNER_ID}/api/v2/auth/token/get${NOW_S}`));
      expect(JSON.parse(String(init.body))).toEqual({
        code: 'auth-code-1',
        shop_id: Number(SHOP_ID),
        partner_id: Number(PARTNER_ID),
      });
      expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
      expect(tokens).toEqual({
        accessToken: 'acc-1',
        refreshToken: 'ref-1',
        expiresAt: new Date(NOW_MS + 14400 * 1000),
      });
    });

    it('refreshes the access token and returns the new refresh token', async () => {
      fetchSpy.mockResolvedValue(
        jsonResponse({ access_token: 'acc-2', refresh_token: 'ref-new', expire_in: 14400, error: '' }),
      );
      const client = new ShopeeClient(configOf(CREDENTIALS));

      const tokens = await client.refreshAccessToken('ref-old', SHOP_ID);

      const { url, init } = lastCall(fetchSpy);
      expect(url.pathname).toBe('/api/v2/auth/access_token/get');
      expect(init.method).toBe('POST');
      expect(url.searchParams.get('sign')).toBe(hmac(`${PARTNER_ID}/api/v2/auth/access_token/get${NOW_S}`));
      expect(JSON.parse(String(init.body))).toEqual({
        refresh_token: 'ref-old',
        shop_id: Number(SHOP_ID),
        partner_id: Number(PARTNER_ID),
      });
      expect(tokens.accessToken).toBe('acc-2');
      expect(tokens.refreshToken).toBe('ref-new');
      expect(tokens.expiresAt).toEqual(new Date(NOW_MS + 14400 * 1000));
    });
  });

  describe('shopRequest', () => {
    const path = '/api/v2/product/get_item_list';

    it('puts common and GET params in the query', async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ error: '', response: { item: [] } }));
      const client = new ShopeeClient(configOf(CREDENTIALS));

      const result = await client.shopRequest<{ response: unknown }>('GET', path, 'acc-1', SHOP_ID, {
        offset: 0,
        page_size: 50,
      });

      const { url, init } = lastCall(fetchSpy);
      expect(init.method).toBe('GET');
      expect(init.body).toBeUndefined();
      expect(url.searchParams.get('partner_id')).toBe(PARTNER_ID);
      expect(url.searchParams.get('timestamp')).toBe(String(NOW_S));
      expect(url.searchParams.get('access_token')).toBe('acc-1');
      expect(url.searchParams.get('shop_id')).toBe(SHOP_ID);
      expect(url.searchParams.get('sign')).toBe(hmac(`${PARTNER_ID}${path}${NOW_S}acc-1${SHOP_ID}`));
      expect(url.searchParams.get('offset')).toBe('0');
      expect(url.searchParams.get('page_size')).toBe('50');
      expect(result.response).toEqual({ item: [] });
    });

    it('puts common params in the query and POST params in the JSON body', async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ error: '' }));
      const client = new ShopeeClient(configOf(CREDENTIALS));
      const params = { item_id: 1, stock_list: [{ model_id: 0, seller_stock: [{ stock: 5 }] }] };

      await client.shopRequest('POST', path, 'acc-1', SHOP_ID, params);

      const { url, init } = lastCall(fetchSpy);
      expect(init.method).toBe('POST');
      expect(url.searchParams.get('access_token')).toBe('acc-1');
      expect(url.searchParams.get('shop_id')).toBe(SHOP_ID);
      expect(url.searchParams.get('sign')).toBe(hmac(`${PARTNER_ID}${path}${NOW_S}acc-1${SHOP_ID}`));
      expect(url.searchParams.has('item_id')).toBe(false);
      expect(JSON.parse(String(init.body))).toEqual(params);
    });
  });

  describe('errors', () => {
    const secretsOf = (client: ShopeeClient) => [
      PARTNER_KEY,
      client.sign('/api/v2/auth/token/get', NOW_S),
      'auth-code-secret',
    ];

    function expectSecretFree(error: unknown, secrets: string[]) {
      expect(error).toBeInstanceOf(ShopeeApiError);
      const text = `${(error as Error).message} ${JSON.stringify(error)}`;
      for (const secret of secrets) expect(text).not.toContain(secret);
    }

    it('maps a non-empty error field to ShopeeApiError without secrets', async () => {
      const client = new ShopeeClient(configOf(CREDENTIALS));
      const echoed = `invalid code auth-code-secret sign ${client.sign('/api/v2/auth/token/get', NOW_S)} key ${PARTNER_KEY}`;
      fetchSpy.mockResolvedValue(
        jsonResponse({ error: 'error_param', message: echoed, request_id: 'req-9' }),
      );

      const error = await client.getAccessToken('auth-code-secret', SHOP_ID).catch((e: unknown) => e);

      expectSecretFree(error, secretsOf(client));
      expect((error as ShopeeApiError).code).toBe('error_param');
      expect((error as ShopeeApiError).requestId).toBe('req-9');
      expect((error as Error).message).toContain('/api/v2/auth/token/get');
    });

    it('maps a non-2xx status to ShopeeApiError', async () => {
      const client = new ShopeeClient(configOf(CREDENTIALS));
      fetchSpy.mockResolvedValue(jsonResponse({ message: 'token ref-secret expired', request_id: 'req-5' }, 403));

      const error = await client.refreshAccessToken('ref-secret', SHOP_ID).catch((e: unknown) => e);

      expectSecretFree(error, [PARTNER_KEY, 'ref-secret']);
      expect((error as ShopeeApiError).code).toBe('http_403');
      expect((error as ShopeeApiError).requestId).toBe('req-5');
    });

    it('maps a failed request to ShopeeApiError without the access token', async () => {
      const client = new ShopeeClient(configOf(CREDENTIALS));
      fetchSpy.mockRejectedValue(new TypeError('fetch failed for acc-secret'));

      const error = await client
        .shopRequest('GET', '/api/v2/shop/get_shop_info', 'acc-secret', SHOP_ID)
        .catch((e: unknown) => e);

      expectSecretFree(error, [PARTNER_KEY, 'acc-secret']);
      expect((error as ShopeeApiError).code).toBe('network_error');
    });

    it('carries the HTTP status of an answered error and none for a failed request', async () => {
      const client = new ShopeeClient(configOf(CREDENTIALS));
      fetchSpy.mockResolvedValueOnce(jsonResponse({ message: 'busy' }, 503));
      const answered = await client.refreshAccessToken('ref-1', SHOP_ID).catch((e: unknown) => e);

      fetchSpy.mockRejectedValueOnce(new TypeError('fetch failed'));
      const failed = await client.refreshAccessToken('ref-1', SHOP_ID).catch((e: unknown) => e);

      expect(answered).toBeInstanceOf(ShopeeApiError);
      expect((answered as ShopeeApiError).status).toBe(503);
      expect((answered as ShopeeApiError).code).toBe('http_503');
      expect(failed).toBeInstanceOf(ShopeeApiError);
      expect((failed as ShopeeApiError).status).toBeUndefined();
      expect((failed as ShopeeApiError).code).toBe('network_error');
    });

    it('rejects a non-numeric shop id before any request', async () => {
      const client = new ShopeeClient(configOf(CREDENTIALS));
      await expect(client.getAccessToken('code', 'shop-a')).rejects.toThrow(/shop id/);
      await expect(client.refreshAccessToken('ref', '12a')).rejects.toThrow(/shop id/);
      await expect(client.shopRequest('GET', '/api/v2/shop/get_shop_info', 'acc', '')).rejects.toThrow(/shop id/);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects calls without credentials before any request', async () => {
      const client = new ShopeeClient(configOf({ SHOPEE_PARTNER_KEY: PARTNER_KEY }));
      expect(client.isConfigured).toBe(false);
      await expect(client.getAccessToken('code', SHOP_ID)).rejects.toThrow('Shopee credentials are not configured');
      await expect(client.refreshAccessToken('ref', SHOP_ID)).rejects.toThrow('Shopee credentials are not configured');
      await expect(client.shopRequest('GET', '/api/v2/shop/get_shop_info', 'acc', SHOP_ID)).rejects.toThrow(
        'Shopee credentials are not configured',
      );
      expect(() => client.authorizationUrl('http://localhost')).toThrow('Shopee credentials are not configured');
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});

describe('ShopeeAdapter tokens', () => {
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns sandbox tokens without HTTP when credentials are missing', async () => {
    const adapter = new ShopeeAdapter(configOf({ SHOPEE_PARTNER_KEY: PARTNER_KEY }));

    const exchanged = await adapter.exchangeAuthCode('code', SHOP_ID);
    const refreshed = await adapter.refreshAccessToken(exchanged.refreshToken, SHOP_ID);

    expect(exchanged.accessToken).toMatch(/^sp_access_/);
    expect(exchanged.shopId).toBe(SHOP_ID);
    expect(refreshed.refreshToken).toMatch(/^sp_refresh_/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns the client tokens when credentials are configured', async () => {
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ access_token: 'acc-1', refresh_token: 'ref-1', expire_in: 14400, error: '' }))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'acc-2', refresh_token: 'ref-2', expire_in: 14400, error: '' }));
    const adapter = new ShopeeAdapter(configOf(CREDENTIALS));

    const exchanged = await adapter.exchangeAuthCode('code', SHOP_ID);
    const refreshed = await adapter.refreshAccessToken('ref-1', SHOP_ID);

    expect(exchanged).toEqual({
      accessToken: 'acc-1',
      refreshToken: 'ref-1',
      expiresAt: new Date(NOW_MS + 14400 * 1000),
      shopId: SHOP_ID,
      shopName: `Shopee shop ${SHOP_ID}`,
    });
    expect(refreshed.refreshToken).toBe('ref-2');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('builds the authorization URL with the encoded state in the redirect', () => {
    const adapter = new ShopeeAdapter(
      configOf({ ...CREDENTIALS, SHOPEE_REDIRECT_URL: 'http://localhost:3000/channels/callback/shopee' }),
    );
    const url = new URL(adapter.getAuthorizationUrl('org a&b'));
    expect(url.pathname).toBe('/api/v2/shop/auth_partner');
    expect(url.searchParams.get('redirect')).toBe(
      `http://localhost:3000/channels/callback/shopee?state=${encodeURIComponent('org a&b')}`,
    );
  });
});

describe('CryptoService start check', () => {
  it.each([
    ['missing', {}],
    ['empty', { ENCRYPTION_KEY: '' }],
    ['the example value', { ENCRYPTION_KEY: EXAMPLE_KEY }],
  ])('refuses to start with Shopee credentials and a %s ENCRYPTION_KEY', (_label, keyConfig) => {
    expect(() => new CryptoService(configOf({ SHOPEE_PARTNER_ID: PARTNER_ID, ...keyConfig }))).toThrow(
      /ENCRYPTION_KEY/,
    );
    expect(() => new CryptoService(configOf({ SHOPEE_PARTNER_KEY: PARTNER_KEY, ...keyConfig }))).toThrow(
      /ENCRYPTION_KEY/,
    );
  });

  it('round-trips a token with a real key and Shopee credentials', () => {
    const service = new CryptoService(configOf({ ...CREDENTIALS, ENCRYPTION_KEY: 'unit-test-secret-key' }));
    expect(service.decrypt(service.encrypt('token-value'))).toBe('token-value');
  });

  it('round-trips a token with the example key when Shopee is not configured', () => {
    const service = new CryptoService(configOf({}));
    expect(service.decrypt(service.encrypt('token-value'))).toBe('token-value');
  });
});
