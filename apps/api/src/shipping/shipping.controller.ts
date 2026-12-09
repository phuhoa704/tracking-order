import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsArray, IsEnum, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { CarrierCode, ConnectionStatus, Prisma, Role, ShipmentStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { AuthUser, CurrentUser, JwtAuthGuard } from '../auth/auth.decorators';
import { Roles, RolesGuard } from '../auth/roles.guard';
import { CryptoService } from '../channels/crypto.service';
import { ShippingService } from './shipping.service';
import { createWebhookSecret, webhookPath } from './carrier-webhook-secret';

export const CARRIER_MANAGER_ROLES: Role[] = [Role.OWNER, Role.MANAGER];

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
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly shippingService: ShippingService,
  ) {}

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
  async createCarrierWebhookSecret(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const connection = await this.prisma.carrierConnection.findFirst({
      where: { id, organizationId: user.organizationId },
      select: { id: true },
    });
    if (!connection) throw new BadRequestException('Carrier connection not found');

    const { secret, hash } = createWebhookSecret();
    const updated = await this.prisma.carrierConnection.update({
      where: { id: connection.id },
      data: { webhookSecretHash: hash, webhookSecretSetAt: new Date() },
      select: { id: true, carrier: true, webhookSecretSetAt: true },
    });
    return {
      id: updated.id,
      carrier: updated.carrier,
      webhookPath: webhookPath(updated.carrier, secret),
      webhookSecretSetAt: updated.webhookSecretSetAt,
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

    return this.shippingService.applyTrackingEvent({
      carrier: shipment.carrier,
      trackingNumber: shipment.trackingNumber,
      status: dto.status,
      description: dto.description || descriptions[dto.status] || `Carrier status: ${dto.status}`,
      location: shipment.carrier === CarrierCode.GHN ? 'Bưu cục GHN HCM' : 'Kho GHTK Miền Nam',
      occurredAt: new Date(),
    });
  }
}

@ApiTags('Carrier Webhooks (Public)')
@Controller('webhooks')
export class CarrierWebhooksController {
  constructor(private readonly shippingService: ShippingService) {}

  @Post('ghn')
  @HttpCode(200)
  async ghnWebhook(@Body() body: any) {
    const adapter = this.shippingService.getAdapter(CarrierCode.GHN);
    const event = adapter.normalizeTrackingWebhook(body);
    if (!event) return { ok: true, ignored: true };
    await this.shippingService.applyTrackingEvent(event);
    return { ok: true };
  }

  @Post('ghtk')
  @HttpCode(200)
  async ghtkWebhook(@Body() body: any) {
    const adapter = this.shippingService.getAdapter(CarrierCode.GHTK);
    const event = adapter.normalizeTrackingWebhook(body);
    if (!event) return { ok: true, ignored: true };
    await this.shippingService.applyTrackingEvent(event);
    return { ok: true };
  }

  @Post('vtp')
  @HttpCode(200)
  async vtpWebhook(@Body() body: any) {
    const adapter = this.shippingService.getAdapter(CarrierCode.VTP);
    const event = adapter.normalizeTrackingWebhook(body);
    if (!event) return { ok: true, ignored: true };
    await this.shippingService.applyTrackingEvent(event);
    return { ok: true };
  }
}
