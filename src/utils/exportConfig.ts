export const H264_CODEC_CANDIDATES = [
  'avc1.64002a', // High Profile Level 4.2 (crisp 1080x1920)
  'avc1.4d002a', // Main Profile Level 4.2 (broad Android/desktop support)
  'avc1.42002a', // Baseline Profile Level 4.2 (high compatibility fallback)
] as const;

/**
 * Guarantees strictly even positive dimensions required by H.264/YUV420 encoders.
 */
export function ensureEvenDimension(value: number): number {
  const rounded = Math.floor(Number.isFinite(value) ? value : 2);
  const clamped = Math.max(2, rounded);
  return clamped % 2 === 0 ? clamped : clamped - 1;
}

/**
 * Builds the single ordered WebCodecs H.264 probe list:
 * checks prefer-hardware across High -> Main -> Baseline first,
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
