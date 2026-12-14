import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { ConnectionStatus, SalesChannel, SyncJobStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokApiError } from './adapters/tiktok-client';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';
import { ChannelSyncProcessor } from './channel-sync.processor';
import { ChannelSyncService, orderSyncDeduplicationId, safeErrorText } from './channel-sync.service';
import { CryptoService } from './crypto.service';
import { ListingImportService } from './listing-import.service';
import { ShopeeTokenRefreshService } from './shopee-token-refresh.service';
import {
  TIKTOK_ORDER_SYNC_JOB,
  TIKTOK_ORDER_SYNC_SCHEDULER,
  TikTokOrderSyncSchedulerService,
} from './tiktok-order-sync-scheduler.service';
import { TikTokTokenRefreshService } from './tiktok-token-refresh.service';

type Row = Record<string, any>;

const SECRET_TEXT = 'redis password hunter2 refused';
const SEARCH_PATH = '/order/202309/orders/search';
const TIKTOK_FAILURE = `TikTok ${SEARCH_PATH} failed: 36009003 Internal error. Please try again`;

function connection(id: string, organizationId: string, overrides: Row = {}): Row {
  return {
    id,
    organizationId,
    channel: SalesChannel.TIKTOK_SHOP,
    shopId: `shop-${id}`,
    isSandbox: false,
    status: ConnectionStatus.CONNECTED,
    accessTokenEnc: `enc(access-${id})`,
    lastSyncedAt: null,
    ...overrides,
  };
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => row[key] === value);
}

function pick(row: Row, select?: Row): Row {
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
}

function createPrisma(rows: Row[]) {
  const logs: Row[] = [];
  let nextLog = 1;
  return {
    logs,
    channelConnection: {
      findMany: jest.fn(async (args: Row) => {
        const found = rows.filter((row) => matches(row, args.where ?? {}));
        if (args.orderBy?.id === 'asc') found.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return found.map((row) => pick(row, args.select));
      }),
      findUniqueOrThrow: jest.fn(async (args: Row) => {
        const row = rows.find((r) => r.id === args.where.id);
        if (!row) throw new Error('not found');
        return { ...row };
      }),
    },
    syncJobLog: {
      create: jest.fn(async (args: Row) => {
        const row = { id: `log-${nextLog++}`, ...args.data };
        logs.push(row);
        return row;
      }),
      update: jest.fn(async (args: Row) => Object.assign(logs.find((log) => log.id === args.where.id)!, args.data)),
      delete: jest.fn(async (args: Row) => logs.splice(logs.findIndex((log) => log.id === args.where.id), 1)[0]),
      findFirst: jest.fn(async (args: Row) => logs.find((log) => matches(log, args.where)) ?? null),
    },
  };
}

// Mirrors BullMQ simple-mode deduplication: the key holds the first job id until that job finishes.
function createQueue() {
  const jobs: { name: string; data: Row; opts: Row }[] = [];
  const dedup = new Map<string, string>();
  const promote = jest.fn();
  return {
    jobs,
    promote,
    add: jest.fn(async (name: string, data: Row, opts: Row) => {
      const key = opts.deduplication?.id as string | undefined;
      if (key && dedup.has(key)) return { id: dedup.get(key), name, data };
      if (key) dedup.set(key, opts.jobId);
      jobs.push({ name, data, opts });
      return { id: opts.jobId, name, data };
    }),
    getJob: jest.fn(async (id: string) => ({ id, isDelayed: jest.fn(async () => true), promote })),
    upsertJobScheduler: jest.fn(async (..._args: unknown[]) => ({})),
  };
}

function build(rows: Row[], options: { configured?: boolean } = {}) {
  const prisma = createPrisma(rows);
  const queue = createQueue();
  const tiktok = { client: { isConfigured: options.configured ?? true }, fetchRecentOrders: jest.fn() };
  const service = new ChannelSyncService(
    prisma as unknown as PrismaService,
    { encrypt: jest.fn(), decrypt: jest.fn(() => 'plain-token') } as unknown as CryptoService,
    { client: { isConfigured: true } } as unknown as ShopeeAdapter,
    tiktok as unknown as TikTokShopAdapter,
    {} as LazadaAdapter,
    queue as unknown as Queue,
  );
  return { service, prisma, queue, tiktok };
}

function mixedRows(): Row[] {
  return [
    connection('t3', 'org-b'),
    connection('sandbox', 'org-a', { isSandbox: true }),
    connection('t2', 'org-a'),
    connection('expired', 'org-a', { status: ConnectionStatus.EXPIRED }),
    connection('disconnected', 'org-b', { status: ConnectionStatus.DISCONNECTED }),
    connection('shopee', 'org-a', { channel: SalesChannel.SHOPEE }),
    connection('lazada', 'org-b', { channel: SalesChannel.LAZADA }),
    connection('t1', 'org-a'),
  ];
}

