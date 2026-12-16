import {
  PrismaClient,
  Role,
  SalesChannel,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  CarrierCode,
} from '@prisma/client';
import * as bcrypt from 'bcryptjs';

const VN_LOCATIONS = [
  // Provinces
  { code: '79', name: 'TP. Hồ Chí Minh', type: 'PROVINCE', parentCode: null, ghnId: 202, ghtkName: 'TP. Hồ Chí Minh' },
  { code: '01', name: 'TP. Hà Nội', type: 'PROVINCE', parentCode: null, ghnId: 201, ghtkName: 'TP. Hà Nội' },
  { code: '48', name: 'TP. Đà Nẵng', type: 'PROVINCE', parentCode: null, ghnId: 203, ghtkName: 'TP. Đà Nẵng' },
  { code: '31', name: 'TP. Hải Phòng', type: 'PROVINCE', parentCode: null, ghnId: 224, ghtkName: 'TP. Hải Phòng' },
  { code: '92', name: 'TP. Cần Thơ', type: 'PROVINCE', parentCode: null, ghnId: 220, ghtkName: 'TP. Cần Thơ' },

  // HCM Districts
  { code: '760', name: 'Quận 1', type: 'DISTRICT', parentCode: '79', ghnId: 1442, ghtkName: 'Quận 1' },
  { code: '769', name: 'TP. Thủ Đức', type: 'DISTRICT', parentCode: '79', ghnId: 3695, ghtkName: 'TP. Thủ Đức' },
  { code: '765', name: 'Quận Bình Thạnh', type: 'DISTRICT', parentCode: '79', ghnId: 1462, ghtkName: 'Quận Bình Thạnh' },
  { code: '778', name: 'Quận 7', type: 'DISTRICT', parentCode: '79', ghnId: 1449, ghtkName: 'Quận 7' },

  // HN Districts
  { code: '001', name: 'Quận Ba Đình', type: 'DISTRICT', parentCode: '01', ghnId: 1484, ghtkName: 'Quận Ba Đình' },
  { code: '002', name: 'Quận Hoàn Kiếm', type: 'DISTRICT', parentCode: '01', ghnId: 1489, ghtkName: 'Quận Hoàn Kiếm' },
  { code: '005', name: 'Quận Cầu Giấy', type: 'DISTRICT', parentCode: '01', ghnId: 1485, ghtkName: 'Quận Cầu Giấy' },

  // Da Nang Districts
  { code: '492', name: 'Quận Hải Châu', type: 'DISTRICT', parentCode: '48', ghnId: 1526, ghtkName: 'Quận Hải Châu' },
  { code: '493', name: 'Quận Sơn Trà', type: 'DISTRICT', parentCode: '48', ghnId: 1529, ghtkName: 'Quận Sơn Trà' },

  // Sample Wards
  { code: '26734', name: 'Phường Bến Nghé', type: 'WARD', parentCode: '760', ghnId: null, ghtkName: 'Phường Bến Nghé' },
  { code: '26740', name: 'Phường Bến Thành', type: 'WARD', parentCode: '760', ghnId: null, ghtkName: 'Phường Bến Thành' },
  { code: '26815', name: 'Phường Thảo Điền', type: 'WARD', parentCode: '769', ghnId: null, ghtkName: 'Phường Thảo Điền' },
  { code: '26920', name: 'Phường 25', type: 'WARD', parentCode: '765', ghnId: null, ghtkName: 'Phường 25' },
  { code: '27475', name: 'Phường Tân Phong', type: 'WARD', parentCode: '778', ghnId: null, ghtkName: 'Phường Tân Phong' },
  { code: '00001', name: 'Phường Phúc Xá', type: 'WARD', parentCode: '001', ghnId: null, ghtkName: 'Phường Phúc Xá' },
  { code: '00037', name: 'Phường Hàng Bạc', type: 'WARD', parentCode: '002', ghnId: null, ghtkName: 'Phường Hàng Bạc' },
  { code: '00166', name: 'Phường Dịch Vọng', type: 'WARD', parentCode: '005', ghnId: null, ghtkName: 'Phường Dịch Vọng' },
  { code: '20227', name: 'Phường Hải Châu I', type: 'WARD', parentCode: '492', ghnId: null, ghtkName: 'Phường Hải Châu I' },
  { code: '20263', name: 'Phường An Hải Bắc', type: 'WARD', parentCode: '493', ghnId: null, ghtkName: 'Phường An Hải Bắc' },
];

