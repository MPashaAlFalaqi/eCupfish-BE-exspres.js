import { Request, Response } from 'express';
import { z } from 'zod';
import prisma from '../config/prisma';
import { AppError } from '../utils/appError';
import { normalizePhone } from '../utils/normalize';

export const getSellerSettings = async (req: Request, res: Response) => {
  const user = await prisma.user.findUnique({
    where: { id: req.user!.id },
    select: {
      id: true,
      name: true,
      username: true,
      email: true,
      phoneNumber: true,
      sellerProfile: true,
      bankAccounts: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }] },
    },
  });
  if (!user) throw new AppError(404, 'Akun penjual tidak ditemukan.');
  res.json({ data: user });
};

export const updateSellerProfile = async (req: Request, res: Response) => {
  const b = z
    .object({
      name: z.string().trim().min(2).optional(),
      phoneNumber: z.string().trim().min(8).max(20).optional(),
      businessName: z.string().trim().min(2).optional(),
      description: z.string().trim().optional(),
      location: z.string().trim().optional(),
      originAddress: z.string().trim().optional(),
      city: z.string().trim().optional(),
      postalCode: z.string().trim().optional(),
      openTime: z.string().trim().optional(),
      closeTime: z.string().trim().optional(),
      notifyNewOrder: z.boolean().optional(),
      notifyClaim: z.boolean().optional(),
      notifyLowStock: z.boolean().optional(),
    })
    .parse(req.body);

  const { name, phoneNumber, ...profileData } = b;

  const updated = await prisma.$transaction(async (tx) => {
    if (name || phoneNumber) {
      await tx.user.update({
        where: { id: req.user!.id },
        data: {
          ...(name ? { name } : {}),
          ...(phoneNumber ? { phoneNumber: normalizePhone(phoneNumber) } : {}),
        },
      });
    }

    return tx.sellerProfile.upsert({
      where: { userId: req.user!.id },
      update: profileData,
      create: {
        userId: req.user!.id,
        businessName: profileData.businessName ?? 'Toko Cupang Baru',
        ...profileData,
      },
    });
  });

  res.json({ data: updated, message: 'Pengaturan toko berhasil disimpan.' });
};

export const addBankAccount = async (req: Request, res: Response) => {
  const b = z
    .object({
      bankName: z.string().trim().min(2),
      accountNumber: z.string().trim().min(5).max(30),
      accountHolder: z.string().trim().min(2),
      isPrimary: z.boolean().optional(),
    })
    .parse(req.body);

  const user = await prisma.user.findUnique({
    where: { id: req.user!.id },
    select: { _count: { select: { bankAccounts: true } } },
  });
  const count = user?._count.bankAccounts ?? 0;
  const makePrimary = b.isPrimary || count === 0;

  const account = await prisma.$transaction(async (tx) => {
    const updated = await tx.user.update({
      where: { id: req.user!.id },
      data: {
        bankAccounts: {
          ...(makePrimary
            ? { updateMany: { where: { isPrimary: true }, data: { isPrimary: false } } }
            : {}),
          create: {
            bankName: b.bankName,
            accountNumber: b.accountNumber,
            accountHolder: b.accountHolder,
            isPrimary: makePrimary,
            sortOrder: count,
          },
        },
      },
      select: { bankAccounts: { orderBy: { sortOrder: 'asc' }, take: 1 } },
    });

    const bankAccounts = updated.bankAccounts;
    return bankAccounts[bankAccounts.length - 1] ?? bankAccounts[0];
  });

  res.status(201).json({ data: account });
};

export const updateBankAccount = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const b = z
    .object({
      bankName: z.string().trim().min(2).optional(),
      accountNumber: z.string().trim().min(5).max(30).optional(),
      accountHolder: z.string().trim().min(2).optional(),
      isPrimary: z.boolean().optional(),
    })
    .parse(req.body);

  const existing = await prisma.bankAccount.findFirst({
    where: { id, sellerId: req.user!.id },
  });
  if (!existing) {
    throw new AppError(404, 'Rekening tidak ditemukan.');
  }

  const updated = await prisma.$transaction(async (tx) => {
    if (b.isPrimary === true) {
      await tx.bankAccount.updateMany({
        where: { sellerId: req.user!.id, id: { not: id } },
        data: { isPrimary: false },
      });
    }

    return tx.bankAccount.update({
      where: { id },
      data: {
        ...(b.bankName !== undefined ? { bankName: b.bankName } : {}),
        ...(b.accountNumber !== undefined ? { accountNumber: b.accountNumber } : {}),
        ...(b.accountHolder !== undefined ? { accountHolder: b.accountHolder } : {}),
        ...(b.isPrimary !== undefined ? { isPrimary: b.isPrimary } : {}),
      },
    });
  });

  res.json({ data: updated, message: 'Rekening berhasil diperbarui.' });
};

export const deleteBankAccount = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const existing = await prisma.bankAccount.findFirst({
    where: { id, sellerId: req.user!.id },
  });
  if (!existing) {
    throw new AppError(404, 'Rekening tidak ditemukan.');
  }

  await prisma.$transaction(async (tx) => {
    await tx.bankAccount.delete({ where: { id } });

    if (existing.isPrimary) {
      const nextPrimary = await tx.bankAccount.findFirst({
        where: { sellerId: req.user!.id },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });
      if (nextPrimary) {
        await tx.bankAccount.update({
          where: { id: nextPrimary.id },
          data: { isPrimary: true },
        });
      }
    }
  });

  res.json({ message: 'Rekening dihapus.' });
};