import 'reflect-metadata';
import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConnectionStatus, Role, SalesChannel } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { JwtAuthGuard } from '../auth/auth.decorators';
import { RolesGuard } from '../auth/roles.guard';
import { CryptoService } from './crypto.service';
import { ChannelSyncService } from './channel-sync.service';
import { ChannelsController, CONNECTION_PUBLIC_SELECT } from './channels.controller';

type Row = Record<string, any>;

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const FORBIDDEN_MESSAGE = 'Your role may not perform this action';
const NOT_FOUND_MESSAGE = 'Channel connection not found';
const LIVE_SHOP_ONLY_MESSAGE = 'Auto push stock needs a live Shopee or TikTok shop';
const AUTO_PUSH_WRITE_CHANNELS = { in: [SalesChannel.SHOPEE, SalesChannel.TIKTOK_SHOP] };
const TOKEN_KEYS = ['accessTokenEnc', 'refreshTokenEnc'];

const MEMBERS: Record<string, Role> = {
  owner: Role.OWNER,
  manager: Role.MANAGER,
  'order-staff': Role.ORDER_STAFF,
  'warehouse-staff': Role.WAREHOUSE_STAFF,
  accountant: Role.ACCOUNTANT,
};

const MANAGERS = ['owner', 'manager'];
const STAFF = ['order-staff', 'warehouse-staff', 'accountant'];
const EVERYONE = [...MANAGERS, ...STAFF];

function connection(id: string, overrides: Row = {}): Row {
  return {
    id,
    organizationId: ORG,
    channel: SalesChannel.SHOPEE,
    shopId: `shop-${id}`,
    shopName: `Shop ${id}`,
    isSandbox: false,
    status: ConnectionStatus.CONNECTED,
    autoPushStock: false,
    accessTokenEnc: 'enc-access',
    refreshTokenEnc: 'enc-refresh',
    tokenExpiresAt: new Date('2027-01-01T00:00:00Z'),
    lastSyncedAt: null,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    ...overrides,
  };
}

function seedConnections(): Row[] {
  return [
    connection('live-shopee'),
    connection('sandbox-shopee', { isSandbox: true }),
    connection('tiktok', { channel: SalesChannel.TIKTOK_SHOP }),
    connection('sandbox-tiktok', { channel: SalesChannel.TIKTOK_SHOP, isSandbox: true }),
    connection('expired-tiktok', { channel: SalesChannel.TIKTOK_SHOP, status: ConnectionStatus.EXPIRED }),
    connection('disconnected-tiktok', { channel: SalesChannel.TIKTOK_SHOP, status: ConnectionStatus.DISCONNECTED }),
    connection('lazada', { channel: SalesChannel.LAZADA }),
    connection('expired-shopee', { status: ConnectionStatus.EXPIRED }),
    connection('disconnected-shopee', { status: ConnectionStatus.DISCONNECTED }),
    connection('foreign-shopee', { organizationId: OTHER_ORG }),
  ];
}

function project(row: Row, select?: Row): Row {
  if (!select) return { ...row };
  const out: Row = {};
  for (const [key, value] of Object.entries(select)) {
    if (!value) continue;
    if (key === '_count') out._count = { listings: 0 };
    else if (key === 'listings' || key === 'syncJobLogs') out[key] = [];
    else out[key] = row[key];
  }
  return out;
}

function matches(row: Row, where: Row = {}): boolean {
  if (where.id !== undefined && row.id !== where.id) return false;
  if (typeof where.organizationId === 'string' && row.organizationId !== where.organizationId) return false;
  if (Array.isArray(where.channel?.in)) {
    if (!where.channel.in.includes(row.channel)) return false;
  } else if (where.channel !== undefined && row.channel !== where.channel) return false;
  if (where.isSandbox !== undefined && row.isSandbox !== where.isSandbox) return false;
  return true;
}

