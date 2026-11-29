import { Router } from 'express';
import { authenticate, optionalAuthenticate, requireRole } from '../middleware/auth';
import * as payment from '../controllers/paymentController';

const router = Router();

// Pembeli (BUYER)
router.post('/payments/create', authenticate, requireRole('BUYER'), payment.createPayment);
router.get('/payments/:id/status', authenticate, payment.getPaymentStatus);

// Webhook Midtrans (Tanpa auth, dipanggil server Midtrans)
router.post('/payments/notification', payment.handleMidtransNotification);

// Mitra / Peternak / Penjual (ADMIN)
router.get('/seller/payments', authenticate, requireRole('ADMIN'), payment.getSellerPayments);
router.get('/seller/payments/summary', authenticate, requireRole('ADMIN'), payment.getSellerPaymentsSummary);

// Invoice Pesanan (Dapat diakses langsung oleh pembeli/penjual)
router.get('/orders/:id/invoice', optionalAuthenticate, payment.getOrderInvoice);

export default router;
