import { Request, Response } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import prisma from '../config/prisma';
import { env } from '../config/env';
import { snap } from '../config/midtrans';
import { AppError } from '../utils/appError';
import { getIO } from '../realtime/socket';
import { PaymentStatus } from '@prisma/client';
import { notifySellerIfEnabled } from '../utils/sellerNotification';

// Helper sinkronisasi status dari Midtrans ke Database
async function syncPaymentWithStatus(payment: any, midtransStatus: any) {
  const status = midtransStatus.transaction_status;
  const fraud = midtransStatus.fraud_status;
  let targetStatus: PaymentStatus = payment.status;

  if (status === 'settlement' || (status === 'capture' && fraud === 'accept')) {
    targetStatus = 'PAID';
  } else if (status === 'pending') {
    targetStatus = 'PENDING';
  } else if (status === 'expire') {
    targetStatus = 'EXPIRED';
  } else if (status === 'cancel' || status === 'deny') {
    targetStatus = 'CANCELLED';
  }

  // Idempoten jika status tidak berubah
  if (payment.status === targetStatus && payment.status === 'PAID') {
    return payment;
  }

  if (targetStatus === 'PAID') {
    return await prisma.$transaction(async (tx) => {
      const updatedPayment = await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: 'PAID',
          paidAt: new Date(),
          transactionStatus: status,
          paymentType: midtransStatus.payment_type || payment.paymentType,
          rawNotification: midtransStatus,
        },
      });

      const existingOrder = await tx.order.findUnique({
        where: { id: payment.orderId },
      });

      if (existingOrder && existingOrder.status === 'PENDING_PAYMENT') {
        await tx.order.update({
          where: { id: payment.orderId },
          data: {
            status: 'PAID',
            paidAt: new Date(),
            paymentMethod: midtransStatus.payment_type || 'MIDTRANS',
          },
        });

        const platformFee = 0;
        const gatewayFee = 0;
        const netAmount = existingOrder.subtotal;

        await tx.sellerPayout.upsert({
          where: { orderId: payment.orderId },
          update: {},
          create: {
            sellerId: existingOrder.sellerId,
            orderId: payment.orderId,
            grossAmount: existingOrder.subtotal,
            platformFee,
            gatewayFee,
            netAmount,
            status: 'IN_ESCROW',
          },
        });

        await notifySellerIfEnabled(tx, existingOrder.sellerId, 'notifyNewOrder', {
          category: 'ORDER',
          title: `Pesanan Baru Dibayar (${existingOrder.orderCode})`,
          body: `Pembayaran sebesar Rp ${payment.grossAmount.toLocaleString('id-ID')} telah diterima via ${midtransStatus.payment_type || 'Midtrans'}. Segera kemas pesanan.`,
          href: '/pesanan',
        });

        try {
          getIO()?.emit('order:paid', {
            orderCode: existingOrder.orderCode,
            orderId: existingOrder.id,
            paymentId: payment.id,
            amount: payment.grossAmount,
            paymentType: midtransStatus.payment_type,
          });
        } catch {}
      }

      return updatedPayment;
    });
  } else {
    return await prisma.payment.update({
      where: { id: payment.id },
      data: {
        status: targetStatus,
        transactionStatus: status,
        rawNotification: midtransStatus,
      },
    });
  }
}

