import { Global, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { CryptoService } from './crypto.service';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { LazadaAdapter } from './adapters/lazada.adapter';
import { CHANNEL_SYNC_QUEUE, ChannelSyncService } from './channel-sync.service';
import { ChannelSyncProcessor } from './channel-sync.processor';
import { ChannelsController, WebhooksController } from './channels.controller';

@Global()
@Module({
  imports: [
    BullModule.registerQueue({
      name: CHANNEL_SYNC_QUEUE,
    }),
  ],
  controllers: [ChannelsController, WebhooksController],
  providers: [
    CryptoService,
    ShopeeAdapter,
    TikTokShopAdapter,
    LazadaAdapter,
    ChannelSyncService,
    ChannelSyncProcessor,
  ],
  exports: [ChannelSyncService, CryptoService],
})
export class ChannelsModule {}
