import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { ConnectionStatus, SalesChannel, SyncJobStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { CryptoService } from './crypto.service';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { ShopeeApiError } from './adapters/shopee-client';
import { CHANNEL_SYNC_QUEUE } from './channel-sync.service';

export const SHOPEE_TOKEN_REFRESH_SCHEDULER = 'shopee-token-refresh';
export const SHOPEE_TOKEN_REFRESH_JOB = 'refresh-shopee-tokens';

const REFRESH_EVERY_MS = 30 * 60 * 1000;
// Shopee access tokens last 4 hours (unverified); a 90-minute window gives three runs before expiry.
const REFRESH_WINDOW_MS = 90 * 60 * 1000;

interface DueConnection {
  id: string;
  organizationId: string;
  shopId: string;
  refreshTokenEnc: string | null;
}

@Injectable()
export class ShopeeTokenRefreshService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ShopeeTokenRefreshService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly shopee: ShopeeAdapter,
    @InjectQueue(CHANNEL_SYNC_QUEUE) private readonly queue: Queue,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        SHOPEE_TOKEN_REFRESH_SCHEDULER,
        { every: REFRESH_EVERY_MS },
        {
          name: SHOPEE_TOKEN_REFRESH_JOB,
          data: {},
          opts: { removeOnComplete: true, removeOnFail: 20 },
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Could not register the Shopee token refresh schedule: ${message}`);
    }
  }

  async refreshDueTokens(): Promise<void> {
    if (!this.shopee.client.isConfigured) return;

    const dueBefore = new Date(Date.now() + REFRESH_WINDOW_MS);
    const connections: DueConnection[] = await this.prisma.channelConnection.findMany({
      where: {
        channel: SalesChannel.SHOPEE,
        isSandbox: false,
        status: ConnectionStatus.CONNECTED,
        refreshTokenEnc: { not: null },
        OR: [{ tokenExpiresAt: null }, { tokenExpiresAt: { lte: dueBefore } }],
      },
      select: { id: true, organizationId: true, shopId: true, refreshTokenEnc: true },
    });

    for (const connection of connections) {
      await this.refreshOne(connection);
    }
  }

  private async refreshOne(connection: DueConnection): Promise<void> {
    const readRefreshTokenEnc = connection.refreshTokenEnc;
    if (!readRefreshTokenEnc) return;
    const startedAt = new Date();

    try {
      const refreshToken = this.crypto.decrypt(readRefreshTokenEnc);
      const tokens = await this.shopee.refreshAccessToken(refreshToken, connection.shopId);
      await this.prisma.channelConnection.updateMany({
        where: { id: connection.id, refreshTokenEnc: readRefreshTokenEnc },
        data: {
          accessTokenEnc: this.crypto.encrypt(tokens.accessToken),
          refreshTokenEnc: this.crypto.encrypt(tokens.refreshToken),
          tokenExpiresAt: tokens.expiresAt,
        },
      });
    } catch (err) {
      try {
        await this.handleFailure(connection, readRefreshTokenEnc, err, startedAt);
      } catch (handlerErr) {
        const name = handlerErr instanceof Error ? handlerErr.name : 'UnknownError';
        this.logger.error(`Shopee token refresh of connection ${connection.id} failed: ${name}`);
      }
    }
  }

  private async handleFailure(
    connection: DueConnection,
    readRefreshTokenEnc: string,
    err: unknown,
    startedAt: Date,
  ): Promise<void> {
    if (!(err instanceof ShopeeApiError)) {
      const name = err instanceof Error ? err.name : 'UnknownError';
      this.logger.error(`Shopee token refresh of connection ${connection.id} failed: ${name}`);
      return;
    }

    if (this.isTemporary(err)) {
      this.logger.warn(`Shopee token refresh of connection ${connection.id} will retry: ${err.code}`);
      return;
    }

    const { count } = await this.prisma.channelConnection.updateMany({
      where: { id: connection.id, refreshTokenEnc: readRefreshTokenEnc },
      data: { status: ConnectionStatus.EXPIRED },
    });
    if (count === 0) return;

    await this.prisma.syncJobLog.create({
      data: {
        organizationId: connection.organizationId,
        channelConnectionId: connection.id,
        jobType: 'REFRESH_TOKEN',
        status: SyncJobStatus.FAILED,
        summary: 'Shopee token refresh refused',
        errorMessage: err.message,
        startedAt,
        finishedAt: new Date(),
      },
    });
    this.logger.warn(`Shopee refused the token refresh of connection ${connection.id}: ${err.code}`);
  }

  // invalid_response follows a 2xx answer whose token fields are missing, so it is a refusal despite having no status.
  private isTemporary(err: ShopeeApiError): boolean {
    if (err.status === undefined) return err.code !== 'invalid_response';
    return err.status === 429 || err.status >= 500;
  }
}
