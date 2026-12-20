import { useEffect, useMemo, useRef } from 'react';
import {
  Play,
  Pause,
  Maximize2,
  Minimize2,
  ShieldCheck,
  Loader2,
  AlertCircle,
  RotateCcw,
} from 'lucide-react';
import type { CaptionStyle, CaptionWord, FitMode } from '../types/captions';
import { CANVAS_HEIGHT, CANVAS_WIDTH } from '../utils/presets';
import { CaptionOverlayCache, renderCaptionFrame } from '../utils/canvasRenderer';
import { formatTimecode, groupWordsIntoLines } from '../utils/captions';

interface PreviewStageProps {
  sourceKind: 'demo' | 'upload';
  videoRef: React.RefObject<HTMLVideoElement | null>;
  demoImage: HTMLImageElement | null;
  words: CaptionWord[];
  style: CaptionStyle;
  fitMode: FitMode;
  onToggleFitMode: () => void;
  showSafeZones: boolean;
  onToggleSafeZones: () => void;
  isPlaying: boolean;
  onTogglePlay: () => void;
  currentTime: number;
  duration: number;
  onSeek: (time: number) => void;
  isTranscribing: boolean;
  transcribeStatus: string;
  isOptimizing: boolean;
  optimizeProgress: number;
  optimizeMessage: string;
  mediaReadyVersion: number;
  mediaError: string | null;
  onResetToDemo: () => void;
}

