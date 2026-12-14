import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job, Queue } from 'bullmq';
import { Prisma, WebhookStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';
import {
  AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS,
  ChannelSyncService,
  WEBHOOK_REQUEUE_AFTER_MS,
  WEBHOOK_REQUEUE_PAGE_SIZE,
  webhookProcessingDeduplicationId,
} from './channel-sync.service';
import { ChannelSyncProcessor } from './channel-sync.processor';
import { WebhooksController } from './channels.controller';
import { CryptoService } from './crypto.service';
import { ListingImportService } from './listing-import.service';
import { ShopeeTokenRefreshService } from './shopee-token-refresh.service';
import { TikTokTokenRefreshService } from './tiktok-token-refresh.service';
import {
  WEBHOOK_REQUEUE_JOB,
  WEBHOOK_REQUEUE_SCHEDULER,
  WebhookRequeueSchedulerService,
} from './webhook-requeue-scheduler.service';

type Row = Record<string, any>;

const REDIS_ERROR = 'connect ECONNREFUSED 10.1.2.3:6379';

interface QueuedJob {
  id: string | undefined;
}

function createPrisma() {
  const events: Row[] = [];
  let nextEvent = 1;
  return {
    events,
    webhookEvent: {
      findUnique: jest.fn(async (_args: Row): Promise<Row | null> => null),
      create: jest.fn(async (args: Row) => {
        const row = { id: `evt-${nextEvent++}`, ...args.data };
        events.push(row);
        return { ...row };
      }),
      update: jest.fn(async (args: Row) => ({ id: args.where.id, ...args.data })),
      updateMany: jest.fn(async () => ({ count: 1 })),
      findMany: jest.fn(async (_args: Row): Promise<Row[]> => []),
    },
  };
}

function routeSetup() {
  const prisma = createPrisma();
  const queue = { add: jest.fn(async (..._args: unknown[]): Promise<QueuedJob> => ({ id: 'job-1' })) };
  const config = { get: (_key: string, fallback?: unknown) => fallback } as unknown as ConfigService;
  const service = new ChannelSyncService(
    prisma as unknown as PrismaService,
    {} as CryptoService,
    new ShopeeAdapter(config),
    new TikTokShopAdapter(config),
    new LazadaAdapter(config),
    queue as unknown as Queue,
  );
  const controller = new WebhooksController(prisma as unknown as PrismaService, service);
  return { prisma, queue, service, controller };
}

type RouteSetup = ReturnType<typeof routeSetup>;

const RAW = '{"shop_id":"shop-1","event_id":"E-1"}';

const ANSWER = { ok: true, deduplicated: false, webhookEventId: 'evt-1' };

const ROUTES: [string, (t: RouteSetup) => Promise<unknown>, unknown][] = [
  [
    'POST /webhooks/shopee',
    (t) => t.controller.receiveShopee({ rawBody: Buffer.from(RAW) } as any, JSON.parse(RAW)),
    ANSWER,
  ],
  [
    'POST /webhooks/tiktok',
    (t) => t.controller.receiveTikTok({ rawBody: Buffer.from(RAW) } as any, JSON.parse(RAW)),
    undefined,
  ],
  [
    'POST /webhooks/lazada',
    (t) => t.controller.receiveLazada({ rawBody: Buffer.from(RAW) } as any, JSON.parse(RAW)),
    ANSWER,
  ],
];

function stall(): Promise<never> {
  return new Promise<never>(() => undefined);
}

describe('Marketplace webhook routes bounded by the job queue time limit', () => {
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  let logged: jest.SpyInstance[];

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    logged = [warn, error, jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)];
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function loggerOutput(): string {
    return JSON.stringify(logged.flatMap((spy) => spy.mock.calls));
  }

  function expectNoEventWrite(t: RouteSetup) {
    expect(t.prisma.webhookEvent.update).not.toHaveBeenCalled();
    expect(t.prisma.webhookEvent.updateMany).not.toHaveBeenCalled();
    expect(t.prisma.events).toHaveLength(1);
    expect(t.prisma.events[0].status).toBe(WebhookStatus.PENDING);
  }

  async function answerAfterTimeLimit(call: Promise<unknown>): Promise<unknown> {
    let settled = false;
    const outcome = call.then(
      (value) => {
        settled = true;
        return value;
      },
      (err: unknown) => {
        settled = true;
        return err;
      },
    );
    await jest.advanceTimersByTimeAsync(AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS - 1);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    return outcome;
  }

  describe.each(ROUTES)('%s', (_route, post, expected) => {
    it('answers 200 at 2000 ms and leaves the event PENDING when the queue add stalls', async () => {
      const t = routeSetup();
      t.queue.add.mockImplementation(stall);

      const answer = await answerAfterTimeLimit(post(t));

      expect(answer).toEqual(expected);
      expectNoEventWrite(t);
      expect(warn.mock.calls).toEqual([['Could not queue webhook event evt-1: timed out']]);
      expect(error).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([
      ['an Error holding the Redis address', () => new Error(REDIS_ERROR), 'Error'],
      ['a non-Error value', () => REDIS_ERROR, 'UnknownError'],
    ])('answers 200 at once and leaves the event PENDING when the queue add rejects with %s', async (_kind, thrown, name) => {
      const t = routeSetup();
      t.queue.add.mockImplementation(async () => {
        throw thrown();
      });

      const answer = await post(t);

      expect(answer).toEqual(expected);
      expectNoEventWrite(t);
      expect(warn.mock.calls).toEqual([[`Could not queue webhook event evt-1: ${name}`]]);
      expect(error).not.toHaveBeenCalled();
      expect(loggerOutput()).not.toMatch(/10\.1\.2\.3|ECONNREFUSED/);
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([
      ['resolves', (settle: { resolve: (job: QueuedJob) => void; reject: (err: unknown) => void }) => settle.resolve({ id: 'job-late' })],
      ['rejects', (settle: { resolve: (job: QueuedJob) => void; reject: (err: unknown) => void }) => settle.reject(new Error(REDIS_ERROR))],
    ])('writes and logs nothing more when the stalled add %s after the answer', async (_kind, finish) => {
      const t = routeSetup();
      const settle = { resolve: (_job: QueuedJob) => undefined as void, reject: (_err: unknown) => undefined as void };
      t.queue.add.mockImplementation(
        () =>
          new Promise<QueuedJob>((resolve, reject) => {
            settle.resolve = resolve;
            settle.reject = reject;
          }),
      );

      expect(await answerAfterTimeLimit(post(t))).toEqual(expected);
      finish(settle);
      await jest.advanceTimersByTimeAsync(AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS);

      expectNoEventWrite(t);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalled();
      expect(loggerOutput()).not.toMatch(/10\.1\.2\.3|ECONNREFUSED/);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('answers as before when the queue add settles in time', async () => {
      const t = routeSetup();

      const answer = await post(t);

      expect(answer).toEqual(expected);
      expect(t.queue.add).toHaveBeenCalledTimes(1);
      expect(t.queue.add).toHaveBeenCalledWith('process-webhook', { webhookEventId: 'evt-1' }, expect.anything());
      expectNoEventWrite(t);
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});

const NOW = Date.UTC(2026, 11, 10, 8, 0, 0);
const BUYER = 'BUYER Nguyen Van A';

const JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 2000 },
  removeOnComplete: true,
  removeOnFail: 20,
};

function storedEvent(id: string, ageMs: number, status: WebhookStatus = WebhookStatus.PENDING): Row {
  return { id, status, createdAt: new Date(NOW - ageMs), payload: { buyer: BUYER } };
}

function compareIds(a: Row, b: Row): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function createStore(rows: Row[]) {
  return {
    webhookEvent: {
      findMany: jest.fn(async (args: Row): Promise<Row[]> => {
        const { status, createdAt, id } = args.where;
        const found = rows
          .filter((row) => row.status === status)
          .filter((row) => row.createdAt.getTime() <= createdAt.lte.getTime())
          .filter((row) => !id || row.id > id.gt)
          .sort(compareIds)
          .slice(0, args.take);
        return found.map((row) => Object.fromEntries(Object.keys(args.select).map((key) => [key, row[key]])));
      }),
    },
  };
}

// Mirrors BullMQ simple-mode deduplication: the id is held until the job completes or finally fails.
function createDedupQueue() {
  const jobs: { name: string; data: Row; opts: Row }[] = [];
  const dedup = new Map<string, string>();
  let nextJob = 1;
  const add = jest.fn(async (name: string, data: Row, opts: Row): Promise<QueuedJob> => {
    const key = opts.deduplication?.id as string | undefined;
    if (key && dedup.has(key)) return { id: dedup.get(key) };
    const id = `job-${nextJob++}`;
    if (key) dedup.set(key, id);
    jobs.push({ name, data, opts });
    return { id };
  });
  return {
    jobs,
    add,
    finish(webhookEventId: string) {
      dedup.delete(webhookProcessingDeduplicationId(webhookEventId));
    },
    upsertJobScheduler: jest.fn(async (..._args: unknown[]) => ({})),
  };
}

function requeueSetup(rows: Row[]) {
  const prisma = createStore(rows);
  const queue = createDedupQueue();
  const service = new ChannelSyncService(
    prisma as unknown as PrismaService,
    {} as CryptoService,
    {} as ShopeeAdapter,
    {} as TikTokShopAdapter,
    {} as LazadaAdapter,
    queue as unknown as Queue,
  );
  return { prisma, queue, service };
}

function queuedIds(queue: ReturnType<typeof createDedupQueue>): string[] {
  return queue.jobs.map((job) => job.data.webhookEventId as string);
}

describe('Pending webhook events queued again', () => {
  let logged: jest.SpyInstance[];

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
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

  describe('webhook job options', () => {
    it('adds each webhook job with the event deduplication id and no job id', async () => {
      const { service, queue } = requeueSetup([]);

      await service.enqueueWebhookProcessing('evt-1');

      expect(queue.add).toHaveBeenCalledWith(
        'process-webhook',
        { webhookEventId: 'evt-1' },
        { ...JOB_OPTIONS, deduplication: { id: 'process-webhook-evt-1' } },
      );
      expect(queue.add.mock.calls[0][2]).not.toHaveProperty('jobId');
      expect(webhookProcessingDeduplicationId('evt-1')).toBe('process-webhook-evt-1');
    });

    it('adds no second job when the event is queued again while its job is still waiting', async () => {
      const { service, queue } = requeueSetup([storedEvent('evt-1', WEBHOOK_REQUEUE_AFTER_MS)]);

      await service.queueReceivedWebhook('evt-1');
      await service.requeuePendingWebhookEvents();

      expect(queue.add).toHaveBeenCalledTimes(2);
      expect(queuedIds(queue)).toEqual(['evt-1']);
    });

    it('queues the event again once its earlier job has finished', async () => {
      const { service, queue } = requeueSetup([storedEvent('evt-1', WEBHOOK_REQUEUE_AFTER_MS)]);

      await service.queueReceivedWebhook('evt-1');
      queue.finish('evt-1');
      await service.requeuePendingWebhookEvents();

      expect(queuedIds(queue)).toEqual(['evt-1', 'evt-1']);
    });
  });

  describe('which events a check queues', () => {
    it('queues every PENDING event at least five minutes old, in id order, and selects only the id', async () => {
      const { service, prisma, queue } = requeueSetup([
        storedEvent('evt-c', WEBHOOK_REQUEUE_AFTER_MS + 60_000),
        storedEvent('evt-a', WEBHOOK_REQUEUE_AFTER_MS),
        storedEvent('evt-young', WEBHOOK_REQUEUE_AFTER_MS - 1),
        storedEvent('evt-b', 24 * 60 * 60_000),
        storedEvent('evt-processed', WEBHOOK_REQUEUE_AFTER_MS * 2, WebhookStatus.PROCESSED),
        storedEvent('evt-failed', WEBHOOK_REQUEUE_AFTER_MS * 2, WebhookStatus.FAILED),
        storedEvent('evt-ignored', WEBHOOK_REQUEUE_AFTER_MS * 2, WebhookStatus.IGNORED),
      ]);

      await service.requeuePendingWebhookEvents();

      expect(queuedIds(queue)).toEqual(['evt-a', 'evt-b', 'evt-c']);
      for (const job of queue.jobs) {
        expect(job.name).toBe('process-webhook');
        expect(job.opts).toEqual({
          ...JOB_OPTIONS,
          deduplication: { id: `process-webhook-${job.data.webhookEventId}` },
        });
      }
      expect(WEBHOOK_REQUEUE_AFTER_MS).toBe(300000);
      expect(prisma.webhookEvent.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.webhookEvent.findMany).toHaveBeenCalledWith({
        where: { status: WebhookStatus.PENDING, createdAt: { lte: new Date(NOW - 300000) } },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: 500,
      });
      expect(loggerOutput()).toBe('[]');
    });

    it('reads 501 events in two pages of at most 500 and queues each once', async () => {
      const rows = Array.from({ length: 501 }, (_v, i) =>
        storedEvent(`evt-${String(i).padStart(4, '0')}`, WEBHOOK_REQUEUE_AFTER_MS + i),
      );
      const { service, prisma, queue } = requeueSetup(rows);

      await service.requeuePendingWebhookEvents();

      expect(WEBHOOK_REQUEUE_PAGE_SIZE).toBe(500);
      const reads = prisma.webhookEvent.findMany.mock.calls.map(([args]) => args);
      expect(reads).toHaveLength(2);
      expect(reads[0].where).not.toHaveProperty('id');
      expect(reads[1].where).toEqual({
        status: WebhookStatus.PENDING,
        createdAt: { lte: new Date(NOW - 300000) },
        id: { gt: 'evt-0499' },
      });
      for (const args of reads) {
        expect(args.select).toEqual({ id: true });
        expect(args.take).toBe(500);
      }
      expect(queuedIds(queue)).toEqual(rows.map((row) => row.id));
      expect(loggerOutput()).toBe('[]');
    });

    it('queues nothing and logs nothing when no event qualifies', async () => {
      const { service, prisma, queue } = requeueSetup([
        storedEvent('evt-young', WEBHOOK_REQUEUE_AFTER_MS - 1),
        storedEvent('evt-done', WEBHOOK_REQUEUE_AFTER_MS * 3, WebhookStatus.PROCESSED),
      ]);

      await service.requeuePendingWebhookEvents();

      expect(prisma.webhookEvent.findMany).toHaveBeenCalledTimes(1);
      expect(queue.add).not.toHaveBeenCalled();
      expect(loggerOutput()).toBe('[]');
    });
  });

  describe('failures', () => {
    it('stops at a rejected add and logs one error line with only the error name', async () => {
      const { service, queue } = requeueSetup([
        storedEvent('evt-1', WEBHOOK_REQUEUE_AFTER_MS),
        storedEvent('evt-2', WEBHOOK_REQUEUE_AFTER_MS),
        storedEvent('evt-3', WEBHOOK_REQUEUE_AFTER_MS),
      ]);
      const realAdd = queue.add.getMockImplementation()!;
      queue.add.mockImplementation(async (name, data, opts) => {
        if (data.webhookEventId === 'evt-2') throw new Error(REDIS_ERROR);
        return realAdd(name, data, opts);
      });

      await expect(service.requeuePendingWebhookEvents()).resolves.toBeUndefined();

      expect(queue.add.mock.calls.map(([, data]) => data.webhookEventId)).toEqual(['evt-1', 'evt-2']);
      expect(queuedIds(queue)).toEqual(['evt-1']);
      expect(loggerOutput()).toBe(JSON.stringify([['Pending webhook event evt-2 could not be queued again: Error']]));
    });

    it('logs one error line with only the error name and queues nothing when the read is rejected', async () => {
      const { service, prisma, queue } = requeueSetup([storedEvent('evt-1', WEBHOOK_REQUEUE_AFTER_MS)]);
      prisma.webhookEvent.findMany.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError(`Query failed near ${BUYER}`, { code: 'P2010', clientVersion: 'test' }),
      );

      await expect(service.requeuePendingWebhookEvents()).resolves.toBeUndefined();

      expect(queue.add).not.toHaveBeenCalled();
      expect(loggerOutput()).toBe(
        JSON.stringify([['Pending webhook events could not be read: PrismaClientKnownRequestError']]),
      );
    });
  });

  describe('schedule registration', () => {
    it('registers a 10-minute job scheduler on startup', async () => {
      const queue = createDedupQueue();
      const scheduler = new WebhookRequeueSchedulerService(queue as unknown as Queue);

      await scheduler.onApplicationBootstrap();

      expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
      expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
        'webhook-requeue',
        { every: 600000 },
        { name: 'requeue-pending-webhooks', data: {}, opts: { removeOnComplete: true, removeOnFail: 20 } },
      );
      expect(WEBHOOK_REQUEUE_SCHEDULER).toBe('webhook-requeue');
      expect(WEBHOOK_REQUEUE_JOB).toBe('requeue-pending-webhooks');
    });

    it('logs only the error name and still resolves when the registration is rejected', async () => {
      const queue = createDedupQueue();
      queue.upsertJobScheduler.mockRejectedValueOnce(new Error(REDIS_ERROR));
      const scheduler = new WebhookRequeueSchedulerService(queue as unknown as Queue);

      await expect(scheduler.onApplicationBootstrap()).resolves.toBeUndefined();

      expect(loggerOutput()).toBe(JSON.stringify([['Could not register the webhook requeue schedule: Error']]));
    });
  });

  describe('processor dispatch', () => {
    it('runs only the requeue check when the processor receives the requeue job', async () => {
      const syncService = {
        requeuePendingWebhookEvents: jest.fn(async () => undefined),
        enqueueScheduledOrderSyncs: jest.fn(),
        executeOrderSync: jest.fn(),
        executeInventoryPush: jest.fn(),
        executeAutomaticStockPush: jest.fn(),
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

      await processor.process({ name: 'requeue-pending-webhooks', id: 'job-1', data: {} } as Job);

      expect(syncService.requeuePendingWebhookEvents).toHaveBeenCalledTimes(1);
      expect(syncService.enqueueScheduledOrderSyncs).not.toHaveBeenCalled();
      expect(syncService.executeOrderSync).not.toHaveBeenCalled();
      expect(syncService.executeInventoryPush).not.toHaveBeenCalled();
      expect(syncService.executeAutomaticStockPush).not.toHaveBeenCalled();
      expect(syncService.executeWebhookEvent).not.toHaveBeenCalled();
      expect(listingImport.importListings).not.toHaveBeenCalled();
      expect(tokenRefresh.refreshDueTokens).not.toHaveBeenCalled();
    });
  });
});
