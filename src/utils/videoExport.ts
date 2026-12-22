import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import type { CaptionStyle, CaptionWord, FitMode } from '../types/captions';
import { groupWordsIntoLines } from './captions';
import {
  EXPORT_AUDIO_BITRATE,
  EXPORT_AUDIO_CHANNELS,
  EXPORT_AUDIO_SAMPLE_RATE,
  buildVideoEncoderConfigs,
  ensureEvenDimension,
  formatExportError,
  nextMonotonicTimestampUs,
  sanitizeVideoChunkMetadata,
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
const MAX_ENCODE_QUEUE = 5;
const FLUSH_TIMEOUT_MS = 5_000;

type VideoWithRVFC = HTMLVideoElement & {
  requestVideoFrameCallback?: (
    callback: (now: number, metadata: { mediaTime: number }) => void
  ) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

/**
 * Creates a fresh muted hidden <video> element attached subtly to the DOM so mobile
 * Android Chrome and iOS Safari reliably decode frames and fire requestVideoFrameCallback.
 * Starts naturally at time 0 with zero programmatic video.currentTime seeking.
 */
async function createSequentialExportVideo(src: string): Promise<VideoWithRVFC> {
  const video = document.createElement('video') as VideoWithRVFC;
  video.src = src;
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  video.style.position = 'fixed';
  video.style.top = '0';
  video.style.left = '0';
  video.style.width = '2px';
  video.style.height = '2px';
  video.style.opacity = '0.001';
  video.style.pointerEvents = 'none';
  video.style.zIndex = '-1';
  document.body.appendChild(video);

  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error('Timed out loading video for export.'));
    }, 15_000);

    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Could not decode video for export.'));
    };
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener('canplay', onReady);
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('error', onError);
    };

    video.addEventListener('canplay', onReady, { once: true });
    video.addEventListener('loadeddata', onReady, { once: true });
    video.addEventListener('error', onError, { once: true });
    video.load();
  });

  return video;
}

