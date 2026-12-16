import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsArray, IsEnum, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { CarrierCode, ConnectionStatus, Prisma, Role, ShipmentStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { AuthUser, CurrentUser, JwtAuthGuard } from '../auth/auth.decorators';
import { Roles, RolesGuard } from '../auth/roles.guard';
import {
  RATE_LIMIT_WINDOW_SECONDS,
  RATE_LIMITED_MESSAGE,
  RequestRateLimiter,
  WebhookRateLimitGuard,
} from '../auth/request-rate-limit';
import { CHANNEL_SYNC_QUEUE } from '../channels/channel-sync.service';
import { CryptoService } from '../channels/crypto.service';
import { ShippingService } from './shipping.service';
import { createWebhookSecret, webhookPath } from './carrier-webhook-secret';

export const CARRIER_MANAGER_ROLES: Role[] = [Role.OWNER, Role.MANAGER];
export const WEBHOOK_URL_RATE_LIMIT = 10;
export const WEBHOOK_URL_RATE_LIMIT_KEY_PREFIX = 'ratelimit:webhook-url:';

export const CARRIER_PUBLIC_SELECT = {
  id: true,
  carrier: true,
  accountName: true,
  shopId: true,
  isSandbox: true,
  status: true,
  webhookSecretSetAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CarrierConnectionSelect;

class ConnectCarrierDto {
  @IsEnum(CarrierCode)
  carrier!: CarrierCode;

  @IsString()
  @IsNotEmpty()
  accountName!: string;

  @IsOptional()
  @IsString()
  shopId?: string;

  @IsOptional()
  @IsString()
  apiToken?: string;
}

class BulkWaybillDto {
  @IsEnum(CarrierCode)
  carrier!: CarrierCode;

  @IsArray()
  @IsString({ each: true })
  orderIds!: string[];
}

class SimulateTrackingDto {
  @IsEnum(ShipmentStatus)
  status!: ShipmentStatus;

  @IsOptional()
  @IsString()
  description?: string;
}

@ApiTags('Shipping & 3PL Fulfillment')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('shipping')
export class ShippingController {
  private readonly webhookUrlLimiter: RequestRateLimiter;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly shippingService: ShippingService,
    @InjectQueue(CHANNEL_SYNC_QUEUE) queue: Queue,
  ) {
    this.webhookUrlLimiter = new RequestRateLimiter(queue, new Logger(ShippingController.name));
  }

  @Get('carriers')
  listCarriers(@CurrentUser() user: AuthUser) {
    return this.prisma.carrierConnection.findMany({
      where: { organizationId: user.organizationId },
      select: CARRIER_PUBLIC_SELECT,
      orderBy: { carrier: 'asc' },
    });
  }

  @Post('carriers/connect')
  @Roles(CARRIER_MANAGER_ROLES)
  connectCarrier(@CurrentUser() user: AuthUser, @Body() dto: ConnectCarrierDto) {
    return this.prisma.carrierConnection.upsert({
      where: {
        organizationId_carrier: { organizationId: user.organizationId, carrier: dto.carrier },
      },
      update: {
        accountName: dto.accountName,
        shopId: dto.shopId,
        apiTokenEnc: dto.apiToken ? this.crypto.encrypt(dto.apiToken) : undefined,
        status: ConnectionStatus.CONNECTED,
      },
      create: {
        organizationId: user.organizationId,
        carrier: dto.carrier,
        accountName: dto.accountName,
        shopId: dto.shopId,
        apiTokenEnc: dto.apiToken ? this.crypto.encrypt(dto.apiToken) : undefined,
        isSandbox: !dto.apiToken,
        status: ConnectionStatus.CONNECTED,
      },
      select: CARRIER_PUBLIC_SELECT,
    });
  }

  @Post('carriers/:id/webhook-secret')
  @Roles(CARRIER_MANAGER_ROLES)
  async createCarrierWebhookSecret(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    const limit = await this.webhookUrlLimiter.consume(
      `${WEBHOOK_URL_RATE_LIMIT_KEY_PREFIX}${user.userId}`,
      WEBHOOK_URL_RATE_LIMIT,
      RATE_LIMIT_WINDOW_SECONDS,
    );
    if (limit.limited) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      throw new HttpException(RATE_LIMITED_MESSAGE, HttpStatus.TOO_MANY_REQUESTS);
    }

    const connection = await this.prisma.carrierConnection.findFirst({
      where: { id, organizationId: user.organizationId },
      select: { id: true, carrier: true },
    });
    if (!connection) throw new BadRequestException('Carrier connection not found');

    const { secret, hash } = createWebhookSecret();
    const webhookSecretSetAt = new Date();
    const { count } = await this.prisma.carrierConnection.updateMany({
      where: { id: connection.id, organizationId: user.organizationId },
      data: { webhookSecretHash: hash, webhookSecretSetAt },
    });
    if (count === 0) throw new BadRequestException('Carrier connection not found');

    return {
      id: connection.id,
      carrier: connection.carrier,
      webhookPath: webhookPath(connection.carrier, secret),
      webhookSecretSetAt,
    };
  }

  @Get('estimate/:orderId')
  estimateOrderFees(@CurrentUser() user: AuthUser, @Param('orderId') orderId: string) {
    return this.shippingService.estimateFees(user.organizationId, orderId);
  }

  @Post('waybills')
  createBulkWaybills(@CurrentUser() user: AuthUser, @Body() dto: BulkWaybillDto) {
    return this.shippingService.createBulkWaybills(
      user.organizationId,
      user.email,
      dto.carrier,
      dto.orderIds,
    );
  }

  @Get('shipments')
  listShipments(@CurrentUser() user: AuthUser) {
    return this.prisma.shipment.findMany({
      where: { organizationId: user.organizationId },
      include: {
        order: { include: { items: true } },
        events: { orderBy: { occurredAt: 'desc' } },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  @Get('picking-list')
  pickingList(@CurrentUser() user: AuthUser) {
    return this.shippingService.getPickingList(user.organizationId);
  }

  @Post('shipments/:id/simulate-tracking')
  async simulateTracking(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: SimulateTrackingDto,
  ) {
    const shipment = await this.prisma.shipment.findFirst({
      where: { id, organizationId: user.organizationId },
    });
    if (!shipment) throw new BadRequestException('Shipment not found');

    const descriptions: Record<string, string> = {
      PICKED: 'Shipper đã lấy hàng tại kho',
      IN_TRANSIT: 'Đơn hàng đang trung chuyển tại kho phân loại',
      DELIVERING: 'Shipper đang giao hàng cho khách',
      DELIVERED: 'Giao hàng thành công — đã thu COD',
      DELIVERY_FAILED: 'Giao thất bại — không liên lạc được người nhận',
      RETURNING: 'Đang chuyển hoàn về kho gửi',
      RETURNED: 'Đã trả hàng hoàn về kho thành công',
    };

    return this.shippingService.applyTrackingEvent(
      {
        carrier: shipment.carrier,
        trackingNumber: shipment.trackingNumber,
        status: dto.status,
        description: dto.description || descriptions[dto.status] || `Carrier status: ${dto.status}`,
        location: shipment.carrier === CarrierCode.GHN ? 'Bưu cục GHN HCM' : 'Kho GHTK Miền Nam',
        occurredAt: new Date(),
      },
      user.organizationId,
    );
  }
}

@ApiTags('Carrier Webhooks (Public)')
@UseGuards(WebhookRateLimitGuard)
@Controller('webhooks')
export class CarrierWebhooksController {
  constructor(private readonly shippingService: ShippingService) {}

  @Post('ghn')
  @HttpCode(200)
  ghnWebhook(@Query('token') token: unknown, @Body() body: any) {
    return this.receive(CarrierCode.GHN, token, body);
  }

  @Post('ghtk')
  @HttpCode(200)
  ghtkWebhook(@Query('token') token: unknown, @Body() body: any) {
    return this.receive(CarrierCode.GHTK, token, body);
  }

  @Post('vtp')
  @HttpCode(200)
  vtpWebhook(@Query('token') token: unknown, @Body() body: any) {
    return this.receive(CarrierCode.VTP, token, body);
  }

  private async receive(carrier: CarrierCode, token: unknown, body: any) {
    const organizationId = await this.shippingService.authenticateWebhook(carrier, token);
    const event = this.shippingService.getAdapter(carrier).normalizeTrackingWebhook(body);
    if (!event) return { ok: true, ignored: true };
    await this.shippingService.applyTrackingEvent(event, organizationId);
    return { ok: true };
  }
}
