import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { NextFunction, Request, Response } from 'express';
import { AppError } from '../utils/appError';

export const UPLOAD_ROOT = process.env.VERCEL
  ? path.join('/tmp', 'uploads')
  : path.join(process.cwd(), 'uploads');
const PRODUK_DIR = path.join(UPLOAD_ROOT, 'products');
fs.mkdirSync(PRODUK_DIR, { recursive: true });

const TIPE_DIIZINKAN: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/x-msvideo': '.avi',
  'video/3gpp': '.3gp',
  'video/x-matroska': '.mkv',
  'video/x-m4v': '.mp4',
  'video/mpeg': '.mpeg',
};

const EKSTENSI_DIIZINKAN = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.mp4',
  '.mov',
  '.webm',
  '.avi',
  '.3gp',
  '.mkv',
  '.m4v',
]);

export const uploadProduk = multer({
  storage: multer.diskStorage({
    destination: PRODUK_DIR,
    filename: (_req, file, cb) => {
      const extFromMime = TIPE_DIIZINKAN[file.mimetype];
      const extFromName = path.extname(file.originalname || '').toLowerCase();
      const ext =
        extFromMime ||
        (EKSTENSI_DIIZINKAN.has(extFromName) ? extFromName : '') ||
        (file.mimetype.startsWith('video/') ? '.mp4' : '.jpg');
      cb(null, crypto.randomUUID() + ext);
    },
  }),
  limits: { fileSize: 100 * 1024 * 1024, files: 6 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const isAllowed =
      file.mimetype in TIPE_DIIZINKAN ||
      file.mimetype.startsWith('image/') ||
      file.mimetype.startsWith('video/') ||
      EKSTENSI_DIIZINKAN.has(ext);
    cb(null, isAllowed);
  },
});

const TIPE_GAMBAR_AI: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

export const uploadScanAi = multer({
  storage: multer.diskStorage({
    destination: PRODUK_DIR,
    filename: (_req, file, cb) =>
      cb(null, `scan-${crypto.randomUUID()}${TIPE_GAMBAR_AI[file.mimetype] || '.jpg'}`),
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype in TIPE_GAMBAR_AI) {
      cb(null, true);
    } else {
      cb(new AppError(400, 'Format file tidak didukung. Unggah foto dengan format JPG, PNG, atau WEBP.'));
    }
  },
});

export const handleUploadScanAi = (req: Request, res: Response, next: NextFunction) => {
  const upload = uploadScanAi.fields([
    { name: 'image', maxCount: 1 },
    { name: 'file', maxCount: 1 },
  ]);
  upload(req, res, (err: any) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return next(
          new AppError(400, 'Ukuran foto melebihi batas maksimal 5MB. Silakan pilih foto dengan ukuran lebih kecil.')
        );
      }
      if (err instanceof AppError) {
        return next(err);
      }
      return next(new AppError(400, err.message || 'Gagal mengunggah foto.'));
    }
    const files = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;
    req.file = files?.['image']?.[0] || files?.['file']?.[0];
    next();
  });
};

// url berbentuk /uploads/products/nama.jpg
export function hapusFile(url: string) {
  const cleanRel = url.replace(/^\/+uploads\/?/i, '');
  const lokasi = path.join(UPLOAD_ROOT, cleanRel);
  if (!lokasi.startsWith(UPLOAD_ROOT)) return;
  fs.promises.unlink(lokasi).catch(() => {});
}
