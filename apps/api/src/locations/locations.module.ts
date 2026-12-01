import { Controller, Get, Module, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../prisma/prisma.module';

@ApiTags('Locations')
@Controller('locations')
export class LocationsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('provinces')
  getProvinces() {
    return this.prisma.vnLocation.findMany({
      where: { type: 'PROVINCE' },
      orderBy: { name: 'asc' },
    });
  }

  @Get('districts')
  getDistricts(@Query('provinceCode') provinceCode: string) {
    return this.prisma.vnLocation.findMany({
      where: { type: 'DISTRICT', parentCode: provinceCode },
      orderBy: { name: 'asc' },
    });
  }

  @Get('wards')
  getWards(@Query('districtCode') districtCode: string) {
    return this.prisma.vnLocation.findMany({
      where: { type: 'WARD', parentCode: districtCode },
      orderBy: { name: 'asc' },
    });
  }
}

@Module({
  controllers: [LocationsController],
})
export class LocationsModule {}
