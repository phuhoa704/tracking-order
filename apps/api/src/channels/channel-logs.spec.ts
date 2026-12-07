import 'reflect-metadata';
import { SalesChannel } from '@oms/database';
import type { AuthUser } from '../auth/auth.decorators';
import type { PrismaService } from '../prisma/prisma.module';
import type { CryptoService } from './crypto.service';
import type { ChannelSyncService } from './channel-sync.service';
import { ChannelsController, SYNC_LOG_JOB_TYPES, SYNC_LOGS_PER_JOB_TYPE } from './channels.controller';

type Row = Record<string, any>;

const ORG_A = 'org-a';
const ORG_B = 'org-b';
const USER_A: AuthUser = { userId: 'user-a', email: 'a@example.com', organizationId: ORG_A, role: 'OWNER' };

const CONNECTIONS: Row[] = [
  {
    id: 'conn-a',
    organizationId: ORG_A,
    channel: SalesChannel.SHOPEE,
    shopId: 'shop-a',
    shopName: 'Shop A',
    accessTokenEnc: 'secret-a',
  },
  {
    id: 'conn-b',
    organizationId: ORG_B,
    channel: SalesChannel.SHOPEE,
    shopId: 'shop-b',
    shopName: 'Shop B',
    accessTokenEnc: 'secret-b',
  },
];

const BASE_TIME = Date.UTC(2026, 0, 1);
let sequence = 0;

function makeLogs(organizationId: string, jobType: string, count: number, startMinute: number): Row[] {
  return Array.from({ length: count }, (_, i) => {
    sequence += 1;
    return {
      id: `${organizationId}-${jobType}-${String(i).padStart(3, '0')}-${sequence}`,
      organizationId,
      jobType,
      status: 'COMPLETED',
      channelConnectionId: organizationId === ORG_A ? 'conn-a' : 'conn-b',
      createdAt: new Date(BASE_TIME + (startMinute + i) * 60_000),
    };
  });
}

function matchesJobType(row: Row, jobType: unknown): boolean {
  if (jobType === undefined) return true;
  if (typeof jobType === 'string') return row.jobType === jobType;
  const notIn = (jobType as { notIn?: string[] }).notIn;
  if (notIn) return !notIn.includes(row.jobType);
  throw new Error(`Unsupported jobType filter ${JSON.stringify(jobType)}`);
}

function createPrisma(logs: Row[], webhookEvents: Row[] = []) {
  const syncJobLogQueries: Row[] = [];
  const prisma = {
    channelConnection: {
      findMany: jest.fn(async (args: Row) =>
        CONNECTIONS.filter((c) => c.organizationId === args.where.organizationId).map((c) => ({
          channel: c.channel,
          shopId: c.shopId,
        })),
      ),
    },
    syncJobLog: {
      findMany: jest.fn(async (args: Row) => {
        syncJobLogQueries.push(args);
        expect(args.orderBy).toEqual({ createdAt: 'desc' });
        const rows = logs
          .filter((l) => l.organizationId === args.where.organizationId)
          .filter((l) => matchesJobType(l, args.where.jobType))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, args.take ?? undefined);
        const select = args.include?.channelConnection?.select ?? {};
        return rows.map((l) => {
          const conn = CONNECTIONS.find((c) => c.id === l.channelConnectionId);
          const channelConnection = conn
            ? Object.fromEntries(Object.keys(select).map((key) => [key, conn[key]]))
            : null;
          return { ...l, channelConnection };
        });
      }),
    },
    webhookEvent: {
      findMany: jest.fn(async (args: Row) => {
        const pairs: Row[] = args.where.OR;
        return webhookEvents
          .filter((e) => pairs.some((p) => p.provider === e.provider && p.shopId === e.shopId))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, args.take);
      }),
    },
  };
  const controller = new ChannelsController(
    prisma as unknown as PrismaService,
    {} as CryptoService,
    {} as ChannelSyncService,
  );
  return { controller, prisma, syncJobLogQueries };
}

function expectNewestFirst(rows: Row[]) {
  for (let i = 1; i < rows.length; i += 1) {
    const prev = rows[i - 1];
    const cur = rows[i];
    const diff = prev.createdAt.getTime() - cur.createdAt.getTime();
    expect(diff).toBeGreaterThanOrEqual(0);
    if (diff === 0) expect(prev.id > cur.id).toBe(true);
  }
}

