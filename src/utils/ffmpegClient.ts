import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile, toBlobURL } from '@ffmpeg/util';

let ffmpegInstance: FFmpeg | null = null;
let loadPromise: Promise<FFmpeg> | null = null;

// Single-threaded ffmpeg.wasm cannot run two exec() calls concurrently.
// Queue tasks sequentially so video transcoding and audio compression never collide.
let taskQueue: Promise<unknown> = Promise.resolve();

function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
  const next = taskQueue.then(fn, fn);
  taskQueue = next.catch(() => {});
  return next;
}

function getSafeExtension(filename: string, fallback = '.mp4'): string {
  const clean = filename.trim().split('?')[0].split('#')[0];
  const idx = clean.lastIndexOf('.');
  if (idx < 0 || idx === clean.length - 1) return fallback;
  const ext = clean.slice(idx).toLowerCase();
  return /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : fallback;
}

async function getFFmpeg(onStatus?: (msg: string) => void): Promise<FFmpeg> {
  if (ffmpegInstance && ffmpegInstance.loaded) {
    return ffmpegInstance;
  }
  if (loadPromise) {
    return loadPromise;
  }

  onStatus?.('Loading video engine...');
  loadPromise = (async () => {
    const ffmpeg = new FFmpeg();
    // Load single-threaded core from local public/ffmpeg/ (zero CDN / CORS / COOP issues)
    const coreURL = await toBlobURL('/ffmpeg/ffmpeg-core.js', 'text/javascript');
    const wasmURL = await toBlobURL('/ffmpeg/ffmpeg-core.wasm', 'application/wasm');
    await ffmpeg.load({ coreURL, wasmURL });
    ffmpegInstance = ffmpeg;
    return ffmpeg;
  })();

  try {
    return await loadPromise;
  } catch (err) {
    loadPromise = null;
    ffmpegInstance = null;
    throw err;
  }
}

async function safeDelete(ffmpeg: FFmpeg, name: string) {
  try {
    await ffmpeg.deleteFile(name);
  } catch {
    // Ignore missing virtual files
  }
}

export interface BrowserTranscodeResult {
  blob: Blob;
  url: string;
  mimeType: string;
  codecUsed: string;
}

/**
 * Transcodes/remuxes HEVC (H.265), high-profile MP4, MOV, or 3GP files directly
 * inside the browser via ffmpeg.wasm into a browser-compatible H.264/AAC (or MPEG-4 fallback)
 * .mp4 blob URL so HTML5 <video> previews and canvas rendering work smoothly everywhere.
 */
export function transcodeVideoForBrowser(
  file: File,
  onProgress?: (progressPct: number, message: string) => void
): Promise<BrowserTranscodeResult> {
  return runExclusive(async () => {
    const ffmpeg = await getFFmpeg((msg) => onProgress?.(4, msg));
    const ext = getSafeExtension(file.name, '.mp4');
    const inputName = `in_video${ext}`;
    const outputMp4 = 'out_preview.mp4';

    const progressHandler = ({ progress }: { progress: number }) => {
      if (Number.isFinite(progress)) {
        const clamped = Math.max(5, Math.min(96, Math.round(progress * 90) + 6));
        onProgress?.(clamped, 'Optimizing video format...');
      }
    };

    ffmpeg.on('progress', progressHandler);
    try {
      onProgress?.(6, 'Optimizing video format...');
      await ffmpeg.writeFile(inputName, await fetchFile(file));

      const strategies: { label: string; args: string[]; mimeType: string }[] = [
        // Strategy 1: Standard H.264 Baseline/Main + AAC faststart (broadest mobile/desktop support)
        {
          label: 'libx264',
          mimeType: 'video/mp4',
          args: [
            '-y',
            '-i',
            inputName,
            '-vf',
            "scale='min(1080,iw)':-2",
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-profile:v',
            'baseline',
            '-level',
            '3.1',
            '-crf',
            '26',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-b:a',
            '128k',
            '-movflags',
            '+faststart',
            outputMp4,
          ],
        },
        // Strategy 2: H.264 without audio (in case uploaded clip has an unsupported/empty audio stream)
        {
          label: 'libx264-noaudio',
          mimeType: 'video/mp4',
          args: [
            '-y',
            '-i',
            inputName,
            '-an',
            '-vf',
            "scale='min(1080,iw)':-2",
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-crf',
            '26',
            '-pix_fmt',
            'yuv420p',
            '-movflags',
            '+faststart',
            outputMp4,
          ],
        },
        // Strategy 3: MPEG-4 fallback if libx264 fails
        {
          label: 'mpeg4',
          mimeType: 'video/mp4',
          args: [
            '-y',
            '-i',
            inputName,
            '-vf',
            "scale='min(720,iw)':-2",
            '-c:v',
            'mpeg4',
            '-q:v',
            '6',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-b:a',
            '96k',
            '-movflags',
            '+faststart',
            outputMp4,
          ],
        },
      ];

      let lastErr: unknown = null;
      for (const strategy of strategies) {
        await safeDelete(ffmpeg, outputMp4);
        try {
          const code = await ffmpeg.exec(strategy.args);
          if (code === 0) {
            const raw = await ffmpeg.readFile(outputMp4);
            const bytes = raw instanceof Uint8Array ? raw : new TextEncoder().encode(String(raw));
            if (bytes.byteLength > 1024) {
              const safeBuffer = bytes.slice().buffer;
              const blob = new Blob([safeBuffer], { type: strategy.mimeType });
              onProgress?.(100, 'Video optimized!');
              return {
                blob,
                url: URL.createObjectURL(blob),
                mimeType: strategy.mimeType,
                codecUsed: strategy.label,
              };
            }
          }
          lastErr = new Error(`Transcode exited with code ${code} (${strategy.label})`);
        } catch (err) {
          lastErr = err;
        }
      }

      throw lastErr instanceof Error
        ? lastErr
        : new Error('Unable to convert video format in browser.');
    } finally {
      ffmpeg.off('progress', progressHandler);
      await safeDelete(ffmpeg, inputName);
      await safeDelete(ffmpeg, outputMp4);
    }
  });
}