function disposeExportVideo(video: VideoWithRVFC | null) {
  if (!video) return;
  try {
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.parentNode?.removeChild(video);
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Decodes source audio once via AudioContext.decodeAudioData() and normalizes it to
 * standard 48 kHz stereo via OfflineAudioContext for universal AAC-LC compatibility.
 * Returns null cleanly for silent, missing, or unusual audio tracks so video export never crashes.
 */
async function decodeAudioTo48kStereo(videoFile: File): Promise<AudioBuffer | null> {
  if (
    typeof AudioEncoder === 'undefined' ||
    typeof AudioData === 'undefined' ||
    typeof OfflineAudioContext === 'undefined'
  ) {
    return null;
  }

  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;

    const actx = new AudioCtx();
    let decoded: AudioBuffer;
    try {
      const raw = await videoFile.arrayBuffer();
      decoded = await actx.decodeAudioData(raw.slice(0));
    } finally {
      await actx.close().catch(() => {});
    }

    if (!decoded || decoded.length === 0 || !Number.isFinite(decoded.duration) || decoded.duration <= 0) {
      return null;
    }

    if (
      decoded.sampleRate === EXPORT_AUDIO_SAMPLE_RATE &&
      decoded.numberOfChannels === EXPORT_AUDIO_CHANNELS
    ) {
      return decoded;
    }

    const frameCount = Math.max(1, Math.ceil(decoded.duration * EXPORT_AUDIO_SAMPLE_RATE));
    const offline = new OfflineAudioContext(
      EXPORT_AUDIO_CHANNELS,
      frameCount,
      EXPORT_AUDIO_SAMPLE_RATE
    );
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    return await offline.startRendering();
  } catch {
    // Silent or unusual audio track — proceed cleanly with video-only MP4
    return null;
  }
}

/**
 * Probes H.264 WebCodecs support ONCE before frame 0:
 * ['avc1.64002a', 'avc1.4d002a', 'avc1.42002a', 'avc1.42E01E']
 * trying 'prefer-hardware' first, then 'no-preference'.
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
      // Check next candidate once before frame 0
    }
  }

  throw new Error('No compatible H.264 encoder found for 1080×1920 in this browser.');
}

async function selectAudioConfig48kStereo(): Promise<AudioEncoderConfig | null> {
  if (typeof AudioEncoder === 'undefined') return null;
  const cfg: AudioEncoderConfig = {
    codec: 'mp4a.40.2',
    numberOfChannels: EXPORT_AUDIO_CHANNELS,
    sampleRate: EXPORT_AUDIO_SAMPLE_RATE,
    bitrate: EXPORT_AUDIO_BITRATE,
  };
  try {
    const support = await AudioEncoder.isConfigSupported(cfg);
    return support.supported ? (support.config ?? cfg) : null;
  } catch {
    return null;
  }
}

/**
 * Universal zero-seek client-side export pipeline using:
 * mp4-muxer (ArrayBufferTarget) + VideoEncoder + AudioEncoder.
 *
 * - ZERO video.currentTime seeking and ZERO seeked listeners.
 * - Uses smooth sequential muted playback via requestVideoFrameCallback (rAF fallback).
 * - Strictly monotonic microsecond timestamps prevent VideoEncoder timestamp errors.
 * - Reuses offscreen CaptionOverlayCache for fast 1080x1920 typography rendering.
 * - Drops/skips enqueue only when encodeQueueSize > 5 and immediately calls frame.close().
 * - Decodes & encodes source audio at 48kHz stereo 128kbps AAC (gracefully skipped if silent/unsupported).
 */
async function exportWithWebCodecs(params: ExportVideoParams): Promise<ExportResult> {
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
  onProgress(0, 'preparing', 'Preparing 1080×1920 export...');

  // Probe codec support ONCE before frame 0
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

  // Load sequential video & decode/normalize 48kHz stereo audio concurrently
  const [hiddenVideo, audioBuffer, audioConfig] = await Promise.all([
    sourceKind === 'upload' && previewVideoUrl
      ? createSequentialExportVideo(previewVideoUrl)
      : Promise.resolve(null),
    sourceKind === 'upload' && videoFile ? decodeAudioTo48kStereo(videoFile) : Promise.resolve(null),
    sourceKind === 'upload' && videoFile ? selectAudioConfig48kStereo() : Promise.resolve(null),
  ]);

  const hasAudio = Boolean(audioBuffer && audioConfig);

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
      try {
        const safeMeta = sanitizeVideoChunkMetadata(meta);
        emittedVideoChunks++;
        muxer.addVideoChunk(chunk, safeMeta);
      } catch (muxErr) {
        videoEncoderError =
          muxErr instanceof Error ? muxErr : new Error(formatExportError(muxErr));
      }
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

    let lastTimestampUs = -1;
    let encodedFrameCount = 0;
    let lastKeyFrameSec = -Infinity;

    const encodeCanvasFrame = (timeSec: number, frameDurationUs?: number) => {
      const timestamp = nextMonotonicTimestampUs(timeSec, lastTimestampUs);
      lastTimestampUs = timestamp;

      const frame = new VideoFrame(canvas, {
        timestamp,
        ...(frameDurationUs ? { duration: frameDurationUs } : {}),
      });

      const isKeyFrame = encodedFrameCount === 0 || timeSec - lastKeyFrameSec >= 2;
      if (isKeyFrame) lastKeyFrameSec = timeSec;

      videoEncoder.encode(frame, { keyFrame: isKeyFrame });
      frame.close(); // Immediately free frame memory
      encodedFrameCount++;
    };

    if (hiddenVideo) {
      // Smooth sequential playback from 0 -> video.duration (ZERO currentTime seeking!)
      await hiddenVideo.play();

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let rvfcHandle: number | null = null;
        let rafHandle: number | null = null;
        let safetyTimer: number | null = null;

        const finish = (err?: unknown) => {
          if (settled) return;
          settled = true;
          if (safetyTimer !== null) window.clearTimeout(safetyTimer);
          if (rvfcHandle !== null && hiddenVideo.cancelVideoFrameCallback) {
            hiddenVideo.cancelVideoFrameCallback(rvfcHandle);
          }
          if (rafHandle !== null) cancelAnimationFrame(rafHandle);
          hiddenVideo.removeEventListener('ended', onEnded);
          hiddenVideo.removeEventListener('error', onVideoError);
          signal?.removeEventListener('abort', onAbort);
          if (err) reject(err);
          else resolve();
        };

        const onAbort = () => finish(new DOMException('Export cancelled', 'AbortError'));
        const onEnded = () => finish();
        const onVideoError = () => finish(new Error('Video playback failed during export.'));

        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        hiddenVideo.addEventListener('ended', onEnded, { once: true });
        hiddenVideo.addEventListener('error', onVideoError, { once: true });

        // Safety timer guarantees completion even if a mobile browser drops the final ended event
        safetyTimer = window.setTimeout(() => finish(), Math.ceil((targetDuration + 15) * 1000));

        const handleFrame = (rawMediaTime: number) => {
          if (settled) return;
          if (signal?.aborted) {
            onAbort();
            return;
          }
          if (videoEncoderError) {
            finish(videoEncoderError);
            return;
          }

          const currentSec = Math.max(0, Math.min(targetDuration, rawMediaTime));

          renderCaptionFrame({
            ctx,
            source: hiddenVideo,
            sourceWidth: hiddenVideo.videoWidth || EXPORT_WIDTH,
            sourceHeight: hiddenVideo.videoHeight || EXPORT_HEIGHT,
            isDemoPoster: false,
            fitMode,
            words,
            preGroupedLines,
            overlayCache,
            style,
            currentTime: currentSec,
            duration: targetDuration,
            showSafeZoneGuides: false, // STRICTLY off during export
          });

          if (videoEncoder.encodeQueueSize <= MAX_ENCODE_QUEUE) {
            try {
              encodeCanvasFrame(currentSec);
            } catch (encodeErr) {
              finish(encodeErr);
              return;
            }
          }

          const pct = Math.min(
            95,
            Math.round((currentSec / Math.max(0.1, targetDuration)) * 95)
          );
          onProgress(
            pct,
            'rendering',
            `Encoding 1080p (${currentSec.toFixed(1)}s / ${targetDuration.toFixed(1)}s)`
          );

          if (hiddenVideo.ended || currentSec >= targetDuration - 0.02) {
            finish();
            return;
          }

          scheduleNext();
        };

        const scheduleNext = () => {
          if (settled) return;
          if (typeof hiddenVideo.requestVideoFrameCallback === 'function') {
            rvfcHandle = hiddenVideo.requestVideoFrameCallback((_now, metadata) => {
              handleFrame(metadata?.mediaTime ?? hiddenVideo.currentTime);
            });
          } else {
            rafHandle = requestAnimationFrame(() => {
              handleFrame(hiddenVideo.currentTime);
            });
          }
        };

        scheduleNext();
      });
    } else {
      // Demo still poster: tight deterministic pass into VideoEncoder at max speed
      const totalFrames = Math.max(1, Math.round(targetDuration * EXPORT_FPS));
      const frameDurationUs = Math.round(1_000_000 / EXPORT_FPS);

      for (let i = 0; i < totalFrames; i++) {
        if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
        if (videoEncoderError) throw videoEncoderError;

        const timeSec = i / EXPORT_FPS;
        renderCaptionFrame({
          ctx,
          source: demoImage,
          sourceWidth: demoImage?.naturalWidth || EXPORT_WIDTH,
          sourceHeight: demoImage?.naturalHeight || EXPORT_HEIGHT,
          isDemoPoster: true,
          fitMode,
          words,
          preGroupedLines,
          overlayCache,
          style,
          currentTime: timeSec,
          duration: targetDuration,
          showSafeZoneGuides: false,
        });

        while (videoEncoder.encodeQueueSize > MAX_ENCODE_QUEUE) {
          if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
          if (videoEncoderError) throw videoEncoderError;
          await new Promise<void>((r) => setTimeout(r, 10));
        }

        encodeCanvasFrame(timeSec, frameDurationUs);

        if (i % 2 === 0 || i === totalFrames - 1) {
          const pct = Math.min(95, Math.round(((i + 1) / totalFrames) * 95));
          onProgress(pct, 'rendering', `Encoding frame ${i + 1} / ${totalFrames}`);
        }
      }
    }

    if (encodedFrameCount === 0) {
      throw new Error('No video frames were captured during export.');
    }

    // Flush video encoder with 5-second timeout guard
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

    // Encode normalized 48kHz stereo 128kbps AAC audio cleanly (never crashes export on unusual audio)
    if (hasAudio && audioBuffer && audioConfig) {
      onProgress(97, 'muxing', 'Finalizing audio...');
      try {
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
          if (audioEncoderError) break;

          const frames = Math.min(chunkSize, totalSamples - offset);
          const planar = new Float32Array(frames * channels);
          for (let c = 0; c < channels; c++) {
            const chData = audioBuffer.getChannelData(Math.min(c, audioBuffer.numberOfChannels - 1));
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
        } catch {
          // Proceed cleanly to finalize MP4 with whatever audio flushed
        }
        if (audioEncoder.state !== 'closed') audioEncoder.close();
      } catch (audioErr) {
        if (audioErr instanceof DOMException && audioErr.name === 'AbortError') {
          throw audioErr;
        }
        // Continue exporting video cleanly if an unusual audio track fails encoding
        if (emittedAudioChunks === 0 && audioEncoder && audioEncoder.state !== 'closed') {
          audioEncoder.close();
        }
      }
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
    disposeExportVideo(hiddenVideo);
  }
}

