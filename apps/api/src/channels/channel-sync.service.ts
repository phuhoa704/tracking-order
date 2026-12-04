import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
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
import { lockOrder, markStockUntracked, moveOrderStock } from '../orders/order-stock';
import { CryptoService } from './crypto.service';
import { IChannelAdapter, NormalizedExternalOrder } from './adapters/channel-adapter.interface';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';

export const CHANNEL_SYNC_QUEUE = 'channel-sync';
export const SIMULATED_CONNECTION_KEY = 'simulatedConnectionId';
export const ORDER_SYNC_MAX_LOOKBACK_MS = 15 * 24 * 60 * 60_000;
export const ORDER_SYNC_OVERLAP_MS = 10 * 60_000;

const LIST_CAP = 20;

export function orderSyncDeduplicationId(channelConnectionId: string): string {
  return `sync-orders-${channelConnectionId}`;
}

export function listingImportDeduplicationId(channelConnectionId: string): string {
  return `import-listings-${channelConnectionId}`;
}

export function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

const ERROR_TEXT_MAX = 300;
const MESSAGE_SAFE_ERRORS = new Set(['Error', 'ShopeeApiError', 'UnrecoverableError']);

// Prisma messages quote the query arguments (recipient name, phone, address), so only their name and code are kept.
export function safeErrorText(err: unknown): string {
  if (!(err instanceof Error)) return 'Unknown error';
  if (MESSAGE_SAFE_ERRORS.has(err.name)) {
    const message = err.message.replace(/[\r\n]+/g, ' ').trim();
    return message ? message.slice(0, ERROR_TEXT_MAX) : 'Unknown error';
  }
  if (err.name.startsWith('PrismaClient')) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' && code ? `Database error ${err.name} ${code}` : `Database error ${err.name}`;
  }
  return err.name || 'Unknown error';
}

export type IngestResult =
  | { kind: 'created' }
  | { kind: 'updated' }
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
  if (conn.channel !== SalesChannel.SHOPEE || conn.isSandbox) return 'Import listings needs a live Shopee shop';
  if (conn.status === ConnectionStatus.EXPIRED) return 'Shop authorization expired. Reconnect the shop.';
  if (conn.status !== ConnectionStatus.CONNECTED) return 'Shop is disconnected.';
  return null;
}

