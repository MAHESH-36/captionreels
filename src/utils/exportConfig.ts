export const H264_CODEC_CANDIDATES = [
  'avc1.64002a', // High Profile Level 4.2 (crisp 1080x1920)
  'avc1.4d002a', // Main Profile Level 4.2 (broad Android/desktop support)
  'avc1.42002a', // Baseline Profile Level 4.2
  'avc1.42E01E', // Constrained Baseline Level 3.0 (maximum compatibility)
] as const;

export const EXPORT_AUDIO_SAMPLE_RATE = 48_000;
export const EXPORT_AUDIO_CHANNELS = 2;
export const EXPORT_AUDIO_BITRATE = 128_000;

/**
 * Guarantees strictly even positive dimensions required by H.264/YUV420 encoders.
 */
export function ensureEvenDimension(value: number): number {
  const rounded = Math.floor(Number.isFinite(value) ? value : 2);
  const clamped = Math.max(2, rounded);
  return clamped % 2 === 0 ? clamped : clamped - 1;
}

/**
 * Guarantees strictly increasing microsecond timestamps (timestamp > lastTimestamp)
 * so VideoEncoder and mp4-muxer never throw on duplicate or out-of-order frame times.
 */
export function nextMonotonicTimestampUs(rawSeconds: number, lastTimestampUs: number): number {
  const safeSeconds = Number.isFinite(rawSeconds) && rawSeconds > 0 ? rawSeconds : 0;
  const candidate = Math.round(safeSeconds * 1_000_000);
  return candidate > lastTimestampUs ? candidate : lastTimestampUs + 1;
}

/**
 * Builds the single ordered WebCodecs H.264 probe list:
 * checks prefer-hardware across all 4 codec strings first,
 * then falls back to no-preference ONCE before frame 0.
 */
export function buildVideoEncoderConfigs(
  rawWidth: number,
  rawHeight: number,
  fps: number,
  bitrate: number
): VideoEncoderConfig[] {
  const width = ensureEvenDimension(rawWidth);
  const height = ensureEvenDimension(rawHeight);
  const configs: VideoEncoderConfig[] = [];

  for (const hardwareAcceleration of ['prefer-hardware', 'no-preference'] as const) {
    for (const codec of H264_CODEC_CANDIDATES) {
      configs.push({
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
        hardwareAcceleration,
        latencyMode: 'quality',
      });
    }
  }

  return configs;
}

/**
 * Formats an unknown error cleanly so the UI always displays the exact underlying cause.
 */
export function formatExportError(err: unknown): string {
  if (err instanceof DOMException) {
    return `${err.name}: ${err.message}`;
  }
  if (err instanceof Error) {
    return err.message || err.name;
  }
  return String(err);
}

/**
 * Guards an async encoder flush with Promise.race against hanging indefinitely.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s.`)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export const DEFAULT_VIDEO_COLOR_SPACE: VideoColorSpaceInit = {
  primaries: 'bt709',
  transfer: 'bt709',
  matrix: 'bt709',
  fullRange: false,
};

/**
 * Safely sanitizes WebCodecs EncodedVideoChunkMetadata before passing to mp4-muxer,
 * preventing Android Chrome crashes like "Cannot read properties of null (reading 'colorSpace')".
 */
export function sanitizeVideoChunkMetadata(
  meta?: EncodedVideoChunkMetadata | null
): EncodedVideoChunkMetadata | undefined {
  if (!meta?.decoderConfig) {
    return undefined;
  }
  const colorSpace = meta.decoderConfig.colorSpace;
  return {
    ...meta,
    decoderConfig: {
      ...meta.decoderConfig,
      colorSpace:
        colorSpace && typeof colorSpace === 'object'
          ? colorSpace
          : DEFAULT_VIDEO_COLOR_SPACE,
    },
  };
}
