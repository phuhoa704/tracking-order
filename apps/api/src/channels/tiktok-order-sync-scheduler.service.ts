import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { CHANNEL_SYNC_QUEUE } from './channel-sync.service';

export const TIKTOK_ORDER_SYNC_SCHEDULER = 'tiktok-order-sync';
export const TIKTOK_ORDER_SYNC_JOB = 'schedule-tiktok-order-sync';

// Each tick spreads the shops' syncs over its first minutes: TikTok asks to "Avoid bursts where
// many requests fire within a single second": https://partner.tiktokshop.com/docv2/page/64f1991d64ed2e0295f3d2c0
const SYNC_EVERY_MS = 10 * 60 * 1000;

@Injectable()
export class TikTokOrderSyncSchedulerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(TikTokOrderSyncSchedulerService.name);

  constructor(@InjectQueue(CHANNEL_SYNC_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        TIKTOK_ORDER_SYNC_SCHEDULER,
        { every: SYNC_EVERY_MS },
        {
          name: TIKTOK_ORDER_SYNC_JOB,
          data: {},
          opts: { removeOnComplete: true, removeOnFail: 20 },
        },
      );
    } catch (err) {
      const name = err instanceof Error ? err.name : 'UnknownError';
      this.logger.error(`Could not register the TikTok Shop order sync schedule: ${name}`);
    }
  }
}