function isUsablePhone(phone: string | null | undefined): phone is string {
  return !!phone && phone.trim() !== '' && !phone.includes('*');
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

  async enqueueOrderSync(organizationId: string, channelConnectionId: string) {
    const log = await this.prisma.syncJobLog.create({
      data: {
        organizationId,
        channelConnectionId,
        jobType: 'SYNC_ORDERS',
        status: SyncJobStatus.QUEUED,
        summary: 'Queued order sync from marketplace',
      },
    });

    const job = await this.syncQueue.add(
      'sync-orders',
      { logId: log.id, organizationId, channelConnectionId },
      {
        jobId: log.id,
        deduplication: { id: orderSyncDeduplicationId(channelConnectionId) },
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: true,
        removeOnFail: 20,
      },
    );

    if (job.id === log.id) return log;

    // The queue kept the pending sync of this shop and answered with its id instead of adding a job.
    await this.prisma.syncJobLog.delete({ where: { id: log.id } });
    return this.prisma.syncJobLog.findFirst({ where: { id: job.id, organizationId } });
  }

  async enqueueScheduledOrderSyncs(): Promise<void> {
    if (!this.shopeeAdapter.client.isConfigured) return;

    const connections = await this.prisma.channelConnection.findMany({
      where: { channel: SalesChannel.SHOPEE, isSandbox: false, status: ConnectionStatus.CONNECTED },
      select: { id: true, organizationId: true },
    });

    for (const conn of connections) {
      try {
        await this.enqueueOrderSync(conn.organizationId, conn.id);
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

    const job = await this.syncQueue.add(
      'import-listings',
      { logId: log.id, organizationId, channelConnectionId: conn.id },
      {
        jobId: log.id,
        deduplication: { id: listingImportDeduplicationId(conn.id) },
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
      },
    );

    if (job.id === log.id) return log;

    // The queue kept the pending import of this shop and answered with its id instead of adding a job.
    await this.prisma.syncJobLog.delete({ where: { id: log.id } });
    return this.prisma.syncJobLog.findFirst({
      where: { id: job.id, organizationId, jobType: 'IMPORT_LISTINGS' },
    });
  }

  async enqueueInventoryPush(organizationId: string, channelConnectionId?: string, variantId?: string) {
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

    await this.syncQueue.add(
      'push-inventory',
      { logId: log.id, organizationId, channelConnectionId, variantId },
      { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
    );

    return log;
  }

  async enqueueWebhookProcessing(webhookEventId: string) {
    await this.syncQueue.add(
      'process-webhook',
      { webhookEventId },
      { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
    );
  }

  async executeOrderSync(logId: string, channelConnectionId: string) {
    await this.prisma.syncJobLog.update({
      where: { id: logId },
      data: { status: SyncJobStatus.RUNNING, startedAt: new Date() },
    });

    try {
      const conn = await this.prisma.channelConnection.findUniqueOrThrow({
        where: { id: channelConnectionId },
      });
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
      await this.prisma.syncJobLog.update({
        where: { id: logId },
        data: {
          status: SyncJobStatus.FAILED,
          errorMessage,
          finishedAt: new Date(),
        },
      });
      throw err;
    }
  }

  async executeInventoryPush(logId: string, organizationId: string, channelConnectionId?: string, variantId?: string) {
    await this.prisma.syncJobLog.update({
      where: { id: logId },
      data: { status: SyncJobStatus.RUNNING, startedAt: new Date() },
    });

    try {
      const listings = await this.prisma.channelListing.findMany({
        where: {
          ...(channelConnectionId ? { channelConnectionId } : {}),
          ...(variantId ? { variantId } : {}),
          channelConnection: { organizationId },
        },
        include: {
          channelConnection: true,
          variant: { include: { inventoryLevels: true } },
        },
      });

      const byConn = new Map<string, typeof listings>();
      for (const l of listings) {
        const list = byConn.get(l.channelConnectionId) ?? [];
        list.push(l);
        byConn.set(l.channelConnectionId, list);
      }

      let totalUpdated = 0;
      for (const [, connListings] of byConn.entries()) {
        const conn = connListings[0].channelConnection;
        const adapter = this.getAdapter(conn.channel);
        const accessToken = conn.accessTokenEnc ? this.crypto.decrypt(conn.accessTokenEnc) : '';

        const items = connListings.map((l) => {
          const onHand = l.variant.inventoryLevels.reduce((s, lv) => s + lv.onHand, 0);
          const reserved = l.variant.inventoryLevels.reduce((s, lv) => s + lv.reserved, 0);
          return {
            listingId: l.id,
            externalItemId: l.externalItemId,
            externalModelId: l.externalModelId,
            externalSku: l.externalSku,
            availableStock: Math.max(0, onHand - reserved),
          };
        });

        const res = await adapter.pushInventory(accessToken, conn.shopId, items, conn.isSandbox);
        totalUpdated += res.updated;

        for (const it of items) {
          await this.prisma.channelListing.update({
            where: { id: it.listingId },
            data: { lastPushedStock: it.availableStock, lastPushedAt: new Date() },
          });
        }
      }

      await this.prisma.syncJobLog.update({
        where: { id: logId },
        data: {
          status: SyncJobStatus.COMPLETED,
          summary: `Pushed stock for ${totalUpdated} mapped listing(s)`,
          finishedAt: new Date(),
        },
      });
    } catch (err) {
      const errorMessage = safeErrorText(err);
      this.logger.error(`Inventory push failed (${logId}): ${errorMessage}`);
      await this.prisma.syncJobLog.update({
        where: { id: logId },
        data: {
          status: SyncJobStatus.FAILED,
          errorMessage,
          finishedAt: new Date(),
        },
      });
      throw err;
    }
  }

  async executeWebhookEvent(webhookEventId: string) {
    const event = await this.prisma.webhookEvent.findUnique({ where: { id: webhookEventId } });
    if (!event || event.status === WebhookStatus.PROCESSED) return;

    try {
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
      const conn = !event.shopId
        ? null
        : typeof simulatedConnectionId === 'string'
          ? await this.prisma.channelConnection.findFirst({
              where: { id: simulatedConnectionId, channel: event.provider, shopId: event.shopId },
            })
          : await this.prisma.channelConnection.findFirst({
              where: { channel: event.provider, shopId: event.shopId },
              orderBy: { createdAt: 'asc' },
            });

      if (!conn) {
        await this.prisma.webhookEvent.update({
          where: { id: event.id },
          data: {
            status: WebhookStatus.IGNORED,
            errorMessage: event.shopId
              ? `No connected ${event.provider} shop ${event.shopId}`
              : 'Webhook has no shop id',
            processedAt: new Date(),
            attempts: { increment: 1 },
          },
        });
        return;
      }

      const result = await this.ingestNormalizedOrder(conn.organizationId, conn.id, normalized, true);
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
      await this.prisma.webhookEvent.update({
        where: { id: event.id },
        data: {
          status: WebhookStatus.FAILED,
          errorMessage: safeErrorText(err),
          attempts: { increment: 1 },
        },
      });
      throw err;
    }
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
    if (existing) return this.updateExistingOrder(existing.id, ext);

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

    const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const orderCode = `OMS-${datePart}-${Math.floor(1000 + Math.random() * 9000)}`;

    try {
      await this.prisma.$transaction(async (tx) => {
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

        if (trackStock) await moveOrderStock(tx, order, order.status, { refuseShortage: false });
        else await markStockUntracked(tx, order);
      });
    } catch (err) {
      if (!isUniqueConstraintError(err)) throw err;
      // Another ingest created the same marketplace order meanwhile; the rolled-back write left nothing behind.
      const created = await this.prisma.order.findFirst({
        where: { organizationId, channel: ext.channel, externalOrderId: ext.externalOrderId },
        select: { id: true },
      });
      if (!created) throw err;
      return this.updateExistingOrder(created.id, ext);
    }

    return { kind: 'created' };
  }

  private async updateExistingOrder(orderId: string, ext: NormalizedExternalOrder): Promise<IngestResult> {
    return this.prisma.$transaction(async (tx): Promise<IngestResult> => {
      await lockOrder(tx, orderId);
      const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
      if (!order) throw new Error('Order not found');
      const note = `Synced from ${ext.channel}`;
      const lastSynced = await tx.orderStatusHistory.findFirst({
        where: { orderId: order.id, note, changedBy: null },
        orderBy: { createdAt: 'desc' },
      });
      if (lastSynced && lastSynced.toState === ext.status) return { kind: 'unchanged' };

      await moveOrderStock(tx, order, ext.status, { refuseShortage: false });
      await tx.order.update({
        where: { id: order.id },
        data: {
          status: ext.status,
          statusHistory: { create: { fromState: order.status, toState: ext.status, note } },
        },
      });
      return { kind: 'updated' };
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
