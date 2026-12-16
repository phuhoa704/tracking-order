import * as crypto from 'crypto';
import { ConfigService } from '@nestjs/config';
import {
  TIKTOK_API_HOST,
  TIKTOK_AUTH_HOST,
  TIKTOK_AUTH_CODE_INVALID,
  TIKTOK_AUTHORIZE_URL,
  TIKTOK_TEMPORARY_CODES,
  TikTokApiError,
  TikTokShopClient,
  isTikTokSetupError,
} from './adapters/tiktok-client';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';

const DOCS_APP_KEY = '29a39d';
const DOCS_APP_SECRET = 'e59af819cc';
const DOCS_TIMESTAMP = 1623812664;
const DOCS_SIGN = 'b596b73e0cc6de07ac26f036364178ab16b0a907af13d43f0a0cd2345f582dc8';
const CREDENTIALS = { TIKTOK_APP_KEY: DOCS_APP_KEY, TIKTOK_APP_SECRET: DOCS_APP_SECRET };

function configOf(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
  } as unknown as ConfigService;
}

function hmac(base: string, secret = DOCS_APP_SECRET): string {
  return crypto.createHmac('sha256', secret).update(base).digest('hex');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function lastCall(spy: jest.SpyInstance): { url: URL; init: RequestInit } {
  const [input, init] = spy.mock.calls[spy.mock.calls.length - 1];
  return { url: new URL(String(input)), init: init as RequestInit };
}

function queryOf(url: URL): Record<string, string> {
  return Object.fromEntries(url.searchParams.entries());
}

async function errorOf(promise: Promise<unknown>): Promise<TikTokApiError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(TikTokApiError);
  return error as TikTokApiError;
}

const TOKEN_DATA = {
  access_token: 'acc-1',
  access_token_expire_in: 1660556783,
  refresh_token: 'ref-1',
  refresh_token_expire_in: 1691487031,
  open_id: 'o1',
  seller_name: 'Shop VN',
  seller_base_region: 'VN',
  user_type: 0,
};