// ─────────────────────────────────────────────────────────────
// 1. PEMBELI: Buat Transaksi Snap (POST /api/payments/create)
// ─────────────────────────────────────────────────────────────
export const createPayment = async (req: Request, res: Response) => {
  const body = z
    .object({
      orderId: z.number().int().positive('orderId tidak valid'),
    })
    .parse(req.body);

  const order = await prisma.order.findUnique({
    where: { id: body.orderId },
    include: {
      items: true,
      buyer: true,
    },
  });

  if (!order) {
    throw new AppError(404, 'Pesanan tidak ditemukan.');
  }

  if (
    order.buyerId !== req.user!.id &&
    req.user!.role !== 'ADMIN' &&
    order.status !== 'PENDING_PAYMENT'
  ) {
    throw new AppError(403, 'Anda tidak memiliki izin untuk membayar pesanan ini.');
  }

  if (order.status !== 'PENDING_PAYMENT') {
    throw new AppError(400, 'Pesanan sudah dibayar atau tidak lagi menunggu pembayaran.');
  }

  // Cek apakah sudah ada pembayaran PENDING yang masih berlaku (kurang dari 24 jam)
  const existingPayment = await prisma.payment.findFirst({
    where: {
      orderId: order.id,
      status: 'PENDING',
      snapToken: { not: null },
      createdAt: { gte: new Date(Date.now() - 24 * 3600 * 1000) },
    },
    orderBy: { createdAt: 'desc' },
  });

  if (existingPayment?.snapToken && existingPayment?.redirectUrl) {
    return res.json({
      token: existingPayment.snapToken,
      redirectUrl: existingPayment.redirectUrl,
      paymentId: existingPayment.id,
      midtransOrderId: existingPayment.midtransOrderId,
    });
  }

  // Nominal dihitung dari database (integer rupiah)
  const grossAmount = order.grandTotal;
  const midtransOrderId = `ECF-${order.id}-${Date.now()}`;

  // Siapkan rincian barang untuk Snap
  const itemDetails: any[] = order.items.map((it) => ({
    id: it.productId.toString(),
    price: it.unitPrice,
    quantity: it.quantity,
    name: it.productName.slice(0, 50),
  }));

  const shippingTotal = order.shippingCost + order.guaranteeFee - order.discount;
  if (shippingTotal > 0) {
    itemDetails.push({
      id: 'SHIPPING',
      price: shippingTotal,
      quantity: 1,
      name: 'Ongkos Kirim & Proteksi Oksigen',
    });
  }

  const parameter = {
    transaction_details: {
      order_id: midtransOrderId,
      gross_amount: grossAmount,
    },
    customer_details: {
      first_name: order.recipientName || order.buyer.name,
      phone: order.recipientPhone || order.buyer.phoneNumber || '08123456789',
      email: order.buyer.email,
      shipping_address: {
        address: order.shippingAddress,
      },
    },
    item_details: itemDetails,
  };

  try {
    const snapResponse = await snap.createTransaction(parameter);

    const payment = await prisma.payment.create({
      data: {
        orderId: order.id,
        midtransOrderId,
        grossAmount,
        status: 'PENDING',
        transactionStatus: 'pending',
        snapToken: snapResponse.token,
        redirectUrl: snapResponse.redirect_url,
      },
    });

    res.status(201).json({
      token: snapResponse.token,
      redirectUrl: snapResponse.redirect_url,
      paymentId: payment.id,
      midtransOrderId,
    });
  } catch (err: any) {
    throw new AppError(500, `Gagal menghubungi payment gateway Midtrans: ${err.message || err}`);
  }
};

// ─────────────────────────────────────────────────────────────
// 2. PEMBELI / MITRA: Cek Status Pembayaran (GET /api/payments/:id/status)
// ─────────────────────────────────────────────────────────────
export const getPaymentStatus = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);

  const payment = await prisma.payment.findUnique({
    where: { id },
    include: {
      order: {
        include: {
          buyer: { select: { id: true, name: true, email: true } },
          seller: { select: { id: true, name: true } },
        },
      },
    },
  });

  if (!payment) {
    throw new AppError(404, 'Data pembayaran tidak ditemukan.');
  }

  const userId = req.user!.id;
  const userRole = req.user!.role;
  const isOwnerBuyer = payment.order.buyerId === userId;
  const isOwnerSeller = payment.order.sellerId === userId;
  const isAdmin = userRole === 'ADMIN';

  if (!isOwnerBuyer && !isOwnerSeller && !isAdmin) {
    throw new AppError(403, 'Anda tidak memiliki hak akses ke data pembayaran ini.');
  }

  // Jika status order sudah dibayar / diproses di sistem, otomatis sinkronkan status payment ke PAID
  if (
    payment.status !== 'PAID' &&
    payment.order &&
    ['PAID', 'PACKING', 'SHIPPED', 'COMPLETED'].includes(payment.order.status)
  ) {
    const updated = await prisma.payment.update({
      where: { id: payment.id },
      data: {
        status: 'PAID',
        paidAt: payment.order.paidAt || new Date(),
        transactionStatus: 'settlement',
      },
    });
    return res.json({ data: updated });
  }

  // Jika belum PAID, query langsung ke Midtrans API sebagai cadangan
  if (payment.status !== 'PAID') {
    try {
      const midtransData = await snap.transaction.status(payment.midtransOrderId);
      const synced = await syncPaymentWithStatus(payment, midtransData);
      return res.json({ data: synced });
    } catch {
      // Abaikan jika transaksi belum di-charge di Midtrans
    }
  }

  res.json({ data: payment });
};

