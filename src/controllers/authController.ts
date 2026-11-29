import { Request, Response } from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import { LoginEvent, Role, User } from '@prisma/client';
import prisma from '../config/prisma';
import { env } from '../config/env';
import { AppError } from '../utils/appError';
import { normalizePhone, normalizeTarget } from '../utils/normalize';
import { randomOtp, randomToken, sha256, signAccessToken } from '../utils/tokens';
import { sendPasswordResetCode } from '../utils/mailer';

const DAY = 24 * 60 * 60 * 1000;
// Hash palsu agar waktu respons login sama baik email ada maupun tidak
const DUMMY_HASH = bcrypt.hashSync('kata-sandi-palsu', 10);
const googleOAuthClient = new OAuth2Client();

function getClientIp(req: Request): string | null {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || null;
}

async function logLoginActivity(
  req: Request,
  data: {
    userId?: number | null;
    emailAttempted: string;
    role?: Role | null;
    event: LoginEvent;
    reason?: string | null;
  }
) {
  try {
    await prisma.loginActivity.create({
      data: {
        userId: data.userId ?? null,
        emailAttempted: data.emailAttempted.slice(0, 255),
        role: data.role ?? null,
        event: data.event,
        ip: getClientIp(req),
        userAgent: req.get('user-agent') || null,
        reason: data.reason ? data.reason.slice(0, 255) : null,
      },
    });
  } catch (err) {
    // Kegagalan mencatat aktivitas login tidak boleh menggagalkan proses autentikasi
    console.error('Gagal mencatat LoginActivity:', err);
  }
}

export const publicUser = (u: User) => ({
  id: u.id,
  name: u.name,
  username: u.username,
  email: u.email,
  phoneNumber: u.phoneNumber,
  photoUrl: u.photoUrl,
  role: u.role,
});

const emailSchema = z.string().trim().toLowerCase().email('Format email tidak valid.');
export const passwordSchema = z.string().min(6, 'Kata sandi minimal 6 karakter.');

async function createSession(user: User) {
  const refreshToken = randomToken();
  await prisma.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash: sha256(refreshToken),
      expiresAt: new Date(Date.now() + env.refreshDays * DAY),
    },
  });
  return { token: signAccessToken(user), refreshToken, user: publicUser(user) };
}

export const register = async (req: Request, res: Response) => {
  const body = z
    .object({
      name: z.string().trim().min(2, 'Nama minimal 2 karakter.'),
      email: emailSchema,
      phoneNumber: z.string().trim().optional(),
      password: passwordSchema,
    })
    .parse(req.body);

  const ada = await prisma.user.findUnique({ where: { email: body.email } });
  if (ada) throw new AppError(409, 'Email sudah terdaftar. Gunakan email lain atau silakan masuk.');

  // Registrasi publik selalu menghasilkan akun BUYER; role dari client diabaikan
  const role: Role = 'BUYER';
  const cleanPhone = body.phoneNumber ? normalizePhone(body.phoneNumber) : undefined;
  const user = await prisma.user.create({
    data: {
      name: body.name,
      email: body.email,
      phoneNumber: cleanPhone,
      password: await bcrypt.hash(body.password, 10),
      role,
      status: 'ACTIVE',
    },
  });
  res.status(201).json(await createSession(user));
};

