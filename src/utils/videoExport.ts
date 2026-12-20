import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import type { CaptionStyle, CaptionWord, FitMode } from '../types/captions';
import { groupWordsIntoLines } from './captions';
import {
  buildVideoEncoderConfigs,
  ensureEvenDimension,
  formatExportError,
  withTimeout,
} from './exportConfig';
import { CANVAS_HEIGHT, CANVAS_WIDTH } from './presets';
import { CaptionOverlayCache, renderCaptionFrame } from './canvasRenderer';

export interface ExportVideoParams {
  sourceKind: 'demo' | 'upload';
  videoFile: File | null;
  demoImage: HTMLImageElement | null;
  previewVideoUrl: string | null;
  fitMode: FitMode;
  words: CaptionWord[];
  style: CaptionStyle;
  duration: number;
  signal?: AbortSignal;
  onProgress: (progress: number, stage: 'preparing' | 'rendering' | 'muxing', message: string) => void;
}

export interface ExportResult {
  blob: Blob;
  filename: string;
  engineLabel: string;
}

const EXPORT_WIDTH = ensureEvenDimension(CANVAS_WIDTH); // 1080
const EXPORT_HEIGHT = ensureEvenDimension(CANVAS_HEIGHT); // 1920
const EXPORT_VIDEO_BITRATE = 8_000_000; // Full crisp 1080x1920 quality (8 Mbps)
const EXPORT_FPS = 30;
const FLUSH_TIMEOUT_MS = 5_000;

async function loadHiddenVideo(src: string): Promise<HTMLVideoElement> {
  const video = document.createElement('video');
  video.src = src;
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';

  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error('Timed out loading video for export.')),
      15000
    );
    video.onloadeddata = () => {
      window.clearTimeout(timer);
      resolve();
    };
    video.onerror = () => {
      window.clearTimeout(timer);
      reject(new Error('Could not decode video for export.'));
    };
  });
  return video;
}

async function seekVideoToFrame(video: HTMLVideoElement, timeSec: number): Promise<void> {
  const target = Math.min(Math.max(0, timeSec), Math.max(0, (video.duration || timeSec) - 0.005));
  if (Math.abs(video.currentTime - target) < 0.004) return;

  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      cleanup();
      resolve();
    }, 800);
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Video frame seek failed during export.'));
    };
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
    };
    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    video.currentTime = target;
  });
}

async function decodeOriginalAudio(videoFile: File): Promise<AudioBuffer | null> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
    return null;
  }
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const actx = new AudioCtx();
    try {
      const raw = await videoFile.arrayBuffer();
      return await actx.decodeAudioData(raw.slice(0));
    } finally {
      await actx.close().catch(() => {});
    }
  } catch {
    return null;
  }
}

/**
 * Probes codec support ONCE before frame 0:
 * checks avc1.64002a, avc1.4d002a, avc1.42002a with "prefer-hardware" first,
 * then "no-preference" if hardware encoding is unavailable.
 */
async function selectSingleVideoConfig(
  width: number,
  height: number,
  fps: number
): Promise<VideoEncoderConfig> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    throw new Error('WebCodecs VideoEncoder is not supported in this browser.');
  }

  const candidates = buildVideoEncoderConfigs(width, height, fps, EXPORT_VIDEO_BITRATE);
  for (const cfg of candidates) {
    try {
      const support = await VideoEncoder.isConfigSupported(cfg);
      if (support.supported) {
        const chosen = support.config ?? cfg;
        return {
          ...chosen,
          width: ensureEvenDimension(chosen.width),
          height: ensureEvenDimension(chosen.height),
        };
      }
    } catch {
      // Continue checking remaining candidate once before frame 0
    }
  }

  throw new Error('No compatible H.264 encoder found for 1080×1920 in this browser.');
}

async function selectAudioConfig(audioBuffer: AudioBuffer): Promise<AudioEncoderConfig | null> {
  if (typeof AudioEncoder === 'undefined') return null;
  const channels = Math.min(2, audioBuffer.numberOfChannels);
  for (const bitrate of [192_000, 128_000]) {
    const cfg: AudioEncoderConfig = {
      codec: 'mp4a.40.2',
      numberOfChannels: channels,
      sampleRate: audioBuffer.sampleRate,
      bitrate,
    };
    try {
      const support = await AudioEncoder.isConfigSupported(cfg);
      if (support.supported) return support.config ?? cfg;
    } catch {
      // Try next bitrate
    }
  }
  return null;
}

