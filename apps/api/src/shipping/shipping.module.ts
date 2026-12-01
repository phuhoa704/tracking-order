import { Module } from '@nestjs/common';
import { GhnAdapter } from './adapters/ghn.adapter';
import { GhtkAdapter } from './adapters/ghtk.adapter';
import { ViettelPostAdapter } from './adapters/vtp.adapter';
import { ShippingService } from './shipping.service';
import { CarrierWebhooksController, ShippingController } from './shipping.controller';

@Module({
  controllers: [ShippingController, CarrierWebhooksController],
  providers: [GhnAdapter, GhtkAdapter, ViettelPostAdapter, ShippingService],
  exports: [ShippingService],
})
export class ShippingModule {}
