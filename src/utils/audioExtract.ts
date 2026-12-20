import { extractCompressedAudioWithFfmpeg } from './ffmpegClient';

export const TARGET_MAX_AUDIO_BYTES = 1_900_000; // Strictly under 2 MB payload

/**
 * Encodes a mono Float32Array PCM sample buffer into a compact 16-bit WAV Blob.
 */
export function encodeMonoWav(samples: Float32Array, sampleRate: number): Blob {
  const numChannels = 1;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // 16-bit
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Downsamples an AudioBuffer to 16kHz mono WAV directly in the browser using
 * Web Audio API OfflineAudioContext.
 */
async function extractAudioViaWebAudio(file: File): Promise<{ blob: Blob; duration: number }> {
  const arrayBuffer = await file.arrayBuffer();
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('Web Audio API unavailable');
  }
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    const targetRate = 16000;
    const frameCount = Math.max(1, Math.ceil(decoded.duration * targetRate));
    const offline = new OfflineAudioContext(1, frameCount, targetRate);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    const samples = rendered.getChannelData(0);
    return {
      blob: encodeMonoWav(samples, targetRate),
      duration: decoded.duration,
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

export interface ExtractedAudioResult {
  blob: Blob;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  duration: number | null;
  method: 'webaudio-wav' | 'ffmpeg-mp3';
}

/**
 * Extracts ONLY a lightweight mono 16kHz audio track (< 2 MB) directly in the browser
 * so heavy video files are NEVER uploaded for transcription (eliminates payload/network
 * "Failed to fetch" errors).
 *
 * Strategy:
 * 1. Try fast Web Audio API OfflineAudioContext -> mono 16kHz WAV.
 *    If <= 1.9 MB (~60s), return immediately.
 *    If > 1.9 MB, compress that WAV via ffmpeg.wasm to mono 16kHz MP3 (< 2 MB).
 * 2. If Web Audio cannot decode the codec (e.g. HEVC .MOV / .3gp), run ffmpeg.wasm
 *    directly in the browser to extract mono 16kHz MP3 (< 2 MB).
 */
export async function extractAudioForTranscription(
  file: File,
  onStatus?: (message: string, progressPct?: number) => void
): Promise<ExtractedAudioResult> {
  onStatus?.('Extracting audio track locally...', 12);

  // Fast path: Web Audio OfflineAudioContext
  try {
    const { blob: wavBlob, duration } = await extractAudioViaWebAudio(file);
    if (wavBlob.size <= TARGET_MAX_AUDIO_BYTES) {
      return {
        blob: wavBlob,
        filename: 'audio.wav',
        mimeType: 'audio/wav',
        sizeBytes: wavBlob.size,
        duration,
        method: 'webaudio-wav',
      };
    }

    // WAV exceeds 1.9 MB — compress ONLY the lightweight WAV into mono 16kHz MP3
    onStatus?.('Compressing audio under 2 MB...', 35);
    const compressed = await extractCompressedAudioWithFfmpeg(
      wavBlob,
      'audio.wav',
      TARGET_MAX_AUDIO_BYTES,
      (pct, msg) => onStatus?.(msg, pct)
    );
    return {
      blob: compressed.blob,
      filename: compressed.filename,
      mimeType: compressed.mimeType,
      sizeBytes: compressed.sizeBytes,
      duration,
      method: 'ffmpeg-mp3',
    };
  } catch {
    // Fall through to direct ffmpeg.wasm extraction (handles HEVC .MOV, .3gp, etc.)
  }

  onStatus?.('Extracting compressed MP3 audio...', 25);
  const compressed = await extractCompressedAudioWithFfmpeg(
    file,
    file.name,
    TARGET_MAX_AUDIO_BYTES,
    (pct, msg) => onStatus?.(msg, pct)
  );
  return {
    blob: compressed.blob,
    filename: compressed.filename,
    mimeType: compressed.mimeType,
    sizeBytes: compressed.sizeBytes,
    duration: null,
    method: 'ffmpeg-mp3',
  };
}

/**
 * Helper to encode a lightweight Blob (< 2MB) to raw base64 string for JSON transport if needed.
 */
export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