describe('GET /channels/logs per job type window', () => {
  it('exposes the five known job types and a window of 30', () => {
    expect(SYNC_LOG_JOB_TYPES).toEqual([
      'SYNC_ORDERS',
      'PUSH_INVENTORY',
      'IMPORT_LISTINGS',
      'PROCESS_WEBHOOK',
      'REFRESH_TOKEN',
    ]);
    expect(SYNC_LOGS_PER_JOB_TYPE).toBe(30);
  });

  it('keeps rarer job types visible when order syncs are newer and more numerous', async () => {
    const orders = makeLogs(ORG_A, 'SYNC_ORDERS', 40, 1000);
    const others = [
      ...makeLogs(ORG_A, 'PUSH_INVENTORY', 3, 0),
      ...makeLogs(ORG_A, 'IMPORT_LISTINGS', 2, 10),
      ...makeLogs(ORG_A, 'PROCESS_WEBHOOK', 2, 20),
      ...makeLogs(ORG_A, 'REFRESH_TOKEN', 1, 30),
    ];
    // Same createdAt as another row so the order falls back to id.
    const tied = { ...others[0], id: 'zzz-tied-push', createdAt: others[0].createdAt };
    const { controller } = createPrisma([...orders, ...others, tied]);

    const res = await controller.logs(USER_A);

    expect(Object.keys(res).sort()).toEqual(['syncLogs', 'webhookEvents']);
    expect(res.syncLogs).toHaveLength(30 + 4 + 2 + 2 + 1);
    const orderIds = res.syncLogs.filter((l: Row) => l.jobType === 'SYNC_ORDERS').map((l: Row) => l.id);
    const newestOrders = [...orders]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, 30)
      .map((l) => l.id);
    expect(orderIds).toEqual(newestOrders);
    for (const row of [...others, tied]) {
      expect(res.syncLogs.map((l: Row) => l.id)).toContain(row.id);
    }
    expectNewestFirst(res.syncLogs);
    const tiedIndex = res.syncLogs.findIndex((l: Row) => l.id === tied.id);
    expect(res.syncLogs[tiedIndex + 1].id).toBe(others[0].id);
    for (const row of res.syncLogs) {
      expect(row.channelConnection).toEqual({ shopName: 'Shop A', channel: SalesChannel.SHOPEE });
    }
  });

  it('caps each job type at its own 30 newest logs and groups unknown job types together', async () => {
    const logs = [
      ...SYNC_LOG_JOB_TYPES.flatMap((jobType, i) => makeLogs(ORG_A, jobType, 31 + i * 3, i * 100)),
      ...makeLogs(ORG_A, 'LEGACY_JOB', 20, 600),
      ...makeLogs(ORG_A, 'OTHER_JOB', 15, 620),
    ];
    const { controller } = createPrisma(logs);

    const res = await controller.logs(USER_A);

    expect(res.syncLogs).toHaveLength(6 * 30);
    for (const jobType of SYNC_LOG_JOB_TYPES) {
      const expected = logs
        .filter((l) => l.jobType === jobType)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, 30)
        .map((l) => l.id);
      const got = res.syncLogs.filter((l: Row) => l.jobType === jobType).map((l: Row) => l.id);
      expect(got).toEqual(expected);
    }
    const expectedOther = logs
      .filter((l) => !SYNC_LOG_JOB_TYPES.includes(l.jobType))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, 30)
      .map((l) => l.id);
    const gotOther = res.syncLogs
      .filter((l: Row) => !SYNC_LOG_JOB_TYPES.includes(l.jobType))
      .map((l: Row) => l.id);
    expect(gotOther).toEqual(expectedOther);
    expect(res.syncLogs.some((l: Row) => l.jobType === 'LEGACY_JOB')).toBe(true);
    expect(res.syncLogs.some((l: Row) => l.jobType === 'OTHER_JOB')).toBe(true);
    expectNewestFirst(res.syncLogs);
  });

  it('returns only the caller organization logs and webhook events of its own shops', async () => {
    const jobTypes = [...SYNC_LOG_JOB_TYPES, 'LEGACY_JOB'];
    const logs = [
      ...jobTypes.flatMap((jobType, i) => makeLogs(ORG_A, jobType, 2, i * 10)),
      ...jobTypes.flatMap((jobType, i) => makeLogs(ORG_B, jobType, 5, 5000 + i * 10)),
    ];
    const webhookEvents: Row[] = [
      ...Array.from({ length: 25 }, (_, i) => ({
        id: `wh-a-${i}`,
        provider: SalesChannel.SHOPEE,
        shopId: 'shop-a',
        createdAt: new Date(BASE_TIME + i * 1000),
      })),
      { id: 'wh-b', provider: SalesChannel.SHOPEE, shopId: 'shop-b', createdAt: new Date(BASE_TIME + 10_000_000) },
      { id: 'wh-a-tiktok', provider: SalesChannel.TIKTOK_SHOP, shopId: 'shop-a', createdAt: new Date(BASE_TIME + 10_000_000) },
    ];
    const { controller, syncJobLogQueries } = createPrisma(logs, webhookEvents);

    const res = await controller.logs(USER_A);

    expect(Object.keys(res).sort()).toEqual(['syncLogs', 'webhookEvents']);
    expect(res.syncLogs).toHaveLength(jobTypes.length * 2);
    expect(res.syncLogs.every((l: Row) => l.organizationId === ORG_A)).toBe(true);
    expect(syncJobLogQueries.length).toBeGreaterThan(0);
    for (const query of syncJobLogQueries) {
      expect(query.where.organizationId).toBe(ORG_A);
    }
    expect(res.webhookEvents).toHaveLength(20);
    expect(res.webhookEvents.every((e: Row) => e.provider === SalesChannel.SHOPEE && e.shopId === 'shop-a')).toBe(true);
  });
});
