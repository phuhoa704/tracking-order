import 'reflect-metadata';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Queue } from 'bullmq';
import { ConnectionStatus, Prisma, SalesChannel, SyncJobStatus, WebhookStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { AuthUser } from '../auth/auth.decorators';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';
import {
  AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS,
  ChannelSyncService,
  JOB_QUEUE_UNAVAILABLE,
  orderSyncDeduplicationId,
} from './channel-sync.service';
import { ChannelsController } from './channels.controller';
import { CryptoService } from './crypto.service';

type Row = Record<string, any>;

const ORG = 'org-a';
const SHOP = 'conn-live';
const SANDBOX = 'conn-sandbox';
const REDIS_ERROR = 'connect ECONNREFUSED 10.1.2.3:6379';
const BUYER = 'BUYER Nguyen';

const user: AuthUser = { userId: 'u-1', email: 'owner@example.com', organizationId: ORG, role: 'OWNER' };

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value !== null && typeof value === 'object' && Array.isArray(value.in)) return value.in.includes(row[key]);
    return row[key] === value;
  });
}

function createPrisma() {
  const connections: Row[] = [
    {
      id: SHOP,
      organizationId: ORG,
      channel: SalesChannel.SHOPEE,
      shopId: 'shop-live',
      isSandbox: false,
      status: ConnectionStatus.CONNECTED,
    },
    {
      id: SANDBOX,
      organizationId: ORG,
      channel: SalesChannel.SHOPEE,
      shopId: 'shop-sandbox',
      isSandbox: true,
      status: ConnectionStatus.CONNECTED,
    },
  ];
  const logs: Row[] = [
    { id: 'old-sync', organizationId: ORG, channelConnectionId: SHOP, jobType: 'SYNC_ORDERS', status: SyncJobStatus.FAILED },
    { id: 'old-push', organizationId: ORG, channelConnectionId: SHOP, jobType: 'PUSH_INVENTORY', status: SyncJobStatus.FAILED },
    {
      id: 'old-broadcast',
      organizationId: ORG,
      channelConnectionId: null,
      jobType: 'PUSH_INVENTORY',
      status: SyncJobStatus.FAILED,
    },
  ];
  const events: Row[] = [];
  let nextLog = 1;
  let nextEvent = 1;
  return {
    logs,
    events,
    membership: { findUnique: jest.fn(async () => ({ role: 'OWNER' })) },
    channelConnection: {
      findFirst: jest.fn(async (args: Row) => {
        const found = connections.find((c) => matches(c, args.where));
        return found ? { listings: [], ...found } : null;
      }),
      findMany: jest.fn(async (args: Row) =>
        connections.filter((c) => matches(c, args.where)).map((c) => ({ id: c.id, organizationId: c.organizationId })),
      ),
    },
    syncJobLog: {
      create: jest.fn(async (args: Row) => {
        const row = { id: `log-${nextLog++}`, ...args.data };
        logs.push(row);
        return { ...row };
      }),
      updateMany: jest.fn(async (args: Row) => {
        const found = logs.filter((log) => matches(log, args.where));
        for (const log of found) Object.assign(log, args.data);
        return { count: found.length };
      }),
      delete: jest.fn(async (args: Row) => {
        const index = logs.findIndex((log) => log.id === args.where.id);
        if (index < 0) throw new Error('Record to delete does not exist');
        return logs.splice(index, 1)[0];
      }),
      findFirst: jest.fn(async (args: Row) => {
        const found = logs.find((log) => matches(log, args.where));
        return found ? { ...found } : null;
      }),
    },
    webhookEvent: {
      create: jest.fn(async (args: Row) => {
        const row = { id: `evt-${nextEvent++}`, ...args.data };
        events.push(row);
        return { ...row };
      }),
      updateMany: jest.fn(async (args: Row) => {
        const found = events.filter((event) => matches(event, args.where));
        for (const event of found) Object.assign(event, args.data);
        return { count: found.length };
      }),
    },
  };
}

interface QueuedJob {
  id: string | undefined;
}

// Mirrors BullMQ deduplication: the key keeps the first job id and answers it to later adds.
function createQueue() {
  const dedup = new Map<string, string>();
  const add = jest.fn(async (name: string, _data: Row, opts: Row): Promise<QueuedJob> => {
    const key = opts.deduplication?.id as string | undefined;
    if (key && dedup.has(key)) return { id: dedup.get(key) };
    const id = (opts.jobId as string | undefined) ?? `job-${name}`;
    if (key) dedup.set(key, id);
    return { id };
  });
  const getJob = jest.fn(async (_id: string): Promise<unknown> => undefined);
  return { add, getJob, dedup };
}

