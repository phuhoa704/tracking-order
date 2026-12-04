import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { AuthUser } from './auth.decorators';

// Both values are public in the repository: anyone could sign a token with them.
const FORMER_DEFAULT_JWT_SECRET = 'dev-oms-vietnam-super-secret-jwt-key-32chars';
const EXAMPLE_JWT_SECRET = 'change-me-in-production-super-secret-jwt-key-32chars';

export function resolveJwtSecret(config: ConfigService): string {
  const secret = config.get<string>('JWT_SECRET') ?? '';
  const shopeeConfigured =
    (config.get<string>('SHOPEE_PARTNER_ID', '') ?? '').trim() !== '' ||
    (config.get<string>('SHOPEE_PARTNER_KEY', '') ?? '').trim() !== '';
  if (
    secret.trim() === '' ||
    secret === FORMER_DEFAULT_JWT_SECRET ||
    (shopeeConfigured && secret === EXAMPLE_JWT_SECRET)
  ) {
    throw new Error('JWT_SECRET must be set to a secret value');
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
