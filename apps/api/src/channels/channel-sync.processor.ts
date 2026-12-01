import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { CHANNEL_SYNC_QUEUE, ChannelSyncService } from './channel-sync.service';

@Processor(CHANNEL_SYNC_QUEUE)
export class ChannelSyncProcessor extends WorkerHost {
  private readonly logger = new Logger(ChannelSyncProcessor.name);

  constructor(private readonly syncService: ChannelSyncService) {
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

      case 'process-webhook':
        await this.syncService.executeWebhookEvent(job.data.webhookEventId);
        return;

      default:
        this.logger.warn(`Unknown channel-sync job: ${job.name}`);
    }
  }
}
