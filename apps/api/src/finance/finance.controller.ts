import { BadRequestException, Body, Controller, Get, Header, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsEnum, IsNumber, IsOptional, IsString, ValidateNested } from 'class-validator';
import { CarrierCode } from '@oms/database';
import { AuthUser, CurrentUser, JwtAuthGuard } from '../auth/auth.decorators';
import { FinanceService, ReconciliationRowInput } from './finance.service';

class ReconciliationRowDto implements ReconciliationRowInput {
  @IsString()
  trackingNumber!: string;

  @IsNumber()
  actualCod!: number;

  @IsNumber()
  shippingFee!: number;

  @IsOptional()
  @IsString()
  note?: string;
}

class ImportReconciliationDto {
  @IsEnum(CarrierCode)
  carrier!: CarrierCode;

  @IsOptional()
  @IsString()
  fileName?: string;

  @IsOptional()
  @IsString()
  csvText?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReconciliationRowDto)
  rows?: ReconciliationRowDto[];
}

class GenerateSampleDto {
  @IsEnum(CarrierCode)
  carrier!: CarrierCode;
}

@ApiTags('Finance, COD Reconciliation & Analytics')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('finance')
export class FinanceController {
  constructor(private readonly financeService: FinanceService) {}

  @Get('analytics')
  analytics(@CurrentUser() user: AuthUser) {
    return this.financeService.getAnalytics(user.organizationId);
  }

  @Get('reconciliations')
  listReconciliations(@CurrentUser() user: AuthUser) {
    return this.financeService.listReconciliations(user.organizationId);
  }

  @Post('reconciliations/import')
  importReconciliation(@CurrentUser() user: AuthUser, @Body() dto: ImportReconciliationDto) {
    let parsedRows: ReconciliationRowInput[] = dto.rows ?? [];

    if (!parsedRows.length && dto.csvText) {
      const lines = dto.csvText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      parsedRows = lines
        .filter((line, idx) => !(idx === 0 && line.toLowerCase().includes('tracking')))
        .map((line) => {
          const [trackingNumber, actualCod, shippingFee, note] = line.split(',').map((c) => c.trim());
          return {
            trackingNumber: trackingNumber || '',
            actualCod: Number(actualCod || 0),
            shippingFee: Number(shippingFee || 0),
            note: note || undefined,
          };
        })
        .filter((r) => Boolean(r.trackingNumber));
    }

    if (!parsedRows.length) {
      throw new BadRequestException('Provide CSV text or rows array with trackingNumber,actualCod,shippingFee');
    }

    return this.financeService.importReconciliation(user.organizationId, dto.carrier, parsedRows, dto.fileName);
  }

  @Post('reconciliations/generate-sample')
  generateSample(@CurrentUser() user: AuthUser, @Body() dto: GenerateSampleDto) {
    return this.financeService.generateSampleReconciliation(user.organizationId, dto.carrier);
  }

  @Post('reconciliations/:id/settle')
  settle(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.financeService.settleReconciliation(user.organizationId, id);
  }

  @Get('export/misa-csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="vietoms-misa-einvoice.csv"')
  exportMisaCsv(@CurrentUser() user: AuthUser) {
    return this.financeService.exportMisaCsv(user.organizationId);
  }
}
