import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import type { CaptionStyle, CaptionWord, FitMode } from '../types/captions';
import { groupWordsIntoLines } from './captions';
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
    const timer = window.setTimeout(() => reject(new Error('Timed out loading video for export.')), 15000);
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

async function selectWebCodecsVideoConfig(
  width: number,
  height: number,
  fps: number
): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return null;
  }

  // Prefer hardware GPU acceleration + realtime latency for rapid mobile/desktop encoding
  // at full 1080x1920 resolution and high bitrate.
  const candidates: VideoEncoderConfig[] = [
    {
      codec: 'avc1.4d002a', // Main Profile Level 4.2 (1080p30/60)
      width,
      height,
      bitrate: EXPORT_VIDEO_BITRATE,
      framerate: fps,
      hardwareAcceleration: 'prefer-hardware',
      latencyMode: 'realtime',
    },
    {
      codec: 'avc1.420028', // Baseline Profile Level 4.0
      width,
      height,
      bitrate: EXPORT_VIDEO_BITRATE,
      framerate: fps,
      hardwareAcceleration: 'prefer-hardware',
      latencyMode: 'realtime',
    },
    {
      codec: 'avc1.4d002a',
      width,
      height,
      bitrate: EXPORT_VIDEO_BITRATE,
      framerate: fps,
      hardwareAcceleration: 'no-preference',
      latencyMode: 'realtime',
    },
    {
      codec: 'avc1.420028',
      width,
      height,
      bitrate: EXPORT_VIDEO_BITRATE,
      framerate: fps,
      hardwareAcceleration: 'no-preference',
      latencyMode: 'realtime',
    },
    {
      codec: 'avc1.420028',
      width,
      height,
      bitrate: EXPORT_VIDEO_BITRATE,
      framerate: fps,
    },
  ];

  for (const cfg of candidates) {
    try {
      const support = await VideoEncoder.isConfigSupported(cfg);
      if (support.supported) {
        return support.config ?? cfg;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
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

  const audioEncoder = new AudioEncoder({
    output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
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

    await audioEncoder.flush();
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
    video.currentTime = Math.min(Math.max(0, timeSec), Math.max(0, (video.duration || timeSec) - 0.01));
  });
}

/**
 * Fast hardware-accelerated WebCodecs export pipeline.
 * - Full 1080x1920 resolution (8 Mbps H.264) & original audio quality (up to 192 kbps AAC).
 * - Uses sequential `requestVideoFrameCallback` playback instead of slow per-frame `currentTime` seeking.
 * - Reuses an offscreen `CaptionOverlayCache` so typography only redraws when active word/style changes.
 */
async function exportWithWebCodecs(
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
  canvas.width = CANVAS_WIDTH;
  canvas.height = CANVAS_HEIGHT;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Could not initialize 2D export canvas.');

  const overlayCache = new CaptionOverlayCache(CANVAS_WIDTH, CANVAS_HEIGHT);
  const effectiveWordsPerLine = style.presetId === 'oneword' ? 1 : style.wordsPerLine;
  const preGroupedLines = groupWordsIntoLines(words, effectiveWordsPerLine);

  // Load video and decode original audio concurrently to shave startup latency
  const [hiddenVideo, audioBuffer] = await Promise.all([
    sourceKind === 'upload' && previewVideoUrl ? loadHiddenVideo(previewVideoUrl) : Promise.resolve(null),
    sourceKind === 'upload' && videoFile ? decodeOriginalAudio(videoFile) : Promise.resolve(null),
  ]);

  const audioConfig = audioBuffer ? await selectAudioEncoderConfig(audioBuffer) : null;
  const hasAudio = Boolean(audioConfig && audioBuffer);

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width: CANVAS_WIDTH,
      height: CANVAS_HEIGHT,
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
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => {
      encoderError = err instanceof Error ? err : new Error(String(err));
    },
  });
  videoEncoder.configure(videoConfig);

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

          // Safety cap in case a browser omits the final ended event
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
              sourceWidth: hiddenVideo.videoWidth || CANVAS_WIDTH,
              sourceHeight: hiddenVideo.videoHeight || CANVAS_HEIGHT,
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

            // Skip enqueuing if GPU queue is momentarily backed up to preserve memory
            if (videoEncoder.encodeQueueSize < 16) {
              encodeCurrentCanvas(clamped);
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
            sourceWidth: hiddenVideo.videoWidth || CANVAS_WIDTH,
            sourceHeight: hiddenVideo.videoHeight || CANVAS_HEIGHT,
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
      // Demo still poster: render straight into hardware encoder at maximum speed (faster than real time)
      const totalFrames = Math.max(1, Math.round(duration * EXPORT_FPS));
      for (let i = 0; i < totalFrames; i++) {
        if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
        if (encoderError) throw encoderError;

        const timeSec = i / EXPORT_FPS;
        renderCaptionFrame({
          ctx,
          source: demoImage,
          sourceWidth: demoImage?.naturalWidth || CANVAS_WIDTH,
          sourceHeight: demoImage?.naturalHeight || CANVAS_HEIGHT,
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

    await videoEncoder.flush();
    if (encoderError) throw encoderError;
    videoEncoder.close();

    if (hasAudio && audioBuffer && audioConfig) {
      onProgress(89, 'muxing', 'Adding original quality audio...');
      await encodeAudioTrack(muxer, audioBuffer, audioConfig, signal);
    }

    onProgress(97, 'muxing', 'Finalizing watermark-free MP4...');
    muxer.finalize();
    const blob = new Blob([target.buffer], { type: 'video/mp4' });

    return {
      blob,
      filename: 'captionreel-9x16.mp4',
      engineLabel: `H.264 MP4 · 1080×1920${
        videoConfig.hardwareAcceleration === 'prefer-hardware' ? ' · GPU' : ''
      }`,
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
 * Fallback export pipeline: records exact 1080x1920 canvas frames (with cached caption overlay
 * and sequential requestVideoFrameCallback playback) to WebM at 8 Mbps, then muxes to H.264/AAC MP4.
 */
async function exportWithMediaRecorderAndFfmpeg(params: ExportVideoParams): Promise<ExportResult> {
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
  canvas.width = CANVAS_WIDTH;
  canvas.height = CANVAS_HEIGHT;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Could not initialize 2D export canvas.');

  const overlayCache = new CaptionOverlayCache(CANVAS_WIDTH, CANVAS_HEIGHT);
  const effectiveWordsPerLine = style.presetId === 'oneword' ? 1 : style.wordsPerLine;
  const preGroupedLines = groupWordsIntoLines(words, effectiveWordsPerLine);

  let hiddenVideo: VideoWithRVFC | null = null;
  if (sourceKind === 'upload' && previewVideoUrl) {
    hiddenVideo = await loadHiddenVideo(previewVideoUrl);
    hiddenVideo.currentTime = 0;
  }

  const stream = canvas.captureStream(EXPORT_FPS);
  const preferredMime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
    ? 'video/webm;codecs=vp9'
    : MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
    ? 'video/webm;codecs=vp8'
    : 'video/webm';

  const recorder = new MediaRecorder(stream, {
    mimeType: preferredMime,
    videoBitsPerSecond: EXPORT_VIDEO_BITRATE,
  });

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const stopPromise = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: preferredMime }));
    recorder.onerror = () => reject(new Error('Canvas recording failed.'));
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
              ? demoImage?.naturalWidth || CANVAS_WIDTH
              : hiddenVideo?.videoWidth || CANVAS_WIDTH,
          sourceHeight:
            sourceKind === 'demo'
              ? demoImage?.naturalHeight || CANVAS_HEIGHT
              : hiddenVideo?.videoHeight || CANVAS_HEIGHT,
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

        const pct = Math.round((clamped / Math.max(0.1, duration)) * 78);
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
    const webmBlob = await stopPromise;
    onProgress(84, 'muxing', 'Finalizing full 1080p H.264 MP4...');

    const form = new FormData();
    form.append('video', webmBlob, 'rendered.webm');
    if (sourceKind === 'upload' && videoFile) {
      form.append('audio', videoFile, videoFile.name);
    }

    const res = await fetch('/api/remux-mp4', {
      method: 'POST',
      body: form,
      signal,
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'MP4 conversion failed.');
    }

    const mp4Blob = await res.blob();
    return {
      blob: mp4Blob,
      filename: 'captionreel-9x16.mp4',
      engineLabel: 'H.264 MP4 · 1080×1920',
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

  const videoConfig = await selectWebCodecsVideoConfig(CANVAS_WIDTH, CANVAS_HEIGHT, EXPORT_FPS);
  if (videoConfig) {
    try {
      return await exportWithWebCodecs(params, videoConfig);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      // Fall through to reliable MediaRecorder + ffmpeg H.264 MP4 pipeline
    }
  }

  return exportWithMediaRecorderAndFfmpeg(params);
}
