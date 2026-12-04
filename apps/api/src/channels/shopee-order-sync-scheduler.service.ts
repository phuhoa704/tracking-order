import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { CHANNEL_SYNC_QUEUE } from './channel-sync.service';

export const SHOPEE_ORDER_SYNC_SCHEDULER = 'shopee-order-sync';
export const SHOPEE_ORDER_SYNC_JOB = 'schedule-shopee-order-sync';

const SYNC_EVERY_MS = 10 * 60 * 1000;

@Injectable()
export class ShopeeOrderSyncSchedulerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ShopeeOrderSyncSchedulerService.name);

  constructor(@InjectQueue(CHANNEL_SYNC_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        SHOPEE_ORDER_SYNC_SCHEDULER,
        { every: SYNC_EVERY_MS },
        {
          name: SHOPEE_ORDER_SYNC_JOB,
          data: {},
          opts: { removeOnComplete: true, removeOnFail: 20 },
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Could not register the Shopee order sync schedule: ${message}`);
    }
  }
}
