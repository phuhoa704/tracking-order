import {
  BadGatewayException,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Injectable,
  Logger,
  Post,
  UseGuards,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Queue } from 'bullmq';
import { IsNotEmpty, IsString, Matches } from 'class-validator';
import { ConnectionStatus, SalesChannel } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { AuthUser, CurrentUser, JwtAuthGuard } from '../auth/auth.decorators';
import { Roles, RolesGuard } from '../auth/roles.guard';
import { CryptoService } from './crypto.service';
import { CHANNEL_SYNC_QUEUE, isUniqueConstraintError } from './channel-sync.service';
import { CHANNEL_MANAGER_ROLES, SHOP_HELD_ELSEWHERE_MESSAGE } from './channels.controller';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { ShopeeApiError } from './adapters/shopee-client';
import { newOAuthState, saveOAuthState, takeOAuthState } from './oauth-state';

const STATE_KEY_PREFIX = 'oauth:shopee:state:';
const NOT_CONFIGURED_MESSAGE = 'Shopee credentials are not configured';
const INVALID_STATE_MESSAGE = 'Shopee authorization expired or invalid. Start again from Channels.';

export class ShopeeCallbackDto {
  @IsString()
  @IsNotEmpty()
  code!: string;

  @IsString()
  @Matches(/^\d+$/)
  shopId!: string;

  @IsString()
  @IsNotEmpty()
  state!: string;
}

@Injectable()
export class ShopeeOAuthService {
  private readonly logger = new Logger(ShopeeOAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly shopee: ShopeeAdapter,
    @InjectQueue(CHANNEL_SYNC_QUEUE) private readonly queue: Queue,
  ) {}

  async createAuthorizeUrl(user: AuthUser): Promise<{ url: string }> {
    this.assertConfigured();
    const state = newOAuthState();
    await saveOAuthState(this.queue, STATE_KEY_PREFIX, state, user);
    return { url: this.shopee.getAuthorizationUrl(state) };
  }

  async completeCallback(user: AuthUser, dto: ShopeeCallbackDto) {
    const authorizedAt = new Date();
    this.assertConfigured();
    if (!(await takeOAuthState(this.queue, STATE_KEY_PREFIX, dto.state, user))) {
      throw new BadRequestException(INVALID_STATE_MESSAGE);
    }

    const heldElsewhere = await this.prisma.channelConnection.findFirst({
      where: {
        channel: SalesChannel.SHOPEE,
        shopId: dto.shopId,
        organizationId: { not: user.organizationId },
      },
      select: { id: true },
    });
    if (heldElsewhere) {
      throw new ConflictException(SHOP_HELD_ELSEWHERE_MESSAGE);
    }

    let tokens: Awaited<ReturnType<ShopeeAdapter['exchangeAuthCode']>>;
    try {
      tokens = await this.shopee.exchangeAuthCode(dto.code, dto.shopId);
    } catch (err) {
      if (err instanceof ShopeeApiError) throw new BadGatewayException(err.message);
      throw err;
    }

    const shopName = await this.shopName(tokens.accessToken, dto.shopId);
    const data = {
      shopName,
      isSandbox: false,
      status: ConnectionStatus.CONNECTED,
      accessTokenEnc: this.crypto.encrypt(tokens.accessToken),
      refreshTokenEnc: this.crypto.encrypt(tokens.refreshToken),
      tokenExpiresAt: tokens.expiresAt,
      lastAuthorizedAt: authorizedAt,
    };

    try {
      return await this.prisma.channelConnection.upsert({
        where: {
          organizationId_channel_shopId: {
            organizationId: user.organizationId,
            channel: SalesChannel.SHOPEE,
            shopId: dto.shopId,
          },
        },
        update: data,
        create: {
          ...data,
          organizationId: user.organizationId,
          channel: SalesChannel.SHOPEE,
          shopId: dto.shopId,
        },
        select: {
          id: true,
          channel: true,
          shopId: true,
          shopName: true,
          status: true,
          isSandbox: true,
          tokenExpiresAt: true,
        },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) throw new ConflictException(SHOP_HELD_ELSEWHERE_MESSAGE);
      throw err;
    }
  }

  private async shopName(accessToken: string, shopId: string): Promise<string> {
    try {
      return await this.shopee.getShopName(accessToken, shopId);
    } catch (err) {
      const code = err instanceof ShopeeApiError ? err.code : 'invalid_shop_info';
      this.logger.warn(`Shopee shop name lookup failed: ${code}`);
      return `Shopee shop ${shopId}`;
    }
  }

  private assertConfigured(): void {
    if (!this.shopee.client.isConfigured) {
      throw new BadRequestException(NOT_CONFIGURED_MESSAGE);
    }
  }
}

@ApiTags('Channels & Sync')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('channels/shopee')
export class ShopeeOAuthController {
  constructor(private readonly oauth: ShopeeOAuthService) {}

  @Post('authorize')
  @Roles(CHANNEL_MANAGER_ROLES)
  authorize(@CurrentUser() user: AuthUser) {
    return this.oauth.createAuthorizeUrl(user);
  }

  @Post('callback')
  @Roles(CHANNEL_MANAGER_ROLES)
  callback(@CurrentUser() user: AuthUser, @Body() dto: ShopeeCallbackDto) {
    return this.oauth.completeCallback(user, dto);
  }
}
