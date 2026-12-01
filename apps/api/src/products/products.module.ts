import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Module,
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
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { StockMovementType } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { AuthUser, CurrentUser, JwtAuthGuard } from '../auth/auth.decorators';
import { ChannelSyncService } from '../channels/channel-sync.service';

class CreateVariantDto {
  @IsString()
  @IsNotEmpty()
  sku!: string;

  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsInt()
  @Min(0)
  costPrice!: number;

  @IsInt()
  @Min(0)
  sellPrice!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  weightGrams?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  initialStock?: number;
}

class CreateProductDto {
  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsOptional()
  @IsString()
  category?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateVariantDto)
  variants!: CreateVariantDto[];
}

class AdjustStockDto {
  @IsInt()
  delta!: number;

  @IsOptional()
  @IsString()
  note?: string;
}

@ApiTags('Products & Inventory')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('products')
export class ProductsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly channelSync: ChannelSyncService,
  ) {}

  @Get()
  async list(@CurrentUser() user: AuthUser, @Query('search') search?: string) {
    const products = await this.prisma.product.findMany({
      where: {
        organizationId: user.organizationId,
        ...(search
          ? {
              OR: [
                { name: { contains: search, mode: 'insensitive' } },
                { variants: { some: { sku: { contains: search, mode: 'insensitive' } } } },
              ],
            }
          : {}),
      },
      include: {
        variants: {
          include: {
            inventoryLevels: { include: { warehouse: true } },
          },
          orderBy: { sku: 'asc' },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return products.map((p) => ({
      ...p,
      variants: p.variants.map((v) => {
        const onHand = v.inventoryLevels.reduce((sum, l) => sum + l.onHand, 0);
        const reserved = v.inventoryLevels.reduce((sum, l) => sum + l.reserved, 0);
        return { ...v, onHand, reserved, available: onHand - reserved };
      }),
    }));
  }

  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() dto: CreateProductDto) {
    if (!dto.variants?.length) {
      throw new BadRequestException('At least one variant/SKU is required');
    }

    const warehouse = await this.prisma.warehouse.findFirst({
      where: { organizationId: user.organizationId },
      orderBy: { isDefault: 'desc' },
    });
    if (!warehouse) {
      throw new BadRequestException('No warehouse found for organization');
    }

    return this.prisma.$transaction(async (tx) => {
      const product = await tx.product.create({
        data: {
          organizationId: user.organizationId,
          name: dto.name,
          category: dto.category,
          description: dto.description,
          variants: {
            create: dto.variants.map((v) => ({
              sku: v.sku.trim().toUpperCase(),
              name: v.name,
              costPrice: v.costPrice,
              sellPrice: v.sellPrice,
              weightGrams: v.weightGrams ?? 200,
            })),
          },
        },
        include: { variants: true },
      });

      for (let i = 0; i < product.variants.length; i++) {
        const createdVariant = product.variants[i];
        const initialStock = dto.variants[i].initialStock ?? 0;
        await tx.inventoryLevel.create({
          data: {
            warehouseId: warehouse.id,
            variantId: createdVariant.id,
            onHand: initialStock,
            reserved: 0,
          },
        });
        if (initialStock > 0) {
          await tx.stockMovement.create({
            data: {
              warehouseId: warehouse.id,
              variantId: createdVariant.id,
              type: StockMovementType.ADJUSTMENT,
              quantity: initialStock,
              note: 'Initial stock on product creation',
            },
          });
        }
      }

      return product;
    });
  }

  @Patch('variants/:variantId/stock')
  async adjustStock(
    @CurrentUser() user: AuthUser,
    @Param('variantId') variantId: string,
    @Body() dto: AdjustStockDto,
  ) {
    const variant = await this.prisma.productVariant.findFirst({
      where: { id: variantId, product: { organizationId: user.organizationId } },
    });
    if (!variant) {
      throw new BadRequestException('Variant not found');
    }

    const warehouse = await this.prisma.warehouse.findFirst({
      where: { organizationId: user.organizationId },
      orderBy: { isDefault: 'desc' },
    });
    if (!warehouse) {
      throw new BadRequestException('Warehouse not found');
    }

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.inventoryLevel.upsert({
        where: { warehouseId_variantId: { warehouseId: warehouse.id, variantId } },
        update: { onHand: { increment: dto.delta } },
        create: { warehouseId: warehouse.id, variantId, onHand: Math.max(0, dto.delta), reserved: 0 },
      });

      if (existing.onHand < existing.reserved) {
        throw new BadRequestException('On-hand stock cannot be lower than reserved stock');
      }

      await tx.stockMovement.create({
        data: {
          warehouseId: warehouse.id,
          variantId,
          type: StockMovementType.ADJUSTMENT,
          quantity: dto.delta,
          note: dto.note || 'Manual stock adjustment',
        },
      });

      return { ...existing, available: existing.onHand - existing.reserved };
    }).then(async (result) => {
      // Automatically broadcast updated stock to connected Shopee/TikTok Shop listings
      await this.channelSync.enqueueInventoryPush(user.organizationId, undefined, variantId).catch(() => {});
      return result;
    });
  }
}

@Module({
  controllers: [ProductsController],
})
export class ProductsModule {}
