import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue, UnrecoverableError } from 'bullmq';
import {
  ConnectionStatus,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  SalesChannel,
  SyncJobStatus,
  WebhookStatus,
} from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { createWithOrderCode } from '../orders/order-code';
import { lockOrder, markStockUntracked, moveOrderStock } from '../orders/order-stock';
import { CryptoService } from './crypto.service';
import {
  IChannelAdapter,
  NormalizedExternalOrder,
  StockPushFailure,
} from './adapters/channel-adapter.interface';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { oneLine } from './adapters/shopee-values';
import {
  TikTokShopAdapter,
  tiktokOrderStatusChange,
  tiktokSellerDeauthorization,
  tiktokUpcomingAuthorizationExpiration,
  tiktokWebhookTimestamp,
} from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';

export const CHANNEL_SYNC_QUEUE = 'channel-sync';
export const SIMULATED_CONNECTION_KEY = 'simulatedConnectionId';
const SIMULATED_WEBHOOK_SANDBOX_ONLY = 'Simulated webhooks are only available for sandbox connections';
export const ORDER_SYNC_MAX_LOOKBACK_MS = 15 * 24 * 60 * 60_000;
export const ORDER_SYNC_OVERLAP_MS = 10 * 60_000;
export const ORDER_SYNC_SPREAD_MS = 5 * 60_000;

const LIST_CAP = 20;

export function orderSyncDeduplicationId(channelConnectionId: string): string {
  return `sync-orders-${channelConnectionId}`;
}

export function scheduledOrderSyncDelay(index: number, count: number): number {
  return Math.floor((index * ORDER_SYNC_SPREAD_MS) / count);
}

export function listingImportDeduplicationId(channelConnectionId: string): string {
  return `import-listings-${channelConnectionId}`;
}

export function webhookProcessingDeduplicationId(webhookEventId: string): string {
  return `process-webhook-${webhookEventId}`;
}

export const WEBHOOK_REQUEUE_AFTER_MS = 5 * 60_000;
export const WEBHOOK_REQUEUE_PAGE_SIZE = 500;

export function pushInventoryDeduplicationId(channelConnectionId: string): string {
  return `push-inventory-${channelConnectionId}`;
}

export const AUTO_PUSH_INVENTORY_JOB = 'auto-push-inventory';
export const AUTO_PUSH_CHANNELS: readonly SalesChannel[] = [SalesChannel.SHOPEE, SalesChannel.TIKTOK_SHOP];
export const AUTO_PUSH_DELAY_MS = 60_000;
export const AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS = 2_000;
export const JOB_QUEUE_UNAVAILABLE = 'Job queue is unavailable. Try again in a minute.';
export const TIKTOK_EXPIRATION_TIME_INVALID = 'TikTok Shop authorization expiration time is missing or not valid';
export const TIKTOK_WEBHOOK_OLDER_THAN_AUTHORIZATION = 'Webhook is older than the last TikTok Shop authorization';

export function tiktokWebhookOlderThanAuthorization(payload: unknown, lastAuthorizedAt: Date | null): boolean {
  if (lastAuthorizedAt === null) return false;
  const seconds = tiktokWebhookTimestamp(payload);
  return seconds !== null && seconds < Math.floor(lastAuthorizedAt.getTime() / 1000);
}

export function autoPushInventoryDeduplicationId(channelConnectionId: string): string {
  return `auto-push-inventory-${channelConnectionId}`;
}

class ScheduleTimedOut extends Error {}

const SCHEDULE_FAILURE = 'Automatic stock push could not be scheduled';

function scheduleFailureReason(err: unknown): string {
  if (err instanceof ScheduleTimedOut) return 'timed out';
  if (err instanceof Error) return err.name || 'Error';
  return 'UnknownError';
}

export function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

const ERROR_TEXT_MAX = 300;
const MESSAGE_SAFE_ERRORS = new Set(['Error', 'ShopeeApiError', 'TikTokApiError', 'UnrecoverableError']);

// Prisma messages quote the query arguments (recipient name, phone, address), so only their name and code are kept.
export function safeErrorText(err: unknown): string {
  if (!(err instanceof Error)) return 'Unknown error';
  if (MESSAGE_SAFE_ERRORS.has(err.name)) {
    const message = oneLine(err.message);
    return message ? message.slice(0, ERROR_TEXT_MAX) : 'Unknown error';
  }
  if (err.name.startsWith('PrismaClient')) {
    const name = oneLine(err.name);
    const rawCode = (err as { code?: unknown }).code;
    const code = typeof rawCode === 'string' ? oneLine(rawCode) : '';
    return code ? `Database error ${name} ${code}` : `Database error ${name}`;
  }
  return oneLine(err.name) || 'Unknown error';
}

// BullMQ keeps a thrown error's message and stack in Redis, so jobs hand it only the safe text.
export function safeJobError(err: unknown): Error {
  return err instanceof UnrecoverableError ? err : new Error(safeErrorText(err));
}

function errorName(err: unknown): string {
  return oneLine(err instanceof Error ? err.name || 'Error' : 'UnknownError');
}

// A failure record that cannot be written must not replace the job's own safe error.
export async function recordJobFailure(logger: Logger, subject: string, write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
  } catch (err) {
    logger.error(`Could not record the failure of ${subject}: ${errorName(err)}`);
  }
}

export type IngestResult =
  | { kind: 'created'; movedVariantIds: string[] }
  | { kind: 'updated'; movedVariantIds: string[] }
  | { kind: 'unchanged' }
  | { kind: 'unmapped'; skus: string[] };

interface ResolvedItem {
  variantId: string;
  sku: string;
  productName: string;
  variantName: string;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
}

function uniqueInOrder(values: string[]): string[] {
  return [...new Set(values)];
}

export function capList(values: string[]): string {
  const shown = values.slice(0, LIST_CAP).join(', ');
  const rest = values.length - LIST_CAP;
  return rest > 0 ? `${shown} (+${rest} more)` : shown;
}

function unmappedMessage(skus: string[], orderNumbers: string[]): string {
  return (
    `${orderNumbers.length} order(s) not imported. Unmapped SKUs: ${capList(uniqueInOrder(skus))}. ` +
    `Orders: ${capList(orderNumbers)}. Map or import these SKUs; the next sync imports the orders.`
  );
}

