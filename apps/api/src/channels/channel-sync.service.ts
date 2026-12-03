import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  SalesChannel,
  SyncJobStatus,
  WebhookStatus,
} from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { CryptoService } from './crypto.service';
import { IChannelAdapter, NormalizedExternalOrder } from './adapters/channel-adapter.interface';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';

export const CHANNEL_SYNC_QUEUE = 'channel-sync';
export const SIMULATED_CONNECTION_KEY = 'simulatedConnectionId';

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

    await this.syncQueue.add(
      'sync-orders',
      { logId: log.id, organizationId, channelConnectionId },
      { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
    );

    return log;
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
      const adapter = this.getAdapter(conn.channel);
      const accessToken = conn.accessTokenEnc ? this.crypto.decrypt(conn.accessTokenEnc) : '';
      const externalOrders = await adapter.fetchRecentOrders(accessToken, conn.shopId, conn.isSandbox);

      let imported = 0;
      let skipped = 0;
      for (const ext of externalOrders) {
        const created = await this.ingestNormalizedOrder(conn.organizationId, conn.id, ext);
        if (created) imported++;
        else skipped++;
      }

      await this.prisma.channelConnection.update({
        where: { id: conn.id },
        data: { lastSyncedAt: new Date() },
      });

      await this.prisma.syncJobLog.update({
        where: { id: logId },
        data: {
          status: SyncJobStatus.COMPLETED,
          summary: `Imported ${imported} order(s), skipped ${skipped} existing`,
          finishedAt: new Date(),
        },
      });
    } catch (err: any) {
      this.logger.error(`Order sync failed (${logId}): ${err.message}`);
      await this.prisma.syncJobLog.update({
        where: { id: logId },
        data: {
          status: SyncJobStatus.FAILED,
          errorMessage: err.message || 'Unknown error',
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
    } catch (err: any) {
      this.logger.error(`Inventory push failed (${logId}): ${err.message}`);
      await this.prisma.syncJobLog.update({
        where: { id: logId },
        data: {
          status: SyncJobStatus.FAILED,
          errorMessage: err.message || 'Unknown error',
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

      const created = await this.ingestNormalizedOrder(conn.organizationId, conn.id, normalized);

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
          summary: created
            ? `Webhook ${event.externalEventId}: imported order ${normalized.externalOrderId}`
            : `Webhook ${event.externalEventId}: updated existing order ${normalized.externalOrderId}`,
          startedAt: new Date(),
          finishedAt: new Date(),
        },
      });
    } catch (err: any) {
      await this.prisma.webhookEvent.update({
        where: { id: event.id },
        data: {
          status: WebhookStatus.FAILED,
          errorMessage: err.message || 'Webhook processing failed',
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
  ): Promise<boolean> {
    const existing = await this.prisma.order.findFirst({
      where: { organizationId, externalOrderId: ext.externalOrderId },
    });
    if (existing) {
      return false;
    }

    const warehouse = await this.prisma.warehouse.findFirst({
      where: { organizationId },
      orderBy: { isDefault: 'desc' },
    });
    if (!warehouse) throw new Error('Organization has no warehouse');

    const resolvedItems: {
      variantId: string;
      sku: string;
      productName: string;
      variantName: string;
      quantity: number;
      unitPrice: number;
      totalPrice: number;
    }[] = [];

    for (const item of ext.items) {
      const listing = await this.prisma.channelListing.findUnique({
        where: {
          channelConnectionId_externalSku: {
            channelConnectionId,
            externalSku: item.externalSku,
          },
        },
        include: { variant: { include: { product: true } } },
      });

      const variant =
        listing?.variant ??
        (await this.prisma.productVariant.findFirst({
          where: { sku: item.externalSku, product: { organizationId } },
          include: { product: true },
        })) ??
        (await this.prisma.productVariant.findFirst({
          where: { product: { organizationId } },
          include: { product: true },
        }));

      if (!variant) {
        throw new Error(`No SKU found in catalog to map external SKU ${item.externalSku}`);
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

    const subtotalAmount = resolvedItems.reduce((s, i) => s + i.totalPrice, 0);
    const totalAmount = Math.max(0, subtotalAmount + ext.shippingFee - ext.discountAmount);
    const codAmount = ext.paymentMethod === PaymentMethod.COD ? totalAmount : 0;
    const paymentStatus =
      ext.paymentMethod === PaymentMethod.COD ? PaymentStatus.COD_PENDING : PaymentStatus.PAID;

    const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const orderCode = `OMS-${datePart}-${Math.floor(1000 + Math.random() * 9000)}`;

    await this.prisma.$transaction(async (tx) => {
      const customer = await tx.customer.upsert({
        where: { organizationId_phone: { organizationId, phone: ext.recipientPhone } },
        update: { fullName: ext.recipientName, address: ext.shippingAddress, totalOrders: { increment: 1 } },
        create: {
          organizationId,
          fullName: ext.recipientName,
          phone: ext.recipientPhone,
          address: ext.shippingAddress,
          totalOrders: 1,
        },
      });

      await tx.order.create({
        data: {
          organizationId,
          warehouseId: warehouse.id,
          customerId: customer.id,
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
      });
    });

    return true;
  }
}