export class SeedRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SeedRefusal';
  }
}

export function parseSeedDemo(value: string | undefined): boolean {
  const normalized = (value ?? '').trim().toLowerCase();
  if (normalized === '' || normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new SeedRefusal('SEED_DEMO must be true or false');
}

export type SeedOwner = { email: string; password: string };
export type SeedOptions = { demo: true } | { demo: false; owner: SeedOwner };

const DEMO_EMAIL = 'admin@oms.vn';
const DEMO_PASSWORD = 'Admin123!';
const ORG_SLUG = 'saigon-commerce';

export function parseSeedOwner(env: { SEED_OWNER_EMAIL?: string; SEED_OWNER_PASSWORD?: string }): SeedOwner {
  const rawEmail = env.SEED_OWNER_EMAIL ?? '';
  const password = env.SEED_OWNER_PASSWORD ?? '';
  if (rawEmail.trim() === '' || password.trim() === '') {
    throw new SeedRefusal('SEED_OWNER_EMAIL and SEED_OWNER_PASSWORD are required when SEED_DEMO=false');
  }

  const email = rawEmail.trim().toLowerCase();
  const parts = email.split('@');
  const domain = parts[1] ?? '';
  const validEmail =
    !/\s/.test(email) &&
    parts.length === 2 &&
    parts[0] !== '' &&
    domain.includes('.') &&
    !domain.startsWith('.') &&
    !domain.endsWith('.');
  if (!validEmail || email === DEMO_EMAIL) {
    throw new SeedRefusal('SEED_OWNER_EMAIL must be an email address other than admin@oms.vn');
  }

  const lowered = password.toLowerCase();
  if (password.length < 12 || lowered === DEMO_PASSWORD.toLowerCase() || lowered === email) {
    throw new SeedRefusal(
      'SEED_OWNER_PASSWORD must be at least 12 characters and differ from the demo password and the owner email',
    );
  }

  return { email, password };
}

async function seedLocations(prisma: PrismaClient): Promise<void> {
  console.log('Seeding Vietnam locations...');
  for (const loc of VN_LOCATIONS) {
    await prisma.vnLocation.upsert({
      where: { code: loc.code },
      update: loc,
      create: loc,
    });
  }
}

function upsertOrganization(prisma: PrismaClient) {
  return prisma.organization.upsert({
    where: { slug: ORG_SLUG },
    update: {},
    create: {
      name: 'Saigon Commerce Co.',
      slug: ORG_SLUG,
      phone: '0909123456',
      address: '123 Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    },
  });
}

function upsertOwnerMembership(prisma: PrismaClient, userId: string, organizationId: string) {
  return prisma.membership.upsert({
    where: { userId_organizationId: { userId, organizationId } },
    update: { role: Role.OWNER },
    create: {
      userId,
      organizationId,
      role: Role.OWNER,
    },
  });
}

function upsertDefaultWarehouse(prisma: PrismaClient, organizationId: string) {
  return prisma.warehouse.upsert({
    where: { organizationId_code: { organizationId, code: 'WH-HCM-01' } },
    update: {},
    create: {
      organizationId,
      name: 'Kho HCM - Quận 1',
      code: 'WH-HCM-01',
      address: '123 Lê Lợi, Phường Bến Nghé, Quận 1',
      provinceCode: '79',
      districtCode: '760',
      wardCode: '26734',
      isDefault: true,
    },
  });
}

async function seedClean(prisma: PrismaClient, owner: SeedOwner): Promise<void> {
  const existingUser = await prisma.user.findUnique({ where: { email: owner.email } });
  if (existingUser) {
    throw new SeedRefusal('SEED_OWNER_EMAIL already belongs to an account; the clean seed never changes an existing account');
  }
  const existingOrg = await prisma.organization.findUnique({ where: { slug: ORG_SLUG } });
  if (existingOrg) {
    throw new SeedRefusal('Organization saigon-commerce already exists; the clean seed needs an empty database');
  }

  await seedLocations(prisma);

  console.log('Seeding organization & owner...');
  const org = await upsertOrganization(prisma);
  const ownerUser = await prisma.user.create({
    data: {
      email: owner.email,
      passwordHash: await bcrypt.hash(owner.password, 10),
      fullName: 'Owner',
    },
  });
  await upsertOwnerMembership(prisma, ownerUser.id, org.id);
  await upsertDefaultWarehouse(prisma, org.id);

  console.log(
    `Clean seed completed (no demo data). Sign in as ${owner.email} and rename the organization in Profile.`,
  );
}

export async function seed(prisma: PrismaClient, opts: SeedOptions): Promise<void> {
  if (!opts.demo) {
    await seedClean(prisma, opts.owner);
    return;
  }

  await seedLocations(prisma);

  console.log('Seeding demo organization & admin user...');
  const org = await upsertOrganization(prisma);

  const passwordHash = await bcrypt.hash('Admin123!', 10);
  const admin = await prisma.user.upsert({
    where: { email: 'admin@oms.vn' },
    update: {},
    create: {
      email: 'admin@oms.vn',
      passwordHash,
      fullName: 'Nguyễn Minh Quân',
      phone: '0909123456',
    },
  });

  await upsertOwnerMembership(prisma, admin.id, org.id);

  const warehouse = await upsertDefaultWarehouse(prisma, org.id);

  const warehouseHn = await prisma.warehouse.upsert({
    where: { organizationId_code: { organizationId: org.id, code: 'WH-HN-01' } },
    update: {},
    create: {
      organizationId: org.id,
      name: 'Kho Hà Nội - Cầu Giấy',
      code: 'WH-HN-01',
      address: '88 Trần Duy Hưng, Quận Cầu Giấy',
      provinceCode: '01',
      districtCode: '005',
      wardCode: '00166',
      isDefault: false,
    },
  });

  console.log('Seeding products & inventory...');
  const existingProducts = await prisma.product.count({ where: { organizationId: org.id } });
  let variantA: { id: string; sku: string; name: string; sellPrice: number } | null = null;
  let variantB: { id: string; sku: string; name: string; sellPrice: number } | null = null;

  if (existingProducts === 0) {
    const p1 = await prisma.product.create({
      data: {
        organizationId: org.id,
        name: 'Áo Thun Cotton Oversize Basic',
        category: 'Apparel',
        description: '100% Cotton 250gsm, form rộng unisex',
        variants: {
          create: [
            { sku: 'TEE-BLK-M', name: 'Đen / Size M', costPrice: 120000, sellPrice: 289000, weightGrams: 250 },
            { sku: 'TEE-BLK-L', name: 'Đen / Size L', costPrice: 120000, sellPrice: 289000, weightGrams: 270 },
            { sku: 'TEE-WHT-M', name: 'Trắng / Size M', costPrice: 120000, sellPrice: 289000, weightGrams: 250 },
          ],
        },
      },
      include: { variants: true },
    });

    const p2 = await prisma.product.create({
      data: {
        organizationId: org.id,
        name: 'Bình Giữ Nhiệt Inox 304 500ml',
        category: 'Lifestyle',
        description: 'Giữ nóng/lạnh 12 giờ, chống rò rỉ',
        variants: {
          create: [
            { sku: 'BTL-500-BLK', name: 'Đen Nhám 500ml', costPrice: 95000, sellPrice: 245000, weightGrams: 380 },
            { sku: 'BTL-500-SLV', name: 'Bạc 500ml', costPrice: 95000, sellPrice: 245000, weightGrams: 380 },
          ],
        },
      },
      include: { variants: true },
    });

    const allVariants = [...p1.variants, ...p2.variants];
    for (const v of allVariants) {
      await prisma.inventoryLevel.create({
        data: {
          warehouseId: warehouse.id,
          variantId: v.id,
          onHand: 100,
          reserved: 0,
        },
      });
    }

    variantA = p1.variants[0];
    variantB = p2.variants[0];
  } else {
    const found = await prisma.productVariant.findMany({ take: 2 });
    variantA = found[0] ?? null;
    variantB = found[1] ?? null;
  }

  console.log('Seeding customers & sample orders...');
  const c1 = await prisma.customer.upsert({
    where: { organizationId_phone: { organizationId: org.id, phone: '0912345678' } },
    update: {},
    create: {
      organizationId: org.id,
      fullName: 'Trần Thị Lan Anh',
      phone: '0912345678',
      address: '45 Xuân Thủy',
      provinceCode: '79',
      districtCode: '769',
      wardCode: '26815',
      totalOrders: 2,
      returnedOrders: 0,
    },
  });

  const c2 = await prisma.customer.upsert({
    where: { organizationId_phone: { organizationId: org.id, phone: '0987654321' } },
    update: {},
    create: {
      organizationId: org.id,
      fullName: 'Lê Hoàng Nam',
      phone: '0987654321',
      address: '88 Cầu Giấy',
      provinceCode: '01',
      districtCode: '005',
      wardCode: '00166',
      totalOrders: 3,
      returnedOrders: 2,
      riskFlag: true,
      note: 'Tỷ lệ hoàn hàng cao - cần gọi xác nhận trước khi gửi',
    },
  });

  const existingOrders = await prisma.order.count({ where: { organizationId: org.id } });
  if (existingOrders === 0 && variantA && variantB) {
    await prisma.order.create({
      data: {
        organizationId: org.id,
        warehouseId: warehouse.id,
        customerId: c1.id,
        orderCode: 'OMS-20261201-0001',
        channel: SalesChannel.FACEBOOK,
        status: OrderStatus.NEW,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.COD_PENDING,
        recipientName: c1.fullName,
        recipientPhone: c1.phone,
        shippingAddress: '45 Xuân Thủy',
        provinceCode: '79',
        provinceName: 'TP. Hồ Chí Minh',
        districtCode: '769',
        districtName: 'TP. Thủ Đức',
        wardCode: '26815',
        wardName: 'Phường Thảo Điền',
        subtotalAmount: 578000,
        shippingFee: 25000,
        discountAmount: 0,
        totalAmount: 603000,
        codAmount: 603000,
        customerNote: 'Giao giờ hành chính giúp mình',
        items: {
          create: [
            {
              variantId: variantA.id,
              sku: variantA.sku,
              productName: 'Áo Thun Cotton Oversize Basic',
              variantName: variantA.name,
              quantity: 2,
              unitPrice: variantA.sellPrice,
              totalPrice: variantA.sellPrice * 2,
            },
          ],
        },
        statusHistory: {
          create: [{ toState: OrderStatus.NEW, note: 'Đơn tạo từ Facebook Inbox' }],
        },
      },
    });

    await prisma.order.create({
      data: {
        organizationId: org.id,
        warehouseId: warehouse.id,
        customerId: c2.id,
        orderCode: 'OMS-20261201-0002',
        externalOrderId: 'SPX2612019988',
        channel: SalesChannel.SHOPEE,
        status: OrderStatus.SHIPPING,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.COD_PENDING,
        recipientName: c2.fullName,
        recipientPhone: c2.phone,
        shippingAddress: '88 Cầu Giấy',
        provinceCode: '01',
        provinceName: 'TP. Hà Nội',
        districtCode: '005',
        districtName: 'Quận Cầu Giấy',
        wardCode: '00166',
        wardName: 'Phường Dịch Vọng',
        subtotalAmount: 245000,
        shippingFee: 32000,
        discountAmount: 15000,
        totalAmount: 262000,
        codAmount: 262000,
        carrierCode: 'GHN',
        trackingNumber: 'GHN88291042VN',
        items: {
          create: [
            {
              variantId: variantB.id,
              sku: variantB.sku,
              productName: 'Bình Giữ Nhiệt Inox 304 500ml',
              variantName: variantB.name,
              quantity: 1,
              unitPrice: variantB.sellPrice,
              totalPrice: variantB.sellPrice,
            },
          ],
        },
        statusHistory: {
          create: [
            { toState: OrderStatus.NEW, note: 'Đồng bộ từ Shopee' },
            { fromState: OrderStatus.NEW, toState: OrderStatus.CONFIRMED, note: 'Xác nhận đơn' },
            { fromState: OrderStatus.CONFIRMED, toState: OrderStatus.SHIPPING, note: 'GHN đã lấy hàng' },
          ],
        },
      },
    });
  }

  console.log('Seeding sandbox marketplace connections & SKU mappings...');
  const shopeeConn = await prisma.channelConnection.upsert({
    where: {
      organizationId_channel_shopId: {
        organizationId: org.id,
        channel: SalesChannel.SHOPEE,
        shopId: '88201944',
      },
    },
    update: {},
    create: {
      organizationId: org.id,
      channel: SalesChannel.SHOPEE,
      shopId: '88201944',
      shopName: 'Saigon Streetwear Official (Shopee)',
      isSandbox: true,
      tokenExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
  });

  const tiktokConn = await prisma.channelConnection.upsert({
    where: {
      organizationId_channel_shopId: {
        organizationId: org.id,
        channel: SalesChannel.TIKTOK_SHOP,
        shopId: '7495102883',
      },
    },
    update: {},
    create: {
      organizationId: org.id,
      channel: SalesChannel.TIKTOK_SHOP,
      shopId: '7495102883',
      shopName: 'Saigon Streetwear VN (TikTok Shop)',
      isSandbox: true,
      tokenExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
  });

  if (variantA && variantB) {
    await prisma.channelListing.upsert({
      where: {
        channelConnectionId_externalSku: {
          channelConnectionId: shopeeConn.id,
          externalSku: variantA.sku,
        },
      },
      update: {},
      create: {
        channelConnectionId: shopeeConn.id,
        variantId: variantA.id,
        externalItemId: 'SP-ITEM-10001',
        externalModelId: 'SP-MOD-01',
        externalSku: variantA.sku,
        externalName: 'Áo Thun Cotton Oversize - Đen M',
        lastPushedStock: 100,
        lastPushedAt: new Date(),
      },
    });

    await prisma.channelListing.upsert({
      where: {
        channelConnectionId_externalSku: {
          channelConnectionId: tiktokConn.id,
          externalSku: variantB.sku,
        },
      },
      update: {},
      create: {
        channelConnectionId: tiktokConn.id,
        variantId: variantB.id,
        externalItemId: 'TT-PROD-20001',
        externalModelId: 'TT-SKU-01',
        externalSku: variantB.sku,
        externalName: 'Bình Giữ Nhiệt Inox 304 - Đen 500ml',
        lastPushedStock: 100,
        lastPushedAt: new Date(),
      },
    });
  }

  console.log('Seeding sandbox 3PL carrier connections (GHN & GHTK)...');
  await prisma.carrierConnection.upsert({
    where: { organizationId_carrier: { organizationId: org.id, carrier: CarrierCode.GHN } },
    update: {},
    create: {
      organizationId: org.id,
      carrier: CarrierCode.GHN,
      accountName: 'Saigon Commerce - GHN Staging',
      shopId: '192044',
      isSandbox: true,
    },
  });

  await prisma.carrierConnection.upsert({
    where: { organizationId_carrier: { organizationId: org.id, carrier: CarrierCode.GHTK } },
    update: {},
    create: {
      organizationId: org.id,
      carrier: CarrierCode.GHTK,
      accountName: 'Saigon Commerce - GHTK Staging',
      isSandbox: true,
    },
  });

  await prisma.carrierConnection.upsert({
    where: { organizationId_carrier: { organizationId: org.id, carrier: CarrierCode.VTP } },
    update: {},
    create: {
      organizationId: org.id,
      carrier: CarrierCode.VTP,
      accountName: 'Saigon Commerce - Viettel Post Staging',
      isSandbox: true,
    },
  });

  await prisma.channelConnection.upsert({
    where: {
      organizationId_channel_shopId: {
        organizationId: org.id,
        channel: SalesChannel.LAZADA,
        shopId: 'LZ-VN-55012',
      },
    },
    update: {},
    create: {
      organizationId: org.id,
      channel: SalesChannel.LAZADA,
      shopId: 'LZ-VN-55012',
      shopName: 'Saigon Streetwear Flagship (Lazada)',
      isSandbox: true,
      tokenExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
  });

  // Ensure Hanoi warehouse has stock for existing variants
  const variantsForHn = await prisma.productVariant.findMany({ where: { product: { organizationId: org.id } } });
  for (const v of variantsForHn) {
    await prisma.inventoryLevel.upsert({
      where: { warehouseId_variantId: { warehouseId: warehouseHn.id, variantId: v.id } },
      update: {},
      create: { warehouseId: warehouseHn.id, variantId: v.id, onHand: 40, reserved: 0 },
    });
  }

  console.log('Seed completed! Demo login: admin@oms.vn / Admin123!');
}

// Only the seed's own refusals print their message: database, driver and library messages quote query
// arguments and the connection target, so for those only the error name and code are printed.
export function seedFailureText(err: unknown): string {
  if (err instanceof SeedRefusal) return err.message;
  if (!(err instanceof Error)) return 'Seed failed';
  if (err.name.startsWith('PrismaClient')) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' && code !== '' ? `Seed failed: ${err.name} ${code}` : `Seed failed: ${err.name}`;
  }
  return `Seed failed: ${err.name}`;
}

async function main(): Promise<void> {
  let opts: SeedOptions;
  try {
    const demo = parseSeedDemo(process.env.SEED_DEMO);
    opts = demo ? { demo: true } : { demo: false, owner: parseSeedOwner(process.env) };
  } catch (e) {
    console.error(seedFailureText(e));
    process.exit(1);
  }

  const prisma = new PrismaClient();
  try {
    await seed(prisma, opts);
  } catch (e) {
    console.error(seedFailureText(e));
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void main();
}
