import fs from 'fs';
import { v2 as cloudinary } from 'cloudinary';
import { env } from './env';

const configuredByParts = Boolean(
  env.cloudinaryCloudName && env.cloudinaryApiKey && env.cloudinaryApiSecret
);

export const isCloudinaryEnabled = configuredByParts || Boolean(env.cloudinaryUrl);

if (configuredByParts) {
  cloudinary.config({
    cloud_name: env.cloudinaryCloudName,
    api_key: env.cloudinaryApiKey,
    api_secret: env.cloudinaryApiSecret,
    secure: true,
  });
} else if (env.cloudinaryUrl) {
  cloudinary.config({ secure: true });
}

/**
 * Mengunggah berkas sementara ke Cloudinary lalu menghapus berkas lokal.
 */
export async function uploadToCloudinary(localPath: string, folder: string): Promise<string> {
  try {
    const result = await cloudinary.uploader.upload(localPath, {
      folder: `ecupfish/${folder}`,
      resource_type: 'auto',
    });
    return result.secure_url;
  } finally {
    await fs.promises.unlink(localPath).catch(() => {});
  }
}

/**
 * Menghapus media dari Cloudinary berdasarkan URL res.cloudinary.com.
 */
export async function deleteFromCloudinary(url: string): Promise<void> {
  if (!isCloudinaryEnabled || !/^https?:\/\/res\.cloudinary\.com\//i.test(url)) return;
  try {
    const pathname = new URL(url).pathname;
    const match = pathname.match(/\/(image|video|raw)\/upload\/(?:v\d+\/)?(.+)\.[^.]+$/i);
    if (!match) return;
    const resourceType = match[1].toLowerCase() as 'image' | 'video' | 'raw';
    const publicId = decodeURIComponent(match[2]);
    await cloudinary.uploader.destroy(publicId, { resource_type: resourceType });
  } catch {
    // Abaikan kegagalan hapus media eksternal agar tidak mengganggu alur utama
  }
}
