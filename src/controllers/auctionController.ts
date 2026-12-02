import { Request, Response } from 'express';
import { z } from 'zod';
import prisma from '../config/prisma';
import { AppError } from '../utils/appError';
import { getIO } from '../realtime/socket';
import { resolveStatus } from '../utils/product';
import { triggerAuctionBid, triggerAuctionEnded } from '../realtime/pusher';
import { maybeNotifyLowStock } from '../utils/sellerNotification';
import { syncAuctionStates } from '../realtime/auctionWorker';

export const listAuctions = async (req: Request, res: Response) => {
  await syncAuctionStates();
  const isMine = req.query.mine === 'true';
  if (isMine && !req.user) {
    throw new AppError(401, 'Silakan login terlebih dahulu.');
  }

  const where: any = isMine
    ? { sellerId: req.user!.id }
    : { status: { in: ['LIVE', 'SCHEDULED', 'ENDED'] } };

  const rows = await prisma.auction.findMany({
    where,
    orderBy: [{ status: 'asc' }, { endsAt: 'asc' }],
    include: {
      product: { include: { category: true, media: true } },
      seller: { select: { id: true, name: true, sellerProfile: { select: { businessName: true } } } },
      winner: { select: { id: true, name: true } },
      bids: {
        orderBy: { amount: 'desc' },
        take: 15,
        include: { bidder: { select: { id: true, name: true } } },
      },
    },
  });
  res.json({ data: rows });
};

export const getAuction = async (req: Request, res: Response) => {
  await syncAuctionStates();
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const row = await prisma.auction.findUnique({
    where: { id },
    include: {
      product: { include: { category: true, media: true } },
      seller: { select: { id: true, name: true, sellerProfile: { select: { businessName: true } } } },
      winner: { select: { id: true, name: true } },
      bids: {
        orderBy: { amount: 'desc' },
        take: 30,
        include: { bidder: { select: { id: true, name: true } } },
      },
    },
  });
  if (!row) throw new AppError(404, 'Sesi lelang tidak ditemukan.');
  res.json({ data: row });
};

export const createAuction = async (req: Request, res: Response) => {
  const b = z
    .object({
      productId: z.number().int().positive(),
      quantity: z.number().int().positive().default(1),
      startPrice: z.number().int().min(1000),
      bidIncrement: z.number().int().min(1000),
      startsAt: z.string().datetime(),
      endsAt: z.string().datetime(),
      publishNow: z.boolean().default(true),
    })
    .parse(req.body);

  const product = await prisma.product.findFirst({
    where: { id: b.productId, sellerId: req.user!.id, deletedAt: null },
  });
  if (!product) throw new AppError(404, 'Produk tidak ditemukan.');
  if (product.stock < b.quantity) {
    throw new AppError(400, 'Stok produk tidak mencukupi untuk lelang.');
  }

  const start = new Date(b.startsAt);
  const end = new Date(b.endsAt);
  if (end <= start) {
    throw new AppError(400, 'Waktu selesai lelang harus setelah waktu mulai.');
  }

  const status = !b.publishNow
    ? 'DRAFT'
    : start <= new Date()
      ? 'LIVE'
      : 'SCHEDULED';

  const auction = await prisma.auction.create({
    data: {
      auctionCode: `LL-${Date.now().toString().slice(-5)}`,
      sellerId: req.user!.id,
      productId: product.id,
      quantity: b.quantity,
      startPrice: b.startPrice,
      bidIncrement: b.bidIncrement,
      currentPrice: b.startPrice,
      status,
      startsAt: start,
      endsAt: end,
    },
    include: {
      product: { include: { category: true, media: true } },
      seller: { select: { id: true, name: true, sellerProfile: { select: { businessName: true } } } },
      winner: { select: { id: true, name: true } },
      bids: {
        orderBy: { amount: 'desc' },
        take: 15,
        include: { bidder: { select: { id: true, name: true } } },
      },
    },
  });

  res.status(201).json({ data: auction });
};