export function listingImportRefusal(conn: {
  channel: SalesChannel;
  isSandbox: boolean;
  status: ConnectionStatus;
}): string | null {
  const importable = conn.channel === SalesChannel.SHOPEE || conn.channel === SalesChannel.TIKTOK_SHOP;
  if (!importable || conn.isSandbox) return 'Import listings needs a live Shopee or TikTok shop';
  if (conn.status === ConnectionStatus.EXPIRED) return 'Shop authorization expired. Reconnect the shop.';
  if (conn.status !== ConnectionStatus.CONNECTED) return 'Shop is disconnected.';
  return null;
}

function connectionRefusal(conn: { status: ConnectionStatus } | null): string | null {
  if (!conn) return 'Channel connection not found';
  if (conn.status === ConnectionStatus.EXPIRED) return 'Shop authorization expired. Reconnect the shop.';
  if (conn.status !== ConnectionStatus.CONNECTED) return 'Shop is disconnected.';
  return null;
}

function stockRefuser(channel: SalesChannel): string {
  return channel === SalesChannel.TIKTOK_SHOP ? 'TikTok Shop' : 'Shopee';
}

function availableStock(levels: { onHand: number; reserved: number }[]): number {
  const onHand = levels.reduce((sum, level) => sum + level.onHand, 0);
  const reserved = levels.reduce((sum, level) => sum + level.reserved, 0);
  return Math.max(0, onHand - reserved);
}

interface PushTally {
  total: number;
  failed: StockPushFailure[];
}

function isUsablePhone(phone: string | null | undefined): phone is string {
  return !!phone && phone.trim() !== '' && !phone.includes('*');
}

const FILLABLE_ORDER_FIELDS = [
  'recipientName',
  'recipientPhone',
  'shippingAddress',
  'provinceName',
  'districtName',
  'wardName',
  'trackingNumber',
] as const;
type FillableOrderField = (typeof FILLABLE_ORDER_FIELDS)[number];
type EmptyFieldFill = Partial<Record<FillableOrderField, string>>;

function isBlank(value: string | null | undefined): boolean {
  return value === null || value === undefined || value.trim() === '';
}

// A later sync fills an existing order's empty recipient and tracking number and never
// replaces a value the order already holds (TikTok hides the recipient until the order leaves ON_HOLD).
function emptyFieldFill(
  order: { [K in FillableOrderField]?: string | null },
  ext: NormalizedExternalOrder,
): EmptyFieldFill {
  const fill: EmptyFieldFill = {};
  for (const field of FILLABLE_ORDER_FIELDS) {
    const value = ext[field];
    if (value !== undefined && !isBlank(value) && isBlank(order[field])) fill[field] = value;
  }
  return fill;
}

@Injectable()
export class ChannelSyncService {
  private readonly logger = new Logger(ChannelSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly shopeeAdapter: ShopeeAdapter,
    private readonly tiktokAdapter: TikTokShopAdapter,
    private readonly lazadaAdapter: LazadaAdapter,
    @InjectQueue(CHANNEL_SYNC_QUEUE) private readonly syncQueue: Queue,
  ) {}

  getAdapter(channel: SalesChannel): IChannelAdapter {
    if (channel === SalesChannel.SHOPEE) return this.shopeeAdapter;
    if (channel === SalesChannel.TIKTOK_SHOP) return this.tiktokAdapter;
    if (channel === SalesChannel.LAZADA) return this.lazadaAdapter;
    throw new BadRequestException(`Unsupported marketplace adapter: ${channel}`);
  }

  async enqueueOrderSync(organizationId: string, channelConnectionId: string, scheduledDelayMs?: number) {
    const log = await this.prisma.syncJobLog.create({
      data: {
        organizationId,
        channelConnectionId,
        jobType: 'SYNC_ORDERS',
        status: SyncJobStatus.QUEUED,
        summary: 'Queued order sync from marketplace',
      },
    });

    const add = () =>
      this.syncQueue.add(
        'sync-orders',
        { logId: log.id, organizationId, channelConnectionId },
        {
          jobId: log.id,
          deduplication: { id: orderSyncDeduplicationId(channelConnectionId) },
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: true,
          removeOnFail: 20,
          ...(scheduledDelayMs !== undefined && scheduledDelayMs > 0 ? { delay: scheduledDelayMs } : {}),
        },
      );
    const job =
      scheduledDelayMs === undefined
        ? await this.queueWithinTimeLimit(`job log ${log.id}`, add, () => this.failUnqueuedLog(log.id))
        : await add();

    if (job.id === log.id) return log;

    // The queue kept the pending sync of this shop and answered with its id instead of adding a job.
    await this.prisma.syncJobLog.delete({ where: { id: log.id } });
    if (scheduledDelayMs === undefined && job.id) await this.startPendingOrderSyncNow(channelConnectionId, job.id);
    return this.prisma.syncJobLog.findFirst({ where: { id: job.id, organizationId } });
  }

  private async startPendingOrderSyncNow(channelConnectionId: string, jobId: string): Promise<void> {
    const failure = `Pending order sync of connection ${channelConnectionId} could not be started now`;
    await this.withTimeLimit(async (expired) => {
      try {
        const pending = await this.syncQueue.getJob(jobId);
        if (pending && !expired() && (await pending.isDelayed()) && !expired()) await pending.promote();
      } catch (err) {
        if (expired()) return;
        const name = err instanceof Error ? err.name : 'UnknownError';
        this.logger.warn(`${failure}: ${name}`);
      }
    }, failure);
  }

  async enqueueScheduledOrderSyncs(): Promise<void> {
    if (!this.shopeeAdapter.client.isConfigured) return;
    await this.enqueueScheduledShopSyncs(SalesChannel.SHOPEE);
  }

  async enqueueScheduledTikTokOrderSyncs(): Promise<void> {
    if (!this.tiktokAdapter.client.isConfigured) return;
    await this.enqueueScheduledShopSyncs(SalesChannel.TIKTOK_SHOP);
  }

  private async enqueueScheduledShopSyncs(channel: SalesChannel): Promise<void> {
    const connections = await this.prisma.channelConnection.findMany({
      where: { channel, isSandbox: false, status: ConnectionStatus.CONNECTED },
      select: { id: true, organizationId: true },
      orderBy: { id: 'asc' },
    });

    for (const [index, conn] of connections.entries()) {
      try {
        await this.enqueueOrderSync(conn.organizationId, conn.id, scheduledOrderSyncDelay(index, connections.length));
      } catch (err) {
        const name = err instanceof Error ? err.name : 'UnknownError';
        this.logger.error(`Scheduled order sync of connection ${conn.id} could not be queued: ${name}`);
      }
    }
  }