describe('TikTokShopClient', () => {
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(DOCS_TIMESTAMP * 1000 + 123);
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('signed requests', () => {
    it('sends the documented Get Authorized Shops request with the documented sign', async () => {
      fetchSpy.mockResolvedValue(
        jsonResponse({ code: 0, message: 'Success', request_id: 'r1', data: { shops: [] } }),
      );
      const client = new TikTokShopClient(configOf(CREDENTIALS));

      const data = await client.request('GET', '/authorization/202309/shops', 'tok-1');

      expect(data).toEqual({ shops: [] });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const { url, init } = lastCall(fetchSpy);
      expect(`${url.origin}${url.pathname}`).toBe(`${TIKTOK_API_HOST}/authorization/202309/shops`);
      expect(TIKTOK_API_HOST).toBe('https://open-api.tiktokglobalshop.com');
      expect(init.method).toBe('GET');
      expect(queryOf(url)).toEqual({ app_key: DOCS_APP_KEY, timestamp: String(DOCS_TIMESTAMP), sign: DOCS_SIGN });
      expect(init.headers).toEqual({ 'x-tts-access-token': 'tok-1', 'content-type': 'application/json' });
      expect(init.body).toBeUndefined();
    });

    it('signs the path, the sorted query and the body wrapped in the app secret', () => {
      const client = new TikTokShopClient(configOf(CREDENTIALS));
      const path = '/event/202309/webhooks';
      const query = {
        app_key: '68xu9ks5p4i8',
        shop_cipher: 'ROW_xkMbgAAAeVAQra0eZWebFQq5aIKt',
        timestamp: 1696909648,
      };
      const body = '{"address":"https://partner.tiktokshop.com","event_type":"PACKAGE_UPDATE"}';
      const base =
        '/event/202309/webhooksapp_key68xu9ks5p4i8shop_cipherROW_xkMbgAAAeVAQra0eZWebFQq5aIKttimestamp1696909648' +
        body;

      const sign = client.sign(path, query, body);

      expect(sign).toBe(hmac(`${DOCS_APP_SECRET}${base}${DOCS_APP_SECRET}`));
      expect(sign).toMatch(/^[0-9a-f]{64}$/);
      expect(client.sign(path, { ...query, sign: 'old', access_token: 'tok-1' }, body)).toBe(sign);
    });

    it('sends and signs the exact body string of a POST', async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ code: 0, message: 'Success', request_id: 'r1', data: {} }));
      const client = new TikTokShopClient(configOf(CREDENTIALS));

      await client.request('POST', '/order/202309/orders/search', 'tok-1', {
        query: { page_size: 20, shop_cipher: 'c1', page_token: undefined },
        body: { b: 1, a: 2 },
      });

      const { url, init } = lastCall(fetchSpy);
      expect(init.method).toBe('POST');
      expect(init.body).toBe('{"b":1,"a":2}');
      expect(queryOf(url)).toEqual({
        page_size: '20',
        shop_cipher: 'c1',
        app_key: DOCS_APP_KEY,
        timestamp: String(DOCS_TIMESTAMP),
        sign: hmac(
          `${DOCS_APP_SECRET}/order/202309/orders/searchapp_key${DOCS_APP_KEY}page_size20shop_cipherc1timestamp${DOCS_TIMESTAMP}{"b":1,"a":2}${DOCS_APP_SECRET}`,
        ),
      });
    });

    it.each(['authorization/202309/shops', '/authorization/202309/shops?x=1'])(
      'refuses the path %p before any call',
      async (path) => {
        const client = new TikTokShopClient(configOf(CREDENTIALS));
        await expect(client.request('GET', path, 'tok-1')).rejects.toThrow('path');
        expect(fetchSpy).not.toHaveBeenCalled();
      },
    );
  });

  describe('tokens', () => {
    it('exchanges an authorization code on the token server', async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ code: 0, data: TOKEN_DATA, request_id: 'r2' }));
      const client = new TikTokShopClient(configOf(CREDENTIALS));

      const tokens = await client.getAccessToken('code-1');

      const { url, init } = lastCall(fetchSpy);
      expect(`${url.origin}${url.pathname}`).toBe(`${TIKTOK_AUTH_HOST}/api/v2/token/get`);
      expect(TIKTOK_AUTH_HOST).toBe('https://auth.tiktok-shops.com');
      expect(init.method).toBe('GET');
      expect(init.body).toBeUndefined();
      expect(queryOf(url)).toEqual({
        app_key: DOCS_APP_KEY,
        app_secret: DOCS_APP_SECRET,
        auth_code: 'code-1',
        grant_type: 'authorized_code',
      });
      expect(tokens).toEqual({
        accessToken: 'acc-1',
        refreshToken: 'ref-1',
        expiresAt: new Date(1660556783000),
        refreshExpiresAt: new Date(1691487031000),
        openId: 'o1',
        sellerName: 'Shop VN',
        sellerBaseRegion: 'VN',
        userType: 0,
      });
    });

    it('refreshes a token on the token server', async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ code: 0, data: TOKEN_DATA, request_id: 'r2' }));
      const client = new TikTokShopClient(configOf(CREDENTIALS));

      const tokens = await client.refreshAccessToken('ref-0');

      const { url, init } = lastCall(fetchSpy);
      expect(`${url.origin}${url.pathname}`).toBe(`${TIKTOK_AUTH_HOST}/api/v2/token/refresh`);
      expect(init.method).toBe('GET');
      expect(queryOf(url)).toEqual({
        app_key: DOCS_APP_KEY,
        app_secret: DOCS_APP_SECRET,
        refresh_token: 'ref-0',
        grant_type: 'refresh_token',
      });
      expect(tokens.expiresAt).toEqual(new Date(1660556783000));
      expect(tokens.refreshExpiresAt).toEqual(new Date(1691487031000));
      expect(tokens.sellerBaseRegion).toBe('VN');
    });

    it('answers empty seller fields when TikTok leaves them out', async () => {
      fetchSpy.mockResolvedValue(
        jsonResponse({
          code: 0,
          data: { access_token: 'acc-1', access_token_expire_in: 1, refresh_token: 'ref-1', refresh_token_expire_in: 2 },
        }),
      );
      const tokens = await new TikTokShopClient(configOf(CREDENTIALS)).getAccessToken('code-1');
      expect(tokens).toMatchObject({ openId: '', sellerName: '', sellerBaseRegion: '', userType: null });
    });

    it.each([
      ['without access_token', { ...TOKEN_DATA, access_token: undefined }],
      ['with an empty refresh_token', { ...TOKEN_DATA, refresh_token: '' }],
      ['with a text expiry', { ...TOKEN_DATA, access_token_expire_in: '1660556783' }],
      ['without a refresh expiry', { ...TOKEN_DATA, refresh_token_expire_in: undefined }],
    ])('refuses a token answer %s', async (_label, data) => {
      fetchSpy.mockResolvedValue(jsonResponse({ code: 0, data, request_id: 'r2' }));
      const error = await errorOf(new TikTokShopClient(configOf(CREDENTIALS)).getAccessToken('code-1'));
      expect(error.code).toBe('invalid_response');
    });
  });

  describe('errors', () => {
    const SECRETS = [DOCS_APP_SECRET, 'tok-1', 'ref-0', 'code-1', 'app_secret=', TIKTOK_API_HOST, TIKTOK_AUTH_HOST];

    function expectSafe(error: TikTokApiError, extra: string[] = []) {
      expect(error.message).not.toMatch(/[\r\n]/);
      for (const secret of [...SECRETS, ...extra]) expect(error.message).not.toContain(secret);
    }

    it('names the TikTok code and request id of a refused call without the access token or sign', async () => {
      fetchSpy.mockResolvedValue(
        jsonResponse({ code: 105002, message: 'Expired credentials tok-1\nsign', request_id: 'r3' }),
      );
      const client = new TikTokShopClient(configOf(CREDENTIALS));

      const error = await errorOf(client.request('GET', '/authorization/202309/shops', 'tok-1'));

      expect(error.code).toBe('105002');
      expect(error.status).toBe(200);
      expect(error.requestId).toBe('r3');
      expect(error.message).toContain('/authorization/202309/shops');
      expectSafe(error, [DOCS_SIGN]);
    });

    it('removes the sign when TikTok echoes it', async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ code: 106001, message: `bad sign ${DOCS_SIGN}`, request_id: 'r4' }));
      const error = await errorOf(
        new TikTokShopClient(configOf(CREDENTIALS)).request('GET', '/authorization/202309/shops', 'tok-1'),
      );
      expect(error.code).toBe('106001');
      expectSafe(error, [DOCS_SIGN]);
    });

    it('keeps the shop cipher out of the message and request id while still sending and signing it', async () => {
      fetchSpy.mockImplementation(async (input: unknown) => {
        if (!String(input).startsWith(`${TIKTOK_API_HOST}/`)) throw new Error('unexpected fetch');
        return jsonResponse({ code: 105002, message: 'bad shop CIPHER-123 shop_cipher=CIPHER-999', request_id: 'r-CIPHER-123' });
      });
      const client = new TikTokShopClient(configOf(CREDENTIALS));

      const error = await errorOf(
        client.request('POST', '/order/202309/orders/search', 'tok-1', { query: { shop_cipher: 'CIPHER-123' }, body: {} }),
      );

      expect(error.code).toBe('105002');
      expect(error.message).toContain('/order/202309/orders/search');
      expectSafe(error, ['CIPHER-', 'shop_cipher=']);
      expect(error.requestId).not.toContain('CIPHER-');
      expect(error.requestId).not.toContain('shop_cipher=');
      const query = queryOf(lastCall(fetchSpy).url);
      expect(query.shop_cipher).toBe('CIPHER-123');
      expect(query.sign).toBe(
        client.sign('/order/202309/orders/search', { shop_cipher: 'CIPHER-123', app_key: DOCS_APP_KEY, timestamp: DOCS_TIMESTAMP }, '{}'),
      );
    });

    it.each([
      ['authorization code', 'code-1', (client: TikTokShopClient) => client.getAccessToken('code-1')],
      ['refresh token', 'ref-0', (client: TikTokShopClient) => client.refreshAccessToken('ref-0')],
    ])('keeps the app secret and the %s out of a token error', async (_label, value, call) => {
      fetchSpy.mockResolvedValue(
        jsonResponse({
          code: 36004004,
          message: `invalid ${DOCS_APP_SECRET} ${value} app_secret=${DOCS_APP_SECRET}`,
          request_id: 'r5',
        }),
      );
      const error = await errorOf(call(new TikTokShopClient(configOf(CREDENTIALS))));
      expect(error.code).toBe('36004004');
      expectSafe(error);
    });

    it('answers http_429 for a rate limited call without JSON', async () => {
      fetchSpy.mockResolvedValue(new Response('Too Many Requests', { status: 429 }));
      const error = await errorOf(
        new TikTokShopClient(configOf(CREDENTIALS)).request('GET', '/authorization/202309/shops', 'tok-1'),
      );
      expect(error.code).toBe('http_429');
      expect(error.status).toBe(429);
      expectSafe(error);
    });

    it('answers the TikTok code of a non-2xx answer that carries one', async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ code: 36009002, message: 'rate limited', request_id: 'r6' }, 429));
      const error = await errorOf(
        new TikTokShopClient(configOf(CREDENTIALS)).request('GET', '/authorization/202309/shops', 'tok-1'),
      );
      expect(error.code).toBe('36009002');
      expect(error.status).toBe(429);
      expect(error.requestId).toBe('r6');
    });

    it.each([
      ['TimeoutError', 'timeout'],
      ['AbortError', 'timeout'],
      ['TypeError', 'network_error'],
    ])('answers a %s as %s', async (name, code) => {
      const failure = new Error(`fetch ${TIKTOK_AUTH_HOST}/api/v2/token/get?app_secret=${DOCS_APP_SECRET}`);
      failure.name = name;
      fetchSpy.mockRejectedValue(failure);
      const error = await errorOf(new TikTokShopClient(configOf(CREDENTIALS)).getAccessToken('code-1'));
      expect(error.code).toBe(code);
      expectSafe(error);
    });

    it.each([
      ['without a code', { message: 'ok', data: {} }],
      ['with a text code', { code: '0', data: {} }],
    ])('refuses a 2xx answer %s', async (_label, body) => {
      fetchSpy.mockResolvedValue(jsonResponse(body));
      const error = await errorOf(
        new TikTokShopClient(configOf(CREDENTIALS)).request('GET', '/authorization/202309/shops', 'tok-1'),
      );
      expect(error.code).toBe('invalid_response');
    });

    it('passes the request through a 15 second timeout signal', async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ code: 0, data: {} }));
      const timeout = jest.spyOn(AbortSignal, 'timeout');
      await new TikTokShopClient(configOf(CREDENTIALS)).request('GET', '/authorization/202309/shops', 'tok-1');
      expect(timeout).toHaveBeenCalledWith(15000);
      expect(lastCall(fetchSpy).init.signal).toBeDefined();
    });
  });

  describe('authorization link', () => {
    it('links the seller to the non-US authorization page with the service id and the encoded state', () => {
      const client = new TikTokShopClient(configOf({ ...CREDENTIALS, TIKTOK_SERVICE_ID: 'svc-1' }));
      const link = client.authorizationUrl('a+b/c');
      const url = new URL(link);
      expect(`${url.origin}${url.pathname}`).toBe(TIKTOK_AUTHORIZE_URL);
      expect(TIKTOK_AUTHORIZE_URL).toBe('https://services.tiktokshop.com/open/authorize');
      expect(queryOf(url)).toEqual({ service_id: 'svc-1', state: 'a+b/c' });
      expect(link).toContain(`state=${encodeURIComponent('a+b/c')}`);
    });

    it('delegates the adapter link to the client', () => {
      const adapter = new TikTokShopAdapter(configOf({ ...CREDENTIALS, TIKTOK_SERVICE_ID: ' svc-1 ' }));
      expect(adapter.getAuthorizationUrl('s1')).toBe(`${TIKTOK_AUTHORIZE_URL}?service_id=svc-1&state=s1`);
    });

    it('refuses a link without the service id', () => {
      const client = new TikTokShopClient(configOf({ ...CREDENTIALS, TIKTOK_SERVICE_ID: '  ' }));
      expect(() => client.authorizationUrl('s1')).toThrow('TikTok Shop service id is not configured');
      try {
        client.authorizationUrl('s1');
      } catch (e) {
        expect((e as Error).message).not.toContain(DOCS_APP_KEY);
        expect((e as Error).message).not.toContain(DOCS_APP_SECRET);
      }
    });

    it('refuses a link without key and secret', () => {
      const client = new TikTokShopClient(configOf({ TIKTOK_SERVICE_ID: 'svc-1' }));
      expect(() => client.authorizationUrl('s1')).toThrow('TikTok Shop credentials are not configured');
      try {
        client.authorizationUrl('s1');
      } catch (e) {
        expect((e as Error).message).not.toContain('svc-1');
      }
    });
  });

  describe('configuration', () => {
    it.each([
      ['only a key', { TIKTOK_APP_KEY: 'key-only-value' }],
      ['only a secret', { TIKTOK_APP_SECRET: 'secret-only-value' }],
      ['a key and a blank secret', { TIKTOK_APP_KEY: 'key-only-value', TIKTOK_APP_SECRET: '   ' }],
      ['a blank key and a secret', { TIKTOK_APP_KEY: ' ', TIKTOK_APP_SECRET: 'secret-only-value' }],
    ])('refuses to start with %s', (_label, values) => {
      let error: unknown;
      try {
        new TikTokShopAdapter(configOf(values));
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('TIKTOK_APP_KEY and TIKTOK_APP_SECRET must be set together');
      expect((error as Error).message).not.toContain('key-only-value');
      expect((error as Error).message).not.toContain('secret-only-value');
    });

    it.each([
      ['absent', {}],
      ['blank', { TIKTOK_APP_KEY: '  ', TIKTOK_APP_SECRET: '' }],
    ])('starts unconfigured when key and secret are %s', (_label, values) => {
      expect(new TikTokShopAdapter(configOf(values)).client.isConfigured).toBe(false);
    });

    it('starts configured with key and secret', () => {
      expect(new TikTokShopAdapter(configOf(CREDENTIALS)).client.isConfigured).toBe(true);
    });
  });
});

