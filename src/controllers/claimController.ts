import { Request, Response } from 'express';
import { z } from 'zod';
import prisma from '../config/prisma';
import { getIO } from '../realtime/socket';
import { AppError } from '../utils/appError';
import { notifySellerIfEnabled } from '../utils/sellerNotification';
import { hapusFile, simpanFile } from '../middleware/upload';
import { createCloudinaryUploadSignature } from '../config/cloudinary';

export const signClaimUpload = async (_req: Request, res: Response) => {
  res.json({ data: createCloudinaryUploadSignature('claims') });
};

export const createClaim = async (req: Request, res: Response) => {
  const file = req.file;
  let uploadedUrl: string | undefined;

  try {
    const b = z
      .object({
        orderId: z.coerce.number().int().positive().optional(),
        orderCode: z.string().trim().optional(),
        affectedQty: z.coerce.number().int().positive().default(1),
        reason: z.string().trim().min(3),
        videoUrl: z.string().trim().optional(),
      })
      .parse(req.body);

    let videoUrl = b.videoUrl;
    if (!file && !videoUrl) {
      throw new AppError(400, 'Video unboxing wajib dilampirkan atau format video tidak didukung.');
    }

    let orderWhere: any = { buyerId: req.user!.id };
    if (b.orderId) {
      orderWhere.id = b.orderId;
    } else if (b.orderCode) {
      orderWhere.orderCode = b.orderCode;
    } else {
      throw new AppError(400, 'orderId atau orderCode wajib disertakan.');
    }

    const order = await prisma.order.findFirst({
      where: orderWhere,
      include: { items: true },
    });
    if (!order) throw new AppError(404, 'Pesanan tidak ditemukan.');
    if (!['SHIPPED', 'COMPLETED', 'PAID', 'PACKING'].includes(order.status)) {
      throw new AppError(400, 'Klaim hanya dapat diajukan setelah pesanan dibayar / dikirim.');
    }

    if (file) {
      uploadedUrl = await simpanFile(file, 'claims');
      videoUrl = uploadedUrl;
    }

    const unitPrice = order.items[0]?.unitPrice ?? order.subtotal;
    const claimValue = Math.min(order.subtotal, unitPrice * b.affectedQty);

    const existingPending = await prisma.warrantyClaim.findFirst({
      where: { orderId: order.id, status: 'PENDING' },
    });

    if (existingPending) {
      const updated = await prisma.warrantyClaim.update({
        where: { id: existingPending.id },
        data: {
          reason: b.reason,
          videoUrl: videoUrl!,
          affectedQty: b.affectedQty,
          claimValue,
        },
      });

      getIO()?.emit('claim:updated', { id: updated.id, videoUrl: updated.videoUrl });

      return res.json({
        data: updated,
        message: 'Klaim garansi berhasil diperbarui dengan video unboxing baru.',
      });
    }

    const claim = await prisma.$transaction(async (tx) => {
      const created = await tx.warrantyClaim.create({
        data: {
          claimCode: `KL-${Date.now().toString().slice(-5)}`,
          orderId: order.id,
          buyerId: req.user!.id,
          sellerId: order.sellerId,
          affectedQty: b.affectedQty,
          reason: b.reason,
          videoUrl: videoUrl!,
          claimValue,
          deadlineAt: new Date(Date.now() + 24 * 3600 * 1000),
        },
      });

      await notifySellerIfEnabled(tx, order.sellerId, 'notifyClaim', {
        category: 'CLAIM',
        title: `Klaim Garansi Baru (${created.claimCode})`,
        body: `Alasan: ${b.reason}. Tanggapi dalam 24 jam.`,
        href: `/klaim/${created.id}`,
      });

      return created;
    });

    getIO()?.emit('claim:updated', { id: claim.id, videoUrl: claim.videoUrl });

    res.status(201).json({ data: claim });
  } catch (err) {
    if (uploadedUrl) hapusFile(uploadedUrl);
    if (file) hapusFile(`/uploads/products/${file.filename}`);
    throw err;
  }
};

export const listSellerClaims = async (req: Request, res: Response) => {
  const isAdmin = req.user!.role === 'ADMIN';
  const rows = await prisma.warrantyClaim.findMany({
    where: isAdmin ? undefined : { sellerId: req.user!.id },
    orderBy: { createdAt: 'desc' },
    include: {
      buyer: { select: { id: true, name: true, phoneNumber: true } },
      order: {
        select: {
          id: true,
          orderCode: true,
          items: { select: { productName: true, quantity: true, unitPrice: true } },
        },
      },
    },
  });
  res.json({ data: rows });
};

export const listBuyerClaims = async (req: Request, res: Response) => {
  const rows = await prisma.warrantyClaim.findMany({
    where: { buyerId: req.user!.id },
    orderBy: { createdAt: 'desc' },
    include: {
      order: {
        select: {
          id: true,
          orderCode: true,
          items: { select: { productName: true, quantity: true } },
        },
      },
    },
  });
  res.json({ data: rows });
};

export const getClaimDetail = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const isAdmin = req.user!.role === 'ADMIN';
  const claim = await prisma.warrantyClaim.findFirst({
    where: isAdmin
      ? { id }
      : {
        id,
        OR: [{ sellerId: req.user!.id }, { buyerId: req.user!.id }],
      },
    include: {
      buyer: { select: { id: true, name: true, phoneNumber: true, email: true } },
      order: { include: { items: true, shipment: true } },
    },
  });
  if (!claim) throw new AppError(404, 'Data klaim tidak ditemukan.');
  res.json({ data: claim });
};

export const resolveClaim = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const b = z
    .object({
      status: z.enum(['APPROVED', 'REJECTED']),
      resolutionType: z.enum(['REFUND_FULL', 'REFUND_PARTIAL', 'REPLACE_FISH']).optional(),
      approvedAmount: z.number().int().min(0).optional(),
      sellerNote: z.string().trim().optional(),
    })
    .parse(req.body);

  const isAdmin = req.user!.role === 'ADMIN';
  const claim = await prisma.warrantyClaim.findFirst({
    where: isAdmin ? { id } : { id, sellerId: req.user!.id },
  });
  if (!claim) throw new AppError(404, 'Klaim tidak ditemukan.');
  if (claim.status !== 'PENDING') {
    throw new AppError(400, 'Klaim ini sudah ditinjau sebelumnya.');
  }

  const updated = await prisma.$transaction(async (tx) => {
    const resolved = await tx.warrantyClaim.update({
      where: { id },
      data: {
        status: b.status,
        resolutionType: b.status === 'APPROVED' ? b.resolutionType ?? 'REFUND_FULL' : null,
        approvedAmount:
          b.status === 'APPROVED' ? b.approvedAmount ?? claim.claimValue : 0,
        sellerNote: b.sellerNote,
      },
    });

    if (b.status === 'APPROVED' && b.resolutionType !== 'REPLACE_FISH') {
      await tx.sellerPayout.updateMany({
        where: { orderId: claim.orderId },
        data: { status: 'REFUNDED' },
      });
    }

    await tx.notification.create({
      data: {
        userId: claim.buyerId,
        category: 'CLAIM',
        title: `Klaim ${claim.claimCode} ${b.status === 'APPROVED' ? 'Disetujui' : 'Ditolak'}`,
        body: b.sellerNote ?? 'Penjual telah meninjau video unboxing Anda.',
        href: '/pesanan',
      },
    });

    return resolved;
  });

  getIO()?.emit('claim:updated', { id: updated.id, status: updated.status });

  res.json({ data: updated });
};
