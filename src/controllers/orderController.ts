import { Request, Response } from 'express';
import bcrypt from 'bcrypt';
import { z } from 'zod';
import prisma from '../config/prisma';
import { AppError } from '../utils/appError';
import { resolveStatus } from '../utils/product';
import { getIO } from '../realtime/socket';
import { maybeNotifyLowStock, notifySellerIfEnabled } from '../utils/sellerNotification';

export const checkoutDirect = async (req: Request, res: Response) => {
  const body = z
    .object({
      recipientName: z.string().trim().min(2),
      recipientPhone: z.string().trim().min(8),
      shippingAddress: z.string().trim().min(5),
      paymentMethod: z.string().trim().min(2),
      buyerEmail: z.string().trim().email().optional(),
      shippingCost: z.number().int().min(0).default(35000),
      guaranteeFee: z.number().int().min(0).default(15000),
      items: z
        .array(
          z.object({
            productId: z.number().int().positive(),
            quantity: z.number().int().positive(),
            price: z.number().int().min(0).optional(),
            productName: z.string().optional(),
          })
        )
        .min(1),
    })
    .parse(req.body);

  const order = await prisma.$transaction(async (tx) => {
    // Tentukan pembeli (buyer) yang valid
    let buyerId = req.user!.id;
    if (body.buyerEmail) {
      const emailLower = body.buyerEmail.toLowerCase();
      let targetUser = await tx.user.findUnique({ where: { email: emailLower } });
      if (!targetUser) {
        targetUser = await tx.user.create({
          data: {
            name: body.recipientName,
            email: emailLower,
            phoneNumber: body.recipientPhone,
            password: await bcrypt.hash('Password123!', 10),
            role: 'BUYER',
            status: 'ACTIVE',
          },
        });
      }
      buyerId = targetUser.id;
    }
    const products = await tx.product.findMany({
      where: {
        id: { in: body.items.map((i) => i.productId) },
        deletedAt: null,
        listed: true,
      },
    });

    if (products.length !== body.items.length) {
      throw new AppError(400, 'Sebagian produk tidak lagi tersedia.');
    }

    const sellerId = products[0].sellerId;
    if (products.some((p) => p.sellerId !== sellerId)) {
      throw new AppError(400, 'Checkout satu transaksi hanya untuk satu toko pembudidaya.');
    }

    let subtotal = 0;
    const orderItemsData: {
      productId: number;
      productName: string;
      gradeLabel: string;
      quantity: number;
      unitPrice: number;
      subtotal: number;
    }[] = [];

    for (const reqItem of body.items) {
      const p = products.find((x) => x.id === reqItem.productId)!;
      const maxBeli = p.strictThreshold
        ? Math.max(0, p.stock - p.lowStockThreshold)
        : p.stock;

      if (p.status === 'INACTIVE' || reqItem.quantity > maxBeli) {
        throw new AppError(
          400,
          `Stok "${p.name}" tidak mencukupi (tersedia ${maxBeli} ekor).`
        );
      }

      const newStock = p.stock - reqItem.quantity;
      const newStatus = resolveStatus(
        newStock,
        p.autoStatus,
        p.status,
        p.lowStockThreshold,
        p.strictThreshold
      );

      await tx.product.update({
        where: { id: p.id },
        data: { stock: newStock, status: newStatus },
      });

      await tx.stockLog.create({
        data: {
          productId: p.id,
          type: 'AUTO',
          oldStatus: p.status,
          newStatus,
          oldStock: p.stock,
          newStock,
          reason: 'Pengurangan otomatis dari pesanan pembeli',
          byUserId: req.user!.id,
        },
      });

      await maybeNotifyLowStock(
        tx,
        {
          id: p.id,
          sellerId: p.sellerId,
          name: p.name,
          stock: newStock,
          lowStockThreshold: p.lowStockThreshold,
          status: newStatus,
        },
        p.status
      );

      // Gunakan harga yang dikirim dari mobile jika ada (misal dari lelang/katalog), jika tidak pakai harga master produk
      const unitPrice =
        reqItem.price !== undefined && reqItem.price > 0 ? reqItem.price : p.price;
      const lineTotal = unitPrice * reqItem.quantity;
      subtotal += lineTotal;
      const gradeLetter = p.tier || (p.grade === 'CONTEST' ? 'A' : p.grade === 'PLAYER' ? 'B' : 'C');
      orderItemsData.push({
        productId: p.id,
        productName: reqItem.productName || p.name,
        gradeLabel: `Grade ${gradeLetter}`,
        quantity: reqItem.quantity,
        unitPrice,
        subtotal: lineTotal,
      });
    }

    const orderCode = `PS-${Date.now().toString().slice(-6)}`;
    const grandTotal = subtotal + body.shippingCost + body.guaranteeFee;

    const created = await tx.order.create({
      data: {
        orderCode,
        buyerId,
        sellerId,
        source: 'DIRECT',
        status: 'PENDING_PAYMENT',
        recipientName: body.recipientName,
        recipientPhone: body.recipientPhone,
        shippingAddress: body.shippingAddress,
        subtotal,
        shippingCost: body.shippingCost,
        guaranteeFee: body.guaranteeFee,
        grandTotal,
        paymentMethod: body.paymentMethod,
        paymentDueAt: new Date(Date.now() + 24 * 3600 * 1000),
        items: { create: orderItemsData },
      },
      include: { items: true, buyer: true },
    });

    await tx.cartItem.deleteMany({
      where: {
        buyerId: req.user!.id,
        productId: { in: body.items.map((i) => i.productId) },
      },
    });

    return created;
  });

  try {
    getIO()?.emit('order:new', {
      orderCode: order.orderCode,
      recipientName: order.recipientName,
      shippingAddress: order.shippingAddress,
      items: order.items.map((it: any) => ({
        productName: it.productName,
        quantity: it.quantity,
        unitPrice: it.unitPrice,
      })),
      grandTotal: order.grandTotal,
      shippingCost: order.shippingCost,
      source: 'DIRECT',
      createdAt: order.createdAt,
    });
  } catch {}

  res.status(201).json({ data: order });
};