function setup() {
  const prisma = createPrisma();
  const queue = createQueue();
  const service = new ChannelSyncService(
    prisma as unknown as PrismaService,
    { decrypt: jest.fn() } as unknown as CryptoService,
    { client: { isConfigured: true } } as unknown as ShopeeAdapter,
    {} as TikTokShopAdapter,
    {} as LazadaAdapter,
    queue as unknown as Queue,
  );
  const controller = new ChannelsController(
    prisma as unknown as PrismaService,
    {} as CryptoService,
    service,
  );
  return { prisma, queue, service, controller };
}

type Setup = ReturnType<typeof setup>;

const BUTTONS: [string, (t: Setup) => Promise<unknown>, string | null][] = [
  ['Sync orders', (t) => t.controller.syncOrders(user, SHOP), SHOP],
  ['Push stock', (t) => t.controller.pushInventory(user, SHOP), SHOP],
  ['Import listings', (t) => t.controller.importListings(user, SHOP), SHOP],
  ['Retry of a SYNC_ORDERS log', (t) => t.controller.retryLog(user, 'old-sync'), SHOP],
  ['Retry of a PUSH_INVENTORY log of a shop', (t) => t.controller.retryLog(user, 'old-push'), SHOP],
  ['Retry of a PUSH_INVENTORY log without a shop', (t) => t.controller.retryLog(user, 'old-broadcast'), null],
];

const SYNC_BUTTONS = BUTTONS.filter(([label]) => label === 'Sync orders' || label === 'Retry of a SYNC_ORDERS log');

function stall(): Promise<never> {
  return new Promise<never>(() => undefined);
}

function createdLogId(t: Setup): string {
  const created = t.prisma.logs.find((log) => String(log.id).startsWith('log-'));
  if (!created) throw new Error('No log was created');
  return created.id as string;
}

