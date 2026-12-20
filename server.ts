import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, Type } from '@google/genai';
import { parseGeminiTranscript } from './src/utils/captions.ts';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

// Confined temporary directory for uploaded media (always cleaned up after each request)
const UPLOAD_DIR = path.resolve(os.tmpdir(), 'captionreel-uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ALLOWED_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.3gp',
  '.3g2',
  '.mkv',
  '.avi',
  '.mts',
  '.wav',
  '.mp3',
  '.m4a',
  '.aac',
  '.ogg',
]);

function safeTempPath(ext: string): string {
  const cleanExt = ALLOWED_EXTENSIONS.has(ext.toLowerCase()) ? ext.toLowerCase() : '.bin';
  const candidate = path.resolve(UPLOAD_DIR, `${crypto.randomUUID()}${cleanExt}`);
  if (!candidate.startsWith(UPLOAD_DIR + path.sep)) {
    throw new Error('Invalid temporary path');
  }
  return candidate;
}

async function safeUnlink(filePath?: string | null) {
  if (!filePath) return;
  try {
    const resolved = path.resolve(filePath);
    if (resolved.startsWith(UPLOAD_DIR + path.sep)) {
      await fsp.unlink(resolved);
    }
  } catch {
    // Ignore missing temp files during cleanup
  }
}