// POST /api/orders/:id/pay (BUYER)
export const payOrder = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);

  const existing = await prisma.order.findFirst({
    where: { id, buyerId: req.user!.id },
  });
  if (!existing) throw new AppError(404, 'Pesanan tidak ditemukan.');
  if (existing.status !== 'PENDING_PAYMENT') {
    throw new AppError(400, 'Status pesanan tidak valid untuk pembayaran.');
  }

  const platformFee = 0;
  const gatewayFee = 0;
  const netAmount = existing.subtotal;

  const updated = await prisma.$transaction(async (tx) => {
    const order = await tx.order.update({
      where: { id },
      data: { status: 'PAID', paidAt: new Date() },
      include: { items: true },
    });

    await tx.sellerPayout.upsert({
      where: { orderId: id },
      update: {},
      create: {
        sellerId: existing.sellerId,
        orderId: id,
        grossAmount: existing.subtotal,
        platformFee,
        gatewayFee,
        netAmount,
        status: 'IN_ESCROW',
      },
    });

    await notifySellerIfEnabled(tx, existing.sellerId, 'notifyNewOrder', {
      category: 'ORDER',
      title: `Pesanan Baru Dibayar (${existing.orderCode})`,
      body: `Pembayaran sebesar Rp ${existing.grandTotal.toLocaleString('id-ID')} telah diterima. Segera kemas pesanan.`,
      href: '/pesanan',
    });

    return order;
  });

  getIO()?.to(`user:${existing.buyerId}`).emit('order:updated', {
    id: updated.id,
    orderCode: existing.orderCode,
    status: updated.status,
  });
  getIO()?.emit('order:updated', {
    id: updated.id,
    orderCode: existing.orderCode,
    status: updated.status,
  });

  res.json({ data: updated });
};

// PATCH /api/orders/:id (BUYER - perbarui alamat/ongkir/metode sebelum bayar, mis. pesanan lelang)
export const updateBuyerPendingOrder = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const body = z
    .object({
      recipientName: z.string().trim().min(2).optional(),
      recipientPhone: z.string().trim().min(8).optional(),
      shippingAddress: z.string().trim().min(5).optional(),
      paymentMethod: z.string().trim().min(2).optional(),
      shippingCost: z.number().int().min(0).optional(),
      guaranteeFee: z.number().int().min(0).optional(),
    })
    .parse(req.body);

  const existing = await prisma.order.findFirst({
    where: { id, buyerId: req.user!.id },
  });
  if (!existing) throw new AppError(404, 'Pesanan tidak ditemukan.');
  if (existing.status !== 'PENDING_PAYMENT') {
    throw new AppError(400, 'Pesanan ini sudah diproses atau tidak menunggu pembayaran.');
  }

  const shippingCost = body.shippingCost ?? existing.shippingCost;
  const guaranteeFee = body.guaranteeFee ?? existing.guaranteeFee;
  const grandTotal = existing.subtotal + shippingCost + guaranteeFee - existing.discount;

  const updated = await prisma.$transaction(async (tx) => {
    if (grandTotal !== existing.grandTotal) {
      await tx.payment.updateMany({
        where: { orderId: id, status: 'PENDING' },
        data: { status: 'CANCELLED', transactionStatus: 'cancel' },
      });
    }

    return tx.order.update({
      where: { id },
      data: {
        ...(body.recipientName ? { recipientName: body.recipientName } : {}),
        ...(body.recipientPhone ? { recipientPhone: body.recipientPhone } : {}),
        ...(body.shippingAddress ? { shippingAddress: body.shippingAddress } : {}),
        ...(body.paymentMethod ? { paymentMethod: body.paymentMethod } : {}),
        shippingCost,
        guaranteeFee,
        grandTotal,
      },
      include: { items: true },
    });
  });

  res.json({ data: updated });
};