export const login = async (req: Request, res: Response) => {
  const body = z
    .object({
      email: z.string().trim().min(2, 'Email atau username wajib diisi.'),
      password: z.string().min(1, 'Kata sandi wajib diisi.'),
      portal: z.enum(['DASHBOARD', 'MOBILE']).optional(),
    })
    .parse(req.body);

  const key = body.email.toLowerCase();
  const user = await prisma.user.findFirst({
    where: {
      OR: [{ email: key }, { username: body.email }],
    },
  });

  const cocok = await bcrypt.compare(body.password, user ? user.password : DUMMY_HASH);
  if (!user || !cocok) {
    await logLoginActivity(req, {
      userId: user?.id ?? null,
      emailAttempted: body.email,
      role: user?.role ?? null,
      event: 'LOGIN_FAILED',
      reason: 'Email/username atau kata sandi salah.',
    });
    throw new AppError(401, 'Email/username atau kata sandi salah.');
  }

  if (user.status !== 'ACTIVE') {
    await logLoginActivity(req, {
      userId: user.id,
      emailAttempted: body.email,
      role: user.role,
      event: 'LOGIN_FAILED',
      reason: `Status akun tidak aktif (${user.status}).`,
    });
    throw new AppError(403, 'Akun Anda tidak aktif. Hubungi admin eCupFish.');
  }

  if (body.portal === 'DASHBOARD' && user.role !== 'ADMIN') {
    const msg = 'Akun ini tidak memiliki akses dashboard';
    await logLoginActivity(req, {
      userId: user.id,
      emailAttempted: body.email,
      role: user.role,
      event: 'LOGIN_FAILED',
      reason: msg,
    });
    throw new AppError(403, msg);
  }

  if (body.portal === 'MOBILE' && user.role !== 'BUYER') {
    const msg = 'Akun ini tidak dapat masuk ke aplikasi pembeli. Gunakan dashboard web untuk akun admin.';
    await logLoginActivity(req, {
      userId: user.id,
      emailAttempted: body.email,
      role: user.role,
      event: 'LOGIN_FAILED',
      reason: msg,
    });
    throw new AppError(403, msg);
  }

  if (user.role !== 'ADMIN' && user.role !== 'BUYER') {
    const msg = 'Role akun ini sudah dinonaktifkan.';
    await logLoginActivity(req, {
      userId: user.id,
      emailAttempted: body.email,
      role: user.role,
      event: 'LOGIN_FAILED',
      reason: msg,
    });
    throw new AppError(403, msg);
  }

  const diperbarui = await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: new Date() },
  });

  await logLoginActivity(req, {
    userId: diperbarui.id,
    emailAttempted: diperbarui.email,
    role: diperbarui.role,
    event: 'LOGIN_SUCCESS',
    reason: body.portal ? `Portal: ${body.portal}` : null,
  });

  res.json(await createSession(diperbarui));
};

export const refresh = async (req: Request, res: Response) => {
  const { refreshToken } = z.object({ refreshToken: z.string().min(10) }).parse(req.body);
  const rec = await prisma.refreshToken.findUnique({
    where: { tokenHash: sha256(refreshToken) },
    include: { user: true },
  });
  if (
    !rec ||
    rec.revokedAt ||
    rec.expiresAt < new Date() ||
    rec.user.status !== 'ACTIVE' ||
    (rec.user.role !== 'ADMIN' && rec.user.role !== 'BUYER')
  ) {
    throw new AppError(401, 'Sesi berakhir, silakan login ulang.');
  }
  // Rotasi: token lama dicabut, token baru diterbitkan
  await prisma.refreshToken.update({ where: { id: rec.id }, data: { revokedAt: new Date() } });
  res.json(await createSession(rec.user));
};

export const logout = async (req: Request, res: Response) => {
  const { refreshToken } = z.object({ refreshToken: z.string().min(10) }).parse(req.body);
  const tokenHash = sha256(refreshToken);
  const rec = await prisma.refreshToken.findUnique({
    where: { tokenHash },
    include: { user: true },
  });

  await prisma.refreshToken.updateMany({
    where: { tokenHash, revokedAt: null },
    data: { revokedAt: new Date() },
  });

  if (rec?.user) {
    await logLoginActivity(req, {
      userId: rec.user.id,
      emailAttempted: rec.user.email,
      role: rec.user.role,
      event: 'LOGOUT',
      reason: 'Logout akun',
    });
  }

  res.json({ message: 'Berhasil keluar.' });
};

