// authRoutes.ts
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import * as c from '../controllers/authController';

const forgotIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Terlalu banyak permintaan reset dari IP ini. Coba lagi 15 menit lagi.' },
});

const forgotEmailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 3,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => typeof req.body?.email !== 'string' || !req.body.email.trim(),
  keyGenerator: (req) => req.body.email.trim().toLowerCase(),
  message: { message: 'Terlalu banyak permintaan kode untuk email ini. Coba lagi 15 menit lagi.' },
});

const router = Router();
router.post('/register', c.register);
router.post('/login', c.login);
router.post('/refresh', c.refresh);
router.post('/logout', c.logout);
router.post('/forgot-password', forgotIpLimiter, forgotEmailLimiter, c.forgotPassword);
router.post('/verify-reset-code', c.verifyResetCode);
router.post('/verify-otp', c.verifyOtp);
router.post('/reset-password', c.resetPassword);
router.get('/google/config', c.googleConfig);
router.post('/google', c.googleAuth);
export default router;