// GET /api/orders (BUYER)
export const listBuyerOrders = async (req: Request, res: Response) => {
  const orders = await prisma.order.findMany({
    where: { buyerId: req.user!.id },
    orderBy: { createdAt: 'desc' },
    include: {
      items: {
        include: {
          product: {
            include: {
              media: true,
            },
          },
        },
      },
      payments: {
        orderBy: { createdAt: 'desc' },
      },
      shipment: true,
      seller: { select: { id: true, name: true, sellerProfile: true } },
    },
  });

  res.json({ data: orders });
};

// GET /api/orders/:id (BUYER)
export const getBuyerOrderDetail = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const order = await prisma.order.findFirst({
    where: { id, buyerId: req.user!.id },
    include: {
      items: true,
      seller: { select: { id: true, name: true, sellerProfile: true } },
    },
  });
  if (!order) throw new AppError(404, 'Pesanan tidak ditemukan.');

  res.json({ data: order });
};

// POST /api/orders/:id/confirm-delivery (BUYER)
export const confirmDelivery = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);

  const existing = await prisma.order.findFirst({
    where: { id, buyerId: req.user!.id },
  });
  if (!existing) throw new AppError(404, 'Pesanan tidak ditemukan.');
  if (existing.status !== 'SHIPPED') {
    throw new AppError(400, 'Pesanan belum berstatus dikirim.');
  }

  const updated = await prisma.$transaction(async (tx) => {
    const order = await tx.order.update({
      where: { id },
      data: { status: 'COMPLETED' },
      include: { items: true },
    });

    await tx.sellerPayout.updateMany({
      where: { orderId: id, status: 'IN_ESCROW' },
      data: { status: 'RELEASED' },
    });

    await tx.notification.create({
      data: {
        userId: existing.sellerId,
        category: 'ORDER',
        title: `Pesanan Selesai (${existing.orderCode})`,
        body: 'Pembeli telah mengonfirmasi paket tiba. Dana escrow siap dicairkan.',
        href: '/keuangan',
      },
    });

    return order;
  });

  getIO()?.to(`user:${existing.buyerId}`).emit('order:updated', {
    id: updated.id,
    orderCode: existing.orderCode,
    status: updated.status,
  });
  getIO()?.emit('order:updated', {
    id: updated.id,
    orderCode: existing.orderCode,
    status: updated.status,
  });

  res.json({ data: updated });
};

// POST /api/orders/:id/cancel (BUYER - batalkan pesanan selama belum dikirim)
export const cancelBuyerOrder = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const { reason } = z
    .object({ reason: z.string().trim().max(300).optional() })
    .parse(req.body ?? {});

  const existing = await prisma.order.findFirst({
    where: { id, buyerId: req.user!.id },
    include: { items: true },
  });
  if (!existing) throw new AppError(404, 'Pesanan tidak ditemukan.');
  if (existing.status === 'CANCELLED') {
    return res.json({ data: existing });
  }
  if (!['PENDING_PAYMENT', 'PAID', 'PACKING'].includes(existing.status)) {
    throw new AppError(
      400,
      'Pesanan sudah dikirim atau selesai sehingga tidak dapat dibatalkan.'
    );
  }

  const cancelReason = reason && reason.length > 0 ? reason : 'Dibatalkan oleh pembeli.';

  const updated = await prisma.$transaction(async (tx) => {
    for (const item of existing.items) {
      const prod = await tx.product.findUnique({ where: { id: item.productId } });
      if (prod) {
        const restoredStock = prod.stock + item.quantity;
        const restoredStatus = resolveStatus(
          restoredStock,
          prod.autoStatus,
          prod.status,
          prod.lowStockThreshold,
          prod.strictThreshold
        );

        await tx.product.update({
          where: { id: prod.id },
          data: { stock: restoredStock, status: restoredStatus },
        });

        await tx.stockLog.create({
          data: {
            productId: prod.id,
            type: 'AUTO',
            oldStatus: prod.status,
            newStatus: restoredStatus,
            oldStock: prod.stock,
            newStock: restoredStock,
            reason: `Pengembalian stok otomatis karena pembeli membatalkan pesanan ${existing.orderCode}`,
            byUserId: req.user!.id,
          },
        });
      }
    }

    await tx.payment.updateMany({
      where: { orderId: id, status: 'PENDING' },
      data: { status: 'CANCELLED', transactionStatus: 'cancel' },
    });

    await tx.sellerPayout.updateMany({
      where: { orderId: id },
      data: { status: 'REFUNDED' },
    });

    const order = await tx.order.update({
      where: { id },
      data: { status: 'CANCELLED', cancelledReason: cancelReason },
      include: { items: true },
    });

    await tx.notification.create({
      data: {
        userId: existing.sellerId,
        category: 'ORDER',
        title: `Pesanan Dibatalkan Pembeli (${existing.orderCode})`,
        body: cancelReason,
        href: '/pesanan',
      },
    });

    return order;
  });

  getIO()?.to(`user:${existing.buyerId}`).emit('order:updated', {
    id: updated.id,
    orderCode: existing.orderCode,
    status: updated.status,
  });
  getIO()?.emit('order:updated', {
    id: updated.id,
    orderCode: existing.orderCode,
    status: updated.status,
  });

  res.json({ data: updated });
};