describe('Channel buttons bounded by the job queue time limit', () => {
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

  function expectFailedLog(t: Setup, logId: string) {
    expect(t.prisma.syncJobLog.updateMany).toHaveBeenCalledTimes(1);
    expect(t.prisma.syncJobLog.updateMany).toHaveBeenCalledWith({
      where: { id: logId, status: SyncJobStatus.QUEUED },
      data: { status: SyncJobStatus.FAILED, errorMessage: JOB_QUEUE_UNAVAILABLE, finishedAt: expect.any(Date) },
    });
    expect(t.prisma.logs.find((log) => log.id === logId)).toMatchObject({
      status: SyncJobStatus.FAILED,
      errorMessage: JOB_QUEUE_UNAVAILABLE,
    });
    expect(t.prisma.syncJobLog.delete).not.toHaveBeenCalled();
  }

  function expectUnavailable(err: unknown) {
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).getStatus()).toBe(503);
    expect((err as Error).message).toBe(JOB_QUEUE_UNAVAILABLE);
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

  describe.each(BUTTONS)('%s', (_label, press) => {
    it('answers 503 at 2000 ms and marks its log FAILED when the queue add stalls', async () => {
      const t = setup();
      t.queue.add.mockImplementation(stall);

      const err = await answerAfterTimeLimit(press(t));

      expectUnavailable(err);
      const logId = createdLogId(t);
      expectFailedLog(t, logId);
      expect(warn.mock.calls).toEqual([[`Could not queue job log ${logId}: timed out`]]);
      expect(error).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([
      ['an Error holding the Redis address', () => new Error(REDIS_ERROR), 'Error'],
      ['a non-Error value', () => REDIS_ERROR, 'UnknownError'],
    ])('answers 503 at once and marks its log FAILED when the queue add rejects with %s', async (_kind, thrown, name) => {
      const t = setup();
      t.queue.add.mockImplementation(async () => {
        throw thrown();
      });

      const err = await press(t).catch((e: unknown) => e);

      expectUnavailable(err);
      const logId = createdLogId(t);
      expectFailedLog(t, logId);
      expect(warn.mock.calls).toEqual([[`Could not queue job log ${logId}: ${name}`]]);
      expect(loggerOutput()).not.toMatch(/10\.1\.2\.3|ECONNREFUSED/);
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([
      ['its own job id', (logId: string) => logId],
      ['the id of another pending job', () => 'job-elsewhere'],
    ])('writes nothing more when the stalled add settles later with %s', async (_kind, idOf) => {
      const t = setup();
      let settleAdd: (job: QueuedJob) => void = () => undefined;
      t.queue.add.mockImplementation(
        () =>
          new Promise<QueuedJob>((resolve) => {
            settleAdd = resolve;
          }),
      );

      const err = await answerAfterTimeLimit(press(t));
      expectUnavailable(err);
      const logId = createdLogId(t);
      const reads = t.prisma.syncJobLog.findFirst.mock.calls.length;

      settleAdd({ id: idOf(logId) });
      await jest.advanceTimersByTimeAsync(AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS);

      expectFailedLog(t, logId);
      expect(t.prisma.syncJobLog.findFirst.mock.calls.length).toBe(reads);
      expect(t.queue.getJob).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('stays handled when the stalled add rejects after the answer', async () => {
      const t = setup();
      let failAdd: (err: unknown) => void = () => undefined;
      t.queue.add.mockImplementation(
        () =>
          new Promise<QueuedJob>((_resolve, reject) => {
            failAdd = reject;
          }),
      );

      expectUnavailable(await answerAfterTimeLimit(press(t)));
      failAdd(new Error(REDIS_ERROR));
      await jest.advanceTimersByTimeAsync(0);

      expectFailedLog(t, createdLogId(t));
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('answers its new QUEUED log as before when the queue add settles in time', async () => {
      const t = setup();

      const answer = await press(t);

      const logId = createdLogId(t);
      expect(answer).toMatchObject({ id: logId, status: SyncJobStatus.QUEUED });
      expect(t.prisma.syncJobLog.updateMany).not.toHaveBeenCalled();
      expect(t.prisma.syncJobLog.delete).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  describe.each(BUTTONS.filter(([, , shop]) => shop !== null))('%s with a pending job of the shop', (label, press) => {
    it('answers the pending log of the shop when the queue answers a duplicate in time', async () => {
      const t = setup();
      const jobType =
        label === 'Import listings'
          ? 'IMPORT_LISTINGS'
          : label === 'Sync orders' || label.includes('SYNC_ORDERS')
            ? 'SYNC_ORDERS'
            : 'PUSH_INVENTORY';
      t.prisma.logs.push({
        id: 'pending-job',
        organizationId: ORG,
        channelConnectionId: SHOP,
        jobType,
        status: SyncJobStatus.RUNNING,
      });
      t.queue.add.mockImplementation(async () => ({ id: 'pending-job' }));

      const answer = await press(t);

      expect(answer).toMatchObject({ id: 'pending-job', jobType });
      expect(t.prisma.syncJobLog.updateMany).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  describe.each(SYNC_BUTTONS)('%s with a delayed pending sync', (_label, press) => {
    it.each(['getJob', 'promote'])('answers the pending log 2000 ms later when %s stalls', async (stalled) => {
      const t = setup();
      t.prisma.logs.push({
        id: 'pending-sync',
        organizationId: ORG,
        channelConnectionId: SHOP,
        jobType: 'SYNC_ORDERS',
        status: SyncJobStatus.QUEUED,
      });
      t.queue.dedup.set(orderSyncDeduplicationId(SHOP), 'pending-sync');
      t.queue.getJob.mockImplementation(async (id: string) => {
        if (stalled === 'getJob') return stall();
        return { id, isDelayed: jest.fn(async () => true), promote: jest.fn(stall) };
      });

      const answer = await answerAfterTimeLimit(press(t));

      expect(answer).toMatchObject({ id: 'pending-sync', status: SyncJobStatus.QUEUED });
      expect(t.prisma.syncJobLog.delete).toHaveBeenCalledTimes(1);
      expect(t.prisma.syncJobLog.updateMany).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([[`Pending order sync of connection ${SHOP} could not be started now: timed out`]]);
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it('queues a new sync when the FAILED log of a stalled Sync orders is retried with the queue back', async () => {
    const t = setup();
    t.queue.add.mockImplementationOnce(stall);
    expectUnavailable(await answerAfterTimeLimit(t.controller.syncOrders(user, SHOP)));
    const failedId = createdLogId(t);

    const answer = await t.controller.retryLog(user, failedId);

    expect(answer).toMatchObject({ jobType: 'SYNC_ORDERS', status: SyncJobStatus.QUEUED });
    expect((answer as Row).id).not.toBe(failedId);
    expect(t.queue.add).toHaveBeenLastCalledWith(
      'sync-orders',
      { logId: (answer as Row).id, organizationId: ORG, channelConnectionId: SHOP },
      expect.objectContaining({ jobId: (answer as Row).id }),
    );
    expect(t.prisma.logs.find((log) => log.id === failedId)).toMatchObject({ status: SyncJobStatus.FAILED });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('answers 503 and logs only the error name when the FAILED write itself fails', async () => {
    const t = setup();
    t.queue.add.mockImplementation(stall);
    t.prisma.syncJobLog.updateMany.mockImplementation(async () => {
      throw new Prisma.PrismaClientKnownRequestError(`Record for ${BUYER} not found`, {
        code: 'P2025',
        clientVersion: 'test',
      });
    });

    const err = await answerAfterTimeLimit(t.controller.syncOrders(user, SHOP));

    expectUnavailable(err);
    const logId = createdLogId(t);
    expect(error.mock.calls).toEqual([[`Could not record the failure of job log ${logId}: PrismaClientKnownRequestError`]]);
    expect(loggerOutput()).not.toContain(BUYER);
    expect(jest.getTimerCount()).toBe(0);
  });

  describe('Simulate webhook', () => {
    function expectFailedEvent(t: Setup) {
      expect(t.prisma.webhookEvent.updateMany).toHaveBeenCalledTimes(1);
      expect(t.prisma.webhookEvent.updateMany).toHaveBeenCalledWith({
        where: { id: 'evt-1', status: WebhookStatus.PENDING },
        data: { status: WebhookStatus.FAILED, errorMessage: JOB_QUEUE_UNAVAILABLE },
      });
      expect(t.prisma.events[0]).toMatchObject({ status: WebhookStatus.FAILED, errorMessage: JOB_QUEUE_UNAVAILABLE });
    }

    it('answers 503 at 2000 ms and marks the event FAILED when the queue add stalls', async () => {
      const t = setup();
      t.queue.add.mockImplementation(stall);

      const err = await answerAfterTimeLimit(t.controller.simulateWebhook(user, SANDBOX));

      expectUnavailable(err);
      expectFailedEvent(t);
      expect(warn.mock.calls).toEqual([['Could not queue webhook event evt-1: timed out']]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([
      ['an Error holding the Redis address', () => new Error(REDIS_ERROR), 'Error'],
      ['a non-Error value', () => REDIS_ERROR, 'UnknownError'],
    ])('answers 503 at once and marks the event FAILED when the queue add rejects with %s', async (_kind, thrown, name) => {
      const t = setup();
      t.queue.add.mockImplementation(async () => {
        throw thrown();
      });

      const err = await t.controller.simulateWebhook(user, SANDBOX).catch((e: unknown) => e);

      expectUnavailable(err);
      expectFailedEvent(t);
      expect(warn.mock.calls).toEqual([[`Could not queue webhook event evt-1: ${name}`]]);
      expect(loggerOutput()).not.toMatch(/10\.1\.2\.3|ECONNREFUSED/);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('answers as before when the queue add settles in time', async () => {
      const t = setup();

      const answer = await t.controller.simulateWebhook(user, SANDBOX);

      expect(answer).toEqual({ queued: true, webhookEventId: 'evt-1', externalEventId: expect.any(String) });
      expect(t.queue.add).toHaveBeenCalledWith('process-webhook', { webhookEventId: 'evt-1' }, expect.anything());
      expect(t.prisma.webhookEvent.updateMany).not.toHaveBeenCalled();
      expect(t.prisma.events[0]).toMatchObject({ status: WebhookStatus.PENDING });
      expect(warn).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it('keeps the scheduled tick on its own error line and writes no FAILED log when its add rejects', async () => {
    const t = setup();
    t.queue.add.mockImplementation(async () => {
      throw new Error(REDIS_ERROR);
    });

    await t.service.enqueueScheduledOrderSyncs();

    expect(t.queue.add).toHaveBeenCalledTimes(1);
    expect(t.prisma.syncJobLog.updateMany).not.toHaveBeenCalled();
    expect(error.mock.calls).toEqual([[`Scheduled order sync of connection ${SHOP} could not be queued: Error`]]);
    expect(warn).not.toHaveBeenCalled();
    expect(loggerOutput()).not.toMatch(/10\.1\.2\.3|ECONNREFUSED/);
  });
});