describe('TikTokShopAdapter sandbox mode', () => {
  const ITEMS = [
    { externalItemId: 'item-1', externalSku: 'SKU-1', availableStock: 3 },
    { externalItemId: 'item-2', externalSku: 'SKU-2', availableStock: 0 },
  ];
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['without key and secret for a live shop', {}, false],
    ['without key and secret for a sandbox shop', {}, true],
    ['with key and secret for a sandbox shop', CREDENTIALS, true],
  ])('answers the sample order and a sandbox push %s', async (_label, values, isSandbox) => {
    const adapter = new TikTokShopAdapter(configOf(values));

    const orders = await adapter.fetchRecentOrders('tok-1', 'shop-1', isSandbox);
    const pushed = await adapter.pushInventory('tok-1', 'shop-1', ITEMS, isSandbox);

    expect(orders).toHaveLength(1);
    expect(orders[0].externalOrderId).toMatch(/^TT/);
    expect(pushed).toEqual({ updated: ITEMS.length, mode: 'SANDBOX' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('TikTokShopAdapter token refresh', () => {
  const NOW = new Date('2027-01-01T00:00:00.000Z');
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('refreshes a live shop on the token server with key and secret', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ code: 0, data: TOKEN_DATA, request_id: 'r3' }));
    const adapter = new TikTokShopAdapter(configOf(CREDENTIALS));

    const tokens = await adapter.refreshAccessToken('ref-0', 'shop-1');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const { url, init } = lastCall(fetchSpy);
    expect(`${url.origin}${url.pathname}`).toBe('https://auth.tiktok-shops.com/api/v2/token/refresh');
    expect(init.method).toBe('GET');
    expect(queryOf(url)).toEqual({
      app_key: DOCS_APP_KEY,
      app_secret: DOCS_APP_SECRET,
      refresh_token: 'ref-0',
      grant_type: 'refresh_token',
    });
    expect(tokens).toEqual({
      accessToken: 'acc-1',
      refreshToken: 'ref-1',
      expiresAt: new Date(1660556783000),
      refreshExpiresAt: new Date(1691487031000),
      shopId: 'shop-1',
      shopName: 'Shop VN',
    });
    for (const value of [tokens.accessToken, tokens.refreshToken, tokens.shopName]) {
      expect(value.startsWith('tt_')).toBe(false);
    }
  });

  it('names the shop TikTok Shop when seller_name is blank', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ code: 0, data: { ...TOKEN_DATA, seller_name: '  ' } }));
    const adapter = new TikTokShopAdapter(configOf(CREDENTIALS));

    const tokens = await adapter.refreshAccessToken('ref-0', 'shop-1');

    expect(tokens.shopName).toBe('TikTok Shop');
    expect(tokens.accessToken).toBe('acc-1');
  });

  it('answers sandbox tokens without calling TikTok when key and secret are missing', async () => {
    const adapter = new TikTokShopAdapter(configOf({}));

    const tokens = await adapter.refreshAccessToken('ref-0', 'shop-1');

    expect(tokens.accessToken).toMatch(/^tt_access_/);
    expect(tokens.refreshToken).toMatch(/^tt_refresh_/);
    expect(tokens.expiresAt).toEqual(new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000));
    expect(tokens.shopId).toBe('shop-1');
    expect(tokens.shopName).toBe('TikTok Shop #shop-1');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// Reproducible webhook example: https://partner.tiktokshop.com/docv2/page/64f1997e93f5dc028e357341
const WEBHOOK_APP_KEY = 'abcdef';
const WEBHOOK_APP_SECRET = '123';
const WEBHOOK_BODY =
  '{"type":1,"tts_notification_id":"7380066284010030890","shop_id":"7495540735365777507","timestamp":1718305585,"data":{"is_on_hold_order":true,"order_id":"576653688135258178","order_status":"UNPAID","update_time":1718305585}}';
const WEBHOOK_SIGNATURE = '5dec0f11ec2f6783b8deee53c9ffbf8d024302f7c7e7fa55a35d17629031ac05';

describe('TikTokShopAdapter webhook signature settings', () => {
  const PADDED = { TIKTOK_APP_KEY: `  ${WEBHOOK_APP_KEY} `, TIKTOK_APP_SECRET: ` ${WEBHOOK_APP_SECRET}  ` };

  it('accepts the documented signature with padded key and secret', () => {
    const adapter = new TikTokShopAdapter(configOf(PADDED));
    expect(adapter.verifyWebhookSignature(WEBHOOK_BODY, WEBHOOK_SIGNATURE)).toBe(true);
  });

  it('refuses a signature computed with the padded key and secret', () => {
    const adapter = new TikTokShopAdapter(configOf(PADDED));
    const padded = hmac(`${PADDED.TIKTOK_APP_KEY}${WEBHOOK_BODY}`, PADDED.TIKTOK_APP_SECRET);
    expect(adapter.verifyWebhookSignature(WEBHOOK_BODY, padded)).toBe(false);
  });

  it('refuses a missing or wrong signature when configured', () => {
    const adapter = new TikTokShopAdapter(configOf({ TIKTOK_APP_KEY: WEBHOOK_APP_KEY, TIKTOK_APP_SECRET: WEBHOOK_APP_SECRET }));
    expect(adapter.verifyWebhookSignature(WEBHOOK_BODY, undefined)).toBe(false);
    expect(adapter.verifyWebhookSignature(WEBHOOK_BODY, '')).toBe(false);
    expect(adapter.verifyWebhookSignature(WEBHOOK_BODY, WEBHOOK_SIGNATURE.toUpperCase())).toBe(false);
    expect(adapter.verifyWebhookSignature(`${WEBHOOK_BODY} `, WEBHOOK_SIGNATURE)).toBe(false);
  });
});

describe('TikTokShopAdapter with settings of only spaces', () => {
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stays in sandbox mode everywhere, as with empty values', async () => {
    const spaces = new TikTokShopAdapter(configOf({ TIKTOK_APP_KEY: '   ', TIKTOK_APP_SECRET: '  ' }));
    const empty = new TikTokShopAdapter(configOf({ TIKTOK_APP_KEY: '', TIKTOK_APP_SECRET: '' }));

    expect(spaces.client.isConfigured).toBe(false);
    const orders = await spaces.fetchRecentOrders('tok-1', 'shop-1', false);
    expect(orders).toHaveLength(1);
    expect(orders[0].externalOrderId).toMatch(/^TT/);
    expect(fetchSpy).not.toHaveBeenCalled();
    for (const signature of [undefined, '', 'wrong']) {
      expect(spaces.verifyWebhookSignature(WEBHOOK_BODY, signature)).toBe(
        empty.verifyWebhookSignature(WEBHOOK_BODY, signature),
      );
      expect(spaces.verifyWebhookSignature(WEBHOOK_BODY, signature)).toBe(true);
    }
  });
});

