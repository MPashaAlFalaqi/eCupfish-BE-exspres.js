/// <reference path="../types/midtrans-client.d.ts" />
import midtransClient from 'midtrans-client';
import { env } from './env';

const isProd = env.midtransServerKey.startsWith('SB-Mid-') ? false : env.midtransIsProduction;

export const snap = new midtransClient.Snap({
  isProduction: isProd,
  serverKey: env.midtransServerKey,
  clientKey: env.midtransClientKey,
});