export const forgotPassword = async (req: Request, res: Response) => {
  const { email } = z.object({ email: emailSchema }).parse(req.body);
  const user = await prisma.user.findUnique({ where: { email } });

  // Hanya akun BUYER aktif/terdaftar yang diproses; akun ADMIN tidak boleh direset lewat jalur publik
  if (user && user.role === 'BUYER') {
    const kode = randomOtp();
    // Invalidasi kode lama milik user yang belum terpakai
    await prisma.passwordResetToken.updateMany({
      where: { userId: user.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        codeHash: sha256(kode),
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });

    // Kirim email secara async; kegagalan dicatat tanpa membocorkan kode/password atau mengubah respons
    void sendPasswordResetCode(user.email, user.name, kode).catch((err) => {
      const msg = err instanceof Error ? err.message : 'Gagal mengirim email';
      console.error(`Gagal mengirim email reset password untuk userId=${user.id}:`, msg);
    });
  }

  // Jawaban selalu sama agar penyerang tidak bisa menebak akun/role yang terdaftar
  res.json({ message: 'Jika email terdaftar, kode verifikasi telah dikirim' });
};

export const verifyOtp = async (req: Request, res: Response) => {
  const { target, code } = z
    .object({ target: z.string().trim().min(5), code: z.string().length(6) })
    .parse(req.body);
  const key = normalizeTarget(target);

  const otp = await prisma.otpCode.findFirst({
    where: { target: key, purpose: 'RESET_PASSWORD', usedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
  });
  if (!otp || otp.attempts >= 5) {
    throw new AppError(400, 'Kode OTP tidak valid atau sudah kedaluwarsa.');
  }
  if (otp.codeHash !== sha256(code)) {
    await prisma.otpCode.update({ where: { id: otp.id }, data: { attempts: { increment: 1 } } });
    throw new AppError(400, 'Kode OTP salah. Periksa lagi atau kirim ulang kode.');
  }
  await prisma.otpCode.update({ where: { id: otp.id }, data: { usedAt: new Date() } });
  const resetToken = jwt.sign({ id: otp.userId, purpose: 'reset' }, env.jwtSecret + ':reset', {
    expiresIn: '10m',
  });
  res.json({ resetToken });
};

export const verifyResetCode = async (req: Request, res: Response) => {
  const { email, code } = z
    .object({
      email: emailSchema,
      code: z.string().trim(),
    })
    .parse(req.body);

  if (!/^\d{6}$/.test(code)) {
    throw new AppError(400, 'Kode tidak valid atau sudah kedaluwarsa');
  }

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || user.role !== 'BUYER') {
    throw new AppError(400, 'Kode tidak valid atau sudah kedaluwarsa');
  }

  const token = await prisma.passwordResetToken.findFirst({
    where: { userId: user.id, usedAt: null },
    orderBy: { createdAt: 'desc' },
  });

  if (!token || token.expiresAt <= new Date() || token.attempts >= 5) {
    throw new AppError(400, 'Kode tidak valid atau sudah kedaluwarsa');
  }

  if (token.codeHash !== sha256(code)) {
    const nextAttempts = token.attempts + 1;
    await prisma.passwordResetToken.update({
      where: { id: token.id },
      data: {
        attempts: { increment: 1 },
        ...(nextAttempts >= 5 ? { usedAt: new Date() } : {}),
      },
    });
    throw new AppError(400, 'Kode tidak valid atau sudah kedaluwarsa');
  }

  res.json({ valid: true, message: 'Kode verifikasi benar. Silakan buat kata sandi baru.' });
};

export const resetPassword = async (req: Request, res: Response) => {
  const { email, code, newPassword } = z
    .object({
      email: emailSchema,
      code: z.string().trim(),
      newPassword: z.string().min(8, 'Kata sandi baru minimal 8 karakter.'),
    })
    .parse(req.body);

  if (!/^\d{6}$/.test(code)) {
    throw new AppError(400, 'Kode tidak valid atau sudah kedaluwarsa');
  }

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || user.role !== 'BUYER') {
    throw new AppError(400, 'Kode tidak valid atau sudah kedaluwarsa');
  }

  const token = await prisma.passwordResetToken.findFirst({
    where: { userId: user.id, usedAt: null },
    orderBy: { createdAt: 'desc' },
  });

  if (!token || token.expiresAt <= new Date() || token.attempts >= 5) {
    throw new AppError(400, 'Kode tidak valid atau sudah kedaluwarsa');
  }

  if (token.codeHash !== sha256(code)) {
    const nextAttempts = token.attempts + 1;
    await prisma.passwordResetToken.update({
      where: { id: token.id },
      data: {
        attempts: { increment: 1 },
        ...(nextAttempts >= 5 ? { usedAt: new Date() } : {}),
      },
    });
    throw new AppError(400, 'Kode tidak valid atau sudah kedaluwarsa');
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { password: passwordHash },
    });
    await tx.passwordResetToken.update({
      where: { id: token.id },
      data: { usedAt: new Date() },
    });
    await tx.refreshToken.deleteMany({
      where: { userId: user.id },
    });
  });

  res.json({ message: 'Kata sandi berhasil diubah. Silakan masuk.' });
};

