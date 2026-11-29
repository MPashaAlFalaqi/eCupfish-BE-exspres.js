import { Request, Response } from 'express';
import fs from 'fs';
import { z } from 'zod';
import { GoogleGenAI, Type } from '@google/genai';
import { env } from '../config/env';
import { AppError } from '../utils/appError';

const GEMINI_SYSTEM_PROMPT = `Kamu adalah asisten verifikator dan penilai kualitas KHUSUS ikan hias cupang (Betta splendens) untuk marketplace eCupFish. Analisis foto yang diberikan dan jawab HANYA dalam JSON sesuai skema. Gunakan bahasa Indonesia.

Aturan wajib:
1. Jika foto BUKAN ikan sama sekali (mis. manusia, benda, makanan, akuarium kosong, buram parah/tidak jelas):
   - set is_fish = false, is_betta = false
   - jenis_ikan = ""
   - pola_warna = ""
   - kesehatan = ""
   - catatan = jelaskan singkat objek yang terlihat dan bahwa foto bukan ikan cupang.
2. Jika foto ADALAH ikan, tetapi BUKAN ikan cupang / Betta (misalnya ikan lele, nila, gurame, patin, gabus, mujair, ikan mas, koi, koki, guppy, molly, louhan, arwana, channa, ikan konsumsi, dll):
   - set is_fish = true, is_betta = false
   - jenis_ikan = nama jenis ikan yang terdeteksi (misal: "Ikan Lele", "Ikan Koi", "Ikan Nila")
   - pola_warna = ""
   - kesehatan = ""
   - catatan = jelaskan spesifik bahwa ini adalah <jenis ikan> (misal: "Ini adalah Ikan Lele (ikan konsumsi), bukan ikan cupang hias. Silakan unggah foto ikan cupang.").
3. HANYA jika foto benar-benar ikan cupang hias (Betta):
   - set is_fish = true, is_betta = true
   - jenis_ikan: varian cupang paling mungkin (contoh: Cupang Halfmoon, Cupang Plakat, Cupang Crowntail, Cupang Giant).
   - pola_warna: warna dominan dan pola (contoh: Merah solid, Blue Rim, Koi Galaxy).
   - grade: 'A', 'B', atau 'C' dengan kriteria:
     A = sirip utuh dan simetris, warna cerah dan merata, tubuh proporsional, tidak ada luka/jamur/white spot, postur aktif.
     B = ada cacat ringan (sirip sedikit sobek, warna kurang merata, sedikit tidak simetris) tetapi ikan tampak sehat.
     C = cacat jelas (sirip rusak banyak, warna pudar, tubuh kurus/bengkok) atau tanda penyakit terlihat.
   - kesehatan: deskripsi singkat 1-3 kalimat tentang kondisi sirip, warna, tubuh, dan tanda penyakit yang TERLIHAT. Jangan mendiagnosis penyakit secara pasti; gunakan kata 'tampak' atau 'terlihat'.
   - catatan: kosongkan ("") atau tulis catatan tambahan singkat bila perlu.
4. confidence: angka 0 sampai 1.
5. Jangan mengarang hal yang tidak terlihat di foto (usia, harga, jumlah stok).`;

export const geminiFishResultSchema = z.object({
  is_fish: z.boolean(),
  is_betta: z.boolean(),
  jenis_ikan: z.string().default(''),
  pola_warna: z.string().default(''),
  grade: z.enum(['A', 'B', 'C']).default('B'),
  kesehatan: z.string().default(''),
  confidence: z.number().min(0).max(1).default(0),
  catatan: z.string().default(''),
});

const NON_BETTA_KEYWORDS = [
  'lele',
  'catfish',
  'nila',
  'gurame',
  'mujair',
  'patin',
  'gabus',
  'bandeng',
  'bawal',
  'tongkol',
  'tuna',
  'salmon',
  'kembung',
  'ikan mas',
  'koi',
  'guppy',
  'molly',
  'platy',
  'arwana',
  'louhan',
  'koki',
  'goldfish',
  'channa',
  'oscar',
  'discus',
  'tetra',
  'ikan konsumsi',
];

export type GeminiFishResult = z.infer<typeof geminiFishResultSchema>;

