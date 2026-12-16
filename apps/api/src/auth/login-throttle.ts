import { createHash } from 'crypto';
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { CHANNEL_SYNC_QUEUE } from '../channels/channel-sync.service';

export const LOGIN_THROTTLED_MESSAGE = 'Too many sign-in attempts. Try again later.';
export const LOGIN_UNAVAILABLE_MESSAGE = 'Sign-in is temporarily unavailable. Try again later.';
export const LOGIN_THROTTLE_REDIS_TIME_LIMIT_MS = 2000;

const IP_KEY_PREFIX = 'auth:login:ip:';
const EMAIL_KEY_PREFIX = 'auth:login:email:';
const IP_WINDOW_SECONDS = 60;
const IP_MAX_REQUESTS = 20;
const EMAIL_WINDOW_SECONDS = 900;
const EMAIL_MAX_FAILURES = 5;

// KEYS[1] counter; ARGV[1] ttl in seconds; ARGV[2] count at which the ttl is set again.
const COUNT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 or count == tonumber(ARGV[2]) then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return count
`;

// BullMQ types its client as IRedisClient; at runtime it is the ioredis client.
interface ThrottleStore {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
  del(key: string): Promise<number>;
}

export function trustProxySetting(env: NodeJS.ProcessEnv = process.env): string {
  return env.API_TRUST_PROXY?.trim() || 'loopback';
}

function emailKey(email: string): string {
  const digest = createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
  return `${EMAIL_KEY_PREFIX}${digest}`;
}

class StoreTimedOut extends Error {}

function failureReason(err: unknown): string {
  if (err instanceof StoreTimedOut) return 'timed out';
  if (err instanceof Error) return err.name || 'Error';
  return 'UnknownError';
}

@Injectable()
export class LoginThrottleService {
  private readonly logger = new Logger(LoginThrottleService.name);

  constructor(@InjectQueue(CHANNEL_SYNC_QUEUE) private readonly queue: Queue) {}

  async checkIp(ip: string | undefined): Promise<void> {
    if (!ip) throw this.throttled();
    const count = await this.count(`${IP_KEY_PREFIX}${ip}`, IP_WINDOW_SECONDS, 1);
    if (count > IP_MAX_REQUESTS) throw this.throttled();
  }

  async checkEmail(email: string): Promise<void> {
    const count = await this.count(emailKey(email), EMAIL_WINDOW_SECONDS, EMAIL_MAX_FAILURES);
    if (count > EMAIL_MAX_FAILURES) throw this.throttled();
  }

  async clearEmail(email: string): Promise<void> {
    await this.withStore((store) => store.del(emailKey(email)));
  }

  private async count(key: string, ttlSeconds: number, extendAt: number): Promise<number> {
    const result = await this.withStore((store) => store.eval(COUNT_SCRIPT, 1, key, ttlSeconds, extendAt));
    return Number(result);
  }

  // BullMQ sets maxRetriesPerRequest: null, so with Redis down both queue.client and every command wait forever.
  private async withStore<T>(use: (store: ThrottleStore) => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeLimit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new StoreTimedOut()), LOGIN_THROTTLE_REDIS_TIME_LIMIT_MS);
    });
    try {
      return await Promise.race([(async () => use(await this.store()))(), timeLimit]);
    } catch (err) {
      this.logger.warn(`Sign-in throttle store unavailable: ${failureReason(err)}`);
      throw new HttpException(LOGIN_UNAVAILABLE_MESSAGE, HttpStatus.SERVICE_UNAVAILABLE);
    } finally {
      clearTimeout(timer);
    }
  }

  private throttled(): HttpException {
    return new HttpException(LOGIN_THROTTLED_MESSAGE, HttpStatus.TOO_MANY_REQUESTS);
  }

  private async store(): Promise<ThrottleStore> {
    return (await this.queue.client) as unknown as ThrottleStore;
  }
}
