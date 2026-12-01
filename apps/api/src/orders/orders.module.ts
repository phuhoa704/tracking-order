import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Module,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  OrderStatus as DbOrderStatus,
  PaymentMethod as DbPaymentMethod,
  PaymentStatus as DbPaymentStatus,
  SalesChannel as DbSalesChannel,
  StockMovementType,
} from '@oms/database';
import { canTransitionOrderStatus, OrderStatus } from '@oms/shared';
import { PrismaService } from '../prisma/prisma.module';
import { AuthUser, CurrentUser, JwtAuthGuard } from '../auth/auth.decorators';
import { WarehousesService } from '../warehouses/warehouses.module';

class CreateOrderItemDto {
  @IsString()
  @IsNotEmpty()
  variantId!: string;

  @IsInt()
  @Min(1)
  quantity!: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  unitPrice?: number;
}

class CreateOrderDto {
  @IsEnum(DbSalesChannel)
  channel!: DbSalesChannel;

  @IsEnum(DbPaymentMethod)
  paymentMethod!: DbPaymentMethod;

  @IsString()
  @IsNotEmpty()
  recipientName!: string;

  @IsString()
  @IsNotEmpty()
  recipientPhone!: string;

  @IsString()
  @IsNotEmpty()
  shippingAddress!: string;

  @IsOptional()
  @IsString()
  provinceCode?: string;

  @IsOptional()
  @IsString()
  districtCode?: string;

  @IsOptional()
  @IsString()
  wardCode?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  shippingFee?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  discountAmount?: number;

  @IsOptional()
  @IsString()
  carrierCode?: string;

  @IsOptional()
  @IsString()
  customerNote?: string;

  @IsOptional()
  @IsString()
  internalNote?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateOrderItemDto)
  items!: CreateOrderItemDto[];
}

class TransitionOrderDto {
  @IsEnum(DbOrderStatus)
  status!: DbOrderStatus;

  @IsOptional()
  @IsString()
  note?: string;

  @IsOptional()
  @IsString()
  carrierCode?: string;

  @IsOptional()
  @IsString()
  trackingNumber?: string;
}

const RESERVED_STATES = new Set<DbOrderStatus>([
  DbOrderStatus.CONFIRMED,
  DbOrderStatus.PACKING,
  DbOrderStatus.READY_TO_SHIP,
]);