export function PreviewStage({
  sourceKind,
  videoRef,
  demoImage,
  words,
  style,
  fitMode,
  onToggleFitMode,
  showSafeZones,
  onToggleSafeZones,
  isPlaying,
  onTogglePlay,
  currentTime,
  duration,
  onSeek,
  isTranscribing,
  transcribeStatus,
  isOptimizing,
  optimizeProgress,
  optimizeMessage,
  mediaReadyVersion,
  mediaError,
  onResetToDemo,
}: PreviewStageProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCacheRef = useRef<CaptionOverlayCache | null>(null);

  useEffect(() => {
    const cache = new CaptionOverlayCache(CANVAS_WIDTH, CANVAS_HEIGHT);
    overlayCacheRef.current = cache;
    return () => {
      cache.dispose();
      overlayCacheRef.current = null;
    };
  }, []);

  const preGroupedLines = useMemo(() => {
    const effectiveWordsPerLine = style.presetId === 'oneword' ? 1 : style.wordsPerLine;
    return groupWordsIntoLines(words, effectiveWordsPerLine);
  }, [words, style.presetId, style.wordsPerLine]);

  // Paint frame whenever playback time, style, words, media, or guide overlays change
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const videoEl = videoRef.current;
    const videoReady =
      sourceKind === 'upload' &&
      videoEl &&
      videoEl.readyState >= 2 &&
      videoEl.videoWidth > 0 &&
      videoEl.videoHeight > 0;
    const sourceEl = sourceKind === 'demo' ? demoImage : videoReady ? videoEl : null;
    const sw =
      sourceKind === 'demo'
        ? demoImage?.naturalWidth || CANVAS_WIDTH
        : videoReady && videoEl
        ? videoEl.videoWidth
        : CANVAS_WIDTH;
    const sh =
      sourceKind === 'demo'
        ? demoImage?.naturalHeight || CANVAS_HEIGHT
        : videoReady && videoEl
        ? videoEl.videoHeight
        : CANVAS_HEIGHT;

    renderCaptionFrame({
      ctx,
      source: sourceEl,
      sourceWidth: sw,
      sourceHeight: sh,
      isDemoPoster: sourceKind === 'demo',
      fitMode,
      words,
      preGroupedLines,
      overlayCache: overlayCacheRef.current ?? undefined,
      style,
      currentTime,
      duration,
      showSafeZoneGuides: showSafeZones,
    });
  }, [
    sourceKind,
    videoRef,
    demoImage,
    words,
    preGroupedLines,
    style,
    fitMode,
    currentTime,
    duration,
    showSafeZones,
    mediaReadyVersion,
  ]);

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  return (
    <section
      aria-label="9:16 Video Caption Preview"
      className="flex shrink-0 flex-col items-center justify-center bg-[#09090B] px-3 pt-2.5 pb-2 lg:h-full lg:flex-1 lg:px-8 lg:py-6"
    >
      {/* Locked 9:16 Canvas Frame */}
      <div className="relative flex w-full items-center justify-center">
        <div
          className="relative aspect-[9/16] h-[38dvh] max-h-[340px] min-h-[210px] overflow-hidden rounded-2xl bg-[#111115] shadow-2xl shadow-black/60 ring-1 ring-white/10 lg:h-[calc(100dvh-190px)] lg:max-h-[760px] lg:min-h-[420px]"
          data-testid="preview-frame"
          data-preset={style.presetId}
          data-playing={String(isPlaying)}
        >
          <canvas
            ref={canvasRef}
            width={CANVAS_WIDTH}
            height={CANVAS_HEIGHT}
            data-testid="caption-canvas"
            className="h-full w-full block"
          />

          {/* Tap preview canvas to play/pause */}
          <button
            type="button"
            onClick={onTogglePlay}
            aria-label={isPlaying ? 'Pause video preview' : 'Play video preview'}
            className="group absolute inset-0 flex cursor-pointer items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#D4F82A]"
          >
            <span
              className={`flex h-14 w-14 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-md transition-all duration-150 ${
                isPlaying
                  ? 'opacity-0 scale-90 group-hover:opacity-100 group-hover:scale-100'
                  : 'opacity-100 scale-100 ring-1 ring-white/25'
              }`}
            >
              {isPlaying ? (
                <Pause className="h-6 w-6 fill-current" aria-hidden="true" />
              ) : (
                <Play className="h-6 w-6 translate-x-0.5 fill-current" aria-hidden="true" />
              )}
            </span>
          </button>

          {/* Automatic ffmpeg.wasm video format optimization overlay */}
          {isOptimizing && (
            <div
              role="status"
              aria-live="polite"
              data-testid="optimizing-overlay"
              className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-black/82 px-5 text-center backdrop-blur-sm"
            >
              <Loader2 className="h-7 w-7 animate-spin text-[#D4F82A]" aria-hidden="true" />
              <div className="w-full max-w-[200px] space-y-2">
                <p className="text-sm font-semibold text-white">Optimizing video format...</p>
                <p className="text-[11px] text-[#A1A1AA]">{optimizeMessage}</p>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/15">
                  <div
                    className="h-full rounded-full bg-[#D4F82A] transition-all duration-200"
                    style={{ width: `${Math.max(4, optimizeProgress)}%` }}
                  />
                </div>
                <p className="font-mono-tabular text-[11px] font-semibold text-[#D4F82A]">
                  {optimizeProgress}%
                </p>
              </div>
            </div>
          )}

          {/* Transcription in-progress overlay */}
          {isTranscribing && !isOptimizing && (
            <div
              role="status"
              aria-live="polite"
              className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/75 px-4 text-center backdrop-blur-sm"
            >
              <Loader2 className="h-7 w-7 animate-spin text-[#D4F82A]" aria-hidden="true" />
              <div className="space-y-1">
                <p className="text-sm font-semibold text-white">Transcribing audio</p>
                <p className="text-xs text-[#A1A1AA]">{transcribeStatus}</p>
              </div>
            </div>
          )}

          {/* Media error overlay */}
          {mediaError && !isTranscribing && !isOptimizing && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/85 px-4 text-center backdrop-blur-sm">
              <AlertCircle className="h-7 w-7 text-rose-400" aria-hidden="true" />
              <p className="text-xs leading-relaxed text-zinc-200">{mediaError}</p>
              <button
                type="button"
                onClick={onResetToDemo}
                className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/20"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Restore Sample Clip</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Compact transport & quick toggles bar */}
      <div className="mt-2.5 flex w-full max-w-[380px] flex-col gap-1.5 lg:mt-4 lg:max-w-[440px]">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onTogglePlay}
            aria-label={isPlaying ? 'Pause' : 'Play'}
            className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-[#1A1A20] text-[#FAFAFA] ring-1 ring-white/10 transition-colors hover:bg-[#25252e] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D4F82A]"
          >
            {isPlaying ? (
              <Pause className="h-4 w-4 fill-current" aria-hidden="true" />
            ) : (
              <Play className="h-4 w-4 translate-x-0.5 fill-current" aria-hidden="true" />
            )}
          </button>

          <div className="relative flex flex-1 items-center">
            <label htmlFor="video-scrubber" className="sr-only">
              Seek playback timeline
            </label>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute right-0 left-0 h-1 overflow-hidden rounded-full bg-white/20"
            >
              <div
                className="h-full rounded-full bg-[#D4F82A]"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <input
              id="video-scrubber"
              type="range"
              min={0}
              max={Math.max(0.1, duration)}
              step={0.02}
              value={Math.min(currentTime, duration)}
              onChange={(e) => onSeek(Number(e.target.value))}
              className="scrub-slider relative z-10"
              aria-valuetext={`${formatTimecode(currentTime)} of ${formatTimecode(duration)}`}
            />
          </div>

          <span className="font-mono-tabular shrink-0 text-[11px] text-[#A1A1AA]">
            {formatTimecode(currentTime)} / {formatTimecode(duration)}
          </span>
        </div>

        {/* Preview-only toggles (never baked into exported video) */}
        <div className="flex items-center justify-between gap-2 text-xs">
          <button
            type="button"
            onClick={onToggleSafeZones}
            aria-pressed={showSafeZones}
            className={`inline-flex min-h-[34px] cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D4F82A] ${
              showSafeZones
                ? 'bg-[#D4F82A]/15 text-[#D4F82A] ring-1 ring-[#D4F82A]/40'
                : 'bg-[#15151A] text-[#A1A1AA] hover:text-white'
            }`}
          >
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Safe Zone</span>
          </button>

          <button
            type="button"
            onClick={onToggleFitMode}
            className="inline-flex min-h-[34px] cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#15151A] px-2.5 py-1 text-[11px] font-semibold text-[#A1A1AA] transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D4F82A]"
          >
            {fitMode === 'cover' ? (
              <>
                <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Fill 9:16</span>
              </>
            ) : (
              <>
                <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Fit Letterbox</span>
              </>
            )}
          </button>
        </div>
      </div>
    </section>
  );
}