function createPrisma() {
  const state = { rows: seedConnections() };
  return {
    state,
    membership: {
      findUnique: jest.fn(async (args: Row) => {
        const key = args.where.userId_organizationId;
        const role = key.organizationId === ORG ? MEMBERS[key.userId] : undefined;
        return role ? { role } : null;
      }),
    },
    channelConnection: {
      findMany: jest.fn(async (args: Row = {}) =>
        state.rows.filter((r) => matches(r, args.where)).map((r) => project(r, args.select)),
      ),
      findFirst: jest.fn(async (args: Row = {}) => {
        const where = args.where ?? {};
        if (where.organizationId?.not !== undefined) return null;
        if (where.id === undefined || typeof where.organizationId !== 'string') return null;
        const row = state.rows.find((r) => matches(r, where));
        return row ? project(row, args.select) : null;
      }),
      updateMany: jest.fn(async (args: Row) => {
        const where = args.where ?? {};
        if (where.id === undefined || typeof where.organizationId !== 'string') return { count: 0 };
        const hits = state.rows.filter((r) => matches(r, where));
        hits.forEach((r) => Object.assign(r, args.data));
        return { count: hits.length };
      }),
      upsert: jest.fn(async (args: Row) =>
        project({ id: 'conn-upserted', autoPushStock: false, lastSyncedAt: null, ...args.create }, args.select),
      ),
    },
    productVariant: {
      findMany: jest.fn(async () => []),
    },
  };
}

const scheduleShopAutomaticStockPush = jest.fn(async (_organizationId: string, _channelConnectionId: string) => undefined);

function createSyncService() {
  return {
    scheduleShopAutomaticStockPush,
    getAdapter: jest.fn(() => ({
      exchangeAuthCode: jest.fn(async () => ({
        accessToken: 'access',
        refreshToken: 'refresh',
        expiresAt: new Date('2027-01-01T00:00:00Z'),
      })),
    })),
  };
}

let app: INestApplication;
let baseUrl: string;
let prisma: ReturnType<typeof createPrisma>;

