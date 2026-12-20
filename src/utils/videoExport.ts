import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import type { CaptionStyle, CaptionWord, FitMode } from '../types/captions';
import { CANVAS_HEIGHT, CANVAS_WIDTH } from './presets';
import { renderCaptionFrame } from './canvasRenderer';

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

async function waitForVideoSeek(video: HTMLVideoElement, timeSec: number): Promise<void> {
  if (Math.abs(video.currentTime - timeSec) < 0.008) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup();
      resolve();
    }, 3000);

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

async function loadHiddenVideo(src: string): Promise<HTMLVideoElement> {
  const video = document.createElement('video');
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

async function checkWebCodecsH264Support(width: number, height: number, fps: number): Promise<boolean> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return false;
  }
  try {
    const support = await VideoEncoder.isConfigSupported({
      codec: 'avc1.420028',
      width,
      height,
      bitrate: 5_500_000,
      framerate: fps,
    });
    return Boolean(support.supported);
  } catch {
    return false;
  }
}

async function exportWithWebCodecs(params: ExportVideoParams): Promise<ExportResult> {
  const { sourceKind, videoFile, demoImage, previewVideoUrl, fitMode, words, style, duration, signal, onProgress } = params;
  const fps = 30;
  const totalFrames = Math.max(1, Math.round(duration * fps));
  const canvas = document.createElement('canvas');
  canvas.width = CANVAS_WIDTH;
  canvas.height = CANVAS_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not initialize 2D export canvas.');

  let hiddenVideo: HTMLVideoElement | null = null;
  let audioBuffer: AudioBuffer | null = null;

  if (sourceKind === 'upload' && previewVideoUrl) {
    hiddenVideo = await loadHiddenVideo(previewVideoUrl);
  }

  // Decode original audio track if available and AudioEncoder is supported
  const canEncodeAudio =
    typeof AudioEncoder !== 'undefined' &&
    typeof AudioData !== 'undefined' &&
    sourceKind === 'upload' &&
    Boolean(videoFile);

  if (canEncodeAudio && videoFile) {
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const actx = new AudioCtx();
      const raw = await videoFile.arrayBuffer();
      audioBuffer = await actx.decodeAudioData(raw.slice(0));
      await actx.close().catch(() => {});
    } catch {
      audioBuffer = null;
    }
  }

  const audioSupported = audioBuffer
    ? await AudioEncoder.isConfigSupported({
        codec: 'mp4a.40.2',
        numberOfChannels: Math.min(2, audioBuffer.numberOfChannels),
        sampleRate: audioBuffer.sampleRate,
        bitrate: 128_000,
      })
        .then((s) => Boolean(s.supported))
        .catch(() => false)
    : false;

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width: CANVAS_WIDTH,
      height: CANVAS_HEIGHT,
    },
    ...(audioSupported && audioBuffer
      ? {
          audio: {
            codec: 'aac',
            numberOfChannels: Math.min(2, audioBuffer.numberOfChannels),
            sampleRate: audioBuffer.sampleRate,
          },
        }
      : {}),
    fastStart: 'in-memory',
  });

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => {
      throw err;
    },
  });

  videoEncoder.configure({
    codec: 'avc1.420028',
    width: CANVAS_WIDTH,
    height: CANVAS_HEIGHT,
    bitrate: 5_500_000,
    framerate: fps,
  });

  try {
    for (let i = 0; i < totalFrames; i++) {
      if (signal?.aborted) {
        throw new DOMException('Export cancelled', 'AbortError');
      }
      const timeSec = i / fps;
      if (hiddenVideo) {
        await waitForVideoSeek(hiddenVideo, timeSec);
      }

      renderCaptionFrame({
        ctx,
        source: sourceKind === 'demo' ? demoImage : hiddenVideo,
        sourceWidth: sourceKind === 'demo' ? (demoImage?.naturalWidth || CANVAS_WIDTH) : (hiddenVideo?.videoWidth || CANVAS_WIDTH),
        sourceHeight: sourceKind === 'demo' ? (demoImage?.naturalHeight || CANVAS_HEIGHT) : (hiddenVideo?.videoHeight || CANVAS_HEIGHT),
        isDemoPoster: sourceKind === 'demo',
        fitMode,
        words,
        style,
        currentTime: timeSec,
        duration,
        showSafeZoneGuides: false, // STRICTLY off during export
      });

      const frame = new VideoFrame(canvas, {
        timestamp: Math.round(timeSec * 1_000_000),
        duration: Math.round(1_000_000 / fps),
      });
      videoEncoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
      frame.close();

      // Throttle queue for mobile memory safety
      if (videoEncoder.encodeQueueSize > 8) {
        await new Promise<void>((r) => setTimeout(r, 8));
      }

      const pct = Math.round(((i + 1) / totalFrames) * (audioSupported ? 84 : 94));
      if (i % 3 === 0 || i === totalFrames - 1) {
        onProgress(pct, 'rendering', `Rendering frame ${i + 1} / ${totalFrames}`);
      }
    }

    await videoEncoder.flush();
    videoEncoder.close();

    if (audioSupported && audioBuffer) {
      onProgress(88, 'muxing', 'Encoding original audio track...');
      const channels = Math.min(2, audioBuffer.numberOfChannels);
      const audioEncoder = new AudioEncoder({
        output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
        error: (err) => {
          throw err;
        },
      });
      audioEncoder.configure({
        codec: 'mp4a.40.2',
        numberOfChannels: channels,
        sampleRate: audioBuffer.sampleRate,
        bitrate: 128_000,
      });

      const chunkSize = 1024;
      const totalSamples = audioBuffer.length;
      for (let offset = 0; offset < totalSamples; offset += chunkSize) {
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
      }
      await audioEncoder.flush();
      audioEncoder.close();
    }

    onProgress(97, 'muxing', 'Finalizing watermark-free MP4...');
    muxer.finalize();
    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    return {
      blob,
      filename: 'captionreel-9x16.mp4',
      engineLabel: 'H.264 MP4 · 1080×1920',
    };
  } finally {
    if (videoEncoder.state !== 'closed') {
      videoEncoder.close();
    }
    hiddenVideo?.pause();
    hiddenVideo?.removeAttribute('src');
  }
}

