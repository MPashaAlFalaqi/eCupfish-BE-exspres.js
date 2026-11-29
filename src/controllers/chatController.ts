import { Request, Response } from 'express';
import { z } from 'zod';
import prisma from '../config/prisma';
import { AppError } from '../utils/appError';
import { getIO } from '../realtime/socket';
import {
  pusher,
  triggerChatMessage,
  triggerMessageDeleted,
  triggerMessageRead,
  triggerUserBadge,
} from '../realtime/pusher';

async function getAdminStoreInfo() {
  const admin = await prisma.user.findFirst({
    where: { role: 'ADMIN', status: 'ACTIVE' },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      name: true,
      sellerProfile: {
        select: {
          businessName: true,
          description: true,
          location: true,
          city: true,
          openTime: true,
          closeTime: true,
        },
      },
    },
  });
  const businessName =
    admin?.sellerProfile?.businessName?.trim() || admin?.name || 'eCupFish Betta Farm';
  return {
    sellerId: admin?.id ?? null,
    ownerName: admin?.name ?? 'Admin Pembudidaya',
    businessName,
    description: admin?.sellerProfile?.description ?? null,
    location: admin?.sellerProfile?.location ?? null,
    city: admin?.sellerProfile?.city ?? null,
    openTime: admin?.sellerProfile?.openTime ?? null,
    closeTime: admin?.sellerProfile?.closeTime ?? null,
  };
}

export const getStoreProfile = async (_req: Request, res: Response) => {
  res.json({ data: await getAdminStoreInfo() });
};

export const listConversations = async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const rows = await prisma.conversation.findMany({
    where: { OR: [{ buyerId: userId }, { sellerId: userId }] },
    orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
    include: {
      buyer: { select: { id: true, name: true, photoUrl: true } },
      seller: {
        select: {
          id: true,
          name: true,
          sellerProfile: { select: { businessName: true } },
        },
      },
      product: { select: { id: true, name: true, price: true } },
      _count: {
        select: {
          messages: { where: { senderId: { not: userId }, readAt: null } },
        },
      },
    },
  });

  res.json({
    data: rows.map((c) => ({
      ...c,
      unreadCount: c._count.messages,
    })),
  });
};

export const startOrGetConversation = async (req: Request, res: Response) => {
  const b = z
    .object({
      sellerId: z.number().int().positive(),
      productId: z.number().int().positive().optional(),
    })
    .parse(req.body);

  const conv = await prisma.conversation.upsert({
    where: { buyerId_sellerId: { buyerId: req.user!.id, sellerId: b.sellerId } },
    update: { ...(b.productId ? { productId: b.productId } : {}) },
    create: {
      buyerId: req.user!.id,
      sellerId: b.sellerId,
      productId: b.productId,
    },
  });
  res.json({ data: conv });
};