export const classifyBettaImage = async (req: Request, res: Response) => {
  const file = req.file;
  if (!file) {
    throw new AppError(400, 'Unggah satu file foto ikan (JPG, PNG, atau WEBP) melalui field "image".');
  }

  const cleanupFile = () => {
    if (file.path && fs.existsSync(file.path)) {
      fs.promises.unlink(file.path).catch(() => {});
    }
  };

  try {
    if (!env.geminiApiKey) {
      throw new AppError(500, 'GEMINI_API_KEY belum dikonfigurasi di server backend. Silakan periksa file .env.');
    }

    const buffer = await fs.promises.readFile(file.path);
    const base64Data = buffer.toString('base64');
    const ai = new GoogleGenAI({ apiKey: env.geminiApiKey });

    const modelToUse = env.geminiModel || 'gemini-3.1-flash-lite';

    const generateCall = async (model: string) => {
      return ai.models.generateContent({
        model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType: file.mimetype,
                  data: base64Data,
                },
              },
              {
                text: 'Analisis foto ikan ini dan kembalikan JSON sesuai skema yang ditentukan.',
              },
            ],
          },
        ],
        config: {
          systemInstruction: GEMINI_SYSTEM_PROMPT,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              is_fish: { type: Type.BOOLEAN },
              is_betta: { type: Type.BOOLEAN },
              jenis_ikan: { type: Type.STRING },
              pola_warna: { type: Type.STRING },
              grade: { type: Type.STRING, enum: ['A', 'B', 'C'] },
              kesehatan: { type: Type.STRING },
              confidence: { type: Type.NUMBER },
              catatan: { type: Type.STRING },
            },
            required: [
              'is_fish',
              'is_betta',
              'jenis_ikan',
              'pola_warna',
              'grade',
              'kesehatan',
              'confidence',
              'catatan',
            ],
          },
        },
      });
    };

    const timeoutPromise = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => {
        reject(new AppError(504, 'Proses analisis foto ikan melebihi batas waktu 30 detik. Silakan coba lagi.'));
      }, 30000);
      timer.unref?.();
    });

    const candidateModels = [
      modelToUse,
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.0-flash',
    ].filter((v, i, a) => a.indexOf(v) === i);

    let response: any = null;
    let lastError: any = null;

    for (const model of candidateModels) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (attempt > 0) {
            await new Promise((r) => setTimeout(r, 1500));
          }
          response = await Promise.race([generateCall(model), timeoutPromise]);
          if (response) break;
        } catch (err: any) {
          lastError = err;
          const status = err?.status || err?.statusCode;
          const msg = err?.message || '';
          const is503 = status === 503 || msg.includes('503') || msg.includes('high demand') || msg.includes('UNAVAILABLE');
          if (!is503) {
            break;
          }
          console.warn(`[Gemini AI] Model ${model} attempt ${attempt + 1} 503 High Demand, mencoba alternatif...`);
        }
      }
      if (response) break;
    }

    if (!response) {
      if (lastError) {
        throw lastError;
      }
      throw new AppError(
        503,
        'Server Google Gemini AI sedang sibuk (503). Silakan tunggu sebentar lalu klik tombol "Pindai Foto" kembali.'
      );
    }

    const responseText = response.text?.trim() || '{}';

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(responseText);
    } catch {
      throw new AppError(502, 'Format balasan dari AI Gemini bukan merupakan JSON yang valid.');
    }

    const parsed = geminiFishResultSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new AppError(502, 'Data hasil analisis AI tidak sesuai skema yang diharapkan. Silakan coba lagi.');
    }

    const resultData: GeminiFishResult = { ...parsed.data };
    const jenisLower = resultData.jenis_ikan.toLowerCase();
    const healthAndNotesLower = `${resultData.kesehatan} ${resultData.catatan}`.toLowerCase();
    const hasBettaWord = jenisLower.includes('cupang') || jenisLower.includes('betta');
    const matchedNonBetta = NON_BETTA_KEYWORDS.some((kw) => jenisLower.includes(kw));
    const explicitlyNotBetta =
      /bukan\s+(merupakan\s+)?ikan\s+(hias\s+)?cupang/i.test(healthAndNotesLower) ||
      /bukan\s+(ikan\s+)?betta/i.test(healthAndNotesLower);

    if (
      !resultData.is_fish ||
      !resultData.is_betta ||
      (!hasBettaWord && matchedNonBetta) ||
      explicitlyNotBetta
    ) {
      resultData.is_betta = false;
      resultData.pola_warna = '';
      resultData.kesehatan = '';

      if (!resultData.catatan.trim()) {
        if (resultData.is_fish && resultData.jenis_ikan.trim()) {
          resultData.catatan = `Foto terdeteksi sebagai ${resultData.jenis_ikan.trim()}, bukan ikan cupang hias. Silakan unggah foto ikan cupang yang jelas.`;
        } else {
          resultData.catatan =
            'Foto yang diunggah bukan ikan cupang. Silakan unggah foto ikan cupang yang jelas.';
        }
      } else if (
        resultData.is_fish &&
        resultData.jenis_ikan.trim() &&
        !resultData.catatan.toLowerCase().includes('bukan')
      ) {
        resultData.catatan = `Foto terdeteksi sebagai ${resultData.jenis_ikan.trim()}, bukan ikan cupang hias. ${resultData.catatan}`;
      }
    }

    // Endpoint ini hanya memberi saran untuk mengisi form, tidak disimpan ke database
    res.json({
      success: true,
      data: resultData,
    });
  } catch (err: any) {
    if (err instanceof AppError) {
      throw err;
    }

    const errMsg = err?.message || String(err);
    const status = err?.status || err?.statusCode;

    if (
      status === 503 ||
      errMsg.includes('503') ||
      errMsg.includes('UNAVAILABLE') ||
      errMsg.includes('high demand')
    ) {
      throw new AppError(
        503,
        'Server Google Gemini AI sedang mengalami lonjakan antrean tinggi (503 High Demand). Silakan tunggu sebentar lalu klik tombol "Pindai Foto" kembali.'
      );
    }

    if (
      status === 429 ||
      errMsg.includes('429') ||
      errMsg.includes('RESOURCE_EXHAUSTED') ||
      errMsg.toLowerCase().includes('quota')
    ) {
      throw new AppError(429, 'Kuota API Gemini sedang penuh atau mencapai batas limit. Silakan coba beberapa saat lagi.');
    }

    if (status === 400 && (errMsg.includes('API_KEY_INVALID') || errMsg.includes('API key not valid'))) {
      throw new AppError(500, 'Konfigurasi GEMINI_API_KEY tidak valid. Silakan periksa pengaturan .env.');
    }

    console.error('[Gemini AI Classify Error]:', err);
    throw new AppError(502, `Gagal memproses pemindaian foto ikan dengan AI: ${errMsg || 'Terjadi kesalahan sistem.'}`);
  } finally {
    cleanupFile();
  }
};
