import { Prisma } from '@prisma/client';
import prisma from '../config/prisma';

export type SellerNotifPrefKey = 'notifyNewOrder' | 'notifyClaim' | 'notifyLowStock';

type DbClient = Prisma.TransactionClient | typeof prisma;

export async function notifySellerIfEnabled(
  tx: DbClient,
  sellerId: number,
  prefKey: SellerNotifPrefKey,
  data: { category: string; title: string; body: string; href: string }
) {
  const profile = await tx.sellerProfile.findUnique({
    where: { userId: sellerId },
    select: {
      notifyNewOrder: true,
      notifyClaim: true,
      notifyLowStock: true,
    },
  });

  if ((profile?.[prefKey] ?? true) === false) {
    return null;
  }

  return tx.notification.create({
    data: {
      userId: sellerId,
      ...data,
    },
  });
}

export async function maybeNotifyLowStock(
  tx: DbClient,
  productAfter: {
    id: number;
    sellerId: number;
    name: string;
    stock: number;
    lowStockThreshold: number;
    status: string;
  },
  previousStatus: string
) {
  if (
    (productAfter.status === 'LOW_STOCK' || productAfter.status === 'SOLD_OUT') &&
    previousStatus !== productAfter.status
  ) {
    const isSoldOut = productAfter.stock <= 0 || productAfter.status === 'SOLD_OUT';
    const title = isSoldOut
      ? `Stok Habis (${productAfter.name})`
      : `Stok Menipis (${productAfter.name})`;
    const body = isSoldOut
      ? `Stok "${productAfter.name}" sudah habis (0 ekor). Segera perbarui stok di Manajemen Stok.`
      : `Stok "${productAfter.name}" tersisa ${productAfter.stock} ekor (batas minimum ${productAfter.lowStockThreshold}).`;

    return notifySellerIfEnabled(tx, productAfter.sellerId, 'notifyLowStock', {
      category: 'STOCK',
      title,
      body,
      href: '/stok',
    });
  }

  return null;
}
