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

const EXPORT_WIDTH = ensureEvenDimension(CANVAS_WIDTH); // 1080 (strictly even)
const EXPORT_HEIGHT = ensureEvenDimension(CANVAS_HEIGHT); // 1920 (strictly even)
const EXPORT_VIDEO_BITRATE = 8_000_000; // Full crisp 1080x1920 quality (8 Mbps)
const EXPORT_FPS = 30;

type VideoWithRVFC = HTMLVideoElement & {
  requestVideoFrameCallback?: (
    callback: (now: number, metadata: { mediaTime: number }) => void
  ) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

async function loadHiddenVideo(src: string): Promise<VideoWithRVFC> {
  const video = document.createElement('video') as VideoWithRVFC;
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
 * Queries VideoEncoder.isConfigSupported() across compatible H.264 profiles/levels
 * using latencyMode: "quality", returning all supported configs in priority order
 * (prefer-hardware -> no-preference -> prefer-software -> bare fallback).
 */
async function getSupportedWebCodecsConfigs(
  width: number,
  height: number,
  fps: number
): Promise<{ configs: VideoEncoderConfig[]; probeErrors: string[] }> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return {
      configs: [],
      probeErrors: ['WebCodecs VideoEncoder is not available in this browser.'],
    };
  }

  const candidates = buildVideoEncoderConfigs(width, height, fps, EXPORT_VIDEO_BITRATE);
  const supported: VideoEncoderConfig[] = [];
  const seenKeys = new Set<string>();
  const probeErrors: string[] = [];

  for (const cfg of candidates) {
    try {
      const result = await VideoEncoder.isConfigSupported(cfg);
      if (result.supported) {
        const finalCfg: VideoEncoderConfig = {
          ...(result.config ?? cfg),
          width: ensureEvenDimension((result.config ?? cfg).width),
          height: ensureEvenDimension((result.config ?? cfg).height),
        };
        const dedupeKey = `${finalCfg.codec}|${finalCfg.hardwareAcceleration ?? 'default'}|${finalCfg.latencyMode ?? 'default'}`;
        if (!seenKeys.has(dedupeKey)) {
          seenKeys.add(dedupeKey);
          supported.push(finalCfg);
        }
      }
    } catch (err) {
      probeErrors.push(
        `${cfg.codec}/${cfg.hardwareAcceleration ?? 'default'}: ${formatExportError(err)}`
      );
    }
  }

  return { configs: supported, probeErrors };
}

async function selectAudioEncoderConfig(
  audioBuffer: AudioBuffer
): Promise<AudioEncoderConfig | null> {
  if (typeof AudioEncoder === 'undefined') return null;
  const channels = Math.min(2, audioBuffer.numberOfChannels);
  const candidates: AudioEncoderConfig[] = [
    {
      codec: 'mp4a.40.2',
      numberOfChannels: channels,
      sampleRate: audioBuffer.sampleRate,
      bitrate: 192_000, // Full transparent original stereo quality
    },
    {
      codec: 'mp4a.40.2',
      numberOfChannels: channels,
      sampleRate: audioBuffer.sampleRate,
      bitrate: 128_000,
    },
  ];
  for (const cfg of candidates) {
    try {
      const support = await AudioEncoder.isConfigSupported(cfg);
      if (support.supported) {
        return support.config ?? cfg;
      }
    } catch {
      // Try fallback bitrate
    }
  }
  return null;
}

async function encodeAudioTrack(
  muxer: Muxer<ArrayBufferTarget>,
  audioBuffer: AudioBuffer,
  audioConfig: AudioEncoderConfig,
  signal?: AbortSignal
): Promise<void> {
  const channels = audioConfig.numberOfChannels;
  let encoderError: Error | null = null;
  let emittedAudioChunks = 0;

  const audioEncoder = new AudioEncoder({
    output: (chunk, meta) => {
      emittedAudioChunks++;
      muxer.addAudioChunk(chunk, meta);
    },
    error: (err) => {
      encoderError = err instanceof Error ? err : new Error(String(err));
    },
  });
  audioEncoder.configure(audioConfig);

  try {
    const chunkSize = 1024;
    const totalSamples = audioBuffer.length;
    for (let offset = 0; offset < totalSamples; offset += chunkSize) {
      if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
      if (encoderError) throw encoderError;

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
        await new Promise<void>((r) => setTimeout(r, 4));
      }
    }

    try {
      await withTimeout(audioEncoder.flush(), 8000, 'Audio encoder flush');
    } catch (flushErr) {
      // If chunks were already muxed, proceed to finalize instead of hanging forever
      if (emittedAudioChunks === 0) throw flushErr;
    }
    if (encoderError) throw encoderError;
  } finally {
    if (audioEncoder.state !== 'closed') {
      audioEncoder.close();
    }
  }
}