export const googleConfig = async (_req: Request, res: Response) => {
  res.json({ clientId: env.googleClientId || null });
};

export const googleAuth = async (req: Request, res: Response) => {
  const { idToken } = z
    .object({
      idToken: z.string().min(20, 'Token Google tidak valid.'),
    })
    .parse(req.body);

  if (!env.googleClientId) {
    throw new AppError(
      503,
      'Login Google belum dikonfigurasi di server (GOOGLE_CLIENT_ID belum diisi).'
    );
  }

  let payload: TokenPayload | undefined;
  try {
    const ticket = await googleOAuthClient.verifyIdToken({
      idToken,
      audience: env.googleClientId,
    });
    payload = ticket.getPayload();
  } catch {
    await logLoginActivity(req, {
      userId: null,
      emailAttempted: 'google-oauth',
      role: null,
      event: 'LOGIN_FAILED',
      reason: 'Verifikasi idToken Google gagal.',
    });
    throw new AppError(401, 'Verifikasi akun Google gagal atau sesi Google kedaluwarsa.');
  }

  if (!payload?.email || !payload.email_verified) {
    throw new AppError(400, 'Akun Google tidak memiliki email terverifikasi.');
  }

  const email = payload.email.trim().toLowerCase();
  let user = await prisma.user.findUnique({ where: { email } });

  if (user) {
    if (user.role !== 'BUYER') {
      const msg =
        'Akun ini terdaftar sebagai Admin. Gunakan dashboard web untuk masuk.';
      await logLoginActivity(req, {
        userId: user.id,
        emailAttempted: email,
        role: user.role,
        event: 'LOGIN_FAILED',
        reason: msg,
      });
      throw new AppError(403, msg);
    }

    if (user.status !== 'ACTIVE') {
      await logLoginActivity(req, {
        userId: user.id,
        emailAttempted: email,
        role: user.role,
        event: 'LOGIN_FAILED',
        reason: `Status akun tidak aktif (${user.status}).`,
      });
      throw new AppError(403, 'Akun Anda tidak aktif. Hubungi admin eCupFish.');
    }

    user = await prisma.user.update({
      where: { id: user.id },
      data: {
        lastLoginAt: new Date(),
        emailVerifiedAt: user.emailVerifiedAt ?? new Date(),
        ...(!user.photoUrl && payload.picture ? { photoUrl: payload.picture } : {}),
      },
    });
  } else {
    const fallbackName = payload.name?.trim() || email.split('@')[0] || 'Pembeli eCupFish';
    user = await prisma.user.create({
      data: {
        name: fallbackName,
        email,
        emailVerifiedAt: new Date(),
        photoUrl: payload.picture || null,
        password: await bcrypt.hash(randomToken(), 10),
        role: 'BUYER',
        status: 'ACTIVE',
        lastLoginAt: new Date(),
      },
    });
  }

  await logLoginActivity(req, {
    userId: user.id,
    emailAttempted: user.email,
    role: user.role,
    event: 'LOGIN_SUCCESS',
    reason: 'Portal: MOBILE (Google)',
  });

  res.json(await createSession(user));
};