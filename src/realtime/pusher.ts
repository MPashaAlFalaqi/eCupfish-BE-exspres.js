import Pusher from 'pusher';
import { env } from '../config/env';

export const pusher = new Pusher({
  appId: env.pusherAppId,
  key: env.pusherKey,
  secret: env.pusherSecret,
  cluster: env.pusherCluster,
  useTLS: true,
});

export interface PusherChatMessagePayload {
  id: number | string;
  conversationId: number | string;
  senderId: number | string;
  sender?: 'BUYER' | 'SELLER';
  senderName?: string;
  body: string;
  createdAt: string | Date;
}

/**
 * Trigger event "new-message" ke private channel chat
 */
export const triggerChatMessage = async (
  conversationId: number | string,
  payload: PusherChatMessagePayload
) => {
  try {
    const channel = `private-chat-${conversationId}`;
    const cleanPayload = {
      id: payload.id,
      conversationId: Number(payload.conversationId) || payload.conversationId,
      senderId: Number(payload.senderId) || payload.senderId,
      sender: payload.sender,
      senderName: payload.senderName,
      body: payload.body,
      createdAt:
        typeof payload.createdAt === 'string'
          ? payload.createdAt
          : payload.createdAt.toISOString(),
    };
    await pusher.trigger(channel, 'new-message', cleanPayload);
  } catch (err) {
    console.error(`[Pusher Error] Gagal trigger new-message ke private-chat-${conversationId}:`, err);
  }
};

/**
 * Trigger event "message-read" saat pesan telah dibaca
 */
export const triggerMessageRead = async (
  conversationId: number | string,
  readerId: number | string
) => {
  try {
    const channel = `private-chat-${conversationId}`;
    await pusher.trigger(channel, 'message-read', {
      conversationId: Number(conversationId) || conversationId,
      readerId: Number(readerId) || readerId,
      readAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error(`[Pusher Error] Gagal trigger message-read ke private-chat-${conversationId}:`, err);
  }
};

/**
 * Trigger event "message-deleted" saat pesan chat dihapus
 */
export const triggerMessageDeleted = async (
  conversationId: number | string,
  messageId: number | string
) => {
  try {
    const channel = `private-chat-${conversationId}`;
    await pusher.trigger(channel, 'message-deleted', {
      conversationId: Number(conversationId) || conversationId,
      messageId: Number(messageId) || messageId,
    });
  } catch (err) {
    console.error(`[Pusher Error] Gagal trigger message-deleted ke private-chat-${conversationId}:`, err);
  }
};

/**
 * Trigger event notifikasi badge ke channel private pengguna
 */
export const triggerUserBadge = async (
  userId: number | string,
  payload: {
    conversationId: number | string;
    messageId: number | string;
    senderId: number | string;
    body: string;
  }
) => {
  try {
    const channel = `private-user-${userId}`;
    await pusher.trigger(channel, 'new-message-notification', payload);
  } catch (err) {
    console.error(`[Pusher Error] Gagal trigger badge ke private-user-${userId}:`, err);
  }
};

/**
 * Trigger event "auction:bid" ke channel lelang publik
 */
export const triggerAuctionBid = async (
  auctionId: number | string,
  payload: {
    auctionId: number | string;
    currentPrice: number;
    endsAt: string | Date;
    bid: any;
  }
) => {
  try {
    const channel = `auction-${auctionId}`;
    const cleanPayload = {
      ...payload,
      endsAt: typeof payload.endsAt === 'string' ? payload.endsAt : payload.endsAt.toISOString(),
    };
    await pusher.trigger(channel, 'auction:bid', cleanPayload);
    await pusher.trigger('auctions-global', 'auction:bid', cleanPayload);
  } catch (err) {
    console.error(`[Pusher Error] Gagal trigger auction:bid ke auction-${auctionId}:`, err);
  }
};

/**
 * Trigger event "auction:ended" saat sesi lelang berakhir
 */
export const triggerAuctionEnded = async (
  auctionId: number | string,
  payload: {
    auctionId: number | string;
    winnerId?: number | null;
    winner?: any;
    finalPrice: number;
    orderId?: number | null;
  }
) => {
  try {
    const channel = `auction-${auctionId}`;
    await pusher.trigger(channel, 'auction:ended', payload);
    await pusher.trigger('auctions-global', 'auction:ended', payload);
  } catch (err) {
    console.error(`[Pusher Error] Gagal trigger auction:ended ke auction-${auctionId}:`, err);
  }
};
