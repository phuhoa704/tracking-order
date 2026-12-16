import { Global, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { CryptoService } from './crypto.service';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';
import { CHANNEL_SYNC_QUEUE, ChannelSyncService } from './channel-sync.service';
import { ChannelSyncProcessor } from './channel-sync.processor';
import { ChannelsController, WebhooksController } from './channels.controller';
import { ShopeeOAuthController, ShopeeOAuthService } from './shopee-oauth.controller';
import { TikTokOAuthController, TikTokOAuthService } from './tiktok-oauth.controller';
import { ShopeeTokenRefreshService } from './shopee-token-refresh.service';
import { TikTokTokenRefreshService } from './tiktok-token-refresh.service';
import { ShopeeOrderSyncSchedulerService } from './shopee-order-sync-scheduler.service';
import { TikTokOrderSyncSchedulerService } from './tiktok-order-sync-scheduler.service';
import { WebhookRequeueSchedulerService } from './webhook-requeue-scheduler.service';
import { ListingImportService } from './listing-import.service';

const channelSyncQueue = BullModule.registerQueue({ name: CHANNEL_SYNC_QUEUE });

@Global()
@Module({
  imports: [channelSyncQueue],
  controllers: [ChannelsController, WebhooksController, ShopeeOAuthController, TikTokOAuthController],
  providers: [
    CryptoService,
    ShopeeAdapter,
    TikTokShopAdapter,
    LazadaAdapter,
    ChannelSyncService,
    ChannelSyncProcessor,
    ShopeeOAuthService,
    TikTokOAuthService,
    ShopeeTokenRefreshService,
    TikTokTokenRefreshService,
    ShopeeOrderSyncSchedulerService,
    TikTokOrderSyncSchedulerService,
    WebhookRequeueSchedulerService,
    ListingImportService,
  ],
  exports: [ChannelSyncService, CryptoService, channelSyncQueue],
})
export class ChannelsModule {}