export const getMessages = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const userId = req.user!.id;

  if (id === 1) {
    const resolved = await resolveSyncConversation(req);
    if (!resolved) return res.json({ data: [] });
    const rows = await prisma.message.findMany({
      where: { conversationId: resolved.conv.id },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    return res.json({
      data: rows.map((m) => ({
        id: m.id,
        conversationId: 1,
        senderId: m.senderId === resolved.admin.id ? userId : m.senderId,
        body: m.body,
        createdAt: m.createdAt.toISOString(),
      })),
    });
  }

  const conv = await prisma.conversation.findFirst({
    where: { id, OR: [{ buyerId: userId }, { sellerId: userId }] },
  });
  if (!conv) {
    return res.json({ data: [] });
  }

  await prisma.message.updateMany({
    where: { conversationId: id, senderId: { not: userId }, readAt: null },
    data: { readAt: new Date() },
  });

  // Notifikasi Pusher bahwa pesan telah dibaca
  await triggerMessageRead(id, userId);

  const messages = await prisma.message.findMany({
    where: { conversationId: id },
    orderBy: { createdAt: 'asc' },
    take: 100,
  });

  res.json({ data: messages });
};

export const sendMessage = async (req: Request, res: Response) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const { body } = z.object({ body: z.string().trim().min(1).max(2000) }).parse(req.body);
  const userId = req.user!.id;

  if (id === 1) {
    const resolved = await resolveSyncConversation(req);
    if (!resolved) throw new AppError(404, 'Percakapan belum tersedia.');
    const created = await persistAndBroadcastSyncMessage({
      convId: resolved.conv.id,
      senderId: resolved.admin.id,
      senderRole: 'SELLER',
      senderName: `${resolved.store.businessName} (Penjual)`,
      body: body.trim(),
    });
    return res.status(201).json({
      data: {
        id: created.id,
        conversationId: 1,
        senderId: userId,
        body: created.body,
        createdAt: created.createdAt,
      },
    });
  }

  const conv = await prisma.conversation.findFirst({
    where: { id, OR: [{ buyerId: userId }, { sellerId: userId }] },
  });
  if (!conv) throw new AppError(404, 'Percakapan tidak ditemukan.');

  const msg = await prisma.$transaction(async (tx) => {
    const created = await tx.message.create({
      data: {
        conversationId: id,
        senderId: userId,
        body,
      },
    });

    await tx.conversation.update({
      where: { id },
      data: { lastMessage: body, lastMessageAt: created.createdAt },
    });

    return created;
  });

  const recipientId = conv.buyerId === userId ? conv.sellerId : conv.buyerId;

  // 1. Pusher Channels Realtime Event (private-chat-{id})
  await triggerChatMessage(id, {
    id: msg.id,
    conversationId: id,
    senderId: userId,
    body: msg.body,
    createdAt: msg.createdAt,
  });

  // 2. Pusher Notification Badge ke pengguna penerima (private-user-{recipientId})
  await triggerUserBadge(recipientId, {
    conversationId: id,
    messageId: msg.id,
    senderId: userId,
    body: msg.body,
  });

  // 3. Socket.IO Broadcast (pertahankan untuk fitur lain & kompatibilitas)
  getIO()?.to(`chat:${id}`).emit('chat:message', msg);
  getIO()?.emit('chat:global', { conversationId: id, message: msg });
  getIO()?.to(`user:${recipientId}`).emit('chat:notify', {
    conversationId: id,
    message: msg,
  });

  res.status(201).json({ data: msg });
};

export interface SharedChatMessage {
  id: string | number;
  sender: 'BUYER' | 'SELLER';
  senderName: string;
  body: string;
  createdAt: string;
}

async function resolveSyncConversation(req: Request, buyerEmail?: string) {
  const store = await getAdminStoreInfo();
  if (!store.sellerId) return null;
  const admin = await prisma.user.findUnique({ where: { id: store.sellerId } });
  if (!admin) return null;

  let buyer = null;
  if (req.user?.role === 'BUYER') {
    buyer = await prisma.user.findUnique({ where: { id: req.user.id } });
  } else if (buyerEmail && buyerEmail.trim()) {
    buyer = await prisma.user.findUnique({
      where: { email: buyerEmail.trim().toLowerCase() },
    });
  }

  if (!buyer) {
    const latestConv = await prisma.conversation.findFirst({
      where: { sellerId: admin.id },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
      include: { buyer: true },
    });
    if (latestConv) {
      return { conv: latestConv, admin, buyer: latestConv.buyer, store };
    }
    buyer = await prisma.user.findFirst({
      where: { role: 'BUYER', status: 'ACTIVE' },
      orderBy: { id: 'desc' },
    });
  }

  if (!buyer) return null;

  const conv = await prisma.conversation.upsert({
    where: { buyerId_sellerId: { buyerId: buyer.id, sellerId: admin.id } },
    update: {},
    create: { buyerId: buyer.id, sellerId: admin.id },
  });

  return { conv, admin, buyer, store };
}

