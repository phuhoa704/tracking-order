import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { ConnectionStatus, SalesChannel, SyncJobStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';
import { ChannelSyncProcessor } from './channel-sync.processor';
import { ChannelSyncService, orderSyncDeduplicationId, scheduledOrderSyncDelay } from './channel-sync.service';
import { CryptoService } from './crypto.service';
import { ListingImportService } from './listing-import.service';
import {
  SHOPEE_ORDER_SYNC_JOB,
  SHOPEE_ORDER_SYNC_SCHEDULER,
  ShopeeOrderSyncSchedulerService,
} from './shopee-order-sync-scheduler.service';
import { ShopeeTokenRefreshService } from './shopee-token-refresh.service';
import { TikTokTokenRefreshService } from './tiktok-token-refresh.service';

type Row = Record<string, any>;

const SECRET_TEXT = 'redis password hunter2 refused';

function connection(id: string, organizationId: string, overrides: Row = {}): Row {
  return {
    id,
    organizationId,
    channel: SalesChannel.SHOPEE,
    shopId: `shop-${id}`,
    isSandbox: false,
    status: ConnectionStatus.CONNECTED,
    accessTokenEnc: `enc(access-${id})`,
    refreshTokenEnc: `enc(refresh-${id})`,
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
    },
    syncJobLog: {
      create: jest.fn(async (args: Row) => {
        const row = { id: `log-${nextLog++}`, ...args.data };
        logs.push(row);
        return row;
      }),
      delete: jest.fn(async (args: Row) => {
        const index = logs.findIndex((log) => log.id === args.where.id);
        if (index < 0) throw new Error('Record to delete does not exist');
        return logs.splice(index, 1)[0];
      }),
      findFirst: jest.fn(async (args: Row) => logs.find((log) => matches(log, args.where)) ?? null),
    },
  };
}

// Mirrors BullMQ simple-mode deduplication: the key holds the first job id until that job finishes,
// also while that job waits in the delayed state.
function createQueue() {
  const jobs: { name: string; data: Row; opts: Row }[] = [];
  const dedup = new Map<string, string>();
  const delayed = new Set<string>();
  const promotions = new Map<string, jest.Mock>();
  const add = jest.fn(async (name: string, data: Row, opts: Row) => {
    const key = opts.deduplication?.id as string | undefined;
    if (key && dedup.has(key)) return { id: dedup.get(key), name, data };
    if (key) dedup.set(key, opts.jobId);
    if (typeof opts.delay === 'number' && opts.delay > 0) delayed.add(opts.jobId);
    jobs.push({ name, data, opts });
    return { id: opts.jobId, name, data };
  });
  function promoteOf(id: string): jest.Mock {
    if (!promotions.has(id)) {
      promotions.set(
        id,
        jest.fn(async () => {
          delayed.delete(id);
        }),
      );
    }
    return promotions.get(id)!;
  }
  const getJob = jest.fn(async (id: string) => {
    if (!jobs.some((job) => job.opts.jobId === id)) return undefined;
    return { id, isDelayed: jest.fn(async () => delayed.has(id)), promote: promoteOf(id) };
  });
  return {
    jobs,
    add,
    getJob,
    delayed,
    promoteOf,
    promotedIds(): string[] {
      return [...promotions.entries()].filter(([, fn]) => fn.mock.calls.length > 0).map(([id]) => id);
    },
    finish(channelConnectionId: string) {
      dedup.delete(orderSyncDeduplicationId(channelConnectionId));
    },
    upsertJobScheduler: jest.fn(async (..._args: unknown[]) => ({})),
  };
}

function build(rows: Row[], options: { configured?: boolean } = {}) {
  const prisma = createPrisma(rows);
  const queue = createQueue();
  const shopee = { client: { isConfigured: options.configured ?? true } };
  const service = new ChannelSyncService(
    prisma as unknown as PrismaService,
    { encrypt: jest.fn(), decrypt: jest.fn() } as unknown as CryptoService,
    shopee as unknown as ShopeeAdapter,
    {} as TikTokShopAdapter,
    {} as LazadaAdapter,
    queue as unknown as Queue,
  );
  return { service, prisma, queue };
}

