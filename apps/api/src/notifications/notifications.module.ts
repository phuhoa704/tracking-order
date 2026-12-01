import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Global,
  Injectable,
  Logger,
  Module,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsIn, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { formatVND } from '@oms/shared';
import { PrismaService } from '../prisma/prisma.module';
import { AuthUser, CurrentUser, JwtAuthGuard } from '../auth/auth.decorators';

const ZNS_TEMPLATES = ['ORDER_CONFIRMED', 'ORDER_SHIPPING', 'ORDER_DELIVERED'] as const;
type ZnsTemplate = (typeof ZNS_TEMPLATES)[number];

class SendZnsDto {
  @IsString()
  @IsNotEmpty()
  orderId!: string;

  @IsIn(ZNS_TEMPLATES)
  templateCode!: ZnsTemplate;

  @IsOptional()
  @IsString()
  customPhone?: string;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async sendOrderZns(organizationId: string, orderId: string, templateCode: ZnsTemplate, customPhone?: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, organizationId },
    });
    if (!order) throw new BadRequestException('Order not found');

    const phone = customPhone?.trim() || order.recipientPhone;
    const messageMap: Record<ZnsTemplate, string> = {
      ORDER_CONFIRMED: `[VietOMS] Cảm ơn ${order.recipientName}! Đơn hàng ${order.orderCode} (${formatVND(order.totalAmount)}) đã được xác nhận và đang chuẩn bị.`,
      ORDER_SHIPPING: `[VietOMS] Đơn hàng ${order.orderCode} đang được giao qua ${order.carrierCode || 'ĐVVC'}${order.trackingNumber ? ` (Mã vận đơn: ${order.trackingNumber})` : ''}. COD: ${formatVND(order.codAmount)}.`,
      ORDER_DELIVERED: `[VietOMS] Đơn hàng ${order.orderCode} đã giao thành công! Cảm ơn quý khách đã mua sắm.`,
    };

    const messagePreview = messageMap[templateCode];
    this.logger.log(`[ZALO ZNS SANDBOX] -> ${phone}: ${messagePreview}`);

    return this.prisma.notificationLog.create({
      data: {
        organizationId,
        orderId: order.id,
        channel: 'ZALO_ZNS',
        templateCode,
        recipientPhone: phone,
        recipientName: order.recipientName,
        messagePreview,
        status: 'SENT',
        isSandbox: !process.env.ZALO_OA_ACCESS_TOKEN,
      },
    });
  }
}

@ApiTags('Zalo ZNS & Notifications')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('notifications')
export class NotificationsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
  ) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.prisma.notificationLog.findMany({
      where: { organizationId: user.organizationId },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
  }

  @Post('send-zns')
  sendZns(@CurrentUser() user: AuthUser, @Body() dto: SendZnsDto) {
    return this.notificationsService.sendOrderZns(
      user.organizationId,
      dto.orderId,
      dto.templateCode,
      dto.customPhone,
    );
  }
}

@Global()
@Module({
  controllers: [NotificationsController],
  providers: [NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