// GET /api/seller/orders (ADMIN)
export const listSellerOrders = async (req: Request, res: Response) => {
  const isAdmin = req.user!.role === 'ADMIN';
  const orders = await prisma.order.findMany({
    where: isAdmin ? undefined : { sellerId: req.user!.id },
    orderBy: { id: 'asc' },
    include: {
      items: {
        include: {
          product: {
            include: { media: true },
          },
        },
      },
      shipment: true,
      buyer: { select: { id: true, name: true, phoneNumber: true } },
    },
  });

  const mapped = orders.map((o) => ({
    ...o,
    courier: o.shipment?.courierName || null,
    trackingNumber: o.shipment?.trackingNumber || null,
  }));

  res.json({ data: mapped });
};

// DELETE /api/seller/orders/:id (ADMIN)
export const deleteSellerOrder = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const sellerId = req.user!.id;
  const isAdmin = req.user!.role === 'ADMIN';

  const existing = await prisma.order.findFirst({
    where: isAdmin ? { id } : { id, sellerId },
  });
  if (!existing) {
    throw new AppError(404, 'Pesanan tidak ditemukan atau bukan milik toko Anda.');
  }

  await prisma.$transaction(async (tx) => {
    // Lepaskan tautan orderId pada lelang jika pesanan berasal dari lelang
    await tx.auction.updateMany({ where: { orderId: id }, data: { orderId: null } });
    // Hapus relasi yang tidak memiliki cascade terlebih dahulu
    await tx.sellerPayout.deleteMany({ where: { orderId: id } });
    await tx.review.deleteMany({ where: { orderId: id } });
    await tx.warrantyClaim.deleteMany({ where: { orderId: id } });
    await tx.payment.deleteMany({ where: { orderId: id } });
    await tx.orderItem.deleteMany({ where: { orderId: id } });
    await tx.shipment.deleteMany({ where: { orderId: id } });
    await tx.order.delete({ where: { id } });
  });

  res.json({ message: 'Pesanan berhasil dihapus.' });

  getIO()?.emit('order:updated', { id, orderCode: existing.orderCode, status: 'DELETED' });
};