export interface CompressedAudioResult {
  blob: Blob;
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

/**
 * Extracts and compresses ONLY the audio track directly in the browser via
 * ffmpeg.wasm into a lightweight mono 16kHz MP3 strictly targeted under 2 MB.
 */
export function extractCompressedAudioWithFfmpeg(
  input: File | Blob,
  inputFilename: string,
  maxBytes = 1_900_000,
  onProgress?: (progressPct: number, message: string) => void
): Promise<CompressedAudioResult> {
  return runExclusive(async () => {
    const ffmpeg = await getFFmpeg((msg) => onProgress?.(5, msg));
    const ext = getSafeExtension(inputFilename, '.mp4');
    const inName = `in_audio${ext}`;
    const outMp3 = 'out_audio.mp3';

    const progressHandler = ({ progress }: { progress: number }) => {
      if (Number.isFinite(progress)) {
        const pct = Math.max(10, Math.min(95, Math.round(progress * 85) + 10));
        onProgress?.(pct, 'Compressing audio track...');
      }
    };

    ffmpeg.on('progress', progressHandler);
    try {
      onProgress?.(8, 'Compressing audio track...');
      await ffmpeg.writeFile(inName, await fetchFile(input));

      // Try 32k -> 24k -> 16k mono 16kHz MP3 to guarantee compact payload under 2MB
      const bitrates = ['32k', '24k', '16k'];
      let bestBytes: Uint8Array | null = null;

      for (const br of bitrates) {
        await safeDelete(ffmpeg, outMp3);
        const args = [
          '-y',
          '-i',
          inName,
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-c:a',
          'libmp3lame',
          '-b:a',
          br,
          outMp3,
        ];
        const code = await ffmpeg.exec(args);
        if (code !== 0) {
          throw new Error(`Audio extraction failed (code ${code}). Does this video contain an audio track?`);
        }
        const raw = await ffmpeg.readFile(outMp3);
        const bytes = raw instanceof Uint8Array ? raw : new TextEncoder().encode(String(raw));
        if (bytes.byteLength === 0) {
          throw new Error('Extracted audio track is empty. Please check that the video has sound.');
        }
        bestBytes = bytes;
        if (bytes.byteLength <= maxBytes) {
          break;
        }
      }

      if (!bestBytes) {
        throw new Error('Could not extract compressed audio track.');
      }

      // If still slightly over 2MB on very long clips, fall back to 12kHz 16k bitrate
      if (bestBytes.byteLength > maxBytes) {
        await safeDelete(ffmpeg, outMp3);
        const code = await ffmpeg.exec([
          '-y',
          '-i',
          inName,
          '-vn',
          '-ac',
          '1',
          '-ar',
          '12000',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '16k',
          outMp3,
        ]);
        if (code === 0) {
          const raw = await ffmpeg.readFile(outMp3);
          const bytes = raw instanceof Uint8Array ? raw : new TextEncoder().encode(String(raw));
          if (bytes.byteLength > 0) bestBytes = bytes;
        }
      }

      const safeBuffer = bestBytes.slice().buffer;
      const blob = new Blob([safeBuffer], { type: 'audio/mp3' });
      onProgress?.(100, 'Audio ready');
      return {
        blob,
        filename: 'audio.mp3',
        mimeType: 'audio/mp3',
        sizeBytes: blob.size,
      };
    } finally {
      ffmpeg.off('progress', progressHandler);
      await safeDelete(ffmpeg, inName);
      await safeDelete(ffmpeg, outMp3);
    }
  });
}
