import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import type { AuthUser } from './auth.decorators';

export const Roles = Reflector.createDecorator<Role[]>();

export const FORBIDDEN_ROLE_MESSAGE = 'Your role may not perform this action';

// The JWT role claim is not trusted: tokens live for days, so a demoted or removed member would keep it.
export async function membershipRole(
  prisma: PrismaService,
  user: AuthUser | undefined,
): Promise<Role | null> {
  if (!user?.userId || !user.organizationId) return null;
  const membership = await prisma.membership.findUnique({
    where: { userId_organizationId: { userId: user.userId, organizationId: user.organizationId } },
    select: { role: true },
  });
  return membership?.role ?? null;
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const roles = this.reflector.getAllAndOverride(Roles, [context.getHandler(), context.getClass()]);
    if (!roles) return true;

    const request = context.switchToHttp().getRequest<{ user?: AuthUser }>();
    const role = await membershipRole(this.prisma, request.user);
    if (!role || !roles.includes(role)) {
      throw new ForbiddenException(FORBIDDEN_ROLE_MESSAGE);
    }
    return true;
  }
}