async function persistAndBroadcastSyncMessage(params: {
  convId: number;
  senderId: number;
  senderRole: 'BUYER' | 'SELLER';
  senderName: string;
  body: string;
}): Promise<SharedChatMessage> {
  const { convId, senderId, senderRole, senderName, body } = params;

  const lastRow = await prisma.message.findFirst({
    where: { conversationId: convId },
    orderBy: { createdAt: 'desc' },
  });
  if (
    lastRow &&
    lastRow.senderId === senderId &&
    lastRow.body === body &&
    Date.now() - lastRow.createdAt.getTime() < 2000
  ) {
    return {
      id: lastRow.id,
      sender: senderRole,
      senderName,
      body: lastRow.body,
      createdAt: lastRow.createdAt.toISOString(),
    };
  }

  const created = await prisma.$transaction(async (tx) => {
    const m = await tx.message.create({
      data: { conversationId: convId, senderId, body },
    });
    await tx.conversation.update({
      where: { id: convId },
      data: { lastMessage: body, lastMessageAt: m.createdAt },
    });
    return m;
  });

  const msg: SharedChatMessage = {
    id: created.id,
    sender: senderRole,
    senderName,
    body: created.body,
    createdAt: created.createdAt.toISOString(),
  };

  await triggerChatMessage(1, {
    id: msg.id,
    conversationId: 1,
    senderId: msg.sender === 'SELLER' ? 1 : senderId,
    sender: msg.sender,
    senderName: msg.senderName,
    body: msg.body,
    createdAt: msg.createdAt,
  });

  try {
    getIO()?.emit('chat:relay', msg);
    getIO()?.emit('chat:global', {
      conversationId: 1,
      message: {
        id: msg.id,
        conversationId: 1,
        senderId: msg.sender === 'SELLER' ? 1 : senderId,
        body: msg.body,
        createdAt: msg.createdAt,
      },
    });
  } catch {}

  return msg;
}

export const getSyncMessages = async (req: Request, res: Response) => {
  const buyerEmail =
    typeof req.query.buyerEmail === 'string' ? req.query.buyerEmail : undefined;
  const resolved = await resolveSyncConversation(req, buyerEmail);
  if (!resolved) {
    return res.json({ data: [], store: await getAdminStoreInfo() });
  }

  const rows = await prisma.message.findMany({
    where: { conversationId: resolved.conv.id },
    orderBy: { createdAt: 'asc' },
    take: 200,
    include: { sender: { select: { id: true, name: true, role: true } } },
  });

  const data: SharedChatMessage[] = rows.map((m) => {
    const isSeller =
      m.senderId === resolved.admin.id || m.sender.role === 'ADMIN';
    return {
      id: m.id,
      sender: isSeller ? 'SELLER' : 'BUYER',
      senderName: isSeller
        ? `${resolved.store.businessName} (Penjual)`
        : m.sender.name || resolved.buyer.name || 'Pembeli',
      body: m.body,
      createdAt: m.createdAt.toISOString(),
    };
  });

  res.json({ data, store: resolved.store });
};

export const sendSyncMessage = async (req: Request, res: Response) => {
  const { sender, senderName, buyerEmail, body } = req.body || {};
  if (!body || !body.toString().trim()) {
    return res.status(400).json({ message: 'Pesan tidak boleh kosong.' });
  }

  const cleanBody = body.toString().trim();
  const cleanSender: 'BUYER' | 'SELLER' =
    sender === 'SELLER' ? 'SELLER' : 'BUYER';

  const resolved = await resolveSyncConversation(
    req,
    typeof buyerEmail === 'string' ? buyerEmail : undefined
  );
  if (!resolved) {
    return res
      .status(404)
      .json({ message: 'Akun toko atau pembeli belum tersedia.' });
  }

  const finalSenderName =
    senderName?.toString().trim() ||
    (cleanSender === 'SELLER'
      ? `${resolved.store.businessName} (Penjual)`
      : resolved.buyer.name || 'Pembeli');

  const msg = await persistAndBroadcastSyncMessage({
    convId: resolved.conv.id,
    senderId: cleanSender === 'SELLER' ? resolved.admin.id : resolved.buyer.id,
    senderRole: cleanSender,
    senderName: finalSenderName,
    body: cleanBody,
  });

  res.status(201).json({ data: msg });
};

export const resetSyncMessages = async (req: Request, res: Response) => {
  const resolved = await resolveSyncConversation(req);
  if (resolved) {
    await prisma.$transaction([
      prisma.message.deleteMany({
        where: { conversationId: resolved.conv.id },
      }),
      prisma.conversation.update({
        where: { id: resolved.conv.id },
        data: { lastMessage: null, lastMessageAt: null },
      }),
    ]);
  }
  try {
    getIO()?.emit('chat:reset');
  } catch {}
  res.json({ message: 'Riwayat percakapan berhasil dibersihkan.' });
};

