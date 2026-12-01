import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { AuthUser } from './auth.decorators';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(config: ConfigService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.get<string>('JWT_SECRET', 'dev-oms-vietnam-super-secret-jwt-key-32chars'),
    });
  }

  async validate(payload: AuthUser): Promise<AuthUser> {
    if (!payload?.userId || !payload?.organizationId) {
      throw new UnauthorizedException('Invalid token payload');
    }
    return payload;
  }
}