export const placeBid = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const b = z
    .object({
      amount: z.number().int().positive(),
      bidderName: z.string().trim().optional(),
    })
    .parse(req.body);

  const result = await prisma.$transaction(async (tx) => {
    const auction = await tx.auction.findUnique({ where: { id } });
    if (!auction) throw new AppError(404, 'Sesi lelang tidak ditemukan.');
    if (auction.status !== 'LIVE') {
      throw new AppError(400, 'Sesi lelang belum dimulai atau sudah berakhir.');
    }

    let bidderId = req.user?.id;

    if (!bidderId) {
      // Jika guest / belum login, cari atau buat user buyer berdasarkan nama penawar
      const bidderName = b.bidderName || 'Pembeli';
      let bidderUser = await tx.user.findFirst({
        where: { name: bidderName },
      });

      if (!bidderUser) {
        const cleanName = bidderName.toLowerCase().replace(/[^a-z0-9]/g, '') || 'pembeli';
        bidderUser = await tx.user.create({
          data: {
            name: bidderName,
            email: `${cleanName}-${Date.now().toString().slice(-4)}@ecupfish.com`,
            password: '$2a$10$dummyhashedpasswordforexample1234567890123456789012',
            role: 'BUYER',
          },
        });
      }

      bidderId = bidderUser.id;
    } else if (auction.sellerId === req.user?.id) {
      if (!b.bidderName) {
        throw new AppError(403, 'Penjual tidak dapat menawar lelang miliknya sendiri tanpa nama penawar.');
      }

      // Cari atau buat user buyer virtual untuk penawar tersebut
      let bidderUser = await tx.user.findFirst({
        where: { name: b.bidderName },
      });

      if (!bidderUser) {
        const cleanName = b.bidderName.toLowerCase().replace(/[^a-z0-9]/g, '') || 'penawar';
        bidderUser = await tx.user.create({
          data: {
            name: b.bidderName,
            email: `${cleanName}-${Date.now().toString().slice(-4)}@ecupfish.com`,
            password: '$2a$10$dummyhashedpasswordforexample1234567890123456789012',
            role: 'BUYER',
          },
        });
      }

      bidderId = bidderUser.id;
    }

    const now = new Date();
    if (now >= auction.endsAt) {
      throw new AppError(400, 'Waktu lelang telah habis.');
    }

    const minBid =
      auction.winnerId === null
        ? auction.startPrice
        : auction.currentPrice + auction.bidIncrement;

    if (b.amount < minBid) {
      throw new AppError(
        400,
        `Penawaran minimal Rp ${minBid.toLocaleString('id-ID')}.`
      );
    }

    // Anti-sniping: perpanjang 60 detik bila bid masuk di 60 detik terakhir
    const sisaMs = auction.endsAt.getTime() - now.getTime();
    const nextEndsAt =
      sisaMs <= 60_000 ? new Date(auction.endsAt.getTime() + 60_000) : auction.endsAt;

    const bid = await tx.auctionBid.create({
      data: {
        auctionId: auction.id,
        bidderId,
        amount: b.amount,
      },
      include: { bidder: { select: { id: true, name: true } } },
    });

    const updated = await tx.auction.update({
      where: { id: auction.id },
      data: {
        currentPrice: b.amount,
        winnerId: bidderId,
        endsAt: nextEndsAt,
      },
    });

    return { updated, bid };
  }, { timeout: 20000, maxWait: 10000 });

  getIO()?.to(`auction:${id}`).emit('auction:bid', {
    auctionId: id,
    currentPrice: result.updated.currentPrice,
    endsAt: result.updated.endsAt,
    bid: result.bid,
  });
  getIO()?.emit('auction:bid', {
    auctionId: id,
    currentPrice: result.updated.currentPrice,
    endsAt: result.updated.endsAt,
    bid: result.bid,
  });

  // Trigger Pusher Channels realtime (tunggu hingga terkirim sebelum response serverless selesai)
  await triggerAuctionBid(id, {
    auctionId: id,
    currentPrice: result.updated.currentPrice,
    endsAt: result.updated.endsAt,
    bid: result.bid,
  });

  res.status(201).json({ data: result });
};