/**
 * Last-resort per-frame seek loop used only if sequential playback is blocked by browser policies.
 */
async function waitForVideoSeek(video: HTMLVideoElement, timeSec: number): Promise<void> {
  if (Math.abs(video.currentTime - timeSec) < 0.008) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup();
      resolve();
    }, 2000);

    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Failed to seek video frame during export.'));
    };
    const cleanup = () => {
      window.clearTimeout(timeout);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
    };
    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    video.currentTime = Math.min(
      Math.max(0, timeSec),
      Math.max(0, (video.duration || timeSec) - 0.01)
    );
  });
}

/**
 * Fast WebCodecs H.264 + AAC export pipeline.
 * - Full even 1080x1920 resolution (8 Mbps H.264) & original audio quality (up to 192 kbps AAC).
 * - Uses sequential `requestVideoFrameCallback` playback instead of slow per-frame `currentTime` seeking.
 * - Reuses an offscreen `CaptionOverlayCache` so typography only redraws when active word/style changes.
 */
async function exportWithWebCodecsConfig(
  params: ExportVideoParams,
  videoConfig: VideoEncoderConfig
): Promise<ExportResult> {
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

  const canvas = document.createElement('canvas');
  canvas.width = EXPORT_WIDTH;
  canvas.height = EXPORT_HEIGHT;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Could not initialize 2D export canvas.');

  const overlayCache = new CaptionOverlayCache(EXPORT_WIDTH, EXPORT_HEIGHT);
  const effectiveWordsPerLine = style.presetId === 'oneword' ? 1 : style.wordsPerLine;
  const preGroupedLines = groupWordsIntoLines(words, effectiveWordsPerLine);

  // Load video and decode original audio concurrently to shave startup latency
  const [hiddenVideo, audioBuffer] = await Promise.all([
    sourceKind === 'upload' && previewVideoUrl
      ? loadHiddenVideo(previewVideoUrl)
      : Promise.resolve(null),
    sourceKind === 'upload' && videoFile ? decodeOriginalAudio(videoFile) : Promise.resolve(null),
  ]);

  const audioConfig = audioBuffer ? await selectAudioEncoderConfig(audioBuffer) : null;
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

  let encoderError: Error | null = null;
  let emittedVideoChunks = 0;
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      emittedVideoChunks++;
      muxer.addVideoChunk(chunk, meta);
    },
    error: (err) => {
      encoderError = err instanceof Error ? err : new Error(String(err));
    },
  });

  try {
    videoEncoder.configure({
      ...videoConfig,
      width: EXPORT_WIDTH,
      height: EXPORT_HEIGHT,
    });
  } catch (err) {
    overlayCache.dispose();
    if (videoEncoder.state !== 'closed') videoEncoder.close();
    hiddenVideo?.pause();
    hiddenVideo?.removeAttribute('src');
    throw err;
  }

  const maxVideoPct = hasAudio ? 84 : 94;
  let lastTimestampUs = -1;
  let frameIndex = 0;
  let lastKeyFrameTime = -Infinity;

  const encodeCurrentCanvas = (timeSec: number, frameDurationSec?: number) => {
    const rawUs = Math.round(timeSec * 1_000_000);
    const timestamp = rawUs > lastTimestampUs ? rawUs : lastTimestampUs + 1;
    lastTimestampUs = timestamp;

    const frame = new VideoFrame(canvas, {
      timestamp,
      ...(frameDurationSec ? { duration: Math.round(frameDurationSec * 1_000_000) } : {}),
    });

    const isKeyFrame = frameIndex === 0 || timeSec - lastKeyFrameTime >= 2;
    if (isKeyFrame) lastKeyFrameTime = timeSec;

    videoEncoder.encode(frame, { keyFrame: isKeyFrame });
    frame.close();
    frameIndex++;
  };

  try {
    if (hiddenVideo) {
      hiddenVideo.currentTime = 0;
      const targetDuration =
        Number.isFinite(hiddenVideo.duration) && hiddenVideo.duration > 0
          ? hiddenVideo.duration
          : duration;

      let playbackStarted = false;
      try {
        await hiddenVideo.play();
        playbackStarted = true;
      } catch {
        playbackStarted = false;
      }

      if (playbackStarted) {
        // Fast sequential hardware-decoded frame pipeline via requestVideoFrameCallback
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
            hiddenVideo.removeEventListener('error', onVideoErr);
            signal?.removeEventListener('abort', onAbort);
            if (err) reject(err);
            else resolve();
          };

          const onAbort = () => finish(new DOMException('Export cancelled', 'AbortError'));
          const onEnded = () => finish();
          const onVideoErr = () => finish(new Error('Video playback failed during export.'));

          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
          hiddenVideo.addEventListener('ended', onEnded, { once: true });
          hiddenVideo.addEventListener('error', onVideoErr, { once: true });

          safetyTimer = window.setTimeout(() => finish(), Math.ceil((targetDuration + 12) * 1000));

          const processFrame = (mediaTime: number) => {
            if (settled) return;
            if (encoderError) {
              finish(encoderError);
              return;
            }
            if (signal?.aborted) {
              onAbort();
              return;
            }

            const clamped = Math.max(0, Math.min(targetDuration, mediaTime));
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
              currentTime: clamped,
              duration: targetDuration,
              showSafeZoneGuides: false, // STRICTLY off during export
            });

            if (videoEncoder.encodeQueueSize < 16) {
              try {
                encodeCurrentCanvas(clamped);
              } catch (encodeErr) {
                finish(encodeErr);
                return;
              }
            }

            if (frameIndex % 3 === 0 || clamped >= targetDuration - 0.04) {
              const pct = Math.min(
                maxVideoPct,
                Math.round((clamped / Math.max(0.1, targetDuration)) * maxVideoPct)
              );
              onProgress(
                pct,
                'rendering',
                `Encoding 1080p (${clamped.toFixed(1)}s / ${targetDuration.toFixed(1)}s)`
              );
            }

            if (hiddenVideo.ended || clamped >= targetDuration - 0.015) {
              finish();
              return;
            }
            scheduleNext();
          };

          const scheduleNext = () => {
            if (settled) return;
            if (typeof hiddenVideo.requestVideoFrameCallback === 'function') {
              rvfcHandle = hiddenVideo.requestVideoFrameCallback((_now, meta) => {
                processFrame(meta.mediaTime);
              });
            } else {
              rafHandle = requestAnimationFrame(() => {
                processFrame(hiddenVideo.currentTime);
              });
            }
          };

          scheduleNext();
        });
      } else {
        // Fallback only if autoplay/play() was denied
        const totalFrames = Math.max(1, Math.round(targetDuration * EXPORT_FPS));
        for (let i = 0; i < totalFrames; i++) {
          if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
          if (encoderError) throw encoderError;
          const timeSec = i / EXPORT_FPS;
          await waitForVideoSeek(hiddenVideo, timeSec);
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
            currentTime: timeSec,
            duration: targetDuration,
            showSafeZoneGuides: false,
          });
          encodeCurrentCanvas(timeSec, 1 / EXPORT_FPS);
          if (videoEncoder.encodeQueueSize > 8) {
            await new Promise<void>((r) => setTimeout(r, 6));
          }
          if (i % 3 === 0 || i === totalFrames - 1) {
            const pct = Math.round(((i + 1) / totalFrames) * maxVideoPct);
            onProgress(pct, 'rendering', `Encoding frame ${i + 1} / ${totalFrames}`);
          }
        }
      }
    } else {
      // Demo still poster: render straight into encoder at maximum speed
      const totalFrames = Math.max(1, Math.round(duration * EXPORT_FPS));
      for (let i = 0; i < totalFrames; i++) {
        if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
        if (encoderError) throw encoderError;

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
          duration,
          showSafeZoneGuides: false,
        });

        encodeCurrentCanvas(timeSec, 1 / EXPORT_FPS);

        if (videoEncoder.encodeQueueSize > 10) {
          await new Promise<void>((r) => setTimeout(r, 4));
        }

        if (i % 4 === 0 || i === totalFrames - 1) {
          const pct = Math.round(((i + 1) / totalFrames) * maxVideoPct);
          onProgress(pct, 'rendering', `Encoding 1080p frame ${i + 1} / ${totalFrames}`);
        }
      }
    }

    if (frameIndex === 0) {
      throw new Error('No video frames were decoded during export.');
    }

    try {
      await withTimeout(videoEncoder.flush(), 10_000, 'Video encoder flush');
    } catch (flushErr) {
      // Only proceed if at least one encoded video chunk reached mp4-muxer
      if (emittedVideoChunks === 0) throw flushErr;
    }
    if (encoderError) throw encoderError;
    if (videoEncoder.state !== 'closed') {
      videoEncoder.close();
    }

    if (emittedVideoChunks === 0) {
      throw new Error('Video encoder produced no output chunks.');
    }

    if (hasAudio && audioBuffer && audioConfig) {
      onProgress(89, 'muxing', 'Adding original quality audio...');
      await encodeAudioTrack(muxer, audioBuffer, audioConfig, signal);
    }

    onProgress(97, 'muxing', 'Finalizing watermark-free MP4...');
    // Yield one macrotask so the browser paints 97% cleanly before synchronous ArrayBufferTarget finalization
    await new Promise<void>((r) => setTimeout(r, 0));
    muxer.finalize();
    const blob = new Blob([target.buffer], { type: 'video/mp4' });

    const modeBadge =
      videoConfig.hardwareAcceleration === 'prefer-hardware'
        ? ' · GPU'
        : videoConfig.hardwareAcceleration === 'prefer-software'
        ? ' · SW'
        : '';

    return {
      blob,
      filename: 'captionreel-9x16.mp4',
      engineLabel: `H.264 MP4 · ${EXPORT_WIDTH}×${EXPORT_HEIGHT}${modeBadge}`,
    };
  } finally {
    overlayCache.dispose();
    if (videoEncoder.state !== 'closed') {
      videoEncoder.close();
    }
    hiddenVideo?.pause();
    hiddenVideo?.removeAttribute('src');
  }
}