/**
 * Fallback export pipeline: records exact 1080x1920 canvas frames to WebM via MediaRecorder,
 * then remuxes/encodes cleanly to standard H.264/AAC .mp4 using server ffmpeg.
 * Guarantees a native Instagram/YouTube-compatible .mp4 even in browsers without WebCodecs H.264.
 */
async function exportWithMediaRecorderAndFfmpeg(params: ExportVideoParams): Promise<ExportResult> {
  const { sourceKind, videoFile, demoImage, previewVideoUrl, fitMode, words, style, duration, signal, onProgress } = params;
  const canvas = document.createElement('canvas');
  canvas.width = CANVAS_WIDTH;
  canvas.height = CANVAS_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not initialize 2D export canvas.');

  let hiddenVideo: HTMLVideoElement | null = null;
  if (sourceKind === 'upload' && previewVideoUrl) {
    hiddenVideo = await loadHiddenVideo(previewVideoUrl);
    hiddenVideo.currentTime = 0;
  }

  const fps = 30;
  const stream = canvas.captureStream(fps);
  const preferredMime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
    ? 'video/webm;codecs=vp9'
    : MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
    ? 'video/webm;codecs=vp8'
    : 'video/webm';

  const recorder = new MediaRecorder(stream, {
    mimeType: preferredMime,
    videoBitsPerSecond: 6_000_000,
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
      const tick = () => {
        if (signal?.aborted) {
          recorder.stop();
          reject(new DOMException('Export cancelled', 'AbortError'));
          return;
        }
        const elapsed = (performance.now() - startWall) / 1000;
        const clamped = Math.min(duration, elapsed);

        renderCaptionFrame({
          ctx,
          source: sourceKind === 'demo' ? demoImage : hiddenVideo,
          sourceWidth: sourceKind === 'demo' ? (demoImage?.naturalWidth || CANVAS_WIDTH) : (hiddenVideo?.videoWidth || CANVAS_WIDTH),
          sourceHeight: sourceKind === 'demo' ? (demoImage?.naturalHeight || CANVAS_HEIGHT) : (hiddenVideo?.videoHeight || CANVAS_HEIGHT),
          isDemoPoster: sourceKind === 'demo',
          fitMode,
          words,
          style,
          currentTime: clamped,
          duration,
          showSafeZoneGuides: false,
        });

        const pct = Math.round((clamped / Math.max(0.1, duration)) * 78);
        onProgress(pct, 'rendering', `Recording captions (${clamped.toFixed(1)}s / ${duration.toFixed(1)}s)`);

        if (elapsed >= duration) {
          resolve();
          return;
        }
        window.setTimeout(tick, Math.round(1000 / fps));
      };
      tick();
    });

    recorder.stop();
    const webmBlob = await stopPromise;
    onProgress(84, 'muxing', 'Converting to mobile-compatible H.264 MP4...');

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
    hiddenVideo?.pause();
    hiddenVideo?.removeAttribute('src');
    stream.getTracks().forEach((t) => t.stop());
  }
}

export async function exportCaptionedVideo(params: ExportVideoParams): Promise<ExportResult> {
  await document.fonts?.ready;
  params.onProgress(3, 'preparing', 'Preparing 1080×1920 canvas...');

  const webCodecsReady = await checkWebCodecsH264Support(CANVAS_WIDTH, CANVAS_HEIGHT, 30);
  if (webCodecsReady) {
    try {
      return await exportWithWebCodecs(params);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      // Fall through to reliable MediaRecorder + ffmpeg H.264 MP4 pipeline
    }
  }

  return exportWithMediaRecorderAndFfmpeg(params);
}
