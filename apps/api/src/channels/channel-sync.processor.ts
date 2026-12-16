import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { AUTO_PUSH_INVENTORY_JOB, CHANNEL_SYNC_QUEUE, ChannelSyncService } from './channel-sync.service';
import { ListingImportService } from './listing-import.service';
import { SHOPEE_ORDER_SYNC_JOB } from './shopee-order-sync-scheduler.service';
import { SHOPEE_TOKEN_REFRESH_JOB, ShopeeTokenRefreshService } from './shopee-token-refresh.service';
import { TIKTOK_ORDER_SYNC_JOB } from './tiktok-order-sync-scheduler.service';
import { TIKTOK_TOKEN_REFRESH_JOB, TikTokTokenRefreshService } from './tiktok-token-refresh.service';
import { WEBHOOK_REQUEUE_JOB } from './webhook-requeue-scheduler.service';

@Processor(CHANNEL_SYNC_QUEUE)
export class ChannelSyncProcessor extends WorkerHost {
  private readonly logger = new Logger(ChannelSyncProcessor.name);

  constructor(
    private readonly syncService: ChannelSyncService,
    private readonly tokenRefresh: ShopeeTokenRefreshService,
    private readonly listingImport: ListingImportService,
    private readonly tiktokTokenRefresh: TikTokTokenRefreshService,
  ) {
    super();
  }

  async process(job: Job<any>): Promise<void> {
    this.logger.log(`Processing job ${job.name} (id=${job.id})`);

    switch (job.name) {
      case 'sync-orders':
        await this.syncService.executeOrderSync(job.data.logId, job.data.channelConnectionId);
        return;

      case 'push-inventory':
        await this.syncService.executeInventoryPush(
          job.data.logId,
          job.data.organizationId,
          job.data.channelConnectionId,
          job.data.variantId,
        );
        return;

      case AUTO_PUSH_INVENTORY_JOB:
        await this.syncService.executeAutomaticStockPush(job.data.organizationId, job.data.channelConnectionId);
        return;

      case 'import-listings':
        await this.listingImport.importListings(
          job.data.logId,
          job.data.organizationId,
          job.data.channelConnectionId,
        );
        return;

      case 'process-webhook':
        await this.syncService.executeWebhookEvent(job.data.webhookEventId);
        return;

      case SHOPEE_ORDER_SYNC_JOB:
        await this.syncService.enqueueScheduledOrderSyncs();
        return;

      case TIKTOK_ORDER_SYNC_JOB:
        await this.syncService.enqueueScheduledTikTokOrderSyncs();
        return;

      case WEBHOOK_REQUEUE_JOB:
        await this.syncService.requeuePendingWebhookEvents();
        return;

      case SHOPEE_TOKEN_REFRESH_JOB:
        await this.tokenRefresh.refreshDueTokens();
        return;

      case TIKTOK_TOKEN_REFRESH_JOB:
        await this.tiktokTokenRefresh.refreshDueTokens();
        return;

      default:
        this.logger.warn(`Unknown channel-sync job: ${job.name}`);
    }
  }
}
