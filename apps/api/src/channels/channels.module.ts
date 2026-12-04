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
import { ShopeeTokenRefreshService } from './shopee-token-refresh.service';
import { ShopeeOrderSyncSchedulerService } from './shopee-order-sync-scheduler.service';
import { ListingImportService } from './listing-import.service';

@Global()
@Module({
  imports: [
    BullModule.registerQueue({
      name: CHANNEL_SYNC_QUEUE,
    }),
  ],
  controllers: [ChannelsController, WebhooksController, ShopeeOAuthController],
  providers: [
    CryptoService,
    ShopeeAdapter,
    TikTokShopAdapter,
    LazadaAdapter,
    ChannelSyncService,
    ChannelSyncProcessor,
    ShopeeOAuthService,
    ShopeeTokenRefreshService,
    ShopeeOrderSyncSchedulerService,
    ListingImportService,
  ],
  exports: [ChannelSyncService, CryptoService],
})
export class ChannelsModule {}
