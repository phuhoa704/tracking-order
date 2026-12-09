import { randomBytes } from 'crypto';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Ip,
  Module,
  Patch,
  Post,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsOptional, IsString, MinLength } from 'class-validator';
import * as bcrypt from 'bcryptjs';
import { Role } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { AuthUser, CurrentUser, JwtAuthGuard } from './auth.decorators';
import { JwtStrategy, resolveJwtSecret } from './jwt.strategy';
import { LoginThrottleService } from './login-throttle';

export const PASSWORD_HASH_COST = 10;
export const DUMMY_PASSWORD_HASH = bcrypt.hashSync(randomBytes(32).toString('base64url'), PASSWORD_HASH_COST);

class LoginDto {
  @IsEmail()
  email!: string;

  @IsString()
  @MinLength(6)
  password!: string;
}

class RegisterDto {
  @IsEmail()
  email!: string;

  @IsString()
  @MinLength(6)
  password!: string;

  @IsString()
  @IsNotEmpty()
  fullName!: string;

  @IsString()
  @IsNotEmpty()
  organizationName!: string;

  @IsOptional()
  @IsString()
  phone?: string;
}

class UpdateProfileDto {
  @IsString()
  @IsNotEmpty()
  fullName!: string;

  @IsOptional()
  @IsString()
  phone?: string;
}

class ChangePasswordDto {
  @IsString()
  @MinLength(6)
  currentPassword!: string;

  @IsString()
  @MinLength(6)
  newPassword!: string;
}

class UpdateOrganizationDto {
  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsString()
  address?: string;
}

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly loginThrottle: LoginThrottleService,
  ) {}

  @Post('register')
  async register(@Body() dto: RegisterDto) {
    const existing = await this.prisma.user.findUnique({ where: { email: dto.email.toLowerCase() } });
    if (existing) {
      throw new BadRequestException('Email already registered');
    }

    const slugBase = dto.organizationName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
    const slug = `${slugBase || 'shop'}-${Date.now().toString(36)}`;
    const passwordHash = await bcrypt.hash(dto.password, PASSWORD_HASH_COST);

    const result = await this.prisma.$transaction(async (tx) => {
      const org = await tx.organization.create({
        data: { name: dto.organizationName, slug, phone: dto.phone },
      });

      const user = await tx.user.create({
        data: {
          email: dto.email.toLowerCase(),
          passwordHash,
          fullName: dto.fullName,
          phone: dto.phone,
        },
      });

      await tx.membership.create({
        data: { userId: user.id, organizationId: org.id, role: Role.OWNER },
      });

      await tx.warehouse.create({
        data: {
          organizationId: org.id,
          name: 'Kho Mặc Định',
          code: 'WH-01',
          isDefault: true,
        },
      });

      return { user, org };
    });

    const payload: AuthUser = {
      userId: result.user.id,
      email: result.user.email,
      organizationId: result.org.id,
      role: Role.OWNER,
    };

    return {
      accessToken: this.jwtService.sign(payload),
      user: {
        id: result.user.id,
        email: result.user.email,
        fullName: result.user.fullName,
        role: Role.OWNER,
      },
      organization: result.org,
    };
  }

  @Post('login')
  async login(@Body() dto: LoginDto, @Ip() ip: string | undefined) {
    await this.loginThrottle.checkIp(ip);
    await this.loginThrottle.checkEmail(dto.email);

    const user = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
      include: { memberships: { include: { organization: true }, take: 1 } },
    });

    const valid = await bcrypt.compare(dto.password, user?.isActive ? user.passwordHash : DUMMY_PASSWORD_HASH);
    if (!user || !user.isActive || !valid) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const membership = user.memberships[0];
    if (!membership) {
      throw new UnauthorizedException('User has no organization membership');
    }

    await this.loginThrottle.clearEmail(dto.email);

    const payload: AuthUser = {
      userId: user.id,
      email: user.email,
      organizationId: membership.organizationId,
      role: membership.role,
    };

    return {
      accessToken: this.jwtService.sign(payload),
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        phone: user.phone,
        createdAt: user.createdAt,
        role: membership.role,
      },
      organization: membership.organization,
    };
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('me')
  async me(@CurrentUser() currentUser: AuthUser) {
    const user = await this.prisma.user.findUnique({
      where: { id: currentUser.userId },
      select: { id: true, email: true, fullName: true, phone: true, createdAt: true },
    });
    const organization = await this.prisma.organization.findUnique({
      where: { id: currentUser.organizationId },
    });
    return { user: { ...user, role: currentUser.role }, organization };
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch('profile')
  async updateProfile(@CurrentUser() currentUser: AuthUser, @Body() dto: UpdateProfileDto) {
    const user = await this.prisma.user.update({
      where: { id: currentUser.userId },
      data: {
        fullName: dto.fullName.trim(),
        phone: dto.phone?.trim() || null,
      },
      select: { id: true, email: true, fullName: true, phone: true, createdAt: true },
    });

    return { user: { ...user, role: currentUser.role } };
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch('password')
  async changePassword(@CurrentUser() currentUser: AuthUser, @Body() dto: ChangePasswordDto) {
    const user = await this.prisma.user.findUnique({ where: { id: currentUser.userId } });
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const valid = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!valid) {
      throw new BadRequestException('Current password is incorrect');
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, PASSWORD_HASH_COST);
    await this.prisma.user.update({
      where: { id: currentUser.userId },
      data: { passwordHash },
    });

    return { ok: true };
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch('organization')
  async updateOrganization(@CurrentUser() currentUser: AuthUser, @Body() dto: UpdateOrganizationDto) {
    if (currentUser.role !== Role.OWNER && currentUser.role !== Role.MANAGER) {
      throw new ForbiddenException('Only Owner or Manager can update organization details');
    }

    const organization = await this.prisma.organization.update({
      where: { id: currentUser.organizationId },
      data: {
        name: dto.name.trim(),
        phone: dto.phone?.trim() || null,
        address: dto.address?.trim() || null,
      },
    });

    return { organization };
  }
}

@Module({
  imports: [
    PassportModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: resolveJwtSecret(config),
        signOptions: { expiresIn: config.get<string>('JWT_EXPIRES_IN', '7d') as any },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [JwtStrategy, LoginThrottleService],
  exports: [JwtModule],
})
export class AuthModule {}