@ApiTags('Orders')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('orders')
export class OrdersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly warehousesService: WarehousesService,
  ) {}

  @Get('summary')
  async summary(@CurrentUser() user: AuthUser) {
    const [statusCounts, totals, channelCounts, lowStockCount] = await Promise.all([
      this.prisma.order.groupBy({
        by: ['status'],
        where: { organizationId: user.organizationId },
        _count: { _all: true },
      }),
      this.prisma.order.aggregate({
        where: {
          organizationId: user.organizationId,
          status: { notIn: [DbOrderStatus.CANCELLED, DbOrderStatus.RETURNED] },
        },
        _sum: { totalAmount: true, codAmount: true },
        _count: { _all: true },
      }),
      this.prisma.order.groupBy({
        by: ['channel'],
        where: { organizationId: user.organizationId },
        _count: { _all: true },
        _sum: { totalAmount: true },
      }),
      this.prisma.inventoryLevel.count({
        where: {
          warehouse: { organizationId: user.organizationId },
          onHand: { lte: 10 },
        },
      }),
    ]);

    return {
      totalOrders: totals._count._all,
      gmvVnd: totals._sum.totalAmount ?? 0,
      pendingCodVnd: totals._sum.codAmount ?? 0,
      lowStockSkus: lowStockCount,
      byStatus: statusCounts.reduce<Record<string, number>>((acc, row) => {
        acc[row.status] = row._count._all;
        return acc;
      }, {}),
      byChannel: channelCounts.map((c) => ({
        channel: c.channel,
        count: c._count._all,
        revenue: c._sum.totalAmount ?? 0,
      })),
    };
  }

  @Get()
  async list(
    @CurrentUser() user: AuthUser,
    @Query('status') status?: DbOrderStatus,
    @Query('channel') channel?: DbSalesChannel,
    @Query('search') search?: string,
  ) {
    return this.prisma.order.findMany({
      where: {
        organizationId: user.organizationId,
        ...(status ? { status } : {}),
        ...(channel ? { channel } : {}),
        ...(search
          ? {
              OR: [
                { orderCode: { contains: search, mode: 'insensitive' } },
                { recipientName: { contains: search, mode: 'insensitive' } },
                { recipientPhone: { contains: search, mode: 'insensitive' } },
                { trackingNumber: { contains: search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      include: {
        items: true,
        customer: { select: { id: true, riskFlag: true, returnedOrders: true, totalOrders: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  @Get(':id')
  async detail(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const order = await this.prisma.order.findFirst({
      where: { id, organizationId: user.organizationId },
      include: {
        items: true,
        customer: true,
        warehouse: true,
        statusHistory: { orderBy: { createdAt: 'desc' } },
      },
    });
    if (!order) {
      throw new NotFoundException('Order not found');
    }
    return order;
  }

  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() dto: CreateOrderDto) {
    if (!dto.items?.length) {
      throw new BadRequestException('Order must include at least one item');
    }

    const { warehouse } = await this.warehousesService.resolveOptimalWarehouse(
      user.organizationId,
      dto.provinceCode,
      dto.items,
    );

    const variantIds = dto.items.map((i) => i.variantId);
    const variants = await this.prisma.productVariant.findMany({
      where: { id: { in: variantIds }, product: { organizationId: user.organizationId } },
      include: { product: true },
    });
    const variantMap = new Map(variants.map((v) => [v.id, v]));

    let subtotalAmount = 0;
    const itemCreates = dto.items.map((item) => {
      const variant = variantMap.get(item.variantId);
      if (!variant) {
        throw new BadRequestException(`Variant ${item.variantId} not found`);
      }
      const unitPrice = item.unitPrice ?? variant.sellPrice;
      const totalPrice = unitPrice * item.quantity;
      subtotalAmount += totalPrice;
      return {
        variantId: variant.id,
        sku: variant.sku,
        productName: variant.product.name,
        variantName: variant.name,
        quantity: item.quantity,
        unitPrice,
        totalPrice,
      };
    });

    const shippingFee = dto.shippingFee ?? 0;
    const discountAmount = dto.discountAmount ?? 0;
    const totalAmount = Math.max(0, subtotalAmount + shippingFee - discountAmount);
    const codAmount = dto.paymentMethod === DbPaymentMethod.COD ? totalAmount : 0;
    const paymentStatus =
      dto.paymentMethod === DbPaymentMethod.COD ? DbPaymentStatus.COD_PENDING : DbPaymentStatus.PAID;

    const locationCodes = [dto.provinceCode, dto.districtCode, dto.wardCode].filter(Boolean) as string[];
    const locations = locationCodes.length
      ? await this.prisma.vnLocation.findMany({ where: { code: { in: locationCodes } } })
      : [];
    const locMap = new Map(locations.map((l) => [l.code, l.name]));

    const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const suffix = Math.floor(1000 + Math.random() * 9000);
    const orderCode = `OMS-${datePart}-${suffix}`;

    return this.prisma.$transaction(async (tx) => {
      const customer = await tx.customer.upsert({
        where: {
          organizationId_phone: {
            organizationId: user.organizationId,
            phone: dto.recipientPhone.trim(),
          },
        },
        update: {
          fullName: dto.recipientName,
          address: dto.shippingAddress,
          provinceCode: dto.provinceCode,
          districtCode: dto.districtCode,
          wardCode: dto.wardCode,
          totalOrders: { increment: 1 },
        },
        create: {
          organizationId: user.organizationId,
          fullName: dto.recipientName,
          phone: dto.recipientPhone.trim(),
          address: dto.shippingAddress,
          provinceCode: dto.provinceCode,
          districtCode: dto.districtCode,
          wardCode: dto.wardCode,
          totalOrders: 1,
        },
      });

      return tx.order.create({
        data: {
          organizationId: user.organizationId,
          warehouseId: warehouse.id,
          customerId: customer.id,
          orderCode,
          channel: dto.channel,
          status: DbOrderStatus.NEW,
          paymentMethod: dto.paymentMethod,
          paymentStatus,
          recipientName: dto.recipientName,
          recipientPhone: dto.recipientPhone.trim(),
          shippingAddress: dto.shippingAddress,
          provinceCode: dto.provinceCode,
          provinceName: dto.provinceCode ? locMap.get(dto.provinceCode) : undefined,
          districtCode: dto.districtCode,
          districtName: dto.districtCode ? locMap.get(dto.districtCode) : undefined,
          wardCode: dto.wardCode,
          wardName: dto.wardCode ? locMap.get(dto.wardCode) : undefined,
          subtotalAmount,
          shippingFee,
          discountAmount,
          totalAmount,
          codAmount,
          carrierCode: dto.carrierCode,
          customerNote: dto.customerNote,
          internalNote: dto.internalNote,
          items: { create: itemCreates },
          statusHistory: {
            create: [
              {
                toState: DbOrderStatus.NEW,
                note: `Created via ${dto.channel}`,
                changedBy: user.email,
              },
            ],
          },
        },
        include: { items: true, customer: true },
      });
    });
  }

  @Patch(':id/status')
  async transitionStatus(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: TransitionOrderDto,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findFirst({
        where: { id, organizationId: user.organizationId },
        include: { items: true },
      });
      if (!order) {
        throw new NotFoundException('Order not found');
      }

      if (!canTransitionOrderStatus(order.status as unknown as OrderStatus, dto.status as unknown as OrderStatus)) {
        throw new BadRequestException(`Cannot transition order from ${order.status} to ${dto.status}`);
      }

      // 1. NEW -> CONFIRMED: Reserve inventory
      if (order.status === DbOrderStatus.NEW && dto.status === DbOrderStatus.CONFIRMED) {
        for (const item of order.items) {
          const level = await tx.inventoryLevel.findUnique({
            where: { warehouseId_variantId: { warehouseId: order.warehouseId, variantId: item.variantId } },
          });
          const available = (level?.onHand ?? 0) - (level?.reserved ?? 0);
          if (available < item.quantity) {
            throw new BadRequestException(
              `Insufficient available stock for SKU ${item.sku} (available: ${available}, requested: ${item.quantity})`,
            );
          }
          await tx.inventoryLevel.update({
            where: { warehouseId_variantId: { warehouseId: order.warehouseId, variantId: item.variantId } },
            data: { reserved: { increment: item.quantity } },
          });
          await tx.stockMovement.create({
            data: {
              warehouseId: order.warehouseId,
              variantId: item.variantId,
              type: StockMovementType.RESERVE,
              quantity: item.quantity,
              referenceId: order.id,
              note: `Reserved for ${order.orderCode}`,
            },
          });
        }
      }

      // 2. READY_TO_SHIP -> SHIPPING: Deduct onHand and release reserved
      if (order.status === DbOrderStatus.READY_TO_SHIP && dto.status === DbOrderStatus.SHIPPING) {
        for (const item of order.items) {
          await tx.inventoryLevel.update({
            where: { warehouseId_variantId: { warehouseId: order.warehouseId, variantId: item.variantId } },
            data: {
              onHand: { decrement: item.quantity },
              reserved: { decrement: item.quantity },
            },
          });
          await tx.stockMovement.create({
            data: {
              warehouseId: order.warehouseId,
              variantId: item.variantId,
              type: StockMovementType.DEDUCT,
              quantity: -item.quantity,
              referenceId: order.id,
              note: `Shipped ${order.orderCode}`,
            },
          });
        }
      }

      // 3. CANCELLED from a reserved state: Release reserved stock
      if (dto.status === DbOrderStatus.CANCELLED && RESERVED_STATES.has(order.status)) {
        for (const item of order.items) {
          await tx.inventoryLevel.update({
            where: { warehouseId_variantId: { warehouseId: order.warehouseId, variantId: item.variantId } },
            data: { reserved: { decrement: item.quantity } },
          });
          await tx.stockMovement.create({
            data: {
              warehouseId: order.warehouseId,
              variantId: item.variantId,
              type: StockMovementType.RELEASE,
              quantity: item.quantity,
              referenceId: order.id,
              note: `Released on cancel ${order.orderCode}`,
            },
          });
        }
      }

      // 4. RETURNING -> RETURNED: Restock warehouse + increment customer return counter
      if (order.status === DbOrderStatus.RETURNING && dto.status === DbOrderStatus.RETURNED) {
        for (const item of order.items) {
          await tx.inventoryLevel.update({
            where: { warehouseId_variantId: { warehouseId: order.warehouseId, variantId: item.variantId } },
            data: { onHand: { increment: item.quantity } },
          });
          await tx.stockMovement.create({
            data: {
              warehouseId: order.warehouseId,
              variantId: item.variantId,
              type: StockMovementType.RESTOCK,
              quantity: item.quantity,
              referenceId: order.id,
              note: `Restocked returned order ${order.orderCode}`,
            },
          });
        }
        if (order.customerId) {
          const customer = await tx.customer.update({
            where: { id: order.customerId },
            data: { returnedOrders: { increment: 1 } },
          });
          if (customer.returnedOrders >= 2 && !customer.riskFlag) {
            await tx.customer.update({
              where: { id: order.customerId },
              data: { riskFlag: true },
            });
          }
        }
      }

      const updated = await tx.order.update({
        where: { id: order.id },
        data: {
          status: dto.status,
          ...(dto.carrierCode ? { carrierCode: dto.carrierCode } : {}),
          ...(dto.trackingNumber ? { trackingNumber: dto.trackingNumber } : {}),
          statusHistory: {
            create: {
              fromState: order.status,
              toState: dto.status,
              note: dto.note,
              changedBy: user.email,
            },
          },
        },
        include: { items: true, statusHistory: { orderBy: { createdAt: 'desc' } } },
      });

      return updated;
    });
  }
}

@Module({
  controllers: [OrdersController],
})
export class OrdersModule {}