function mixedRows(): Row[] {
  return [
    connection('a1', 'org-a'),
    connection('a2', 'org-a'),
    connection('b1', 'org-b'),
    connection('sandbox', 'org-a', { isSandbox: true }),
    connection('expired', 'org-a', { status: ConnectionStatus.EXPIRED }),
    connection('disconnected', 'org-b', { status: ConnectionStatus.DISCONNECTED }),
    connection('tiktok', 'org-a', { channel: SalesChannel.TIKTOK_SHOP }),
    connection('lazada', 'org-b', { channel: SalesChannel.LAZADA }),
  ];
}

describe('Scheduled Shopee order sync', () => {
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
      const scheduler = new ShopeeOrderSyncSchedulerService(queue as unknown as Queue);

      await scheduler.onApplicationBootstrap();

      expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
      expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
        'shopee-order-sync',
        { every: 600000 },
        {
          name: 'schedule-shopee-order-sync',
          data: {},
          opts: { removeOnComplete: true, removeOnFail: 20 },
        },
      );
      expect(SHOPEE_ORDER_SYNC_SCHEDULER).toBe('shopee-order-sync');
      expect(SHOPEE_ORDER_SYNC_JOB).toBe('schedule-shopee-order-sync');
    });

    it('logs only the error name and still resolves when the registration is rejected', async () => {
      const queue = createQueue();
      queue.upsertJobScheduler.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:6379'));
      const scheduler = new ShopeeOrderSyncSchedulerService(queue as unknown as Queue);

      await expect(scheduler.onApplicationBootstrap()).resolves.toBeUndefined();

      expect(Logger.prototype.error).toHaveBeenCalledTimes(1);
      expect(Logger.prototype.error).toHaveBeenCalledWith('Could not register the Shopee order sync schedule: Error');
      const output = loggerOutput();
      expect(output).not.toContain('ECONNREFUSED');
      expect(output).not.toContain('127.0.0.1');
    });

    it('logs UnknownError when the registration rejects with a value that is not an Error', async () => {
      const queue = createQueue();
      queue.upsertJobScheduler.mockRejectedValueOnce('boom');
      const scheduler = new ShopeeOrderSyncSchedulerService(queue as unknown as Queue);

      await expect(scheduler.onApplicationBootstrap()).resolves.toBeUndefined();

      expect(Logger.prototype.error).toHaveBeenCalledWith(
        'Could not register the Shopee order sync schedule: UnknownError',
      );
      expect(loggerOutput()).not.toContain('boom');
    });
  });

  describe('processor dispatch', () => {
    it('runs only the scheduled order sync when the processor receives the schedule job', async () => {
      const syncService = {
        enqueueScheduledOrderSyncs: jest.fn(async () => undefined),
        executeOrderSync: jest.fn(),
        executeInventoryPush: jest.fn(),
        executeWebhookEvent: jest.fn(),
      };
      const tokenRefresh = { refreshDueTokens: jest.fn() };
      const listingImport = { importListings: jest.fn() };
      const processor = new ChannelSyncProcessor(
        syncService as unknown as ChannelSyncService,
        tokenRefresh as unknown as ShopeeTokenRefreshService,
        listingImport as unknown as ListingImportService,
        { refreshDueTokens: jest.fn() } as unknown as TikTokTokenRefreshService,
      );

      await processor.process({ name: 'schedule-shopee-order-sync', id: 'job-1', data: {} } as Job);

      expect(syncService.enqueueScheduledOrderSyncs).toHaveBeenCalledTimes(1);
      expect(syncService.executeOrderSync).not.toHaveBeenCalled();
      expect(syncService.executeInventoryPush).not.toHaveBeenCalled();
      expect(syncService.executeWebhookEvent).not.toHaveBeenCalled();
      expect(listingImport.importListings).not.toHaveBeenCalled();
      expect(tokenRefresh.refreshDueTokens).not.toHaveBeenCalled();
    });
  });

  describe('which shops a tick queues', () => {
    it('queues one order sync for every live connected Shopee shop of every organization', async () => {
      const { service, prisma, queue } = build(mixedRows());

      await service.enqueueScheduledOrderSyncs();

      expect(prisma.logs.map((log) => [log.organizationId, log.channelConnectionId])).toEqual([
        ['org-a', 'a1'],
        ['org-a', 'a2'],
        ['org-b', 'b1'],
      ]);
      for (const log of prisma.logs) {
        expect(log.jobType).toBe('SYNC_ORDERS');
        expect(log.status).toBe(SyncJobStatus.QUEUED);
      }
      expect(queue.jobs).toHaveLength(3);
      queue.jobs.forEach((job, i) => {
        const log = prisma.logs[i];
        expect(job.name).toBe('sync-orders');
        expect(job.data).toEqual({
          logId: log.id,
          organizationId: log.organizationId,
          channelConnectionId: log.channelConnectionId,
        });
        expect(job.opts.attempts).toBe(3);
        expect(job.opts.backoff).toEqual({ type: 'exponential', delay: 2000 });
      });
    });

    it('reads no connection and queues nothing without Shopee credentials', async () => {
      const { service, prisma, queue } = build(mixedRows(), { configured: false });

      await service.enqueueScheduledOrderSyncs();

      expect(prisma.channelConnection.findMany).not.toHaveBeenCalled();
      expect(prisma.syncJobLog.create).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
    });
  });

  describe('one pending order sync per shop', () => {
    it('adds each sync job with the log id as job id and the shop deduplication id', async () => {
      const { service, prisma, queue } = build([connection('a1', 'org-a')]);

      const log = await service.enqueueOrderSync('org-a', 'a1');

      expect(log?.id).toBe(prisma.logs[0].id);
      expect(queue.jobs[0].opts).toEqual({
        jobId: prisma.logs[0].id,
        deduplication: { id: 'sync-orders-a1' },
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: true,
        removeOnFail: 20,
      });
    });

    it('leaves one queued log and one job per shop after two ticks in a row', async () => {
      const { service, prisma, queue } = build([connection('a1', 'org-a'), connection('b1', 'org-b')]);

      await service.enqueueScheduledOrderSyncs();
      await service.enqueueScheduledOrderSyncs();

      expect(queue.add).toHaveBeenCalledTimes(4);
      expect(queue.jobs).toHaveLength(2);
      expect(prisma.logs.map((log) => [log.channelConnectionId, log.status])).toEqual([
        ['a1', SyncJobStatus.QUEUED],
        ['b1', SyncJobStatus.QUEUED],
      ]);
      expect(prisma.syncJobLog.delete).toHaveBeenCalledTimes(2);
    });

    it('returns the pending log when Sync orders is called while a sync of the shop is pending', async () => {
      const { service, prisma, queue } = build([connection('a1', 'org-a')]);
      await service.enqueueScheduledOrderSyncs();
      const pendingId = prisma.logs[0].id;

      const result = await service.enqueueOrderSync('org-a', 'a1');

      expect(result?.id).toBe(pendingId);
      expect(prisma.logs).toHaveLength(1);
      expect(queue.jobs).toHaveLength(1);
    });

    it('queues a new log and job on the next tick once the pending sync has finished', async () => {
      const { service, prisma, queue } = build([connection('a1', 'org-a')]);
      await service.enqueueScheduledOrderSyncs();
      prisma.logs[0].status = SyncJobStatus.COMPLETED;
      queue.finish('a1');

      await service.enqueueScheduledOrderSyncs();

      expect(queue.jobs).toHaveLength(2);
      expect(prisma.logs.map((log) => log.status)).toEqual([SyncJobStatus.COMPLETED, SyncJobStatus.QUEUED]);
      expect(queue.jobs[1].opts.jobId).toBe(prisma.logs[1].id);
    });
  });

  describe('spreading a tick over the first five minutes', () => {
    it('reads the shops by ascending id and delays each one by an even share of five minutes', async () => {
      const { service, prisma, queue } = build([
        connection('b1', 'org-b'),
        connection('a2', 'org-a'),
        connection('sandbox', 'org-a', { isSandbox: true }),
        connection('a1', 'org-a'),
      ]);

      await service.enqueueScheduledOrderSyncs();

      expect(prisma.channelConnection.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { id: 'asc' } }),
      );
      expect(queue.jobs.map((job) => job.data.channelConnectionId)).toEqual(['a1', 'a2', 'b1']);
      expect('delay' in queue.jobs[0].opts).toBe(false);
      expect(queue.jobs[1].opts.delay).toBe(100000);
      expect(queue.jobs[2].opts.delay).toBe(200000);
    });

    it('starts a single shop at once with no delay', async () => {
      const { service, queue } = build([connection('a1', 'org-a')]);

      await service.enqueueScheduledOrderSyncs();

      expect(queue.jobs).toHaveLength(1);
      expect('delay' in queue.jobs[0].opts).toBe(false);
    });

    it('spaces seven shops evenly with strictly increasing delays below five minutes', async () => {
      const ids = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'];
      const { service, queue } = build([...ids].reverse().map((id) => connection(id, 'org-a')));

      await service.enqueueScheduledOrderSyncs();

      expect(queue.jobs.map((job) => job.data.channelConnectionId)).toEqual(ids);
      expect('delay' in queue.jobs[0].opts).toBe(false);
      const delays = queue.jobs.map((job) => (job.opts.delay as number | undefined) ?? 0);
      expect(delays).toEqual(ids.map((_, i) => Math.floor((i * 300000) / 7)));
      for (let i = 1; i < delays.length; i++) expect(delays[i]).toBeGreaterThan(delays[i - 1]);
      for (const delay of delays) expect(delay).toBeLessThan(300000);
      expect(ids.map((_, i) => scheduledOrderSyncDelay(i, 7))).toEqual(delays);
    });

    it('adds a delayed tick job with the standard options plus the delay and nothing else', async () => {
      const { service, prisma, queue } = build([connection('a1', 'org-a'), connection('a2', 'org-a')]);

      await service.enqueueScheduledOrderSyncs();

      expect(queue.jobs[1].opts).toEqual({
        jobId: prisma.logs[1].id,
        deduplication: { id: 'sync-orders-a2' },
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: true,
        removeOnFail: 20,
        delay: 150000,
      });
    });

    it('keeps one queued log per shop and promotes nothing when a second tick finds the delayed jobs pending', async () => {
      const { service, prisma, queue } = build([
        connection('a1', 'org-a'),
        connection('a2', 'org-a'),
        connection('b1', 'org-b'),
      ]);
      await service.enqueueScheduledOrderSyncs();

      await service.enqueueScheduledOrderSyncs();

      expect(queue.add).toHaveBeenCalledTimes(6);
      expect(queue.jobs).toHaveLength(3);
      expect(prisma.syncJobLog.delete).toHaveBeenCalledTimes(3);
      expect(prisma.logs.map((log) => [log.channelConnectionId, log.jobType, log.status])).toEqual([
        ['a1', 'SYNC_ORDERS', SyncJobStatus.QUEUED],
        ['a2', 'SYNC_ORDERS', SyncJobStatus.QUEUED],
        ['b1', 'SYNC_ORDERS', SyncJobStatus.QUEUED],
      ]);
      expect(queue.promotedIds()).toEqual([]);
      expect([...queue.delayed].sort()).toEqual([prisma.logs[1].id, prisma.logs[2].id].sort());
    });
  });

  describe('Sync orders while a scheduled sync is pending', () => {
    it('starts the delayed pending sync once and returns its log', async () => {
      const { service, prisma, queue } = build([connection('a0', 'org-a'), connection('a1', 'org-a')]);
      await service.enqueueScheduledOrderSyncs();
      const pendingId = prisma.logs[1].id;

      const result = await service.enqueueOrderSync('org-a', 'a1');

      expect(result?.id).toBe(pendingId);
      expect(prisma.logs).toHaveLength(2);
      expect(queue.jobs).toHaveLength(2);
      expect(queue.promoteOf(pendingId)).toHaveBeenCalledTimes(1);
      expect(queue.promotedIds()).toEqual([pendingId]);
      expect(queue.delayed.has(pendingId)).toBe(false);
    });

    it('leaves a pending sync that is not delayed alone and returns its log', async () => {
      const { service, prisma, queue } = build([connection('a1', 'org-a')]);
      await service.enqueueScheduledOrderSyncs();
      const pendingId = prisma.logs[0].id;

      const result = await service.enqueueOrderSync('org-a', 'a1');

      expect(result?.id).toBe(pendingId);
      expect(prisma.logs).toHaveLength(1);
      expect(queue.jobs).toHaveLength(1);
      expect(queue.promotedIds()).toEqual([]);
    });

    it('returns the pending log and warns with the error name only when starting it fails', async () => {
      const { service, prisma, queue } = build([connection('a0', 'org-a'), connection('a1', 'org-a')]);
      await service.enqueueScheduledOrderSyncs();
      const pendingId = prisma.logs[1].id;
      const promote = queue.promoteOf(pendingId);
      promote.mockRejectedValueOnce(new Error('Job sync-x is not in the delayed state 10.0.0.5'));

      await expect(service.enqueueOrderSync('org-a', 'a1')).resolves.toEqual(
        expect.objectContaining({ id: pendingId }),
      );

      expect(promote).toHaveBeenCalledTimes(1);
      expect(prisma.logs).toHaveLength(2);
      expect(queue.jobs).toHaveLength(2);
      expect(Logger.prototype.warn).toHaveBeenCalledTimes(1);
      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        'Pending order sync of connection a1 could not be started now: Error',
      );
      expect(Logger.prototype.error).not.toHaveBeenCalled();
      expect(Logger.prototype.log).not.toHaveBeenCalled();
      expect(loggerOutput()).not.toContain('10.0.0.5');
    });

    it('returns the pending log and warns with the error name only when reading the pending job fails', async () => {
      const { service, prisma, queue } = build([connection('a0', 'org-a'), connection('a1', 'org-a')]);
      await service.enqueueScheduledOrderSyncs();
      const pendingId = prisma.logs[1].id;
      queue.getJob.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.5:6379'));

      await expect(service.enqueueOrderSync('org-a', 'a1')).resolves.toEqual(
        expect.objectContaining({ id: pendingId }),
      );

      expect(prisma.logs).toHaveLength(2);
      expect(queue.promotedIds()).toEqual([]);
      expect(Logger.prototype.warn).toHaveBeenCalledTimes(1);
      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        'Pending order sync of connection a1 could not be started now: Error',
      );
      expect(Logger.prototype.error).not.toHaveBeenCalled();
      expect(loggerOutput()).not.toContain('10.0.0.5');
    });

    it('warns UnknownError when starting the pending sync fails with a value that is not an Error', async () => {
      const { service, prisma, queue } = build([connection('a0', 'org-a'), connection('a1', 'org-a')]);
      await service.enqueueScheduledOrderSyncs();
      queue.promoteOf(prisma.logs[1].id).mockRejectedValueOnce('boom 10.0.0.5');

      const result = await service.enqueueOrderSync('org-a', 'a1');

      expect(result?.id).toBe(prisma.logs[1].id);
      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        'Pending order sync of connection a1 could not be started now: UnknownError',
      );
      expect(loggerOutput()).not.toContain('10.0.0.5');
    });
  });

  describe('a shop that cannot be queued', () => {
    it('logs the connection id and error name only and still queues the other shops', async () => {
      const { service, prisma, queue } = build([
        connection('a1', 'org-a'),
        connection('broken', 'org-a'),
        connection('b1', 'org-b'),
      ]);
      const add = queue.add.getMockImplementation()!;
      queue.add.mockImplementation(async (name: string, data: Row, opts: Row) => {
        if (data.channelConnectionId === 'broken') {
          const err = new Error(SECRET_TEXT);
          err.name = 'ReplyError';
          throw err;
        }
        return add(name, data, opts);
      });

      await expect(service.enqueueScheduledOrderSyncs()).resolves.toBeUndefined();

      expect(queue.jobs.map((job) => job.data.channelConnectionId)).toEqual(['a1', 'b1']);
      expect(Logger.prototype.error).toHaveBeenCalledTimes(1);
      expect(Logger.prototype.error).toHaveBeenCalledWith(
        'Scheduled order sync of connection broken could not be queued: ReplyError',
      );
      const output = loggerOutput();
      expect(output).not.toContain(SECRET_TEXT);
      expect(output).not.toContain('access-');
      expect(output).not.toContain('refresh-');
      expect(prisma.logs.filter((log) => log.channelConnectionId !== 'broken')).toHaveLength(2);
    });
  });
});