describe('TikTokShopClient redaction of encoded values', () => {
  const APP_SECRET = 'se+cr/et= x';
  const ENCODED_CREDENTIALS = { TIKTOK_APP_KEY: DOCS_APP_KEY, TIKTOK_APP_SECRET: APP_SECRET };
  let fetchSpy: jest.SpyInstance;

  function formsOf(value: string): string[] {
    return [value, encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2)];
  }

  function echo(values: string[]): string {
    return values.flatMap(formsOf).join(' | ');
  }

  function expectRedacted(error: TikTokApiError, values: string[]) {
    expect(error.message).toContain('[redacted]');
    expect(error.requestId).toContain('[redacted]');
    for (const form of values.flatMap(formsOf)) {
      expect(error.message).not.toContain(form);
      expect(error.requestId).not.toContain(form);
    }
  }

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(DOCS_TIMESTAMP * 1000);
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps the encoded app secret, access token, sign and shop cipher out of a request error', async () => {
    const client = new TikTokShopClient(configOf(ENCODED_CREDENTIALS));
    const token = 'to+k/en= 1';
    const cipher = 'CI+PH/ER= 9';
    const path = '/order/202309/orders/search';
    const sign = client.sign(path, { shop_cipher: cipher, app_key: DOCS_APP_KEY, timestamp: DOCS_TIMESTAMP }, '{}');
    const values = [APP_SECRET, token, cipher, sign];
    fetchSpy.mockImplementation(async (input: unknown) => {
      if (!String(input).startsWith(`${TIKTOK_API_HOST}/`)) throw new Error('unexpected fetch');
      return jsonResponse({ code: 105002, message: `bad ${echo(values)}`, request_id: `r-${echo(values)}` });
    });

    const error = await errorOf(client.request('POST', path, token, { query: { shop_cipher: cipher }, body: {} }));

    expect(error.code).toBe('105002');
    expect(queryOf(lastCall(fetchSpy).url).sign).toBe(sign);
    expectRedacted(error, values);
  });

  it.each([
    ['authorization code', 'co+de/1= x', (client: TikTokShopClient) => client.getAccessToken('co+de/1= x')],
    ['refresh token', 're+fr/esh= 0', (client: TikTokShopClient) => client.refreshAccessToken('re+fr/esh= 0')],
  ])('keeps the encoded app secret and %s out of a token error', async (_label, value, call) => {
    const values = [APP_SECRET, value];
    fetchSpy.mockImplementation(async (input: unknown) => {
      if (!String(input).startsWith(`${TIKTOK_AUTH_HOST}/`)) throw new Error('unexpected fetch');
      return jsonResponse({ code: 36004004, message: `invalid ${echo(values)}`, request_id: `r-${echo(values)}` });
    });

    const error = await errorOf(call(new TikTokShopClient(configOf(ENCODED_CREDENTIALS))));

    expect(error.code).toBe('36004004');
    expectRedacted(error, values);
  });

  it('leaves other text alone around a one-character secret', async () => {
    const client = new TikTokShopClient(configOf({ TIKTOK_APP_KEY: DOCS_APP_KEY, TIKTOK_APP_SECRET: 'z' }));
    fetchSpy.mockResolvedValue(jsonResponse({ code: 105002, message: 'a z b', request_id: 'r1' }));

    const error = await errorOf(client.request('GET', '/authorization/202309/shops', 'tok-1'));

    expect(error.message).toContain('a [redacted] b');
    expect(error.requestId).toBe('r1');
  });
});