// ─────────────────────────────────────────────────────────────
// 3. WEBHOOK MIDTRANS (POST /api/payments/notification)
// Tanpa auth middleware (dipanggil dari server Midtrans)
// ─────────────────────────────────────────────────────────────
export const handleMidtransNotification = async (req: Request, res: Response) => {
  const notif = req.body || {};

  // Dukungan untuk tombol "Test" di Midtrans Dashboard (Payment Test / Recurring Subscription Test)
  const isPaymentTest = typeof notif.order_id === 'string' && notif.order_id.startsWith('payment_notif_test_');
  const isSubscriptionTest = !notif.order_id && notif.merchant_id && (notif.name?.startsWith('SUBSCRIBE') || notif.status === 'active');

  if (isPaymentTest || isSubscriptionTest) {
    console.log('[Midtrans Webhook] Menerima test notification dari Midtrans Dashboard:', notif.order_id || notif.name);
    return res.status(200).json({ status: 'OK', message: 'Test notification Midtrans berhasil diterima.' });
  }

  const orderId = notif.order_id;
  const statusCode = notif.status_code;
  const grossAmount = notif.gross_amount;
  const signatureKey = notif.signature_key;

  if (!orderId || !statusCode || !grossAmount || !signatureKey) {
    throw new AppError(400, 'Data notifikasi Midtrans tidak lengkap.');
  }

  // Verifikasi signature_key = sha512(order_id + status_code + gross_amount + ServerKey)
  const expectedSignature = crypto
    .createHash('sha512')
    .update(`${orderId}${statusCode}${grossAmount}${env.midtransServerKey}`)
    .digest('hex');

  if (signatureKey !== expectedSignature) {
    console.warn('[Midtrans Webhook] Signature key tidak cocok:', {
      orderId,
      receivedSignature: signatureKey,
      expectedSignature,
    });
    throw new AppError(403, 'Verifikasi signature key gagal.');
  }

  const payment = await prisma.payment.findUnique({
    where: { midtransOrderId: orderId },
    include: { order: true },
  });

  if (!payment) {
    // Balas 200 agar Midtrans tidak retry berulang untuk order id yang tidak ada di lokal
    return res.status(200).json({ message: 'Pembayaran tidak ditemukan di sistem lokal.' });
  }

  await syncPaymentWithStatus(payment, notif);

  return res.status(200).json({ status: 'OK' });
};