/**
 * Single deterministic client-side export pipeline using:
 * mp4-muxer (ArrayBufferTarget) + VideoEncoder + AudioEncoder.
 * - Zero MediaRecorder fallback loops and zero backend uploads.
 * - Offscreen CaptionOverlayCache keeps typography blazing fast at full 1080x1920.
 * - Strict encodeQueueSize > 5 backpressure wait + immediate frame.close() prevents mobile RAM spikes.
 */
export async function exportCaptionedVideo(params: ExportVideoParams): Promise<ExportResult> {
  const {
    sourceKind,
    videoFile,
    demoImage,
    previewVideoUrl,
    fitMode,
    words,
    style,
    duration,
    signal,
    onProgress,
  } = params;

  await document.fonts?.ready;
  onProgress(0, 'preparing', 'Preparing 1080×1920 encoder...');

  // Detect codec support ONCE before frame 0
  const videoConfig = await selectSingleVideoConfig(EXPORT_WIDTH, EXPORT_HEIGHT, EXPORT_FPS);

  const canvas = document.createElement('canvas');
  canvas.width = EXPORT_WIDTH;
  canvas.height = EXPORT_HEIGHT;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) {
    throw new Error('Could not initialize 1080×1920 export canvas.');
  }

  const overlayCache = new CaptionOverlayCache(EXPORT_WIDTH, EXPORT_HEIGHT);
  const effectiveWordsPerLine = style.presetId === 'oneword' ? 1 : style.wordsPerLine;
  const preGroupedLines = groupWordsIntoLines(words, effectiveWordsPerLine);

  // Load media & decode original audio concurrently
  const [hiddenVideo, audioBuffer] = await Promise.all([
    sourceKind === 'upload' && previewVideoUrl
      ? loadHiddenVideo(previewVideoUrl)
      : Promise.resolve(null),
    sourceKind === 'upload' && videoFile ? decodeOriginalAudio(videoFile) : Promise.resolve(null),
  ]);

  const audioConfig = audioBuffer ? await selectAudioConfig(audioBuffer) : null;
  const hasAudio = Boolean(audioConfig && audioBuffer);

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width: EXPORT_WIDTH,
      height: EXPORT_HEIGHT,
    },
    ...(hasAudio && audioConfig
      ? {
          audio: {
            codec: 'aac',
            numberOfChannels: audioConfig.numberOfChannels,
            sampleRate: audioConfig.sampleRate,
          },
        }
      : {}),
    fastStart: 'in-memory',
  });

  let videoEncoderError: Error | null = null;
  let emittedVideoChunks = 0;
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      emittedVideoChunks++;
      muxer.addVideoChunk(chunk, meta);
    },
    error: (err) => {
      videoEncoderError = err instanceof Error ? err : new Error(formatExportError(err));
    },
  });

  let audioEncoder: AudioEncoder | null = null;
  let audioEncoderError: Error | null = null;
  let emittedAudioChunks = 0;

  try {
    videoEncoder.configure(videoConfig);

    const targetDuration =
      hiddenVideo && Number.isFinite(hiddenVideo.duration) && hiddenVideo.duration > 0
        ? hiddenVideo.duration
        : Math.max(0.1, duration);
    const totalFrames = Math.max(1, Math.round(targetDuration * EXPORT_FPS));
    const frameDurationUs = Math.round(1_000_000 / EXPORT_FPS);

    // Single clean pass: 0% -> 95%
    for (let i = 0; i < totalFrames; i++) {
      if (signal?.aborted) {
        throw new DOMException('Export cancelled', 'AbortError');
      }
      if (videoEncoderError) {
        throw videoEncoderError;
      }

      const timeSec = i / EXPORT_FPS;
      if (hiddenVideo) {
        await seekVideoToFrame(hiddenVideo, timeSec);
      }

      renderCaptionFrame({
        ctx,
        source: sourceKind === 'demo' ? demoImage : hiddenVideo,
        sourceWidth:
          sourceKind === 'demo'
            ? demoImage?.naturalWidth || EXPORT_WIDTH
            : hiddenVideo?.videoWidth || EXPORT_WIDTH,
        sourceHeight:
          sourceKind === 'demo'
            ? demoImage?.naturalHeight || EXPORT_HEIGHT
            : hiddenVideo?.videoHeight || EXPORT_HEIGHT,
        isDemoPoster: sourceKind === 'demo',
        fitMode,
        words,
        preGroupedLines,
        overlayCache,
        style,
        currentTime: timeSec,
        duration: targetDuration,
        showSafeZoneGuides: false, // STRICTLY off during export
      });

      // Backpressure control so mobile encoder memory never overflows or stalls
      while (videoEncoder.encodeQueueSize > 5) {
        if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
        if (videoEncoderError) throw videoEncoderError;
        await new Promise<void>((r) => setTimeout(r, 10));
      }

      const frame = new VideoFrame(canvas, {
        timestamp: Math.round(timeSec * 1_000_000),
        duration: frameDurationUs,
      });

      videoEncoder.encode(frame, { keyFrame: i % (EXPORT_FPS * 2) === 0 });
      frame.close(); // Immediately free frame memory

      if (i % 2 === 0 || i === totalFrames - 1) {
        const pct = Math.min(95, Math.round(((i + 1) / totalFrames) * 95));
        onProgress(pct, 'rendering', `Encoding frame ${i + 1} / ${totalFrames}`);
      }
    }

    // Flush video encoder with 5-second Promise.race timeout
    try {
      await withTimeout(videoEncoder.flush(), FLUSH_TIMEOUT_MS, 'Video encoder flush');
    } catch (flushErr) {
      if (emittedVideoChunks === 0) throw flushErr;
    }
    if (videoEncoderError) throw videoEncoderError;
    if (videoEncoder.state !== 'closed') videoEncoder.close();

    if (emittedVideoChunks === 0) {
      throw new Error('Video encoder produced no output chunks.');
    }

    // Encode original high-quality audio track when present
    if (hasAudio && audioBuffer && audioConfig) {
      onProgress(96, 'muxing', 'Finalizing audio...');
      const channels = audioConfig.numberOfChannels;
      audioEncoder = new AudioEncoder({
        output: (chunk, meta) => {
          emittedAudioChunks++;
          muxer.addAudioChunk(chunk, meta);
        },
        error: (err) => {
          audioEncoderError = err instanceof Error ? err : new Error(formatExportError(err));
        },
      });
      audioEncoder.configure(audioConfig);

      const chunkSize = 1024;
      const totalSamples = audioBuffer.length;
      for (let offset = 0; offset < totalSamples; offset += chunkSize) {
        if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
        if (audioEncoderError) throw audioEncoderError;

        const frames = Math.min(chunkSize, totalSamples - offset);
        const planar = new Float32Array(frames * channels);
        for (let c = 0; c < channels; c++) {
          const chData = audioBuffer.getChannelData(c);
          planar.set(chData.subarray(offset, offset + frames), c * frames);
        }

        const audioData = new AudioData({
          format: 'f32-planar',
          sampleRate: audioBuffer.sampleRate,
          numberOfFrames: frames,
          numberOfChannels: channels,
          timestamp: Math.round((offset / audioBuffer.sampleRate) * 1_000_000),
          data: planar,
        });
        audioEncoder.encode(audioData);
        audioData.close();

        if (audioEncoder.encodeQueueSize > 32) {
          await new Promise<void>((r) => setTimeout(r, 10));
        }
      }

      try {
        await withTimeout(audioEncoder.flush(), FLUSH_TIMEOUT_MS, 'Audio encoder flush');
      } catch (flushErr) {
        if (emittedAudioChunks === 0) throw flushErr;
      }
      if (audioEncoderError) throw audioEncoderError;
      if (audioEncoder.state !== 'closed') audioEncoder.close();
    }

    onProgress(99, 'muxing', 'Finalizing MP4...');
    await new Promise<void>((r) => setTimeout(r, 0));
    muxer.finalize();

    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    const modeLabel =
      videoConfig.hardwareAcceleration === 'prefer-hardware' ? ' · GPU' : '';

    return {
      blob,
      filename: 'captionreel-9x16.mp4',
      engineLabel: `H.264 MP4 · ${EXPORT_WIDTH}×${EXPORT_HEIGHT}${modeLabel}`,
    };
  } finally {
    overlayCache.dispose();
    if (videoEncoder.state !== 'closed') videoEncoder.close();
    if (audioEncoder && audioEncoder.state !== 'closed') audioEncoder.close();
    hiddenVideo?.pause();
    hiddenVideo?.removeAttribute('src');
  }
}
