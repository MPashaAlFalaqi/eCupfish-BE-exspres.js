import nodemailer, { type Transporter } from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';
import { env } from '../config/env';

const transporter: Transporter<SMTPTransport.SentMessageInfo> = nodemailer.createTransport({
  host: env.smtpHost,
  port: env.smtpPort,
  secure: env.smtpPort === 465,
  auth: {
    user: env.smtpUser,
    pass: env.smtpPass,
  },
});

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function sendMail(options: {
  to: string;
  subject: string;
  text: string;
  html?: string;
}) {
  if (!env.smtpUser || !env.smtpPass) {
    throw new Error('Konfigurasi SMTP_USER atau SMTP_PASS belum diatur.');
  }

  return transporter.sendMail({
    from: env.mailFrom || env.smtpUser,
    to: options.to,
    subject: options.subject,
    text: options.text,
    html: options.html,
  });
}

export async function sendPasswordResetCode(email: string, name: string, code: string) {
  const safeName = escapeHtml(name || 'Pembeli eCupFish');
  const safeCode = escapeHtml(code);

  const subject = 'Kode Verifikasi Reset Kata Sandi eCupFish';
  const text = [
    `Halo ${name || 'Pembeli eCupFish'},`,
    '',
    'Kami menerima permintaan reset kata sandi untuk akun pembeli eCupFish Anda.',
    `Kode verifikasi Anda: ${code}`,
    '',
    'Kode ini berlaku selama 10 menit. Jangan bagikan kode ini kepada siapa pun.',
    'Abaikan email ini jika bukan Anda yang meminta reset kata sandi.',
  ].join('\n');

  const html = `
    <div style="font-family: Arial, sans-serif; color: #14283d; line-height: 1.6; max-width: 520px; margin: 0 auto; padding: 20px; border: 1px solid #d5e3f5; border-radius: 12px;">
      <h2 style="color: #0f3a63; margin-top: 0;">Reset Kata Sandi eCupFish</h2>
      <p>Halo <strong>${safeName}</strong>,</p>
      <p>Gunakan kode verifikasi 6 digit berikut untuk mengatur ulang kata sandi akun Anda:</p>
      <div style="background: #eaf2fd; border: 1px dashed #1e6aa8; border-radius: 10px; padding: 14px; text-align: center; margin: 18px 0;">
        <span style="font-size: 28px; font-weight: bold; letter-spacing: 8px; color: #0f3a63;">${safeCode}</span>
      </div>
      <p>Kode ini berlaku selama <strong>10 menit</strong>. Demi keamanan, jangan bagikan kode ini kepada siapa pun.</p>
      <p style="font-size: 13px; color: #6b7f95; margin-bottom: 0;">Abaikan email ini jika bukan Anda yang meminta reset kata sandi.</p>
    </div>
  `;

  return sendMail({ to: email, subject, text, html });
}

export async function verifyMailer(): Promise<void> {
  if (!env.smtpUser || !env.smtpPass) {
    console.warn('[Mailer] SMTP_USER atau SMTP_PASS belum diisi. Fitur email reset sandi tidak aktif.');
    return;
  }

  try {
    await transporter.verify();
    console.log(`[Mailer] Koneksi SMTP (${env.smtpHost}:${env.smtpPort}) siap.`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Verifikasi SMTP gagal.';
    console.warn(`[Mailer] Peringatan verifikasi SMTP gagal: ${msg}`);
  }
}