async function checkFfmpegAvailable(): Promise<boolean> {
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

async function probeDurationSeconds(filePath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeout: 10000 }
    );
    const val = Number.parseFloat(stdout.trim());
    return Number.isFinite(val) && val > 0 ? val : null;
  } catch {
    return null;
  }
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const safeExt = ALLOWED_EXTENSIONS.has(ext) ? ext : '.bin';
    cb(null, `${crypto.randomUUID()}${safeExt}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 200 * 1024 * 1024, // 200 MB max for mobile video files
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = (file.mimetype || '').toLowerCase();
    if (
      ALLOWED_EXTENSIONS.has(ext) ||
      mime.startsWith('video/') ||
      mime.startsWith('audio/') ||
      mime === 'application/octet-stream' ||
      mime === ''
    ) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported media format. Upload MP4, MOV, M4V, WebM, or 3GP.'));
    }
  },
});

const CANDIDATE_MODELS = ['gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-pro'] as const;

function isModelUnavailableError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    status === 400 ||
    status === 404 ||
    msg.includes('unknown_model') ||
    msg.includes('not_found') ||
    msg.includes('no longer available') ||
    msg.includes('model not found') ||
    msg.includes('unable to find suitable provider')
  );
}

// Shared server-side Gemini client pointing directly to Google's official API
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    baseUrl: 'https://generativelanguage.googleapis.com',
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

function inferAudioMimeType(filePath: string, originalMime?: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.mp3') return 'audio/mp3';
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.m4a' || ext === '.aac' || ext === '.mp4') return 'audio/mp4';
  if (ext === '.ogg') return 'audio/ogg';
  if (ext === '.webm') return 'audio/webm';
  if (originalMime && originalMime.startsWith('audio/')) return originalMime;
  return 'audio/mp3';
}

async function createTranscriptWithRetry(
  audioBase64: string,
  mimeType: string,
  durationSec?: number
) {
  const durationHint =
    durationSec && Number.isFinite(durationSec) && durationSec > 0
      ? `The total audio duration is ${durationSec.toFixed(2)} seconds. Keep every word timestamp between 0 and ${durationSec.toFixed(2)}.`
      : 'Keep timestamps accurate in seconds starting from 0.';

  const prompt = [
    'Transcribe all spoken words from this audio with exact word-by-word timestamps.',
    'Preserve filler words such as "um", "uh", and "like" verbatim so the editor can toggle them later.',
    durationHint,
    'Include a single relevant emoji tag on key high-energy or visual nouns/verbs when natural; omit emoji on ordinary filler or glue words.',
    'Return ONLY valid JSON matching the schema.',
  ].join(' ');

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      words: {
        type: Type.ARRAY,
        description: 'Chronological list of spoken words with start and end times in seconds.',
        items: {
          type: Type.OBJECT,
          properties: {
            word: { type: Type.STRING, description: 'Single spoken word with punctuation.' },
            start: { type: Type.NUMBER, description: 'Start timestamp in seconds.' },
            end: { type: Type.NUMBER, description: 'End timestamp in seconds, strictly greater than start.' },
            emoji: { type: Type.STRING, description: 'Optional single emoji for a key word.' },
          },
          required: ['word', 'start', 'end'],
        },
      },
    },
    required: ['words'],
  };

  let lastError: unknown;
  for (const model of CANDIDATE_MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType,
                    data: audioBase64,
                  },
                },
                {
                  text: prompt,
                },
              ],
            },
          ],
          config: {
            systemInstruction:
              'You are a precision speech-to-caption aligner for short-form 9:16 vertical videos. Produce strictly monotonic, accurate word-level timestamps in seconds.',
            responseMimeType: 'application/json',
            responseSchema,
          },
        });

        const rawText = response.text ?? '';
        return { ...parseGeminiTranscript(rawText, durationSec), modelUsed: model };
      } catch (err) {
        lastError = err;
        if (isModelUnavailableError(err)) {
          break; // Immediately move to fallback model
        }
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 700));
        }
      }
    }
    if (lastError && !isModelUnavailableError(lastError)) {
      throw lastError;
    }
  }
  throw lastError;
}

const app = express();
app.use(express.json({ limit: '5mb' }));

app.get('/api/health', async (_req: Request, res: Response) => {
  const ffmpegReady = await checkFfmpegAvailable();
  res.json({
    ok: true,
    ffmpeg: ffmpegReady,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
  });
});

// Extract compact 16kHz mono MP3 audio from any mobile video (.mov, .3gp, .mp4, .webm, etc.)
app.post('/api/extract-audio', upload.single('video'), async (req: Request, res: Response) => {
  const inputFile = req.file;
  if (!inputFile) {
    res.status(400).json({ error: 'No video file uploaded.' });
    return;
  }

  const outAudioPath = safeTempPath('.mp3');
  try {
    const duration = await probeDurationSeconds(inputFile.path);
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        inputFile.path,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-b:a',
        '32k',
        outAudioPath,
      ],
      { timeout: 120_000 }
    );

    const audioBytes = await fsp.readFile(outAudioPath);
    if (duration) {
      res.setHeader('X-Media-Duration', String(duration));
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Disposition', 'inline; filename="extracted.mp3"');
    res.send(audioBytes);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Audio extraction failed.';
    res.status(422).json({
      error: message.includes('does not contain any stream')
        ? 'No audio track was detected in this video file.'
        : 'Could not extract audio from this video format.',
    });
  } finally {
    await safeUnlink(inputFile.path);
    await safeUnlink(outAudioPath);
  }
});

// Transcode unplayable mobile HEVC .MOV / .3gp into a fast-start H.264 preview .mp4
app.post('/api/preview-proxy', upload.single('video'), async (req: Request, res: Response) => {
  const inputFile = req.file;
  if (!inputFile) {
    res.status(400).json({ error: 'No video file uploaded.' });
    return;
  }

  const outMp4Path = safeTempPath('.mp4');
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        inputFile.path,
        '-vf',
        'scale=720:-2',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '24',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        outMp4Path,
      ],
      { timeout: 180_000 }
    );

    const bytes = await fsp.readFile(outMp4Path);
    res.setHeader('Content-Type', 'video/mp4');
    res.send(bytes);
  } catch {
    res.status(422).json({ error: 'Could not convert this video for browser preview.' });
  } finally {
    await safeUnlink(inputFile.path);
    await safeUnlink(outMp4Path);
  }
});

// Transcribe lightweight extracted audio (<2MB mono 16kHz MP3/WAV) via gemini-3.5-flash-lite
app.post('/api/transcribe', upload.single('audio'), async (req: Request, res: Response) => {
  const file = req.file;
  const jsonAudioBase64 =
    !file && typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64.trim() : '';
  const jsonMimeType =
    !file && typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim() : 'audio/mp3';

  if (!file && !jsonAudioBase64) {
    res.status(400).json({
      error: 'No audio track was received for transcription.',
      details: 'Expected multipart field "audio" or JSON field "audioBase64".',
    });
    return;
  }

  if (!process.env.GEMINI_API_KEY) {
    await safeUnlink(file?.path);
    res.status(503).json({
      error: 'Transcription service is not configured yet. Please check your GEMINI_API_KEY in Settings > Secrets.',
      details: 'Missing GEMINI_API_KEY environment variable on server.',
    });
    return;
  }

  const durationInput = Number.parseFloat(String(req.body?.duration ?? ''));
  let audioPath = file?.path ?? null;
  let tempConvertedPath: string | null = null;

  try {
    let audioBase64 = jsonAudioBase64;
    let mimeType = jsonMimeType || 'audio/mp3';
    let payloadBytes = jsonAudioBase64 ? Buffer.byteLength(jsonAudioBase64, 'base64') : 0;

    if (file && audioPath) {
      const ext = path.extname(file.path).toLowerCase();
      const isVideoContainer = ['.mp4', '.mov', '.m4v', '.3gp', '.3g2', '.mkv', '.avi', '.mts'].includes(ext);

      if (isVideoContainer || file.size > 4 * 1024 * 1024) {
        tempConvertedPath = safeTempPath('.mp3');
        await execFileAsync(
          'ffmpeg',
          ['-y', '-i', file.path, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '24k', tempConvertedPath],
          { timeout: 120_000 }
        );
        audioPath = tempConvertedPath;
      }

      const stats = await fsp.stat(audioPath);
      payloadBytes = stats.size;
      if (stats.size > 10 * 1024 * 1024) {
        res.status(413).json({
          error: 'Compressed audio exceeds the 10 MB limit. Try a shorter clip.',
          details: `Payload size: ${(stats.size / (1024 * 1024)).toFixed(2)} MB`,
        });
        return;
      }

      const audioBuffer = await fsp.readFile(audioPath);
      audioBase64 = audioBuffer.toString('base64');
      mimeType = inferAudioMimeType(audioPath, file.mimetype);
    }

    const detectedDuration =
      Number.isFinite(durationInput) && durationInput > 0
        ? durationInput
        : audioPath
        ? (await probeDurationSeconds(audioPath)) ?? undefined
        : undefined;

    const result = await createTranscriptWithRetry(audioBase64, mimeType, detectedDuration);

    if (result.error) {
      res.status(422).json({
        error: result.error,
        details: `model=${result.modelUsed}, mimeType=${mimeType}, audioBytes=${payloadBytes}`,
      });
      return;
    }

    res.json({
      words: result.words,
      duration: detectedDuration ?? null,
      audioBytes: payloadBytes,
      modelUsed: result.modelUsed,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = (err as { status?: number })?.status;
    console.error('[api/transcribe] Gemini transcription failed:', msg);

    if (msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED') || status === 403) {
      res.status(403).json({
        error: 'The configured API key was rejected. Please check Settings > Secrets.',
        details: msg,
      });
      return;
    }
    if (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('429') || status === 429) {
      res.status(429).json({
        error: 'Rate limit reached. Please wait a moment and try again.',
        details: msg,
      });
      return;
    }
    res.status(502).json({
      error: 'Gemini transcription request failed.',
      details: msg,
    });
  } finally {
    await safeUnlink(file?.path);
    await safeUnlink(tempConvertedPath);
  }
});

// Remux/encode rendered 1080x1920 video stream (+ optional original audio) into standard H.264/AAC .mp4
const remuxUpload = upload.fields([
  { name: 'video', maxCount: 1 },
  { name: 'audio', maxCount: 1 },
]);

app.post('/api/remux-mp4', remuxUpload, async (req: Request, res: Response) => {
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  const videoFile = files?.video?.[0];
  const audioFile = files?.audio?.[0];

  if (!videoFile) {
    res.status(400).json({ error: 'Missing rendered video stream.' });
    return;
  }

  const outMp4Path = safeTempPath('.mp4');
  try {
    const args: string[] = ['-y', '-i', videoFile.path];
    if (audioFile) {
      args.push('-i', audioFile.path, '-map', '0:v:0', '-map', '1:a:0?', '-shortest');
    } else {
      args.push('-map', '0:v:0', '-map', '0:a:0?');
    }
    args.push(
      '-vf',
      'scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '20',
      '-pix_fmt',
      'yuv420p',
      '-r',
      '30',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      outMp4Path
    );

    await execFileAsync('ffmpeg', args, { timeout: 240_000 });

    const bytes = await fsp.readFile(outMp4Path);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', 'attachment; filename="captionreel-9x16.mp4"');
    res.send(bytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'MP4 encoding failed.';
    res.status(500).json({ error: `Could not finalize MP4 file: ${msg}` });
  } finally {
    await safeUnlink(videoFile.path);
    await safeUnlink(audioFile?.path);
    await safeUnlink(outMp4Path);
  }
});

// Express multer error handler
app.use((err: Error, _req: Request, res: Response, _next: express.NextFunction) => {
  if (err) {
    res.status(400).json({ error: err.message || 'Upload error.' });
  }
});

async function startServer() {
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CaptionReel studio running on http://localhost:${PORT}`);
  });
}

startServer();
