import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { ConnectionStatus, Prisma, SalesChannel, SyncJobStatus } from '@oms/database';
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

export const TOKEN_REFRESH_FAILED_SUMMARY = 'Shopee token refresh failed';

export interface TokenRefreshFailure {
  errorMessage: string | null;
  createdAt: Date;
}

// A failure log stays current only while the connection still holds the tokenExpiresAt it was written about:
// every token write (refresh, Connect, Shopee callback) sets a new one.
export function tokenRefreshFailureOf(
  connection: { status: ConnectionStatus; tokenExpiresAt: Date | null },
  latestLog:
    | { status: SyncJobStatus; errorMessage: string | null; payload: Prisma.JsonValue; createdAt: Date }
    | undefined,
): TokenRefreshFailure | null {
  if (connection.status !== ConnectionStatus.CONNECTED) return null;
  if (!latestLog || latestLog.status !== SyncJobStatus.FAILED) return null;
  const payload = latestLog.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (!Object.prototype.hasOwnProperty.call(payload, 'tokenExpiresAt')) return null;
  const current = connection.tokenExpiresAt?.toISOString() ?? null;
  if (payload.tokenExpiresAt !== current) return null;
  return { errorMessage: latestLog.errorMessage, createdAt: latestLog.createdAt };
}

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
      const name = err instanceof Error ? err.name : 'UnknownError';
      this.logger.error(`Could not register the Shopee token refresh schedule: ${name}`);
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
      const current = await this.prisma.channelConnection.findFirst({
        where: { id: connection.id, refreshTokenEnc: readRefreshTokenEnc, status: ConnectionStatus.CONNECTED },
        select: { tokenExpiresAt: true },
      });
      if (!current) return;
      await this.prisma.syncJobLog.create({
        data: {
          organizationId: connection.organizationId,
          channelConnectionId: connection.id,
          jobType: 'REFRESH_TOKEN',
          status: SyncJobStatus.FAILED,
          summary: TOKEN_REFRESH_FAILED_SUMMARY,
          errorMessage: name,
          startedAt,
          finishedAt: new Date(),
          payload: { tokenExpiresAt: current.tokenExpiresAt?.toISOString() ?? null },
        },
      });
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