export const endAuction = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);

  const auction = await prisma.auction.findFirst({
    where: { id, sellerId: req.user!.id },
    include: {
      product: { include: { category: true } },
      bids: {
        orderBy: { amount: 'desc' },
        take: 1,
        include: { bidder: true },
      },
    },
  });

  if (!auction) {
    throw new AppError(404, 'Sesi lelang tidak ditemukan.');
  }

  if (auction.status === 'ENDED' || auction.status === 'CANCELLED') {
    return res.json({ data: auction, message: 'Lelang sudah berakhir.' });
  }

  const highestBid = auction.bids[0];
  const winnerId = highestBid ? highestBid.bidderId : auction.winnerId;

  const updated = await prisma.$transaction(async (tx) => {
    // 1. Update status lelang menjadi ENDED dan endsAt = sekarang
    const ended = await tx.auction.update({
      where: { id },
      data: {
        status: 'ENDED',
        endsAt: new Date(),
        winnerId: winnerId ?? null,
      },
      include: {
        product: { include: { category: true, media: true } },
        winner: { select: { id: true, name: true } },
        bids: {
          orderBy: { amount: 'desc' },
          take: 15,
          include: { bidder: { select: { id: true, name: true } } },
        },
      },
    });

    let createdOrderId: number | null = ended.orderId;

    // 2. Jika ada pemenang dan belum ada order yang terbuat, buat order otomatis
    if (winnerId && !ended.orderId) {
      const winnerUser = await tx.user.findUnique({
        where: { id: winnerId },
        include: { addresses: { where: { isDefault: true }, take: 1 } },
      });

      if (winnerUser) {
        const alamat = winnerUser.addresses[0];
        const shippingCost = 0;
        const guaranteeFee = 0;
        const grandTotal = ended.currentPrice + shippingCost + guaranteeFee;

        const order = await tx.order.create({
          data: {
            orderCode: `LL-${Date.now().toString().slice(-6)}`,
            buyerId: winnerId,
            sellerId: ended.sellerId,
            source: 'AUCTION',
            status: 'PENDING_PAYMENT',
            recipientName: alamat?.recipientName ?? winnerUser.name,
            recipientPhone: alamat?.phoneNumber ?? winnerUser.phoneNumber ?? '08123456789',
            shippingAddress: alamat?.fullAddress ?? 'Alamat pemenang lelang',
            subtotal: ended.currentPrice,
            shippingCost,
            guaranteeFee,
            grandTotal,
            paymentDueAt: new Date(Date.now() + 24 * 3600 * 1000),
            items: {
              create: {
                productId: ended.productId,
                productName: ended.product.name,
                gradeLabel: ended.product.tier ?? String(ended.product.grade),
                quantity: ended.quantity,
                unitPrice: ended.currentPrice,
                subtotal: ended.currentPrice,
              },
            },
          },
        });

        createdOrderId = order.id;

        // Tautkan order ke lelang
        await tx.auction.update({
          where: { id },
          data: { orderId: order.id },
        });

        // Kurangi stok produk secara otomatis
        const newStock = Math.max(0, ended.product.stock - ended.quantity);
        const nextStatus = resolveStatus(
          newStock,
          ended.product.autoStatus,
          ended.product.status,
          ended.product.lowStockThreshold,
          ended.product.strictThreshold
        );
        await tx.product.update({
          where: { id: ended.productId },
          data: {
            stock: newStock,
            status: nextStatus,
          },
        });

        await maybeNotifyLowStock(
          tx,
          {
            id: ended.productId,
            sellerId: ended.sellerId,
            name: ended.product.name,
            stock: newStock,
            lowStockThreshold: ended.product.lowStockThreshold,
            status: nextStatus,
          },
          ended.product.status
        );

        await tx.notification.createMany({
          data: [
            {
              userId: winnerId,
              category: 'AUCTION',
              title: `Selamat! Anda Memenangkan Lelang ${ended.product.name}`,
              body: `Segera selesaikan pembayaran Rp ${grandTotal.toLocaleString('id-ID')} dalam 24 jam.`,
              href: '/pesanan',
            },
            {
              userId: ended.sellerId,
              category: 'AUCTION',
              title: `Sesi Lelang ${ended.auctionCode} Selesai`,
              body: `Dimenangkan oleh ${winnerUser.name} seharga Rp ${ended.currentPrice.toLocaleString('id-ID')}.`,
              href: '/lelang/sesi',
            },
          ],
        });
      }
    }

    return { ...ended, orderId: createdOrderId };
  }, { timeout: 20000, maxWait: 10000 });

  getIO()?.to(`auction:${id}`).emit('auction:ended', {
    auctionId: id,
    winnerId: updated.winnerId,
    winner: updated.winner,
    finalPrice: updated.currentPrice,
    orderId: updated.orderId,
  });
  getIO()?.emit('auction:ended', {
    auctionId: id,
    winnerId: updated.winnerId,
    winner: updated.winner,
    finalPrice: updated.currentPrice,
    orderId: updated.orderId,
  });

  // Trigger Pusher Channels realtime (tunggu agar tidak terputus di serverless)
  await triggerAuctionEnded(id, {
    auctionId: id,
    winnerId: updated.winnerId,
    winner: updated.winner,
    finalPrice: updated.currentPrice,
    orderId: updated.orderId,
  });

  res.json({ data: updated, message: 'Sesi lelang berhasil diselesaikan.' });
};

export const cancelAuction = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const auction = await prisma.auction.findFirst({
    where: { id, sellerId: req.user!.id },
  });
  if (!auction) throw new AppError(404, 'Sesi lelang tidak ditemukan.');
  if (auction.winnerId !== null) {
    throw new AppError(400, 'Lelang yang sudah memiliki penawar tidak dapat dibatalkan.');
  }

  const updated = await prisma.auction.update({
    where: { id },
    data: { status: 'CANCELLED' },
  });
  res.json({ data: updated });
};

export const deleteAuction = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const isAdmin = req.user!.role === 'ADMIN';

  const auction = await prisma.auction.findFirst({
    where: isAdmin ? { id } : { id, sellerId: req.user!.id },
  });
  if (!auction) throw new AppError(404, 'Sesi lelang tidak ditemukan.');

  await prisma.$transaction(async (tx) => {
    await tx.auctionBid.deleteMany({ where: { auctionId: id } });
    await tx.auction.delete({ where: { id } });
  });

  res.json({ message: 'Sesi lelang berhasil dihapus.' });
};