beforeAll(async () => {
  prisma = createPrisma();

  const moduleRef = await Test.createTestingModule({
    controllers: [ChannelsController],
    providers: [
      RolesGuard,
      { provide: PrismaService, useValue: prisma },
      { provide: CryptoService, useValue: { encrypt: (v: string) => `enc-${v}`, decrypt: (v: string) => v } },
      { provide: ChannelSyncService, useValue: createSyncService() },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({
      canActivate: (ctx: ExecutionContext) => {
        const req = ctx.switchToHttp().getRequest();
        req.user = {
          userId: String(req.headers['x-test-user']),
          email: 'user@example.com',
          organizationId: String(req.headers['x-test-org'] ?? ORG),
          role: String(req.headers['x-test-token-role'] ?? 'OWNER'),
        };
        return true;
      },
    })
    .compile();

  app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}/api`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  jest.clearAllMocks();
  prisma.state.rows = seedConnections();
});

function call(user: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function setSwitch(user: string, id: string, body: unknown, headers: Record<string, string> = {}) {
  return call(user, 'PATCH', `/channels/${id}/auto-push-stock`, body, headers);
}

function rowOf(id: string): Row {
  return prisma.state.rows.find((r) => r.id === id)!;
}

function expectNoTokenKeys(value: Row) {
  for (const key of TOKEN_KEYS) expect(value).not.toHaveProperty(key);
}

describe('PATCH /channels/:id/auto-push-stock', () => {
  it.each(MANAGERS)('%s turns the switch on for a live Shopee shop with one organization-filtered write', async (user) => {
    const res = await setSwitch(user, 'live-shopee', { enabled: true });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      id: 'live-shopee',
      channel: SalesChannel.SHOPEE,
      shopId: 'shop-live-shopee',
      shopName: 'Shop live-shopee',
      status: ConnectionStatus.CONNECTED,
      isSandbox: false,
      autoPushStock: true,
    });
    expect(Object.keys(body).sort()).toEqual(Object.keys(CONNECTION_PUBLIC_SELECT).sort());
    expectNoTokenKeys(body);
    expect(prisma.channelConnection.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.channelConnection.updateMany).toHaveBeenCalledWith({
      where: { id: 'live-shopee', organizationId: ORG, channel: AUTO_PUSH_WRITE_CHANNELS, isSandbox: false },
      data: { autoPushStock: true },
    });
    expect(prisma.channelConnection.upsert).not.toHaveBeenCalled();
    expect(rowOf('live-shopee').autoPushStock).toBe(true);
  });

  it.each(MANAGERS)('%s turns the switch on for a live TikTok shop with one organization-filtered write', async (user) => {
    const res = await setSwitch(user, 'tiktok', { enabled: true });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      id: 'tiktok',
      channel: SalesChannel.TIKTOK_SHOP,
      shopId: 'shop-tiktok',
      shopName: 'Shop tiktok',
      status: ConnectionStatus.CONNECTED,
      isSandbox: false,
      autoPushStock: true,
    });
    expect(Object.keys(body).sort()).toEqual(Object.keys(CONNECTION_PUBLIC_SELECT).sort());
    expectNoTokenKeys(body);
    expect(prisma.channelConnection.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.channelConnection.updateMany).toHaveBeenCalledWith({
      where: { id: 'tiktok', organizationId: ORG, channel: AUTO_PUSH_WRITE_CHANNELS, isSandbox: false },
      data: { autoPushStock: true },
    });
    expect(rowOf('tiktok').autoPushStock).toBe(true);
  });

  it.each([
    'live-shopee',
    'sandbox-shopee',
    'tiktok',
    'sandbox-tiktok',
    'expired-tiktok',
    'lazada',
    'expired-shopee',
    'disconnected-shopee',
  ])(
    'turns the switch off for the %s connection, again when sent twice',
    async (id) => {
      rowOf(id).autoPushStock = true;

      for (const user of MANAGERS) {
        const res = await setSwitch(user, id, { enabled: false });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toMatchObject({ id, autoPushStock: false });
        expectNoTokenKeys(body);
      }
      expect(prisma.channelConnection.updateMany).toHaveBeenCalledWith({
        where: { id, organizationId: ORG },
        data: { autoPushStock: false },
      });
      for (const [args] of prisma.channelConnection.updateMany.mock.calls) {
        expect(Object.keys(args.where).sort()).toEqual(['id', 'organizationId']);
      }
      expect(rowOf(id).autoPushStock).toBe(false);
    },
  );

  it('answers 200 again when the switch is turned on twice', async () => {
    expect((await setSwitch('owner', 'live-shopee', { enabled: true })).status).toBe(200);
    const res = await setSwitch('manager', 'live-shopee', { enabled: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ autoPushStock: true });
  });

  it.each(['sandbox-shopee', 'sandbox-tiktok', 'lazada'])(
    'refuses to turn the switch on for the %s connection and writes nothing',
    async (id) => {
      const res = await setSwitch('owner', id, { enabled: true });

      expect(res.status).toBe(400);
      expect((await res.json()).message).toBe(LIVE_SHOP_ONLY_MESSAGE);
      expect(prisma.channelConnection.updateMany).not.toHaveBeenCalled();
      expect(rowOf(id).autoPushStock).toBe(false);
    },
  );

  it.each(['expired-shopee', 'disconnected-shopee', 'expired-tiktok', 'disconnected-tiktok'])(
    'turns the switch on for the %s live connection whatever its status',
    async (id) => {
      const res = await setSwitch('manager', id, { enabled: true });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id, autoPushStock: true });
      expect(rowOf(id).autoPushStock).toBe(true);
    },
  );

  it.each(STAFF)('refuses %s with 403 and reads or writes no connection', async (user) => {
    for (const body of [{ enabled: true }, { enabled: false }]) {
      const res = await setSwitch(user, 'live-shopee', body);
      expect(res.status).toBe(403);
      expect((await res.json()).message).toBe(FORBIDDEN_MESSAGE);
    }
    const foreign = await setSwitch(user, 'foreign-shopee', { enabled: true }, { 'x-test-org': OTHER_ORG });
    expect(foreign.status).toBe(403);

    expect(prisma.channelConnection.findFirst).not.toHaveBeenCalled();
    expect(prisma.channelConnection.updateMany).not.toHaveBeenCalled();
    expect(rowOf('live-shopee').autoPushStock).toBe(false);
    expect(rowOf('foreign-shopee').autoPushStock).toBe(false);
  });

  it.each(STAFF)('refuses %s with 403 for a live TikTok shop and reads or writes nothing', async (user) => {
    for (const body of [{ enabled: true }, { enabled: false }]) {
      const res = await setSwitch(user, 'tiktok', body);
      expect(res.status).toBe(403);
      expect((await res.json()).message).toBe(FORBIDDEN_MESSAGE);
    }

    expect(prisma.channelConnection.findFirst).not.toHaveBeenCalled();
    expect(prisma.channelConnection.updateMany).not.toHaveBeenCalled();
    expect(rowOf('tiktok').autoPushStock).toBe(false);
    expect(scheduleShopAutomaticStockPush).not.toHaveBeenCalled();
  });

  it('refuses a token claiming OWNER when the membership is Order staff', async () => {
    const res = await setSwitch('order-staff', 'live-shopee', { enabled: true }, { 'x-test-token-role': 'OWNER' });

    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(FORBIDDEN_MESSAGE);
    expect(prisma.channelConnection.findFirst).not.toHaveBeenCalled();
    expect(prisma.channelConnection.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown id', 'missing'],
    ["another organization's connection", 'foreign-shopee'],
  ])('answers 400 not found for %s and writes nothing', async (_label, id) => {
    for (const enabled of [true, false]) {
      const res = await setSwitch('owner', id, { enabled });
      expect(res.status).toBe(400);
      expect((await res.json()).message).toBe(NOT_FOUND_MESSAGE);
    }
    expect(prisma.channelConnection.updateMany).not.toHaveBeenCalled();
    expect(rowOf('foreign-shopee').autoPushStock).toBe(false);
  });

  it('answers 400 not found when the connection is deleted between the check and the write', async () => {
    prisma.channelConnection.updateMany.mockImplementationOnce(async () => ({ count: 0 }));

    const res = await setSwitch('owner', 'live-shopee', { enabled: true });

    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe(NOT_FOUND_MESSAGE);
  });

  it.each([
    ['live-shopee', SalesChannel.SHOPEE],
    ['tiktok', SalesChannel.TIKTOK_SHOP],
  ])(
    'answers 400 live shop only and keeps the switch off when %s is written as sandbox between the check and the write',
    async (id, channel) => {
      prisma.channelConnection.findFirst.mockImplementationOnce(async () => {
        rowOf(id).isSandbox = true;
        return { id, channel, isSandbox: false };
      });

      const res = await setSwitch('owner', id, { enabled: true });

      expect(res.status).toBe(400);
      expect((await res.json()).message).toBe(LIVE_SHOP_ONLY_MESSAGE);
      expect(prisma.channelConnection.updateMany).toHaveBeenCalledTimes(1);
      expect(rowOf(id).autoPushStock).toBe(false);
      expect(scheduleShopAutomaticStockPush).not.toHaveBeenCalled();
    },
  );

  it('answers 400 not found when the shop is deleted between the check and the write', async () => {
    prisma.channelConnection.findFirst.mockImplementationOnce(async () => {
      prisma.state.rows = prisma.state.rows.filter((r) => r.id !== 'live-shopee');
      return { id: 'live-shopee', channel: SalesChannel.SHOPEE, isSandbox: false };
    });

    const res = await setSwitch('owner', 'live-shopee', { enabled: true });

    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe(NOT_FOUND_MESSAGE);
    expect(scheduleShopAutomaticStockPush).not.toHaveBeenCalled();
  });

  it('answers 400 not found when the connection is gone before it is read back', async () => {
    prisma.channelConnection.findFirst
      .mockImplementationOnce(async () => ({ id: 'live-shopee', channel: SalesChannel.SHOPEE, isSandbox: false }))
      .mockImplementationOnce(async () => null);

    const res = await setSwitch('owner', 'live-shopee', { enabled: false });

    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe(NOT_FOUND_MESSAGE);
  });

  it.each([
    ['no enabled', {}],
    ['enabled as a string', { enabled: 'true' }],
    ['enabled as a number', { enabled: 1 }],
    ['enabled as null', { enabled: null }],
  ])('answers 400 for a body with %s and writes nothing', async (_label, body) => {
    const res = await setSwitch('owner', 'live-shopee', body);

    expect(res.status).toBe(400);
    expect(prisma.channelConnection.updateMany).not.toHaveBeenCalled();
    expect(rowOf('live-shopee').autoPushStock).toBe(false);
  });
});

describe('scheduling when the switch is turned on', () => {
  it.each([
    ['owner', 'live-shopee'],
    ['manager', 'live-shopee'],
    ['owner', 'expired-shopee'],
    ['manager', 'disconnected-shopee'],
    ['owner', 'tiktok'],
    ['manager', 'tiktok'],
    ['owner', 'expired-tiktok'],
  ])('%s turning the switch on for %s schedules one automatic push of that shop after the write', async (user, id) => {
    const res = await setSwitch(user, id, { enabled: true });

    expect(res.status).toBe(200);
    expect(scheduleShopAutomaticStockPush).toHaveBeenCalledTimes(1);
    expect(scheduleShopAutomaticStockPush).toHaveBeenCalledWith(ORG, id);
    expect(prisma.channelConnection.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      scheduleShopAutomaticStockPush.mock.invocationCallOrder[0],
    );
  });

  it.each(['live-shopee', 'expired-shopee', 'sandbox-shopee', 'tiktok', 'sandbox-tiktok'])(
    'schedules nothing when the switch of %s is turned off',
    async (id) => {
      rowOf(id).autoPushStock = true;
      expect((await setSwitch('owner', id, { enabled: false })).status).toBe(200);
      expect(scheduleShopAutomaticStockPush).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a sandbox shop', 'sandbox-shopee', { enabled: true }],
    ['a sandbox TikTok shop', 'sandbox-tiktok', { enabled: true }],
    ['a Lazada connection', 'lazada', { enabled: true }],
    ['an unknown id', 'missing', { enabled: true }],
    ["another organization's shop", 'foreign-shopee', { enabled: true }],
    ['a bad body', 'live-shopee', { enabled: 'true' }],
  ])('schedules nothing on a 400 for %s', async (_label, id, body) => {
    expect((await setSwitch('owner', id, body)).status).toBe(400);
    expect(scheduleShopAutomaticStockPush).not.toHaveBeenCalled();
  });

  it('schedules nothing when the connection is deleted between the check and the write', async () => {
    prisma.channelConnection.updateMany.mockImplementationOnce(async () => ({ count: 0 }));
    expect((await setSwitch('owner', 'live-shopee', { enabled: true })).status).toBe(400);
    expect(scheduleShopAutomaticStockPush).not.toHaveBeenCalled();
  });

  it('schedules nothing when the connection is gone before it is read back', async () => {
    prisma.channelConnection.findFirst
      .mockImplementationOnce(async () => ({ id: 'live-shopee', channel: SalesChannel.SHOPEE, isSandbox: false }))
      .mockImplementationOnce(async () => null);
    expect((await setSwitch('owner', 'live-shopee', { enabled: true })).status).toBe(400);
    expect(scheduleShopAutomaticStockPush).not.toHaveBeenCalled();
  });

  it.each(STAFF)('schedules nothing on a 403 for %s', async (user) => {
    expect((await setSwitch(user, 'live-shopee', { enabled: true })).status).toBe(403);
    expect(scheduleShopAutomaticStockPush).not.toHaveBeenCalled();
  });
});

describe('autoPushStock in channel answers', () => {
  it('selects autoPushStock in the public connection fields and no token field', () => {
    expect((CONNECTION_PUBLIC_SELECT as Row).autoPushStock).toBe(true);
    expectNoTokenKeys(CONNECTION_PUBLIC_SELECT);
  });

  it.each(EVERYONE)('lists every connection with its switch for %s', async (user) => {
    rowOf('live-shopee').autoPushStock = true;

    const res = await call(user, 'GET', '/channels');

    expect(res.status).toBe(200);
    const body: Row[] = await res.json();
    expect(body.length).toBeGreaterThan(0);
    for (const conn of body) {
      expect(typeof conn.autoPushStock).toBe('boolean');
      expectNoTokenKeys(conn);
    }
    expect(body.find((c) => c.id === 'live-shopee')?.autoPushStock).toBe(true);
    expect(body.find((c) => c.id === 'tiktok')?.autoPushStock).toBe(false);
  });

  it.each(MANAGERS)('answers the switch when %s connects a shop', async (user) => {
    const res = await call(user, 'POST', '/channels/connect', {
      channel: SalesChannel.SHOPEE,
      shopId: 'shop-new',
      shopName: 'New shop',
      isSandbox: false,
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.autoPushStock).toBe(false);
    expectNoTokenKeys(body);
  });
});

describe('POST /channels/connect and the switch', () => {
  async function connect(isSandbox: boolean | undefined) {
    const res = await call('owner', 'POST', '/channels/connect', {
      channel: SalesChannel.SHOPEE,
      shopId: 'shop-live-shopee',
      shopName: 'Shop',
      ...(isSandbox === undefined ? {} : { isSandbox }),
    });
    expect(res.status).toBe(201);
    return prisma.channelConnection.upsert.mock.calls[0][0];
  }

  it.each([
    ['isSandbox missing', undefined],
    ['isSandbox true', true],
  ])('turns the switch off when the shop is written as sandbox (%s)', async (_label, isSandbox) => {
    const args = await connect(isSandbox);

    expect(args.update.autoPushStock).toBe(false);
    expect(args.create).not.toHaveProperty('autoPushStock');
  });

  it('keeps the switch when the shop is written as live', async () => {
    const args = await connect(false);

    expect(args.update).not.toHaveProperty('autoPushStock');
    expect(args.create).not.toHaveProperty('autoPushStock');
  });
});
