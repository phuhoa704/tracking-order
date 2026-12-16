import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { AuthUser } from './auth.decorators';

// Both values are public in the repository: anyone could sign a token with them.
const FORMER_DEFAULT_JWT_SECRET = 'dev-oms-vietnam-super-secret-jwt-key-32chars';
const EXAMPLE_JWT_SECRET = 'change-me-in-production-super-secret-jwt-key-32chars';
// HS256 needs a key of at least 256 bits.
const MIN_JWT_SECRET_LENGTH = 32;

export function resolveJwtSecret(config: ConfigService): string {
  const secret = config.get<string>('JWT_SECRET') ?? '';
  const shopeeConfigured =
    (config.get<string>('SHOPEE_PARTNER_ID', '') ?? '').trim() !== '' ||
    (config.get<string>('SHOPEE_PARTNER_KEY', '') ?? '').trim() !== '';
  const tiktokConfigured =
    (config.get<string>('TIKTOK_APP_KEY', '') ?? '').trim() !== '' ||
    (config.get<string>('TIKTOK_APP_SECRET', '') ?? '').trim() !== '';
  const production = (config.get<string>('NODE_ENV', '') ?? '').trim().toLowerCase() === 'production';
  const strict = shopeeConfigured || tiktokConfigured || production;
  const trimmed = secret.trim();
  if (
    trimmed === '' ||
    trimmed === FORMER_DEFAULT_JWT_SECRET ||
    (strict && trimmed === EXAMPLE_JWT_SECRET)
  ) {
    throw new Error('JWT_SECRET must be set to a secret value');
  }
  if (strict && trimmed.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(
      shopeeConfigured
        ? 'JWT_SECRET must be at least 32 characters when Shopee credentials are set'
        : tiktokConfigured
          ? 'JWT_SECRET must be at least 32 characters when TikTok Shop credentials are set'
          : 'JWT_SECRET must be at least 32 characters when NODE_ENV=production',
    );
  }
  return secret;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(config: ConfigService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: resolveJwtSecret(config),
    });
  }

  async validate(payload: AuthUser): Promise<AuthUser> {
    if (!payload?.userId || !payload?.organizationId) {
      throw new UnauthorizedException('Invalid token payload');
    }
    return payload;
  }
}
