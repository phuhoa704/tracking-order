import { Controller, Get, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { LocationsModule } from './locations/locations.module';
import { ProductsModule } from './products/products.module';
import { CustomersModule } from './customers/customers.module';
import { OrdersModule } from './orders/orders.module';
import { ChannelsModule } from './channels/channels.module';
import { ShippingModule } from './shipping/shipping.module';
import { FinanceModule } from './finance/finance.module';
import { WarehousesModule } from './warehouses/warehouses.module';
import { NotificationsModule } from './notifications/notifications.module';

@Controller('health')
class HealthController {
  @Get()
  check() {
    return { status: 'ok', service: 'vietnam-oms-api', timestamp: new Date().toISOString() };
  }
}

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['../../.env', '.env'],
    }),
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        connection: {
          host: config.get<string>('REDIS_HOST', 'localhost'),
          port: Number(config.get<number>('REDIS_PORT', 6379)),
        },
      }),
    }),
    PrismaModule,
    AuthModule,
    LocationsModule,
    ProductsModule,
    CustomersModule,
    OrdersModule,
    ChannelsModule,
    ShippingModule,
    FinanceModule,
    WarehousesModule,
    NotificationsModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