  async enqueueListingImport(
    organizationId: string,
    conn: { id: string; channel: SalesChannel; isSandbox: boolean; status: ConnectionStatus },
  ) {
    const refusal = listingImportRefusal(conn);
    if (refusal) throw new BadRequestException(refusal);

    const pending = await this.prisma.syncJobLog.findFirst({
      where: {
        organizationId,
        channelConnectionId: conn.id,
        jobType: 'IMPORT_LISTINGS',
        status: { in: [SyncJobStatus.QUEUED, SyncJobStatus.RUNNING] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (pending) return pending;

    const log = await this.prisma.syncJobLog.create({
      data: {
        organizationId,
        channelConnectionId: conn.id,
        jobType: 'IMPORT_LISTINGS',
        status: SyncJobStatus.QUEUED,
        summary: 'Queued listing import from marketplace',
      },
    });

    const job = await this.queueWithinTimeLimit(
      `job log ${log.id}`,
      () =>
        this.syncQueue.add(
          'import-listings',
          { logId: log.id, organizationId, channelConnectionId: conn.id },
          {
            jobId: log.id,
            deduplication: { id: listingImportDeduplicationId(conn.id) },
            attempts: 3,
            backoff: { type: 'exponential', delay: 2000 },
            removeOnComplete: true,
            removeOnFail: 20,
          },
        ),
      () => this.failUnqueuedLog(log.id),
    );

    if (job.id === log.id) return log;

    // The queue kept the pending import of this shop and answered with its id instead of adding a job.
    await this.prisma.syncJobLog.delete({ where: { id: log.id } });
    return this.prisma.syncJobLog.findFirst({
      where: { id: job.id, organizationId, jobType: 'IMPORT_LISTINGS' },
    });
  }

  async enqueueInventoryPush(organizationId: string, channelConnectionId?: string, variantId?: string) {
    return this.createInventoryPush(organizationId, channelConnectionId, variantId, true);
  }

  private async createInventoryPush(
    organizationId: string,
    channelConnectionId: string | undefined,
    variantId: string | undefined,
    bounded: boolean,
  ) {
    const log = await this.prisma.syncJobLog.create({
      data: {
        organizationId,
        channelConnectionId: channelConnectionId ?? null,
        jobType: 'PUSH_INVENTORY',
        status: SyncJobStatus.QUEUED,
        summary: variantId
          ? `Queued stock broadcast for variant ${variantId}`
          : 'Queued full catalog stock push',
        payload: { variantId },
      },
    });

    const options = {
      jobId: log.id,
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: true,
      removeOnFail: 20,
    };
    const add = () =>
      channelConnectionId
        ? this.syncQueue.add(
            'push-inventory',
            { logId: log.id, organizationId, channelConnectionId },
            { ...options, deduplication: { id: pushInventoryDeduplicationId(channelConnectionId) } },
          )
        : this.syncQueue.add('push-inventory', { logId: log.id, organizationId, variantId }, options);
    const job = bounded
      ? await this.queueWithinTimeLimit(`job log ${log.id}`, add, () => this.failUnqueuedLog(log.id))
      : await add();

    if (job.id === log.id) return log;

    // The queue kept the pending push of this shop and answered with its id instead of adding a job.
    await this.prisma.syncJobLog.delete({ where: { id: log.id } });
    return this.prisma.syncJobLog.findFirst({
      where: { id: job.id, organizationId, jobType: 'PUSH_INVENTORY' },
    });
  }

  async scheduleAutomaticStockPush(organizationId: string, variantIds: string[]): Promise<void> {
    const ids = [...new Set(variantIds)];
    if (ids.length === 0) return;

    await this.withTimeLimit(async (expired) => {
      const shops = await this.prisma.channelConnection.findMany({
        where: {
          organizationId,
          channel: { in: [...AUTO_PUSH_CHANNELS] },
          isSandbox: false,
          status: ConnectionStatus.CONNECTED,
          autoPushStock: true,
          listings: { some: { variantId: { in: ids }, variant: { product: { organizationId } } } },
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      for (const shop of shops) {
        if (expired()) return;
        await this.addAutomaticStockPush(organizationId, shop.id);
      }
    }, SCHEDULE_FAILURE);
  }

  async scheduleShopAutomaticStockPush(organizationId: string, channelConnectionId: string): Promise<void> {
    await this.withTimeLimit(() => this.addAutomaticStockPush(organizationId, channelConnectionId), SCHEDULE_FAILURE);
  }

  async queueStockAdjustmentBroadcast(organizationId: string, variantId: string): Promise<void> {
    await this.withTimeLimit(async () => {
      await this.createInventoryPush(organizationId, undefined, variantId, false);
    }, 'Stock broadcast could not be queued');
  }

  // No jobId: with keepLastIfActive BullMQ stores an add made while the job runs and queues it when that job ends.
  private async addAutomaticStockPush(organizationId: string, channelConnectionId: string): Promise<void> {
    await this.syncQueue.add(
      AUTO_PUSH_INVENTORY_JOB,
      { organizationId, channelConnectionId },
      {
        delay: AUTO_PUSH_DELAY_MS,
        deduplication: { id: autoPushInventoryDeduplicationId(channelConnectionId), keepLastIfActive: true },
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: 20,
      },
    );
  }

  private async withTimeLimit(work: (expired: () => boolean) => Promise<void>, failure: string): Promise<void> {
    try {
      await this.raceTimeLimit(work);
    } catch (err) {
      this.logger.warn(`${failure}: ${scheduleFailureReason(err)}`);
    }
  }

  // The queue connection is not blocking, so while Redis is down an add waits through ioredis retries.
  private async raceTimeLimit<T>(work: (expired: () => boolean) => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const timeLimit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new ScheduleTimedOut());
      }, AUTO_PUSH_SCHEDULE_TIME_LIMIT_MS);
    });
    try {
      return await Promise.race([work(() => timedOut), timeLimit]);
    } finally {
      clearTimeout(timer);
    }
  }

  // A late add settles into the finished race: its job runs on the FAILED record and nothing else reads it.
  private async queueWithinTimeLimit<T>(
    subject: string,
    add: () => Promise<T>,
    recordFailure: () => Promise<unknown>,
  ): Promise<T> {
    try {
      return await this.raceTimeLimit(() => add());
    } catch (err) {
      this.logger.warn(`Could not queue ${subject}: ${scheduleFailureReason(err)}`);
      await recordJobFailure(this.logger, subject, recordFailure);
      throw new ServiceUnavailableException(JOB_QUEUE_UNAVAILABLE);
    }
  }

  private failUnqueuedLog(logId: string) {
    return this.prisma.syncJobLog.updateMany({
      where: { id: logId, status: SyncJobStatus.QUEUED },
      data: { status: SyncJobStatus.FAILED, errorMessage: JOB_QUEUE_UNAVAILABLE, finishedAt: new Date() },
    });
  }

  // Simple-mode deduplication holds the id while the event's job waits or runs, so a requeue never adds a second job.
  async enqueueWebhookProcessing(webhookEventId: string) {
    await this.syncQueue.add(
      'process-webhook',
      { webhookEventId },
      {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: true,
        removeOnFail: 20,
        deduplication: { id: webhookProcessingDeduplicationId(webhookEventId) },
      },
    );
  }

  // An event whose add fails or times out stays PENDING and is queued again by requeuePendingWebhookEvents.
  async queueReceivedWebhook(webhookEventId: string): Promise<void> {
    await this.withTimeLimit(
      () => this.enqueueWebhookProcessing(webhookEventId),
      `Could not queue webhook event ${webhookEventId}`,
    );
  }

  async requeuePendingWebhookEvents(): Promise<void> {
    const cutoff = new Date(Date.now() - WEBHOOK_REQUEUE_AFTER_MS);
    let lastId: string | undefined;
    for (;;) {
      let page: { id: string }[];
      try {
        page = await this.prisma.webhookEvent.findMany({
          where: {
            status: WebhookStatus.PENDING,
            createdAt: { lte: cutoff },
            ...(lastId ? { id: { gt: lastId } } : {}),
          },
          select: { id: true },
          orderBy: { id: 'asc' },
          take: WEBHOOK_REQUEUE_PAGE_SIZE,
        });
      } catch (err) {
        this.logger.error(`Pending webhook events could not be read: ${errorName(err)}`);
        return;
      }
      for (const event of page) {
        try {
          await this.enqueueWebhookProcessing(event.id);
        } catch (err) {
          this.logger.error(`Pending webhook event ${event.id} could not be queued again: ${errorName(err)}`);
          return;
        }
      }
      if (page.length < WEBHOOK_REQUEUE_PAGE_SIZE) return;
      lastId = page[page.length - 1].id;
    }
  }

  async enqueueSimulatedWebhook(webhookEventId: string): Promise<void> {
    await this.queueWithinTimeLimit(
      `webhook event ${webhookEventId}`,
      () => this.enqueueWebhookProcessing(webhookEventId),
      () =>
        this.prisma.webhookEvent.updateMany({
          where: { id: webhookEventId, status: WebhookStatus.PENDING },
          data: { status: WebhookStatus.FAILED, errorMessage: JOB_QUEUE_UNAVAILABLE },
        }),
    );
  }

  async executeOrderSync(logId: string, channelConnectionId: string) {
    await this.prisma.syncJobLog.update({
      where: { id: logId },
      data: { status: SyncJobStatus.RUNNING, startedAt: new Date() },
    });

    const movedVariantIds: string[] = [];
    let organizationId: string | undefined;
    try {
      const conn = await this.prisma.channelConnection.findUniqueOrThrow({
        where: { id: channelConnectionId },
      });
      organizationId = conn.organizationId;
      if (conn.status !== ConnectionStatus.CONNECTED) {
        await this.prisma.syncJobLog.update({
          where: { id: logId },
          data: {
            status: SyncJobStatus.FAILED,
            errorMessage:
              conn.status === ConnectionStatus.EXPIRED
                ? 'Shop authorization expired. Reconnect the shop.'
                : 'Shop is disconnected.',
            finishedAt: new Date(),
          },
        });
        return;
      }

      const adapter = this.getAdapter(conn.channel);
      const accessToken = conn.accessTokenEnc ? this.crypto.decrypt(conn.accessTokenEnc) : '';
      const syncStartedAt = new Date();
      // The shop's first sync imports orders whose stock Import listings already took from Shopee's available stock.
      const trackStock = conn.lastSyncedAt !== null;
      const floor = syncStartedAt.getTime() - ORDER_SYNC_MAX_LOOKBACK_MS;
      const since = new Date(
        conn.lastSyncedAt ? Math.max(conn.lastSyncedAt.getTime() - ORDER_SYNC_OVERLAP_MS, floor) : floor,
      );
      const externalOrders = await adapter.fetchRecentOrders(accessToken, conn.shopId, conn.isSandbox, since);

      let imported = 0;
      let updated = 0;
      let unchanged = 0;
      const heldSkus: string[] = [];
      const heldOrders: string[] = [];
      for (const ext of externalOrders) {
        const result = await this.ingestNormalizedOrder(conn.organizationId, conn.id, ext, trackStock);
        if (result.kind === 'created' || result.kind === 'updated') movedVariantIds.push(...result.movedVariantIds);
        if (result.kind === 'created') imported++;
        else if (result.kind === 'updated') updated++;
        else if (result.kind === 'unchanged') unchanged++;
        else {
          heldSkus.push(...result.skus);
          heldOrders.push(ext.externalOrderId);
        }
      }

      const summary = `Imported ${imported} order(s), updated ${updated}, unchanged ${unchanged}`;
      if (heldOrders.length === 0) {
        await this.prisma.channelConnection.update({
          where: { id: conn.id },
          data: { lastSyncedAt: syncStartedAt },
        });
        await this.prisma.syncJobLog.update({
          where: { id: logId },
          data: { status: SyncJobStatus.COMPLETED, summary, finishedAt: new Date() },
        });
        return;
      }

      this.logger.warn(`Order sync ${logId}: ${heldOrders.length} order(s) not imported for unmapped SKUs`);
      await this.prisma.syncJobLog.update({
        where: { id: logId },
        data: {
          status: SyncJobStatus.FAILED,
          summary: `${summary}, not imported ${heldOrders.length}`,
          errorMessage: unmappedMessage(heldSkus, heldOrders),
          finishedAt: new Date(),
        },
      });
    } catch (err) {
      const errorMessage = safeErrorText(err);
      this.logger.error(`Order sync failed (${logId}): ${errorMessage}`);
      await recordJobFailure(this.logger, `job log ${logId}`, () =>
        this.prisma.syncJobLog.update({
          where: { id: logId },
          data: {
            status: SyncJobStatus.FAILED,
            errorMessage,
            finishedAt: new Date(),
          },
        }),
      );
      throw safeJobError(err);
    } finally {
      // Orders saved before a failure stay saved, and a retry finds them unchanged, so they are pushed now.
      if (organizationId && movedVariantIds.length > 0) {
        await this.scheduleAutomaticStockPush(organizationId, movedVariantIds);
      }
    }
  }

  async executeInventoryPush(logId: string, organizationId: string, channelConnectionId?: string, variantId?: string) {
    await this.prisma.syncJobLog.update({
      where: { id: logId },
      data: { status: SyncJobStatus.RUNNING, startedAt: new Date() },
    });

    try {
      if (channelConnectionId) await this.pushShopStock(logId, organizationId, channelConnectionId);
      else await this.broadcastSandboxStock(logId, organizationId, variantId);
    } catch (err) {
      const errorMessage = safeErrorText(err);
      this.logger.error(`Inventory push failed (${logId}): ${errorMessage}`);
      await recordJobFailure(this.logger, `job log ${logId}`, () =>
        this.prisma.syncJobLog.update({
          where: { id: logId },
          data: {
            status: SyncJobStatus.FAILED,
            errorMessage,
            finishedAt: new Date(),
          },
        }),
      );
      throw safeJobError(err);
    }
  }

  private async pushShopStock(logId: string, organizationId: string, channelConnectionId: string) {
    const conn = await this.prisma.channelConnection.findFirst({ where: { id: channelConnectionId, organizationId } });
    const refusal = connectionRefusal(conn);
    if (!conn || refusal) {
      await this.prisma.syncJobLog.update({
        where: { id: logId },
        data: { status: SyncJobStatus.FAILED, errorMessage: refusal, finishedAt: new Date() },
      });
      return;
    }

    const listings = await this.prisma.channelListing.findMany({
      where: { channelConnectionId: conn.id, variant: { product: { organizationId } } },
      include: { variant: { include: { inventoryLevels: { where: { warehouse: { organizationId } } } } } },
      orderBy: { createdAt: 'asc' },
    });

    const tally = await this.pushListings(conn, listings);
    await this.finishPush(logId, tally, false, conn.channel);
  }

  // Without the marketplace's credentials a push only simulates, so listings would be marked pushed with nothing sent.
  private autoPushConfigured(channel: SalesChannel): boolean {
    if (channel === SalesChannel.SHOPEE) return this.shopeeAdapter.client.isConfigured;
    if (channel === SalesChannel.TIKTOK_SHOP) return this.tiktokAdapter.client.isConfigured;
    return false;
  }

  async executeAutomaticStockPush(organizationId: string, channelConnectionId: string): Promise<void> {
    let logId: string | undefined;
    try {
      const conn = await this.prisma.channelConnection.findFirst({ where: { id: channelConnectionId, organizationId } });
      if (
        !conn ||
        !AUTO_PUSH_CHANNELS.includes(conn.channel) ||
        !conn.autoPushStock ||
        conn.isSandbox ||
        conn.status !== ConnectionStatus.CONNECTED ||
        !this.autoPushConfigured(conn.channel)
      ) {
        return;
      }

      const listings = await this.prisma.channelListing.findMany({
        where: { channelConnectionId: conn.id, variant: { product: { organizationId } } },
        include: { variant: { include: { inventoryLevels: { where: { warehouse: { organizationId } } } } } },
        orderBy: { createdAt: 'asc' },
      });
      const changed = listings.filter(
        (listing) =>
          listing.lastPushedStock === null ||
          listing.lastPushedStock !== availableStock(listing.variant.inventoryLevels),
      );
      if (changed.length === 0) return;

      const log = await this.prisma.syncJobLog.create({
        data: {
          organizationId,
          channelConnectionId: conn.id,
          jobType: 'PUSH_INVENTORY',
          status: SyncJobStatus.RUNNING,
          summary: `Automatic stock push of ${changed.length} changed listing(s)`,
          payload: { automatic: true },
          startedAt: new Date(),
        },
      });
      logId = log.id;

      const tally = await this.pushListings(conn, changed);
      await this.finishPush(log.id, tally, true, conn.channel);
    } catch (err) {
      const errorMessage = safeErrorText(err);
      this.logger.error(`Automatic stock push of connection ${channelConnectionId} failed: ${errorMessage}`);
      const failedLogId = logId;
      if (failedLogId) {
        await recordJobFailure(this.logger, `job log ${failedLogId}`, () =>
          this.prisma.syncJobLog.update({
            where: { id: failedLogId },
            data: { status: SyncJobStatus.FAILED, errorMessage, finishedAt: new Date() },
          }),
        );
      }
      throw safeJobError(err);
    }
  }

  // Stock adjustments reach sandbox shops only; a live shop gets stock from Push stock and,
  // with Auto push stock on, from the automatic push.
  private async broadcastSandboxStock(logId: string, organizationId: string, variantId?: string) {
    const listings = await this.prisma.channelListing.findMany({
      where: {
        ...(variantId ? { variantId } : {}),
        channelConnection: { organizationId, isSandbox: true, status: ConnectionStatus.CONNECTED },
        variant: { product: { organizationId } },
      },
      include: {
        channelConnection: true,
        variant: { include: { inventoryLevels: { where: { warehouse: { organizationId } } } } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const byConn = new Map<string, typeof listings>();
    for (const listing of listings) {
      const list = byConn.get(listing.channelConnectionId) ?? [];
      list.push(listing);
      byConn.set(listing.channelConnectionId, list);
    }

    const tally: PushTally = { total: 0, failed: [] };
    for (const connListings of byConn.values()) {
      const result = await this.pushListings(connListings[0].channelConnection, connListings);
      tally.total += result.total;
      tally.failed.push(...result.failed);
    }
    await this.finishPush(logId, tally);
  }

  private async pushListings(
    conn: { channel: SalesChannel; shopId: string; isSandbox: boolean; accessTokenEnc: string | null },
    listings: {
      id: string;
      externalItemId: string;
      externalModelId: string | null;
      externalSku: string;
      variant: { inventoryLevels: { onHand: number; reserved: number }[] };
    }[],
  ): Promise<PushTally> {
    if (listings.length === 0) return { total: 0, failed: [] };

    const items = listings.map((listing) => ({
      listingId: listing.id,
      externalItemId: listing.externalItemId,
      externalModelId: listing.externalModelId,
      externalSku: listing.externalSku,
      availableStock: availableStock(listing.variant.inventoryLevels),
    }));
    const adapter = this.getAdapter(conn.channel);
    const accessToken = conn.accessTokenEnc ? this.crypto.decrypt(conn.accessTokenEnc) : '';
    const result = await adapter.pushInventory(accessToken, conn.shopId, items, conn.isSandbox);

    const failed = result.failed ?? [];
    const refused = new Set(failed.map((failure) => failure.externalSku));
    const pushedAt = new Date();
    for (const item of items) {
      if (refused.has(item.externalSku)) continue;
      await this.prisma.channelListing.update({
        where: { id: item.listingId },
        data: { lastPushedStock: item.availableStock, lastPushedAt: pushedAt },
      });
    }
    return { total: items.length, failed };
  }

  private async finishPush(
    logId: string,
    tally: PushTally,
    automatic = false,
    channel: SalesChannel = SalesChannel.SHOPEE,
  ) {
    const pushed = automatic ? 'Automatic push: pushed' : 'Pushed';
    if (tally.failed.length === 0) {
      await this.prisma.syncJobLog.update({
        where: { id: logId },
        data: {
          status: SyncJobStatus.COMPLETED,
          summary: `${pushed} stock for ${tally.total} mapped listing(s)`,
          finishedAt: new Date(),
        },
      });
      return;
    }

    const refused = tally.failed.map((failure) => `${failure.externalSku} (${failure.reason})`);
    this.logger.warn(`Inventory push ${logId}: ${tally.failed.length} listing(s) not taken by the marketplace`);
    await this.prisma.syncJobLog.update({
      where: { id: logId },
      data: {
        status: SyncJobStatus.FAILED,
        summary: `${pushed} stock for ${tally.total - tally.failed.length} of ${tally.total} mapped listing(s)`,
        errorMessage:
          `${stockRefuser(channel)} did not take stock for ${tally.failed.length} listing(s): ` + capList(refused),
        finishedAt: new Date(),
      },
    });
  }

  async executeWebhookEvent(webhookEventId: string) {
    const event = await this.prisma.webhookEvent.findUnique({ where: { id: webhookEventId } });
    if (!event || event.status === WebhookStatus.PROCESSED) return;

    try {
      if (event.provider === SalesChannel.TIKTOK_SHOP && (await this.handleLiveTikTokWebhook(event))) return;
      if (event.provider === SalesChannel.SHOPEE && (await this.handleLiveShopeeWebhook(event))) return;
      const adapter = this.getAdapter(event.provider);
      const normalized = adapter.normalizeWebhookPayload(event.payload);
      if (!normalized) {
        await this.prisma.webhookEvent.update({
          where: { id: event.id },
          data: { status: WebhookStatus.IGNORED, processedAt: new Date(), attempts: { increment: 1 } },
        });
        return;
      }

      const payload = event.payload as Record<string, unknown> | null;
      const simulatedConnectionId = payload?.[SIMULATED_CONNECTION_KEY];
      const simulated = typeof simulatedConnectionId === 'string';
      const conn = !event.shopId
        ? null
        : simulated
          ? await this.prisma.channelConnection.findFirst({
              where: { id: simulatedConnectionId, channel: event.provider, shopId: event.shopId, isSandbox: true },
            })
          : await this.prisma.channelConnection.findFirst({
              where: { channel: event.provider, shopId: event.shopId },
              orderBy: { createdAt: 'asc' },
            });

      if (!conn) {
        await this.ignoreWebhookEvent(
          event.id,
          !event.shopId
            ? 'Webhook has no shop id'
            : simulated
              ? SIMULATED_WEBHOOK_SANDBOX_ONLY
              : `No connected ${event.provider} shop ${event.shopId}`,
        );
        return;
      }

      const result = await this.ingestNormalizedOrder(conn.organizationId, conn.id, normalized, true);
      if ((result.kind === 'created' || result.kind === 'updated') && result.movedVariantIds.length > 0) {
        await this.scheduleAutomaticStockPush(conn.organizationId, result.movedVariantIds);
      }
      const sn = normalized.externalOrderId;

      if (result.kind === 'unmapped') {
        const errorMessage = unmappedMessage(result.skus, [sn]);
        await this.prisma.webhookEvent.update({
          where: { id: event.id },
          data: { status: WebhookStatus.FAILED, errorMessage, attempts: { increment: 1 } },
        });
        await this.prisma.syncJobLog.create({
          data: {
            organizationId: conn.organizationId,
            channelConnectionId: conn.id,
            jobType: 'PROCESS_WEBHOOK',
            status: SyncJobStatus.FAILED,
            errorMessage,
            startedAt: new Date(),
            finishedAt: new Date(),
          },
        });
        return;
      }

      await this.prisma.webhookEvent.update({
        where: { id: event.id },
        data: { status: WebhookStatus.PROCESSED, processedAt: new Date(), attempts: { increment: 1 } },
      });

      await this.prisma.syncJobLog.create({
        data: {
          organizationId: conn.organizationId,
          channelConnectionId: conn.id,
          jobType: 'PROCESS_WEBHOOK',
          status: SyncJobStatus.COMPLETED,
          summary:
            result.kind === 'created'
              ? `Webhook ${event.externalEventId}: imported order ${sn}`
              : result.kind === 'updated'
                ? `Webhook ${event.externalEventId}: updated status of order ${sn}`
                : `Webhook ${event.externalEventId}: order ${sn} unchanged`,
          startedAt: new Date(),
          finishedAt: new Date(),
        },
      });
    } catch (err) {
      await recordJobFailure(this.logger, `webhook event ${event.id}`, () =>
        this.prisma.webhookEvent.update({
          where: { id: event.id },
          data: {
            status: WebhookStatus.FAILED,
            errorMessage: safeErrorText(err),
            attempts: { increment: 1 },
          },
        }),
      );
      throw safeJobError(err);
    }
  }

  // Lifecycle events change the connection (a deauthorization erases the tokens, an upcoming expiration moves the
  // authorization end earlier) unless their body timestamp is older than the shop's last authorization, so a late or
  // retried event never undoes a reconnect; the live order webhook carries only the order id and status, so an order
  // status change queues the shop's order sync, which reads the order from TikTok.
  private async handleLiveTikTokWebhook(event: {
    id: string;
    shopId: string | null;
    externalEventId: string;
    payload: Prisma.JsonValue;
  }): Promise<boolean> {
    if (!event.shopId) return false;
    const payload = event.payload as Record<string, unknown> | null;
    if (typeof payload?.[SIMULATED_CONNECTION_KEY] === 'string') return false;
    const conn = await this.prisma.channelConnection.findFirst({
      where: { channel: SalesChannel.TIKTOK_SHOP, shopId: event.shopId, isSandbox: false },
      orderBy: { createdAt: 'asc' },
    });
    if (!conn) return false;

    if (tiktokSellerDeauthorization(event.payload)) {
      if (!this.tiktokAdapter.client.isConfigured) {
        await this.ignoreWebhookEvent(event.id, 'TikTok Shop credentials are not configured');
        return true;
      }
      if (tiktokWebhookOlderThanAuthorization(event.payload, conn.lastAuthorizedAt)) {
        await this.ignoreWebhookEvent(event.id, TIKTOK_WEBHOOK_OLDER_THAN_AUTHORIZATION);
        return true;
      }
      // A reconnect between the read and this write changes lastAuthorizedAt, so the write matches no row and the
      // reconnected shop stays as it is.
      const { count } = await this.prisma.channelConnection.updateMany({
        where: {
          id: conn.id,
          channel: SalesChannel.TIKTOK_SHOP,
          isSandbox: false,
          lastAuthorizedAt: conn.lastAuthorizedAt,
        },
        data: {
          status: ConnectionStatus.EXPIRED,
          accessTokenEnc: null,
          refreshTokenEnc: null,
          tokenExpiresAt: null,
          refreshTokenExpiresAt: null,
        },
      });
      if (count === 0) {
        await this.ignoreWebhookEvent(event.id, TIKTOK_WEBHOOK_OLDER_THAN_AUTHORIZATION);
        return true;
      }
      await this.completeWebhookEvent(
        event.id,
        conn,
        `Webhook ${event.externalEventId}: the seller removed the TikTok Shop authorization; reconnect the shop`,
      );
      this.logger.warn(`TikTok Shop connection ${conn.id}: authorization removed by the seller`);
      return true;
    }

    const expiration = tiktokUpcomingAuthorizationExpiration(event.payload);
    if (expiration) {
      const expiresAt = expiration.expiresAt;
      const ignored = !this.tiktokAdapter.client.isConfigured
        ? 'TikTok Shop credentials are not configured'
        : tiktokWebhookOlderThanAuthorization(event.payload, conn.lastAuthorizedAt)
          ? TIKTOK_WEBHOOK_OLDER_THAN_AUTHORIZATION
          : conn.status !== ConnectionStatus.CONNECTED
            ? 'Shop is not connected'
            : !expiresAt || expiresAt.getTime() <= Date.now()
              ? TIKTOK_EXPIRATION_TIME_INVALID
              : null;
      if (ignored || !expiresAt) {
        await this.ignoreWebhookEvent(event.id, ignored);
        return true;
      }
      const end =
        conn.refreshTokenExpiresAt && conn.refreshTokenExpiresAt.getTime() < expiresAt.getTime()
          ? conn.refreshTokenExpiresAt
          : expiresAt;
      const { count } = await this.prisma.channelConnection.updateMany({
        where: {
          id: conn.id,
          channel: SalesChannel.TIKTOK_SHOP,
          isSandbox: false,
          status: ConnectionStatus.CONNECTED,
          refreshTokenEnc: conn.refreshTokenEnc,
        },
        data: { refreshTokenExpiresAt: end },
      });
      if (count === 0) {
        await this.ignoreWebhookEvent(event.id, 'Shop is not connected');
        return true;
      }
      await this.completeWebhookEvent(
        event.id,
        conn,
        `Webhook ${event.externalEventId}: TikTok Shop authorization ends on ${end.toISOString()}`,
      );
      return true;
    }

    const change = tiktokOrderStatusChange(event.payload);
    const ignoredReason = !change
      ? 'Only TikTok order status changes are handled'
      : !this.tiktokAdapter.client.isConfigured
        ? 'TikTok Shop credentials are not configured'
        : conn.status !== ConnectionStatus.CONNECTED
          ? 'Shop is not connected'
          : null;
    if (!change || ignoredReason) {
      await this.ignoreWebhookEvent(event.id, ignoredReason);
      return true;
    }

    await this.enqueueOrderSync(conn.organizationId, conn.id);
    await this.completeWebhookEvent(
      event.id,
      conn,
      `Webhook ${event.externalEventId}: order ${change.orderId} changed to ${change.orderStatus}; order sync queued`,
    );
    return true;
  }

  // The Shopee push format is unverified, so the payload is not read; the shop's order sync reads the orders from Shopee.
  private async handleLiveShopeeWebhook(event: {
    id: string;
    shopId: string | null;
    externalEventId: string;
    payload: Prisma.JsonValue;
  }): Promise<boolean> {
    if (!event.shopId) return false;
    const payload = event.payload as Record<string, unknown> | null;
    if (typeof payload?.[SIMULATED_CONNECTION_KEY] === 'string') return false;
    const conn = await this.prisma.channelConnection.findFirst({
      where: { channel: SalesChannel.SHOPEE, shopId: event.shopId, isSandbox: false },
      orderBy: { createdAt: 'asc' },
    });
    if (!conn) return false;

    const ignoredReason = !this.shopeeAdapter.client.isConfigured
      ? 'Shopee credentials are not configured'
      : conn.status !== ConnectionStatus.CONNECTED
        ? 'Shop is not connected'
        : null;
    if (ignoredReason) {
      await this.ignoreWebhookEvent(event.id, ignoredReason);
      return true;
    }

    await this.enqueueOrderSync(conn.organizationId, conn.id);
    await this.completeWebhookEvent(event.id, conn, `Webhook ${event.externalEventId}: order sync queued`);
    return true;
  }

  private async ignoreWebhookEvent(webhookEventId: string, errorMessage: string | null): Promise<void> {
    await this.prisma.webhookEvent.update({
      where: { id: webhookEventId },
      data: { status: WebhookStatus.IGNORED, errorMessage, processedAt: new Date(), attempts: { increment: 1 } },
    });
  }

  private async completeWebhookEvent(
    webhookEventId: string,
    conn: { id: string; organizationId: string },
    summary: string,
  ): Promise<void> {
    await this.prisma.webhookEvent.update({
      where: { id: webhookEventId },
      data: { status: WebhookStatus.PROCESSED, processedAt: new Date(), attempts: { increment: 1 } },
    });
    await this.prisma.syncJobLog.create({
      data: {
        organizationId: conn.organizationId,
        channelConnectionId: conn.id,
        jobType: 'PROCESS_WEBHOOK',
        status: SyncJobStatus.COMPLETED,
        summary,
        startedAt: new Date(),
        finishedAt: new Date(),
      },
    });
  }

  private async ingestNormalizedOrder(
    organizationId: string,
    channelConnectionId: string,
    ext: NormalizedExternalOrder,
    trackStock: boolean,
  ): Promise<IngestResult> {
    const existing = await this.prisma.order.findFirst({
      where: { organizationId, channel: ext.channel, externalOrderId: ext.externalOrderId },
      select: { id: true },
    });
    if (existing) return this.updateExistingOrder(organizationId, existing.id, ext);

    const resolvedItems: ResolvedItem[] = [];
    const unmapped: string[] = [];

    for (const item of ext.items) {
      const variant = await this.resolveVariant(organizationId, channelConnectionId, item.externalSku);
      if (!variant) {
        unmapped.push(item.externalSku.trim() ? item.externalSku : `(no SKU) ${item.productName}`);
        continue;
      }

      resolvedItems.push({
        variantId: variant.id,
        sku: variant.sku,
        productName: variant.product.name,
        variantName: variant.name,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        totalPrice: item.unitPrice * item.quantity,
      });
    }
    if (unmapped.length > 0) return { kind: 'unmapped', skus: uniqueInOrder(unmapped) };

    const warehouse = await this.prisma.warehouse.findFirst({
      where: { organizationId },
      orderBy: { isDefault: 'desc' },
    });
    if (!warehouse) throw new Error('Organization has no warehouse');

    const subtotalAmount = resolvedItems.reduce((s, i) => s + i.totalPrice, 0);
    const totalAmount = Math.max(0, subtotalAmount + ext.shippingFee - ext.discountAmount);
    const codAmount = ext.paymentMethod === PaymentMethod.COD ? totalAmount : 0;
    const paymentStatus =
      ext.paymentMethod === PaymentMethod.COD ? PaymentStatus.COD_PENDING : PaymentStatus.PAID;

    let moved: string[] = [];
    try {
      await createWithOrderCode((orderCode) =>
        this.prisma.$transaction(async (tx) => {
          moved = [];
          const phone = ext.recipientPhone;
          const customer = isUsablePhone(phone)
            ? await tx.customer.upsert({
                where: { organizationId_phone: { organizationId, phone } },
                update: { fullName: ext.recipientName, address: ext.shippingAddress, totalOrders: { increment: 1 } },
                create: {
                  organizationId,
                  fullName: ext.recipientName,
                  phone,
                  address: ext.shippingAddress,
                  totalOrders: 1,
                },
              })
            : null;

          const order = await tx.order.create({
            data: {
              organizationId,
              warehouseId: warehouse.id,
              customerId: customer?.id ?? null,
              orderCode,
              externalOrderId: ext.externalOrderId,
              channel: ext.channel,
              status: ext.status || OrderStatus.NEW,
              paymentMethod: ext.paymentMethod,
              paymentStatus,
              recipientName: ext.recipientName,
              recipientPhone: ext.recipientPhone,
              shippingAddress: ext.shippingAddress,
              provinceName: ext.provinceName,
              districtName: ext.districtName,
              wardName: ext.wardName,
              subtotalAmount,
              shippingFee: ext.shippingFee,
              discountAmount: ext.discountAmount,
              totalAmount,
              codAmount,
              carrierCode: ext.carrierCode,
              trackingNumber: ext.trackingNumber,
              customerNote: ext.customerNote,
              items: { create: resolvedItems },
              statusHistory: {
                create: [{ toState: ext.status || OrderStatus.NEW, note: `Synced from ${ext.channel}` }],
              },
            },
            include: { items: true },
          });

          if (trackStock) {
            const steps = await moveOrderStock(tx, order, order.status, { refuseShortage: false });
            if (steps.length > 0) moved = order.items.map((i) => i.variantId);
          } else {
            await markStockUntracked(tx, order);
          }
        }),
      );
    } catch (err) {
      // safeErrorText stores only the name of a Nest exception, so the message travels in a plain Error.
      if (err instanceof ConflictException) throw new Error(err.message);
      if (!isUniqueConstraintError(err)) throw err;
      // Another ingest created the same marketplace order meanwhile; the rolled-back write left nothing behind.
      const created = await this.prisma.order.findFirst({
        where: { organizationId, channel: ext.channel, externalOrderId: ext.externalOrderId },
        select: { id: true },
      });
      if (!created) throw err;
      return this.updateExistingOrder(organizationId, created.id, ext);
    }

    return { kind: 'created', movedVariantIds: moved };
  }

  private async updateExistingOrder(
    organizationId: string,
    orderId: string,
    ext: NormalizedExternalOrder,
  ): Promise<IngestResult> {
    return this.prisma.$transaction(async (tx): Promise<IngestResult> => {
      await lockOrder(tx, orderId, organizationId);
      const order = await tx.order.findFirst({ where: { id: orderId, organizationId }, include: { items: true } });
      if (!order) throw new Error('Order not found');
      const note = `Synced from ${ext.channel}`;
      const lastSynced = await tx.orderStatusHistory.findFirst({
        where: { orderId: order.id, note, changedBy: null },
        orderBy: { createdAt: 'desc' },
      });
      const fill = emptyFieldFill(order, ext);
      const statusUnchanged = lastSynced?.toState === ext.status;
      if (statusUnchanged && Object.keys(fill).length === 0) return { kind: 'unchanged' };

      const steps = statusUnchanged ? [] : await moveOrderStock(tx, order, ext.status, { refuseShortage: false });

      const phone = fill.recipientPhone;
      const customer =
        phone !== undefined && isUsablePhone(phone) && !order.customerId
          ? await tx.customer.upsert({
              where: { organizationId_phone: { organizationId, phone } },
              update: {
                fullName: fill.recipientName ?? order.recipientName,
                address: fill.shippingAddress ?? order.shippingAddress,
                totalOrders: { increment: 1 },
              },
              create: {
                organizationId,
                fullName: fill.recipientName ?? order.recipientName,
                phone,
                address: fill.shippingAddress ?? order.shippingAddress,
                totalOrders: 1,
              },
            })
          : null;

      await tx.order.update({
        where: { id: order.id },
        data: {
          ...fill,
          ...(customer ? { customerId: customer.id } : {}),
          ...(statusUnchanged
            ? {}
            : {
                status: ext.status,
                statusHistory: { create: { fromState: order.status, toState: ext.status, note } },
              }),
        },
      });
      return { kind: 'updated', movedVariantIds: steps.length > 0 ? order.items.map((i) => i.variantId) : [] };
    });
  }

  private async resolveVariant(organizationId: string, channelConnectionId: string, externalSku: string) {
    const sku = externalSku.trim();
    if (!sku) return null;
    const listing = await this.prisma.channelListing.findFirst({
      where: {
        channelConnectionId,
        externalSku: { equals: sku, mode: 'insensitive' },
        variant: { product: { organizationId } },
      },
      include: { variant: { include: { product: true } } },
      orderBy: { updatedAt: 'desc' },
    });
    if (listing) return listing.variant;
    return this.prisma.productVariant.findFirst({
      where: { sku: externalSku, product: { organizationId } },
      include: { product: true },
    });
  }
}