// ─────────────────────────────────────────────────────────────
// 4. MITRA/PETERNAK: Daftar Pembayaran (GET /api/seller/payments)
// ─────────────────────────────────────────────────────────────
export const getSellerPayments = async (req: Request, res: Response) => {
  const sellerId = req.user!.id;
  const isAdmin = req.user!.role === 'ADMIN';
  const query = z
    .object({
      status: z.enum(['PENDING', 'PAID', 'FAILED', 'EXPIRED', 'CANCELLED']).optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(10),
    })
    .parse(req.query);

  const where: any = {};
  if (!isAdmin) {
    where.order = { sellerId };
  }

  if (query.status) {
    where.status = query.status;
  }

  if (query.from || query.to) {
    where.createdAt = {};
    if (query.from) where.createdAt.gte = new Date(query.from);
    if (query.to) where.createdAt.lte = new Date(`${query.to}T23:59:59.999Z`);
  }

  const skip = (query.page - 1) * query.limit;

  const [payments, total] = await Promise.all([
    prisma.payment.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: query.limit,
      include: {
        order: {
          select: {
            id: true,
            orderCode: true,
            status: true,
            grandTotal: true,
            recipientName: true,
            recipientPhone: true,
            shippingAddress: true,
            buyer: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
            items: {
              select: {
                id: true,
                productName: true,
                gradeLabel: true,
                quantity: true,
                unitPrice: true,
                product: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
      },
    }),
    prisma.payment.count({ where }),
  ]);

  res.json({
    data: payments,
    meta: {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
    },
  });
};

// ─────────────────────────────────────────────────────────────
// 5. MITRA/PETERNAK: Ringkasan Pembayaran (GET /api/seller/payments/summary)
// ─────────────────────────────────────────────────────────────
export const getSellerPaymentsSummary = async (req: Request, res: Response) => {
  const sellerId = req.user!.id;
  const isAdmin = req.user!.role === 'ADMIN';

  const payments = await prisma.payment.findMany({
    where: isAdmin ? {} : {
      order: { sellerId },
    },
    select: {
      grossAmount: true,
      status: true,
    },
  });

  let totalPaid = 0;
  let countPaid = 0;
  let countPending = 0;
  let countFailedExpired = 0;

  for (const p of payments) {
    if (p.status === 'PAID') {
      totalPaid += p.grossAmount;
      countPaid++;
    } else if (p.status === 'PENDING') {
      countPending++;
    } else if (p.status === 'FAILED' || p.status === 'EXPIRED' || p.status === 'CANCELLED') {
      countFailedExpired++;
    }
  }

  res.json({
    data: {
      totalPaid,
      countPaid,
      countPending,
      countFailedExpired,
    },
  });
};

// ─────────────────────────────────────────────────────────────
// 6. INVOICE: Hanya bisa dilihat bila status pembayaran PAID
// ─────────────────────────────────────────────────────────────
export const getOrderInvoice = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);

  const order = await prisma.order.findUnique({
    where: { id },
    include: {
      items: {
        include: {
          product: {
            include: { media: true },
          },
        },
      },
      shipment: true,
      buyer: { select: { id: true, name: true, email: true, phoneNumber: true } },
      seller: { select: { id: true, name: true, phoneNumber: true, sellerProfile: true } },
      payments: {
        where: { status: 'PAID' },
        orderBy: { createdAt: 'desc' },
        take: 1,
      },
    },
  });

  if (!order) {
    throw new AppError(404, 'Pesanan tidak ditemukan.');
  }

  const userId = req.user?.id;
  const userRole = req.user?.role;
  const isBuyer = userId ? order.buyerId === userId : false;
  const isSeller = userId ? order.sellerId === userId : false;
  const isAdmin = userRole === 'ADMIN';

  if (req.user && !isBuyer && !isSeller && !isAdmin) {
    throw new AppError(403, 'Anda tidak memiliki hak akses ke invoice ini.');
  }

  if (order.status === 'PENDING_PAYMENT' && !isAdmin && !isSeller) {
    throw new AppError(400, 'Invoice hanya dapat diakses setelah pesanan diverifikasi berstatus PAID (Lunas).');
  }

  const formattedItems = order.items.map((it) => {
    let grade = it.gradeLabel;
    const upper = (it.gradeLabel || '').toUpperCase();
    if (upper.includes('CONTEST')) grade = 'Grade A';
    else if (upper.includes('PLAYER')) grade = 'Grade B';
    else if (upper.includes('PET')) grade = 'Grade C';
    else if (upper === 'A' || upper === 'B' || upper === 'C') grade = `Grade ${upper}`;
    return { ...it, gradeLabel: grade };
  });

  res.json({ data: { ...order, items: formattedItems } });
};