// PATCH /api/seller/orders/:id/status (ADMIN)
export const updateSellerOrderStatus = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const { status } = z
    .object({
      status: z.enum(['PAID', 'PACKING', 'COMPLETED', 'CANCELLED']),
    })
    .parse(req.body);

  const isAdmin = req.user!.role === 'ADMIN';
  const existing = await prisma.order.findFirst({
    where: isAdmin ? { id } : { id, sellerId: req.user!.id },
    include: { items: true },
  });
  if (!existing) throw new AppError(404, 'Pesanan tidak ditemukan.');

  const updated = await prisma.$transaction(async (tx) => {
    if (status === 'CANCELLED' && existing.status !== 'CANCELLED') {
      for (const item of existing.items) {
        const prod = await tx.product.findUnique({ where: { id: item.productId } });
        if (prod) {
          const restoredStock = prod.stock + item.quantity;
          const restoredStatus = resolveStatus(
            restoredStock,
            prod.autoStatus,
            prod.status,
            prod.lowStockThreshold,
            prod.strictThreshold
          );

          await tx.product.update({
            where: { id: prod.id },
            data: { stock: restoredStock, status: restoredStatus },
          });

          await tx.stockLog.create({
            data: {
              productId: prod.id,
              type: 'AUTO',
              oldStatus: prod.status,
              newStatus: restoredStatus,
              oldStock: prod.stock,
              newStock: restoredStock,
              reason: `Pengembalian stok otomatis karena pesanan ${existing.orderCode} dibatalkan`,
              byUserId: req.user!.id,
            },
          });
        }
      }

      await tx.sellerPayout.updateMany({
        where: { orderId: id },
        data: { status: 'REFUNDED' },
      });
    }

    if (status === 'PAID') {
      const order = await tx.order.update({
        where: { id },
        data: { status: 'PAID', paidAt: new Date() },
        include: { items: true },
      });

      await tx.payment.updateMany({
        where: { orderId: id, status: 'PENDING' },
        data: {
          status: 'PAID',
          paidAt: new Date(),
          transactionStatus: 'settlement',
        },
      });

      const existingPayout = await tx.sellerPayout.findUnique({ where: { orderId: id } });
      if (!existingPayout) {
        await tx.sellerPayout.create({
          data: {
            sellerId: existing.sellerId,
            orderId: id,
            grossAmount: existing.subtotal,
            platformFee: 0,
            gatewayFee: 0,
            netAmount: existing.subtotal,
            status: 'IN_ESCROW',
          },
        });
      }
      return order;
    }

    if (status === 'COMPLETED') {
      const order = await tx.order.update({
        where: { id },
        data: { status: 'COMPLETED' },
        include: { items: true },
      });

      await tx.sellerPayout.updateMany({
        where: { orderId: id, status: 'IN_ESCROW' },
        data: { status: 'RELEASED' },
      });
      return order;
    }

    const order = await tx.order.update({
      where: { id },
      data: { status },
      include: { items: true },
    });

    await tx.notification.create({
      data: {
        userId: existing.buyerId,
        category: 'ORDER',
        title:
          status === 'PACKING'
            ? `Pesanan Dikemas (${existing.orderCode})`
            : `Pesanan Dibatalkan (${existing.orderCode})`,
        body:
          status === 'PACKING'
            ? 'Penjual sedang mempersiapkan dan mengemas ikan pesanan Anda.'
            : 'Pesanan Anda telah dibatalkan oleh penjual.',
        href: '/pesanan',
      },
    });

    return order;
  });

  getIO()?.to(`user:${existing.buyerId}`).emit('order:updated', {
    id: updated.id,
    orderCode: existing.orderCode,
    status: updated.status,
  });
  getIO()?.emit('order:updated', {
    id: updated.id,
    orderCode: existing.orderCode,
    status: updated.status,
  });

  res.json({ data: updated });
};

// POST /api/seller/orders/:id/ship (ADMIN)
export const shipOrder = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const { courier, trackingNumber } = z
    .object({
      courier: z.string().trim().min(2),
      trackingNumber: z.string().trim().min(3),
    })
    .parse(req.body);

  const isAdmin = req.user!.role === 'ADMIN';
  const existing = await prisma.order.findFirst({
    where: isAdmin ? { id } : { id, sellerId: req.user!.id },
  });
  if (!existing) throw new AppError(404, 'Pesanan tidak ditemukan.');

  const updated = await prisma.$transaction(async (tx) => {
    const order = await tx.order.update({
      where: { id },
      data: {
        status: 'SHIPPED',
      },
      include: { items: true },
    });

    await tx.shipment.upsert({
      where: { orderId: id },
      update: {
        courierName: courier,
        trackingNumber,
        status: 'IN_TRANSIT',
        shippedAt: new Date(),
      },
      create: {
        orderId: id,
        courierName: courier,
        trackingNumber,
        status: 'IN_TRANSIT',
        shippedAt: new Date(),
      },
    });

    await tx.notification.create({
      data: {
        userId: existing.buyerId,
        category: 'ORDER',
        title: `Pesanan Dikirim (${existing.orderCode})`,
        body: `Paket dikirim melalui ${courier} dengan nomor resi ${trackingNumber}.`,
        href: '/pesanan',
      },
    });

    return order;
  });

  getIO()?.to(`user:${existing.buyerId}`).emit('order:updated', {
    id: updated.id,
    orderCode: existing.orderCode,
    status: updated.status,
  });
  getIO()?.emit('order:updated', {
    id: updated.id,
    orderCode: existing.orderCode,
    status: updated.status,
  });

  res.json({ data: updated });
};