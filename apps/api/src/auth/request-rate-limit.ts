import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import type { Request, Response } from 'express';
import { CHANNEL_SYNC_QUEUE } from '../channels/channel-sync.service';

export const RATE_LIMITED_MESSAGE = 'Too many requests. Try again later.';
export const RATE_LIMIT_REDIS_TIME_LIMIT_MS = 2000;
export const RATE_LIMIT_WINDOW_SECONDS = 60;
export const WEBHOOK_RATE_LIMIT = 120;
export const WEBHOOK_RATE_LIMIT_KEY_PREFIX = 'ratelimit:webhook:';

export type RateLimitResult = { limited: false } | { limited: true; retryAfterSeconds: number };

// KEYS[1] counter; ARGV[1] window in ms. Returns {count, ms left in the window}.
const COUNT_SCRIPT = [
  "local count = redis.call('INCR', KEYS[1])",
  "local ttl = redis.call('PTTL', KEYS[1])",
  'if ttl < 0 then',
  "  redis.call('PEXPIRE', KEYS[1], ARGV[1])",
  '  ttl = tonumber(ARGV[1])',
  'end',
  'return {count, ttl}',
].join('\n');

// BullMQ types its client as IRedisClient; at runtime it is the ioredis client.
interface RateLimitStore {
  status?: string;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

class StoreTimedOut extends Error {}
class StoreNotReady extends Error {}

function failureReason(err: unknown): string {
  if (err instanceof StoreTimedOut) return 'timed out';
  if (err instanceof StoreNotReady) return 'not ready';
  if (err instanceof Error) return err.name || 'Error';
  return 'UnknownError';
}

export class RequestRateLimiter {
  constructor(
    private readonly queue: Queue,
    private readonly logger: Logger,
  ) {}

  async consume(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    let reply: unknown;
    try {
      reply = await this.withStore((store) => store.eval(COUNT_SCRIPT, 1, key, windowSeconds * 1000));
    } catch (err) {
      this.logger.warn(`Rate limit store unavailable: ${failureReason(err)}`);
      return { limited: false };
    }
    const [count, pttl] = Array.isArray(reply) ? reply.map(Number) : [];
    if (!(count > limit)) return { limited: false };
    return { limited: true, retryAfterSeconds: Math.min(windowSeconds, Math.max(1, Math.ceil(pttl / 1000))) };
  }

  // BullMQ sets maxRetriesPerRequest: null, so with Redis down both queue.client and every command wait forever.
  private async withStore<T>(use: (store: RateLimitStore) => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeLimit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new StoreTimedOut()), RATE_LIMIT_REDIS_TIME_LIMIT_MS);
    });
    try {
      return await Promise.race([
        (async () => {
          const store = (await this.queue.client) as unknown as RateLimitStore;
          // A command sent while ioredis is not ready waits in its offline queue until Redis returns.
          if (store.status !== 'ready') throw new StoreNotReady();
          return use(store);
        })(),
        timeLimit,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

@Injectable()
export class WebhookRateLimitGuard implements CanActivate {
  private readonly limiter: RequestRateLimiter;

  constructor(@InjectQueue(CHANNEL_SYNC_QUEUE) queue: Queue) {
    this.limiter = new RequestRateLimiter(queue, new Logger(WebhookRateLimitGuard.name));
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    if (!req.ip) throw this.limited(res, RATE_LIMIT_WINDOW_SECONDS);

    const routePath: unknown = req.route?.path;
    const route =
      typeof routePath === 'string' ? routePath : `${context.getClass().name}.${context.getHandler().name}`;
    const result = await this.limiter.consume(
      `${WEBHOOK_RATE_LIMIT_KEY_PREFIX}${route}:${req.ip}`,
      WEBHOOK_RATE_LIMIT,
      RATE_LIMIT_WINDOW_SECONDS,
    );
    if (result.limited) throw this.limited(res, result.retryAfterSeconds);
    return true;
  }

  private limited(res: Response, retryAfterSeconds: number): HttpException {
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return new HttpException(RATE_LIMITED_MESSAGE, HttpStatus.TOO_MANY_REQUESTS);
  }
}
