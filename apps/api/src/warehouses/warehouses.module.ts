import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Global,
  Injectable,
  Module,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { PrismaService } from '../prisma/prisma.module';
import { AuthUser, CurrentUser, JwtAuthGuard } from '../auth/auth.decorators';

// Northern Vietnam province codes (Hà Nội, Hải Phòng, Quảng Ninh, Bắc Ninh, etc.)
const NORTH_PROVINCES = new Set(['01', '31', '22', '27', '30', '33', '35', '36', '37']);

class CreateWarehouseDto {
  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsString()
  @IsNotEmpty()
  code!: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsString()
  provinceCode?: string;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}

@Injectable()
export class WarehousesService {
  constructor(private readonly prisma: PrismaService) {}

  async resolveOptimalWarehouse(
    organizationId: string,
    provinceCode?: string | null,
    items?: { variantId: string; quantity: number }[],
  ) {
    const warehouses = await this.prisma.warehouse.findMany({
      where: { organizationId },
      include: { inventoryLevels: true },
      orderBy: { isDefault: 'desc' },
    });
    if (!warehouses.length) {
      throw new BadRequestException('No warehouse configured for organization');
    }

    const hasStock = (wh: (typeof warehouses)[number]) => {
      if (!items?.length) return true;
      const levelMap = new Map(wh.inventoryLevels.map((l) => [l.variantId, l.onHand - l.reserved]));
      return items.every((it) => (levelMap.get(it.variantId) ?? 0) >= it.quantity);
    };

    // 1. Exact province match with sufficient stock
    if (provinceCode) {
      const exact = warehouses.find((w) => w.provinceCode === provinceCode && hasStock(w));
      if (exact) return { warehouse: exact, reason: `Matched customer province (${provinceCode})` };

      // 2. Regional match (North vs South)
      const isNorth = NORTH_PROVINCES.has(provinceCode);
      const regional = warehouses.find(
        (w) => w.provinceCode && NORTH_PROVINCES.has(w.provinceCode) === isNorth && hasStock(w),
      );
      if (regional) {
        return {
          warehouse: regional,
          reason: `Matched ${isNorth ? 'Northern' : 'Southern/Central'} region`,
        };
      }
    }

    // 3. Fallback to default warehouse with stock, or default warehouse
    const withStock = warehouses.find((w) => hasStock(w)) ?? warehouses[0];
    return { warehouse: withStock, reason: 'Default warehouse fallback' };
  }
}

@ApiTags('Warehouses & Smart Routing')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('warehouses')
export class WarehousesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly warehousesService: WarehousesService,
  ) {}

  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const warehouses = await this.prisma.warehouse.findMany({
      where: { organizationId: user.organizationId },
      include: {
        inventoryLevels: true,
        _count: { select: { orders: true } },
      },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });

    return warehouses.map((w) => ({
      id: w.id,
      name: w.name,
      code: w.code,
      address: w.address,
      provinceCode: w.provinceCode,
      isDefault: w.isDefault,
      orderCount: w._count.orders,
      totalOnHand: w.inventoryLevels.reduce((s, l) => s + l.onHand, 0),
      totalReserved: w.inventoryLevels.reduce((s, l) => s + l.reserved, 0),
    }));
  }

  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() dto: CreateWarehouseDto) {
    return this.prisma.warehouse.create({
      data: {
        organizationId: user.organizationId,
        name: dto.name,
        code: dto.code.trim().toUpperCase(),
        address: dto.address,
        provinceCode: dto.provinceCode,
        isDefault: dto.isDefault ?? false,
      },
    });
  }

  @Get('route-preview')
  async routePreview(
    @CurrentUser() user: AuthUser,
    @Query('provinceCode') provinceCode?: string,
  ) {
    const res = await this.warehousesService.resolveOptimalWarehouse(user.organizationId, provinceCode);
    return {
      provinceCode: provinceCode || null,
      selectedWarehouse: {
        id: res.warehouse.id,
        code: res.warehouse.code,
        name: res.warehouse.name,
        provinceCode: res.warehouse.provinceCode,
      },
      reason: res.reason,
    };
  }
}

@Global()
@Module({
  controllers: [WarehousesController],
  providers: [WarehousesService],
  exports: [WarehousesService],
})
export class WarehousesModule {}
