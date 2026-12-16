import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { CHANNEL_SYNC_QUEUE } from './channel-sync.service';

export const WEBHOOK_REQUEUE_SCHEDULER = 'webhook-requeue';
export const WEBHOOK_REQUEUE_JOB = 'requeue-pending-webhooks';

const REQUEUE_EVERY_MS = 10 * 60_000;

@Injectable()
export class WebhookRequeueSchedulerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(WebhookRequeueSchedulerService.name);

  constructor(@InjectQueue(CHANNEL_SYNC_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        WEBHOOK_REQUEUE_SCHEDULER,
        { every: REQUEUE_EVERY_MS },
        {
          name: WEBHOOK_REQUEUE_JOB,
          data: {},
          opts: { removeOnComplete: true, removeOnFail: 20 },
        },
      );
    } catch (err) {
      const name = err instanceof Error ? err.name || 'Error' : 'UnknownError';
      this.logger.error(`Could not register the webhook requeue schedule: ${name}`);
    }
  }
}
