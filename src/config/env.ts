import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL wajib diisi di file .env'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET minimal 32 karakter. Buat dengan crypto.randomBytes.'),
  ACCESS_TOKEN_TTL: z.string().default('15m'),
  REFRESH_TOKEN_DAYS: z.coerce.number().default(7),
  CORS_ORIGINS: z.string().default('http://localhost:3001'),
  GEMINI_API_KEY: z.string().trim().optional().default(''),
  GEMINI_MODEL: z.string().trim().default('gemini-2.5-flash'),
  MIDTRANS_SERVER_KEY: z
    .string()
    .min(1, 'MIDTRANS_SERVER_KEY wajib diisi di file .env')
    .transform((v) => v.trim().replace(/^["']|["']$/g, '')),
  MIDTRANS_CLIENT_KEY: z
    .string()
    .optional()
    .default('')
    .transform((v) => v.trim().replace(/^["']|["']$/g, '')),
  MIDTRANS_IS_PRODUCTION: z
    .string()
    .or(z.boolean())
    .default(false)
    .transform((v) =>
      typeof v === 'string' ? v.trim().replace(/^["']|["']$/g, '').toLowerCase() === 'true' : v === true
    ),
  PUSHER_APP_ID: z.string().min(1, 'PUSHER_APP_ID wajib diisi').default(process.env.app_id || '2215132'),
  PUSHER_KEY: z.string().min(1, 'PUSHER_KEY wajib diisi').default(process.env.key || '806a72be37ea010e55cd'),
  PUSHER_SECRET: z.string().min(1, 'PUSHER_SECRET wajib diisi').default(process.env.secret || '7d2e36d444694a6e8291'),
  PUSHER_CLUSTER: z.string().min(1, 'PUSHER_CLUSTER wajib diisi').default(process.env.cluster || 'ap1'),
  SMTP_HOST: z.string().trim().default('smtp.gmail.com'),
  SMTP_PORT: z.coerce.number().int().positive().default(465),
  SMTP_USER: z.string().trim().default(''),
  SMTP_PASS: z.string().trim().default(''),
  MAIL_FROM: z.string().trim().default(''),
  GOOGLE_CLIENT_ID: z.string().trim().default(''),
  CLOUDINARY_URL: z.string().trim().optional().default(''),
  CLOUDINARY_CLOUD_NAME: z.string().trim().optional().default(''),
  CLOUDINARY_API_KEY: z.string().trim().optional().default(''),
  CLOUDINARY_API_SECRET: z.string().trim().optional().default(''),
});

const parsed = envSchema.parse(process.env);

export const env = {
  nodeEnv: parsed.NODE_ENV,
  port: parsed.PORT,
  databaseUrl: parsed.DATABASE_URL,
  jwtSecret: parsed.JWT_SECRET,
  accessTtl: parsed.ACCESS_TOKEN_TTL,
  refreshDays: parsed.REFRESH_TOKEN_DAYS,
  corsOrigins: parsed.CORS_ORIGINS.split(',').map((s) => s.trim()),
  geminiApiKey: parsed.GEMINI_API_KEY,
  geminiModel: parsed.GEMINI_MODEL,
  midtransServerKey: parsed.MIDTRANS_SERVER_KEY,
  midtransClientKey: parsed.MIDTRANS_CLIENT_KEY,
  midtransIsProduction: parsed.MIDTRANS_IS_PRODUCTION,
  pusherAppId: parsed.PUSHER_APP_ID,
  pusherKey: parsed.PUSHER_KEY,
  pusherSecret: parsed.PUSHER_SECRET,
  pusherCluster: parsed.PUSHER_CLUSTER,
  smtpHost: parsed.SMTP_HOST,
  smtpPort: parsed.SMTP_PORT,
  smtpUser: parsed.SMTP_USER,
  smtpPass: parsed.SMTP_PASS,
  mailFrom: parsed.MAIL_FROM,
  googleClientId: parsed.GOOGLE_CLIENT_ID,
  cloudinaryUrl: parsed.CLOUDINARY_URL,
  cloudinaryCloudName: parsed.CLOUDINARY_CLOUD_NAME,
  cloudinaryApiKey: parsed.CLOUDINARY_API_KEY,
  cloudinaryApiSecret: parsed.CLOUDINARY_API_SECRET,
};