export const deleteMessage = async (req: Request, res: Response) => {
  const rawId = req.params.messageId ?? req.params.id;
  const messageId = z.coerce.number().int().positive().parse(rawId);

  const msg = await prisma.message.findUnique({
    where: { id: messageId },
    include: { conversation: true },
  });
  if (!msg) {
    throw new AppError(404, 'Pesan tidak ditemukan.');
  }

  if (req.user?.role === 'ADMIN') {
    if (msg.conversation.sellerId !== req.user.id) {
      throw new AppError(403, 'Anda tidak memiliki akses ke percakapan ini.');
    }
  } else if (req.user?.role === 'BUYER') {
    if (msg.senderId !== req.user.id) {
      throw new AppError(403, 'Anda hanya dapat menghapus pesan Anda sendiri.');
    }
  } else {
    const rawEmail =
      typeof req.query.buyerEmail === 'string'
        ? req.query.buyerEmail
        : typeof req.body?.buyerEmail === 'string'
        ? req.body.buyerEmail
        : '';
    if (!rawEmail.trim()) {
      throw new AppError(401, 'Silakan login terlebih dahulu.');
    }
    const buyer = await prisma.user.findUnique({
      where: { email: rawEmail.trim().toLowerCase() },
      select: { id: true },
    });
    if (!buyer || msg.senderId !== buyer.id) {
      throw new AppError(403, 'Anda hanya dapat menghapus pesan Anda sendiri.');
    }
  }

  const latest = await prisma.$transaction(async (tx) => {
    await tx.message.delete({ where: { id: messageId } });

    const remainingLast = await tx.message.findFirst({
      where: { conversationId: msg.conversationId },
      orderBy: { createdAt: 'desc' },
    });

    await tx.conversation.update({
      where: { id: msg.conversationId },
      data: {
        lastMessage: remainingLast?.body ?? null,
        lastMessageAt: remainingLast?.createdAt ?? null,
      },
    });

    return remainingLast;
  });

  await triggerMessageDeleted(1, messageId);
  if (msg.conversationId !== 1) {
    await triggerMessageDeleted(msg.conversationId, messageId);
  }

  try {
    getIO()?.emit('chat:deleted', {
      conversationId: msg.conversationId,
      syncConversationId: 1,
      messageId,
      lastMessage: latest?.body ?? null,
    });
  } catch {}

  res.json({
    message: 'Pesan berhasil dihapus.',
    data: { id: messageId, lastMessage: latest?.body ?? null },
  });
};

/**
 * Autentikasi Pusher Channels untuk private channel:
 * - private-chat-{conversationId}
 * - private-user-{userId}
 */
export const authPusher = async (req: Request, res: Response) => {
  const socketId = req.body.socket_id;
  const channelName = req.body.channel_name;

  if (!socketId || !channelName) {
    throw new AppError(400, 'Parameter socket_id dan channel_name wajib disertakan.');
  }

  const userId = req.user!.id;
  const role = req.user!.role;
  const isAdmin = role === 'ADMIN';

  // Otorisasi private-chat-{conversationId}
  if (channelName.startsWith('private-chat-')) {
    const rawId = channelName.replace('private-chat-', '');
    const convId = parseInt(rawId, 10);

    if (isNaN(convId)) {
      throw new AppError(400, 'Format channel chat tidak valid.');
    }

    // Channel 1 adalah channel komunikasi relay/sinkronisasi instan
    if (convId !== 1) {
      const conv = await prisma.conversation.findUnique({
        where: { id: convId },
      });

      if (!conv) {
        throw new AppError(404, 'Percakapan tidak ditemukan.');
      }

      if (!isAdmin && conv.buyerId !== userId && conv.sellerId !== userId) {
        throw new AppError(403, 'Akses ditolak. Anda bukan peserta percakapan ini.');
      }
    }
  } else if (channelName.startsWith('private-user-')) {
    // Otorisasi private-user-{userId}
    const rawUserId = channelName.replace('private-user-', '');
    const targetUserId = parseInt(rawUserId, 10);

    if (isNaN(targetUserId)) {
      throw new AppError(400, 'Format channel user tidak valid.');
    }

    if (!isAdmin && targetUserId !== userId) {
      throw new AppError(403, 'Akses ditolak. Anda tidak berhak atas channel ini.');
    }
  } else {
    throw new AppError(403, 'Channel private tidak dikenali atau tidak diizinkan.');
  }

  const authResponse = pusher.authorizeChannel(socketId, channelName);
  res.send(authResponse);
};
