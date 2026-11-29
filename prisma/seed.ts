import 'dotenv/config';
import { PrismaClient, Role } from '@prisma/client';
import bcrypt from 'bcrypt';

const prisma = new PrismaClient();

async function main() {
  const adminEmail = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    throw new Error(
      'SEED_ADMIN_EMAIL dan SEED_ADMIN_PASSWORD wajib diisi di variabel environment (.env).'
    );
  }

  const adminUsername =
    process.env.SEED_ADMIN_USERNAME?.trim() || adminEmail.split('@')[0];
  const adminName = process.env.SEED_ADMIN_NAME?.trim() || 'Admin Pembudidaya';
  const businessName =
    process.env.SEED_ADMIN_BUSINESS_NAME?.trim() || 'eCupFish Betta Farm';

  const passwordHash = await bcrypt.hash(adminPassword, 10);

  const admin = await prisma.user.upsert({
    where: { email: adminEmail },
    update: {
      name: adminName,
      username: adminUsername,
      password: passwordHash,
      role: Role.ADMIN,
      status: 'ACTIVE',
      emailVerifiedAt: new Date(),
      sellerProfile: {
        upsert: {
          update: {},
          create: { businessName },
        },
      },
    },
    create: {
      name: adminName,
      username: adminUsername,
      email: adminEmail,
      password: passwordHash,
      role: Role.ADMIN,
      status: 'ACTIVE',
      emailVerifiedAt: new Date(),
      sellerProfile: {
        create: { businessName },
      },
    },
  });

  // Pastikan hanya ada SATU akun ADMIN di database: pindahkan data toko dari ADMIN lama ke ADMIN dari .env
  const extraAdmins = await prisma.user.findMany({
    where: { role: Role.ADMIN, id: { not: admin.id } },
    include: { sellerProfile: true },
  });

  for (const oldAdmin of extraAdmins) {
    await prisma.$transaction(async (tx) => {
      // Salin profil toko bila profil ADMIN baru masih kosong
      if (oldAdmin.sellerProfile) {
        const currentProfile = await tx.sellerProfile.findUnique({
          where: { userId: admin.id },
        });
        if (currentProfile) {
          await tx.sellerProfile.update({
            where: { userId: admin.id },
            data: {
              description: currentProfile.description ?? oldAdmin.sellerProfile.description,
              logoUrl: currentProfile.logoUrl ?? oldAdmin.sellerProfile.logoUrl,
              location: currentProfile.location ?? oldAdmin.sellerProfile.location,
              originAddress: currentProfile.originAddress ?? oldAdmin.sellerProfile.originAddress,
              city: currentProfile.city ?? oldAdmin.sellerProfile.city,
              postalCode: currentProfile.postalCode ?? oldAdmin.sellerProfile.postalCode,
              openTime: currentProfile.openTime ?? oldAdmin.sellerProfile.openTime,
              closeTime: currentProfile.closeTime ?? oldAdmin.sellerProfile.closeTime,
            },
          });
        }
      }

      await tx.product.updateMany({ where: { sellerId: oldAdmin.id }, data: { sellerId: admin.id } });
      await tx.auction.updateMany({ where: { sellerId: oldAdmin.id }, data: { sellerId: admin.id } });
      await tx.order.updateMany({ where: { sellerId: oldAdmin.id }, data: { sellerId: admin.id } });
      await tx.warrantyClaim.updateMany({ where: { sellerId: oldAdmin.id }, data: { sellerId: admin.id } });
      await tx.sellerPayout.updateMany({ where: { sellerId: oldAdmin.id }, data: { sellerId: admin.id } });
      await tx.bankAccount.updateMany({ where: { sellerId: oldAdmin.id }, data: { sellerId: admin.id } });
      await tx.review.updateMany({ where: { sellerId: oldAdmin.id }, data: { sellerId: admin.id } });
      await tx.notification.updateMany({ where: { userId: oldAdmin.id }, data: { userId: admin.id } });

      const oldConvs = await tx.conversation.findMany({ where: { sellerId: oldAdmin.id } });
      for (const conv of oldConvs) {
        const exists = await tx.conversation.findUnique({
          where: { buyerId_sellerId: { buyerId: conv.buyerId, sellerId: admin.id } },
        });
        if (!exists) {
          await tx.conversation.update({ where: { id: conv.id }, data: { sellerId: admin.id } });
        }
      }

      const [hasBuyerActivity, hasAudit] = await Promise.all([
        tx.order.count({ where: { buyerId: oldAdmin.id } }),
        tx.auditLog.count({ where: { adminId: oldAdmin.id } }),
      ]);

      const stillHasConv = await tx.conversation.count({ where: { sellerId: oldAdmin.id } });
      const stillHasMsg = await tx.message.count({ where: { senderId: oldAdmin.id } });

      if (hasBuyerActivity === 0 && hasAudit === 0 && stillHasConv === 0 && stillHasMsg === 0) {
        await tx.user.delete({ where: { id: oldAdmin.id } });
      } else {
        await tx.user.update({ where: { id: oldAdmin.id }, data: { role: Role.BUYER } });
      }
    });
  }

  const kategori = ['Plakat', 'Halfmoon', 'Nemo', 'Crowntail'];
  const kategoriId: Record<string, number> = {};

  for (const [i, name] of kategori.entries()) {
    const c = await prisma.category.upsert({
      where: { slug: name.toLowerCase() },
      update: {},
      create: { name, slug: name.toLowerCase(), sortOrder: i + 1 },
    });
    kategoriId[name] = c.id;
  }

  if ((await prisma.product.count()) === 0) {
    const contoh = [
      { name: 'Plakat Blue Rim', cat: 'Plakat', grade: 'CONTEST' as const, tier: 'A', price: 150000, stock: 24 },
      { name: 'Halfmoon Galaxy Koi', cat: 'Halfmoon', grade: 'CONTEST' as const, tier: 'S', price: 325000, stock: 12 },
      { name: 'Halfmoon Multi Blue Rim Pure', cat: 'Halfmoon', grade: 'PLAYER' as const, tier: 'A', price: 275000, stock: 18 },
      { name: 'Nemo Classic Multi', cat: 'Nemo', grade: 'PET' as const, tier: 'B', price: 85000, stock: 45 },
      { name: 'Crowntail Red Dragon', cat: 'Crowntail', grade: 'PLAYER' as const, tier: 'B', price: 120000, stock: 0 },
    ];
    for (const p of contoh) {
      await prisma.product.create({
        data: {
          sellerId: admin.id,
          categoryId: kategoriId[p.cat],
          name: p.name,
          grade: p.grade,
          tier: p.tier,
          ageMonths: 4,
          price: p.price,
          stock: p.stock,
          status: p.stock > 0 ? 'AVAILABLE' : 'SOLD_OUT',
          healthDescription: 'Sehat, aktif, sirip utuh.',
          tankLocation: 'Rak A1',
        },
      });
    }
  }

  console.log(`Seed ADMIN selesai untuk: ${admin.email} (username: ${admin.username})`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