/**
 * Automatic zero-crash fallback using native canvas.captureStream(30) +
 * AudioContext.createMediaElementSource + MediaRecorder (video/mp4;codecs=avc1 or video/webm).
 */
async function exportWithNativeMediaRecorder(params: ExportVideoParams): Promise<ExportResult> {
  const {
    sourceKind,
    demoImage,
    previewVideoUrl,
    fitMode,
    words,
    style,
    duration,
    signal,
    onProgress,
  } = params;

  if (typeof MediaRecorder === 'undefined') {
    throw new Error('Export is not supported in this browser (WebCodecs and MediaRecorder unavailable).');
  }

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

  const hiddenVideo =
    sourceKind === 'upload' && previewVideoUrl
      ? await createSequentialExportVideo(previewVideoUrl)
      : null;

  const targetDuration =
    hiddenVideo && Number.isFinite(hiddenVideo.duration) && hiddenVideo.duration > 0
      ? hiddenVideo.duration
      : Math.max(0.1, duration);

  const mimeCandidates = [
    'video/mp4;codecs=avc1',
    'video/mp4',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  const preferredMime =
    mimeCandidates.find((m) => {
      try {
        return MediaRecorder.isTypeSupported(m);
      } catch {
        return false;
      }
    }) ?? 'video/webm';
  const isMp4 = preferredMime.startsWith('video/mp4');

  const stream = canvas.captureStream(EXPORT_FPS);
  let audioCtx: AudioContext | null = null;

  // Capture source audio cleanly via AudioContext.createMediaElementSource without playing through speakers
  if (hiddenVideo) {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        audioCtx = new AudioCtx();
        if (audioCtx.state === 'suspended') {
          await audioCtx.resume().catch(() => {});
        }
        hiddenVideo.muted = false;
        const sourceNode = audioCtx.createMediaElementSource(hiddenVideo);
        const destNode = audioCtx.createMediaStreamDestination();
        sourceNode.connect(destNode);
        const audioTrack = destNode.stream.getAudioTracks()[0];
        if (audioTrack) {
          stream.addTrack(audioTrack);
        }
      }
    } catch {
      hiddenVideo.muted = true;
    }
  }

  const recorder = new MediaRecorder(stream, {
    mimeType: preferredMime,
    videoBitsPerSecond: EXPORT_VIDEO_BITRATE,
  });

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const stopPromise = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: isMp4 ? 'video/mp4' : preferredMime }));
    recorder.onerror = (ev) => {
      const recErr = (ev as unknown as { error?: Error })?.error;
      reject(new Error(`MediaRecorder failed: ${formatExportError(recErr ?? 'unknown')}`));
    };
  });

  try {
    recorder.start(250);
    const startWall = performance.now();

    if (hiddenVideo) {
      try {
        await hiddenVideo.play();
      } catch {
        // Retry muted if browser blocked unmuted programmatic play
        hiddenVideo.muted = true;
        await hiddenVideo.play().catch(() => {});
      }
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let rvfcHandle: number | null = null;
      let rafHandle: number | null = null;
      let safetyTimer: number | null = null;

      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        if (safetyTimer !== null) window.clearTimeout(safetyTimer);
        if (rvfcHandle !== null && hiddenVideo?.cancelVideoFrameCallback) {
          hiddenVideo.cancelVideoFrameCallback(rvfcHandle);
        }
        if (rafHandle !== null) cancelAnimationFrame(rafHandle);
        hiddenVideo?.removeEventListener('ended', onEnded);
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };

      const onAbort = () => finish(new DOMException('Export cancelled', 'AbortError'));
      const onEnded = () => finish();

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      hiddenVideo?.addEventListener('ended', onEnded, { once: true });
      safetyTimer = window.setTimeout(() => finish(), Math.ceil((targetDuration + 15) * 1000));

      const step = (timeSec: number) => {
        if (settled) return;
        if (signal?.aborted) {
          onAbort();
          return;
        }
        const currentSec = Math.max(0, Math.min(targetDuration, timeSec));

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
          currentTime: currentSec,
          duration: targetDuration,
          showSafeZoneGuides: false,
        });

        const pct = Math.min(97, Math.round((currentSec / Math.max(0.1, targetDuration)) * 97));
        onProgress(
          pct,
          'rendering',
          `Encoding 1080p (${currentSec.toFixed(1)}s / ${targetDuration.toFixed(1)}s)`
        );

        if (currentSec >= targetDuration - 0.02 || hiddenVideo?.ended) {
          finish();
          return;
        }

        if (hiddenVideo && typeof hiddenVideo.requestVideoFrameCallback === 'function') {
          rvfcHandle = hiddenVideo.requestVideoFrameCallback((_now, meta) => {
            step(meta?.mediaTime ?? hiddenVideo.currentTime);
          });
        } else {
          rafHandle = requestAnimationFrame(() => {
            step(hiddenVideo ? hiddenVideo.currentTime : (performance.now() - startWall) / 1000);
          });
        }
      };

      if (hiddenVideo && typeof hiddenVideo.requestVideoFrameCallback === 'function') {
        rvfcHandle = hiddenVideo.requestVideoFrameCallback((_now, meta) => {
          step(meta?.mediaTime ?? hiddenVideo.currentTime);
        });
      } else {
        step(0);
      }
    });

    onProgress(99, 'muxing', 'Finalizing video...');
    if (recorder.state !== 'inactive') {
      recorder.stop();
    }
    const blob = await stopPromise;

    return {
      blob,
      filename: isMp4 ? 'captionreel-9x16.mp4' : 'captionreel-9x16.webm',
      engineLabel: `${isMp4 ? 'MP4' : 'WebM'} · ${EXPORT_WIDTH}×${EXPORT_HEIGHT}`,
    };
  } finally {
    overlayCache.dispose();
    if (recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // Ignore stop errors during cleanup
      }
    }
    disposeExportVideo(hiddenVideo);
    stream.getTracks().forEach((t) => t.stop());
    await audioCtx?.close().catch(() => {});
  }
}

export async function exportCaptionedVideo(params: ExportVideoParams): Promise<ExportResult> {
  try {
    return await exportWithWebCodecs(params);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    // Immediate automatic zero-crash fallback to native MediaRecorder on any device error
    return await exportWithNativeMediaRecorder(params);
  }
}