/**
 * Fallback export pipeline when WebCodecs cannot encode H.264 on a device:
 * 1. Tries native browser MediaRecorder MP4 recording directly (zero server upload needed).
 * 2. Otherwise saves the recorded WebM locally in the browser — never uploads to a backend endpoint.
 * Surfaces the exact underlying error message from WebCodecs if MediaRecorder is unavailable.
 */
async function exportWithMediaRecorderFallback(
  params: ExportVideoParams,
  webCodecsFailureSummary: string
): Promise<ExportResult> {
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
    throw new Error(
      `Export unavailable in this browser. WebCodecs: ${webCodecsFailureSummary}`
    );
  }

  const canvas = document.createElement('canvas');
  canvas.width = EXPORT_WIDTH;
  canvas.height = EXPORT_HEIGHT;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Could not initialize 2D export canvas.');

  const overlayCache = new CaptionOverlayCache(EXPORT_WIDTH, EXPORT_HEIGHT);
  const effectiveWordsPerLine = style.presetId === 'oneword' ? 1 : style.wordsPerLine;
  const preGroupedLines = groupWordsIntoLines(words, effectiveWordsPerLine);

  let hiddenVideo: VideoWithRVFC | null = null;
  if (sourceKind === 'upload' && previewVideoUrl) {
    hiddenVideo = await loadHiddenVideo(previewVideoUrl);
    hiddenVideo.currentTime = 0;
  }

  const mimeCandidates = [
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4;codecs=avc1',
    'video/mp4',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  const preferredMime =
    mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? 'video/webm';
  const isNativeMp4 = preferredMime.startsWith('video/mp4');

  const stream = canvas.captureStream(EXPORT_FPS);
  // Preserve original audio track inside MediaRecorder when recording native MP4 directly
  if (isNativeMp4 && hiddenVideo) {
    try {
      const cap = (hiddenVideo as unknown as { captureStream?: () => MediaStream }).captureStream?.();
      const audioTrack = cap?.getAudioTracks?.()?.[0];
      if (audioTrack) {
        hiddenVideo.muted = false;
        stream.addTrack(audioTrack);
      }
    } catch {
      // Continue silently with video stream if browser blocks audio captureStream
    }
  }

  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, {
      mimeType: preferredMime,
      videoBitsPerSecond: EXPORT_VIDEO_BITRATE,
    });
  } catch (err) {
    overlayCache.dispose();
    hiddenVideo?.pause();
    hiddenVideo?.removeAttribute('src');
    stream.getTracks().forEach((t) => t.stop());
    throw new Error(
      `WebCodecs failed (${webCodecsFailureSummary}); MediaRecorder failed (${formatExportError(err)})`
    );
  }

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const stopPromise = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: preferredMime }));
    recorder.onerror = (e) => {
      const recErr = (e as unknown as { error?: Error })?.error;
      reject(new Error(`Canvas recording failed: ${formatExportError(recErr ?? 'unknown')}`));
    };
  });

  recorder.start(250);
  const startWall = performance.now();

  try {
    if (hiddenVideo) {
      await hiddenVideo.play().catch(() => {});
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      const renderTick = (timeSec: number) => {
        if (settled) return;
        if (signal?.aborted) {
          recorder.stop();
          finish(new DOMException('Export cancelled', 'AbortError'));
          return;
        }
        const clamped = Math.min(duration, Math.max(0, timeSec));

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
          currentTime: clamped,
          duration,
          showSafeZoneGuides: false,
        });

        const pct = Math.round((clamped / Math.max(0.1, duration)) * (isNativeMp4 ? 95 : 78));
        onProgress(
          pct,
          'rendering',
          `Recording 1080p (${clamped.toFixed(1)}s / ${duration.toFixed(1)}s)`
        );

        if (timeSec >= duration || (hiddenVideo && hiddenVideo.ended)) {
          finish();
          return;
        }

        if (hiddenVideo && typeof hiddenVideo.requestVideoFrameCallback === 'function') {
          hiddenVideo.requestVideoFrameCallback((_now, meta) => renderTick(meta.mediaTime));
        } else {
          requestAnimationFrame(() => renderTick((performance.now() - startWall) / 1000));
        }
      };

      if (hiddenVideo && typeof hiddenVideo.requestVideoFrameCallback === 'function') {
        hiddenVideo.requestVideoFrameCallback((_now, meta) => renderTick(meta.mediaTime));
      } else {
        renderTick(0);
      }
    });

    recorder.stop();
    const recordedBlob = await stopPromise;

    onProgress(97, 'muxing', 'Finalizing local video file...');
    await new Promise<void>((r) => setTimeout(r, 0));

    // Strictly 100% client-side finalization — NEVER uploads video to /api/remux-mp4
    if (isNativeMp4) {
      return {
        blob: new Blob([recordedBlob], { type: 'video/mp4' }),
        filename: 'captionreel-9x16.mp4',
        engineLabel: `MP4 · ${EXPORT_WIDTH}×${EXPORT_HEIGHT} · Local`,
      };
    }

    return {
      blob: recordedBlob,
      filename: 'captionreel-9x16.webm',
      engineLabel: `WebM · ${EXPORT_WIDTH}×${EXPORT_HEIGHT} · Local`,
    };
  } finally {
    overlayCache.dispose();
    hiddenVideo?.pause();
    hiddenVideo?.removeAttribute('src');
    stream.getTracks().forEach((t) => t.stop());
  }
}

export async function exportCaptionedVideo(params: ExportVideoParams): Promise<ExportResult> {
  await document.fonts?.ready;
  params.onProgress(3, 'preparing', 'Preparing 1080×1920 export...');

  const { configs, probeErrors } = await getSupportedWebCodecsConfigs(
    EXPORT_WIDTH,
    EXPORT_HEIGHT,
    EXPORT_FPS
  );

  const attemptErrors: string[] = [...probeErrors];

  // Try each supported WebCodecs config in priority order (prefer-hardware -> no-preference -> prefer-software)
  for (const cfg of configs) {
    try {
      return await exportWithWebCodecsConfig(params, cfg);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      attemptErrors.push(
        `${cfg.codec}/${cfg.hardwareAcceleration ?? 'default'}: ${formatExportError(err)}`
      );
    }
  }

  const webCodecsSummary =
    attemptErrors.length > 0
      ? attemptErrors[attemptErrors.length - 1]
      : 'No supported H.264 WebCodecs profile found for 1080×1920.';

  return exportWithMediaRecorderFallback(params, webCodecsSummary);
}
