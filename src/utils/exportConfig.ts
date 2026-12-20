export const H264_CODEC_CANDIDATES = [
  'avc1.4d0032', // Main Profile Level 5.0 (broad Android/desktop 1080p support)
  'avc1.42002a', // Baseline Profile Level 4.2 (1080p30/60)
  'avc1.64002a', // High Profile Level 4.2 (sharp quality at 1080p)
  'avc1.42E01E', // Constrained Baseline Level 3.0 (maximum compatibility fallback)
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
 * Builds ordered WebCodecs H.264 VideoEncoder configs using latencyMode: "quality"
 * (mobile Android hardware encoders frequently reject "realtime" at 1080x1920).
 * Falls back gracefully from prefer-hardware -> no-preference -> prefer-software -> minimal config.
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

  const accelerationOrder: HardwareAcceleration[] = [
    'prefer-hardware',
    'no-preference',
    'prefer-software',
  ];

  for (const hardwareAcceleration of accelerationOrder) {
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

  // Final bare-minimum fallback for engines that reject optional latency/acceleration fields
  for (const codec of H264_CODEC_CANDIDATES) {
    configs.push({
      codec,
      width,
      height,
      bitrate,
      framerate: fps,
    });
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
 * Guards an async encoder operation (like VideoEncoder/AudioEncoder flush) against hanging forever.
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