describe('Scheduled TikTok Shop order sync', () => {
  let logged: jest.SpyInstance[];

  beforeEach(() => {
    logged = [
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined),
    ];
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function loggerOutput(): string {
    return JSON.stringify(logged.flatMap((spy) => spy.mock.calls));
  }

  describe('schedule registration', () => {
    it('registers a 10-minute job scheduler on startup', async () => {
      const queue = createQueue();
      await new TikTokOrderSyncSchedulerService(queue as unknown as Queue).onApplicationBootstrap();

      expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
      expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
        'tiktok-order-sync',
        { every: 600000 },
        { name: 'schedule-tiktok-order-sync', data: {}, opts: { removeOnComplete: true, removeOnFail: 20 } },
      );
      expect(TIKTOK_ORDER_SYNC_SCHEDULER).toBe('tiktok-order-sync');
      expect(TIKTOK_ORDER_SYNC_JOB).toBe('schedule-tiktok-order-sync');
    });

    it.each([
      ['an Error', new Error('connect ECONNREFUSED 127.0.0.1:6379'), 'Error'],
      ['a value that is not an Error', 'boom ECONNREFUSED', 'UnknownError'],
    ])('logs only %s name and still resolves when the registration is rejected', async (_name, failure, logName) => {
      const queue = createQueue();
      queue.upsertJobScheduler.mockRejectedValueOnce(failure);

      await expect(
        new TikTokOrderSyncSchedulerService(queue as unknown as Queue).onApplicationBootstrap(),
      ).resolves.toBeUndefined();

      expect(Logger.prototype.error).toHaveBeenCalledTimes(1);
      expect(Logger.prototype.error).toHaveBeenCalledWith(
        `Could not register the TikTok Shop order sync schedule: ${logName}`,
      );
      expect(loggerOutput()).not.toContain('ECONNREFUSED');
      expect(loggerOutput()).not.toContain('127.0.0.1');
    });
  });

  it('runs only the TikTok tick when the processor receives its schedule job', async () => {
    const syncService = {
      enqueueScheduledTikTokOrderSyncs: jest.fn(async () => undefined),
      enqueueScheduledOrderSyncs: jest.fn(),
      executeOrderSync: jest.fn(),
      executeInventoryPush: jest.fn(),
      executeAutomaticStockPush: jest.fn(),
      executeWebhookEvent: jest.fn(),
      requeuePendingWebhookEvents: jest.fn(),
    };
    const tokenRefresh = { refreshDueTokens: jest.fn() };
    const listingImport = { importListings: jest.fn() };
    const tiktokTokenRefresh = { refreshDueTokens: jest.fn() };
    const processor = new ChannelSyncProcessor(
      syncService as unknown as ChannelSyncService,
      tokenRefresh as unknown as ShopeeTokenRefreshService,
      listingImport as unknown as ListingImportService,
      tiktokTokenRefresh as unknown as TikTokTokenRefreshService,
    );

    await processor.process({ name: 'schedule-tiktok-order-sync', id: 'job-1', data: {} } as Job);

    expect(syncService.enqueueScheduledTikTokOrderSyncs).toHaveBeenCalledTimes(1);
    for (const fn of [
      ...Object.values(syncService).filter((f) => f !== syncService.enqueueScheduledTikTokOrderSyncs),
      listingImport.importListings,
      tokenRefresh.refreshDueTokens,
      tiktokTokenRefresh.refreshDueTokens,
    ]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it('queues one spread order sync for every live connected TikTok shop, by ascending id', async () => {
    const { service, prisma, queue } = build(mixedRows());

    await service.enqueueScheduledTikTokOrderSyncs();

    expect(prisma.channelConnection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { channel: SalesChannel.TIKTOK_SHOP, isSandbox: false, status: ConnectionStatus.CONNECTED },
        orderBy: { id: 'asc' },
      }),
    );
    expect(prisma.logs.map((log) => [log.organizationId, log.channelConnectionId, log.jobType, log.status])).toEqual([
      ['org-a', 't1', 'SYNC_ORDERS', SyncJobStatus.QUEUED],
      ['org-a', 't2', 'SYNC_ORDERS', SyncJobStatus.QUEUED],
      ['org-b', 't3', 'SYNC_ORDERS', SyncJobStatus.QUEUED],
    ]);
    const delays = [undefined, 100000, 200000];
    queue.jobs.forEach((job, i) => {
      const log = prisma.logs[i];
      expect(job.name).toBe('sync-orders');
      expect(job.data).toEqual({ logId: log.id, organizationId: log.organizationId, channelConnectionId: log.channelConnectionId });
      expect(job.opts).toEqual({
        jobId: log.id,
        deduplication: { id: orderSyncDeduplicationId(log.channelConnectionId) },
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: true,
        removeOnFail: 20,
        ...(delays[i] === undefined ? {} : { delay: delays[i] }),
      });
    });
    expect(queue.jobs).toHaveLength(3);
    expect(queue.jobs[0].opts.deduplication).toEqual({ id: 'sync-orders-t1' });
  });

  it('reads no connection and queues nothing without TikTok key and secret', async () => {
    const { service, prisma, queue } = build(mixedRows(), { configured: false });

    await service.enqueueScheduledTikTokOrderSyncs();

    expect(prisma.channelConnection.findMany).not.toHaveBeenCalled();
    expect(prisma.syncJobLog.create).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('keeps one queued log and job per shop and promotes nothing when two ticks run in a row', async () => {
    const { service, prisma, queue } = build(mixedRows());

    await service.enqueueScheduledTikTokOrderSyncs();
    await service.enqueueScheduledTikTokOrderSyncs();

    expect(queue.add).toHaveBeenCalledTimes(6);
    expect(queue.jobs).toHaveLength(3);
    expect(prisma.syncJobLog.delete).toHaveBeenCalledTimes(3);
    expect(prisma.logs.map((log) => [log.channelConnectionId, log.status])).toEqual([
      ['t1', SyncJobStatus.QUEUED],
      ['t2', SyncJobStatus.QUEUED],
      ['t3', SyncJobStatus.QUEUED],
    ]);
    expect(queue.getJob).not.toHaveBeenCalled();
    expect(queue.promote).not.toHaveBeenCalled();
  });

  it('logs the connection id and error name only and still queues the other shops', async () => {
    const { service, queue } = build(mixedRows());
    const add = queue.add.getMockImplementation()!;
    queue.add.mockImplementation(async (name: string, data: Row, opts: Row) => {
      if (data.channelConnectionId !== 't2') return add(name, data, opts);
      const err = new Error(SECRET_TEXT);
      err.name = 'ReplyError';
      throw err;
    });

    await expect(service.enqueueScheduledTikTokOrderSyncs()).resolves.toBeUndefined();

    expect(queue.jobs.map((job) => job.data.channelConnectionId)).toEqual(['t1', 't3']);
    expect(Logger.prototype.error).toHaveBeenCalledTimes(1);
    expect(Logger.prototype.error).toHaveBeenCalledWith(
      'Scheduled order sync of connection t2 could not be queued: ReplyError',
    );
    expect(loggerOutput()).not.toContain(SECRET_TEXT);
  });

  describe('a failed TikTok order sync', () => {
    it("stores, logs and rejects with TikTok's error text", async () => {
      const { service, prisma, tiktok } = build([connection('t1', 'org-a')]);
      prisma.logs.push({ id: 'log-t', status: SyncJobStatus.QUEUED });
      tiktok.fetchRecentOrders.mockRejectedValueOnce(
        new TikTokApiError(SEARCH_PATH, '36009003', 'Internal error. Please try again', 'req-1', 200),
      );

      const error = await service.executeOrderSync('log-t', 't1').then(
        () => undefined,
        (e: unknown) => e as Error,
      );

      expect(prisma.logs[0]).toMatchObject({ status: SyncJobStatus.FAILED, errorMessage: TIKTOK_FAILURE });
      expect(Logger.prototype.error).toHaveBeenCalledWith(`Order sync failed (log-t): ${TIKTOK_FAILURE}`);
      expect(error).toBeInstanceOf(Error);
      expect(error!.name).toBe('Error');
      expect(error!.message).toBe(TIKTOK_FAILURE);
    });

    it.each([
      ['a line break on one line', 'Internal\r\nerror', `TikTok ${SEARCH_PATH} failed: 36009003 Internal error`],
      ['a long message cut to 300 characters', 'x'.repeat(400), `TikTok ${SEARCH_PATH} failed: 36009003 ${'x'.repeat(400)}`.slice(0, 300)],
    ])('keeps %s', (_name, message, expected) => {
      const text = safeErrorText(new TikTokApiError(SEARCH_PATH, '36009003', message));
      expect(text).toBe(expected);
      expect(text.length).toBeLessThanOrEqual(300);
    });
  });
});