describe('TikTokShopClient webhook signature', () => {
  it('matches the documented example and nothing else', () => {
    const client = new TikTokShopClient(configOf({ TIKTOK_APP_KEY: WEBHOOK_APP_KEY, TIKTOK_APP_SECRET: WEBHOOK_APP_SECRET }));
    expect(client.webhookSignatureMatches(WEBHOOK_BODY, WEBHOOK_SIGNATURE)).toBe(true);
    expect(client.webhookSignatureMatches(WEBHOOK_BODY, WEBHOOK_SIGNATURE.slice(1))).toBe(false);
    expect(client.webhookSignatureMatches(WEBHOOK_BODY, `${WEBHOOK_SIGNATURE.slice(0, -1)}0`)).toBe(false);
    expect(client.webhookSignatureMatches(WEBHOOK_BODY, `Bearer ${WEBHOOK_SIGNATURE}`)).toBe(false);
  });
});

describe('TikTok error codes', () => {
  function errorWith(code: string, message: string): TikTokApiError {
    return new TikTokApiError('/api/v2/token/refresh', code, message);
  }

  it('names the used or expired authorization code and the temporary codes', () => {
    expect(TIKTOK_AUTH_CODE_INVALID).toBe('36004004');
    expect([...TIKTOK_TEMPORARY_CODES].sort()).toEqual(['36009002', '36009007']);
  });

  it.each([
    'Missing credentials',
    'INVALID CREDENTIALS',
    'invalid signature',
    'Invalid `app_key`',
    'invalid app_key',
    'the `timestamp` is out of range',
  ])('treats 36009004 with "%s" as a setup error', (message) => {
    expect(isTikTokSetupError(errorWith('36009004', message))).toBe(true);
  });

  it.each([
    ['36009004', 'invalid parameter shop_id'],
    ['36009004', ''],
    ['36009002', 'invalid signature'],
    ['36004004', 'invalid credentials'],
    ['http_400', 'timestamp'],
  ])('does not treat %s "%s" as a setup error', (code, message) => {
    expect(isTikTokSetupError(errorWith(code, message))).toBe(false);
  });
});
