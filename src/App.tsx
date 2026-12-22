import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TopBar } from './components/TopBar';
import { PreviewStage } from './components/PreviewStage';
import { StylesTab } from './components/StylesTab';
import { CustomizeTab } from './components/CustomizeTab';
import { EditTextTab } from './components/EditTextTab';
import { ExportTab } from './components/ExportTab';
import { BottomNav, STUDIO_TABS } from './components/BottomNav';
import { WordEditorSheet } from './components/WordEditorSheet';
import type {
  CaptionStyle,
  CaptionWord,
  ExportProgressState,
  FitMode,
  PresetId,
  TabId,
  VideoSourceInfo,
} from './types/captions';
import {
  buildSrt,
  clampSafeZoneY,
  filterFillerWords,
  isFillerWord,
  repairTimestamps,
  validateVideoFile,
} from './utils/captions';
import { createStyleFromPreset } from './utils/presets';
import {
  DEMO_DURATION,
  DEMO_POSTER_URL,
  DEMO_TRANSCRIPT,
  DEMO_VIDEO_INFO,
} from './utils/demoMedia';
import { extractAudioForTranscription } from './utils/audioExtract';
import { transcodeVideoForBrowser } from './utils/ffmpegClient';
import { exportCaptionedVideo } from './utils/videoExport';
import { CLIENT_RETRY_DELAY_MS, isRetryableHttpStatus } from './utils/transcribeRetry';

const STYLE_STORAGE_KEY = 'captionreel:style:v1';

const INITIAL_EXPORT_STATE: ExportProgressState = {
  status: 'idle',
  progress: 0,
  message: '',
  downloadUrl: null,
  filename: 'captionreel-9x16.mp4',
};

function loadInitialStyle(): CaptionStyle {
  try {
    const raw = localStorage.getItem(STYLE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CaptionStyle>;
      if (parsed && typeof parsed.presetId === 'string') {
        return {
          ...createStyleFromPreset(parsed.presetId as PresetId),
          ...parsed,
          safeZoneY: clampSafeZoneY(parsed.safeZoneY ?? 0.67),
        };
      }
    }
  } catch {
    // Ignore storage read errors
  }
  return createStyleFromPreset('hormozi');
}

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('styles');
  const [style, setStyle] = useState<CaptionStyle>(loadInitialStyle);
  const [fitMode, setFitMode] = useState<FitMode>('cover');
  const [showSafeZones, setShowSafeZones] = useState<boolean>(false);
  const [autoRemoveFillers, setAutoRemoveFillers] = useState<boolean>(false);

  const [videoInfo, setVideoInfo] = useState<VideoSourceInfo>(DEMO_VIDEO_INFO);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [previewVideoUrl, setPreviewVideoUrl] = useState<string | null>(null);
  const [demoImage, setDemoImage] = useState<HTMLImageElement | null>(null);

  const [words, setWords] = useState<CaptionWord[]>(DEMO_TRANSCRIPT);
  const [editingWord, setEditingWord] = useState<CaptionWord | null>(null);

  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTime, setCurrentTime] = useState<number>(1.35);
  const [isTranscribing, setIsTranscribing] = useState<boolean>(false);
  const [transcribeStatus, setTranscribeStatus] = useState<string>('');
  const [transcribeError, setTranscribeError] = useState<string | null>(null);
  const [transcribeErrorDetails, setTranscribeErrorDetails] = useState<string | null>(null);
  const [isOptimizing, setIsOptimizing] = useState<boolean>(false);
  const [optimizeProgress, setOptimizeProgress] = useState<number>(0);
  const [optimizeMessage, setOptimizeMessage] = useState<string>('');
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [fontsVersion, setFontsVersion] = useState<number>(0);
  const [mediaReadyVersion, setMediaReadyVersion] = useState<number>(0);

  const [exportState, setExportState] = useState<ExportProgressState>(INITIAL_EXPORT_STATE);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const optimizeAttemptedRef = useRef<boolean>(false);
  const posterSeekDoneRef = useRef<boolean>(false);
  const exportAbortRef = useRef<AbortController | null>(null);
  const playbackAnchorRef = useRef<{ wallStart: number; mediaStart: number } | null>(null);

  // Load Google Fonts before triggering repaint so canvas shows exact Montserrat/Poppins/Anton/Roboto
  useEffect(() => {
    let active = true;
    if (document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (active) setFontsVersion((v) => v + 1);
      });
    }
    return () => {
      active = false;
    };
  }, []);

  // Load demo creator portrait image once
  useEffect(() => {
    const img = new Image();
    img.src = DEMO_POSTER_URL;
    img.onload = () => setDemoImage(img);
    img.onerror = () => setDemoImage(null);
  }, []);

  // Persist user's caption styling preferences
  useEffect(() => {
    try {
      localStorage.setItem(STYLE_STORAGE_KEY, JSON.stringify(style));
    } catch {
      // Ignore storage quota issues
    }
  }, [style]);

  // Clean up object URLs on unmount / replacement
  useEffect(() => {
    return () => {
      if (previewVideoUrl) URL.revokeObjectURL(previewVideoUrl);
    };
  }, [previewVideoUrl]);

  useEffect(() => {
    return () => {
      if (exportState.downloadUrl) URL.revokeObjectURL(exportState.downloadUrl);
    };
  }, [exportState.downloadUrl]);

  const displayedWords = useMemo(() => {
    const nonDeleted = words.filter((w) => !w.deleted);
    return autoRemoveFillers ? filterFillerWords(nonDeleted) : nonDeleted;
  }, [words, autoRemoveFillers]);

  const fillerCount = useMemo(
    () => words.filter((w) => !w.deleted && isFillerWord(w.word)).length,
    [words]
  );

  // Animation loop for smooth demo playback and uploaded video sync
  useEffect(() => {
    if (!isPlaying) {
      playbackAnchorRef.current = null;
      return;
    }

    let rafId = 0;

    if (videoInfo.kind === 'upload' && videoRef.current) {
      const vid = videoRef.current;
      vid.play().catch(() => {
        setIsPlaying(false);
      });
      const step = () => {
        if (!vid.paused && !vid.ended) {
          setCurrentTime(vid.currentTime);
        } else if (vid.ended) {
          setCurrentTime(0);
          vid.currentTime = 0;
          setIsPlaying(false);
          return;
        }
        rafId = requestAnimationFrame(step);
      };
      rafId = requestAnimationFrame(step);
      return () => {
        cancelAnimationFrame(rafId);
        vid.pause();
      };
    }

    // Demo clip playback via wall-clock timer
    playbackAnchorRef.current = {
      wallStart: performance.now(),
      mediaStart: currentTime >= videoInfo.duration - 0.05 ? 0 : currentTime,
    };

    const tick = () => {
      const anchor = playbackAnchorRef.current;
      if (!anchor) return;
      const elapsed = (performance.now() - anchor.wallStart) / 1000;
      const nextTime = anchor.mediaStart + elapsed;
      if (nextTime >= videoInfo.duration) {
        setCurrentTime(0);
        setIsPlaying(false);
        return;
      }
      setCurrentTime(nextTime);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(rafId);
    };
  }, [isPlaying, videoInfo.kind, videoInfo.duration]);

  const handleTogglePlay = useCallback(() => {
    setIsPlaying((prev) => {
      if (!prev && currentTime >= videoInfo.duration - 0.08) {
        setCurrentTime(0);
        if (videoRef.current) videoRef.current.currentTime = 0;
      }
      return !prev;
    });
  }, [currentTime, videoInfo.duration]);

  const handleSeek = useCallback(
    (time: number) => {
      const clamped = Math.max(0, Math.min(videoInfo.duration, time));
      setCurrentTime(clamped);
      if (videoInfo.kind === 'upload' && videoRef.current) {
        videoRef.current.currentTime = clamped;
      }
      if (isPlaying && videoInfo.kind === 'demo') {
        playbackAnchorRef.current = {
          wallStart: performance.now(),
          mediaStart: clamped,
        };
      }
    },
    [videoInfo.duration, videoInfo.kind, isPlaying]
  );

  // Keyboard shortcuts for desktop studio (Space = play/pause, Left/Right = seek)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || editingWord) return;
      if (e.code === 'Space') {
        e.preventDefault();
        handleTogglePlay();
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        handleSeek(currentTime - 1);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        handleSeek(currentTime + 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleTogglePlay, handleSeek, currentTime, editingWord]);

  const runBrowserOptimization = useCallback(
    async (file: File, reason: string) => {
      if (optimizeAttemptedRef.current) {
        setMediaError(`This video codec could not be previewed in your browser (${reason}).`);
        return;
      }
      optimizeAttemptedRef.current = true;
      posterSeekDoneRef.current = false;
      setMediaError(null);
      setIsOptimizing(true);
      setOptimizeProgress(3);
      setOptimizeMessage('Preparing browser video converter...');

      try {
        const result = await transcodeVideoForBrowser(file, (pct, msg) => {
          setOptimizeProgress(pct);
          setOptimizeMessage(msg);
        });
        setPreviewVideoUrl((prevUrl) => {
          if (prevUrl) URL.revokeObjectURL(prevUrl);
          return result.url;
        });
        setMediaError(null);
        setMediaReadyVersion((v) => v + 1);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setMediaError(`Could not optimize this video format in browser: ${msg}`);
      } finally {
        setIsOptimizing(false);
        setOptimizeProgress(0);
        setOptimizeMessage('');
      }
    },
    []
  );

  const runTranscription = useCallback(
    async (file: File, knownDuration?: number) => {
      setIsTranscribing(true);
      setTranscribeError(null);
      setTranscribeErrorDetails(null);
      setTranscribeStatus('Extracting audio...');

      let audioSizeKb = 0;
      let audioMime = 'audio/mp3';
      let extractMethod = 'unknown';

      try {
        const extracted = await extractAudioForTranscription(file, (msg) => {
          setTranscribeStatus(msg);
        });
        audioSizeKb = Math.round(extracted.sizeBytes / 1024);
        audioMime = extracted.mimeType;
        extractMethod = extracted.method;
        const dur = extracted.duration ?? knownDuration ?? undefined;

        setTranscribeStatus('Generating captions...');
        const form = new FormData();
        form.append('audio', extracted.blob, extracted.filename);
        if (dur && Number.isFinite(dur)) {
          form.append('duration', String(dur));
        }

        let res: Response | null = null;
        let rawBody = '';
        let data: { words?: CaptionWord[]; error?: string; details?: string } = {};

        // 1 silent automatic retry after 1.5s for transient network/503/429/5xx errors
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            res = await fetch('/api/transcribe', {
              method: 'POST',
              body: form,
            });
            rawBody = await res.text();
            try {
              data = JSON.parse(rawBody);
            } catch {
              data = {
                error: `Server returned HTTP ${res.status}`,
                details: rawBody.slice(0, 260),
              };
            }

            if (res.ok || !isRetryableHttpStatus(res.status) || attempt === 1) {
              break;
            }
          } catch (fetchErr) {
            if (attempt === 1) {
              throw fetchErr;
            }
          }
          await new Promise<void>((r) => setTimeout(r, CLIENT_RETRY_DELAY_MS));
        }

        if (!res || !res.ok) {
          setTranscribeErrorDetails(
            data.details ||
              `HTTP ${res?.status ?? 'network'} · ${audioMime} (${audioSizeKb} KB via ${extractMethod})`
          );
          throw new Error(
            data.error || `Transcription request failed (HTTP ${res?.status ?? 'network'}).`
          );
        }

        const repaired = repairTimestamps(data.words ?? [], dur);
        setWords(repaired);
        if (dur && dur > 0) {
          setVideoInfo((prev) => ({ ...prev, duration: dur }));
        }
        setCurrentTime(repaired[0]?.start ?? 0);
        setActiveTab('edit');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setTranscribeError(message);
        setTranscribeErrorDetails((prev) =>
          prev
            ? prev
            : `${audioMime} · ${audioSizeKb > 0 ? `${audioSizeKb} KB` : 'no audio'} · ${extractMethod}`
        );
        setActiveTab('edit');
      } finally {
        setIsTranscribing(false);
        setTranscribeStatus('');
      }
    },
    []
  );

  const handleVideoFileSelected = useCallback(
    async (file: File) => {
      const check = validateVideoFile(file);
      if (!check.valid) {
        setMediaError(check.error || 'Unsupported video file.');
        return;
      }

      setIsPlaying(false);
      setMediaError(null);
      setTranscribeError(null);
      setTranscribeErrorDetails(null);
      setExportState(INITIAL_EXPORT_STATE);
      optimizeAttemptedRef.current = false;
      posterSeekDoneRef.current = false;

      if (previewVideoUrl) {
        URL.revokeObjectURL(previewVideoUrl);
      }

      const objectUrl = URL.createObjectURL(file);
      setVideoFile(file);
      setPreviewVideoUrl(objectUrl);
      setCurrentTime(0);
      setWords([]);
      setVideoInfo({
        kind: 'upload',
        name: file.name,
        sizeBytes: file.size,
        duration: 1,
        width: 1080,
        height: 1920,
        extension: check.extension,
      });

      // Always extract ONLY lightweight mono 16kHz audio (<2MB) locally before calling /api/transcribe
      await runTranscription(file);
    },
    [previewVideoUrl, runTranscription]
  );

  // Automatic ffmpeg.wasm fallback whenever browser <video> cannot decode HEVC/H.265/high-profile codecs
  const handleVideoElementError = useCallback(async () => {
    if (!videoFile) return;
    await runBrowserOptimization(videoFile, 'HTML5 video decode error');
  }, [videoFile, runBrowserOptimization]);

  const handleResetToDemo = useCallback(() => {
    setIsPlaying(false);
    setMediaError(null);
    setIsOptimizing(false);
    setOptimizeProgress(0);
    setOptimizeMessage('');
    setTranscribeError(null);
    setTranscribeErrorDetails(null);
    setVideoFile(null);
    if (previewVideoUrl) {
      URL.revokeObjectURL(previewVideoUrl);
      setPreviewVideoUrl(null);
    }
    setVideoInfo(DEMO_VIDEO_INFO);
    setWords(DEMO_TRANSCRIPT);
    setCurrentTime(1.35);
    setExportState(INITIAL_EXPORT_STATE);
  }, [previewVideoUrl]);

  const handleSelectPreset = useCallback((id: PresetId) => {
    setStyle((prev) => createStyleFromPreset(id, prev.safeZoneY));
  }, []);

  const handleUpdateStyle = useCallback((patch: Partial<CaptionStyle>) => {
    setStyle((prev) => ({
      ...prev,
      ...patch,
      ...(patch.safeZoneY !== undefined ? { safeZoneY: clampSafeZoneY(patch.safeZoneY) } : {}),
    }));
  }, []);

  const handleSaveWord = useCallback(
    (updated: CaptionWord) => {
      setWords((prev) =>
        repairTimestamps(
          prev.map((w) => (w.id === updated.id ? updated : w)),
          videoInfo.duration
        )
      );
    },
    [videoInfo.duration]
  );

  const handleRestoreAllDeleted = useCallback(() => {
    setWords((prev) => prev.map((w) => ({ ...w, deleted: false })));
  }, []);

  const handleStartExport = useCallback(async () => {
    setIsPlaying(false);
    if (exportState.downloadUrl) {
      URL.revokeObjectURL(exportState.downloadUrl);
    }
    const controller = new AbortController();
    exportAbortRef.current = controller;

    setExportState({
      status: 'preparing',
      progress: 2,
      message: 'Preparing 1080×1920 vertical canvas...',
      downloadUrl: null,
      filename: 'captionreel-9x16.mp4',
    });

    try {
      const result = await exportCaptionedVideo({
        sourceKind: videoInfo.kind,
        videoFile,
        demoImage,
        previewVideoUrl,
        fitMode,
        words: displayedWords,
        style,
        duration: videoInfo.duration || DEMO_DURATION,
        signal: controller.signal,
        onProgress: (progress, status, message) => {
          setExportState((prev) => ({
            ...prev,
            progress,
            status,
            message,
          }));
        },
      });

      const downloadUrl = URL.createObjectURL(result.blob);
      setExportState({
        status: 'done',
        progress: 100,
        message: 'Download started!',
        downloadUrl,
        filename: result.filename,
        engineLabel: result.engineLabel,
        sizeBytes: result.blob.size,
      });

      // Immediately trigger a clean browser download without extra re-encoding delay
      const anchor = document.createElement('a');
      anchor.href = downloadUrl;
      anchor.download = result.filename;
      anchor.rel = 'noopener';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setExportState(INITIAL_EXPORT_STATE);
        return;
      }
      setExportState({
        status: 'error',
        progress: 0,
        message: '',
        downloadUrl: null,
        filename: 'captionreel-9x16.mp4',
        error: err instanceof Error ? err.message : 'Export failed. Please try again.',
      });
    } finally {
      exportAbortRef.current = null;
    }
  }, [
    exportState.downloadUrl,
    videoInfo.kind,
    videoInfo.duration,
    videoFile,
    demoImage,
    previewVideoUrl,
    fitMode,
    displayedWords,
    style,
  ]);

  const handleCancelExport = useCallback(() => {
    exportAbortRef.current?.abort();
  }, []);

  const handleDownloadSrt = useCallback(
    (includeEmojis: boolean) => {
      const effectiveMode = style.presetId === 'oneword' ? 1 : style.wordsPerLine;
      const srtContent = buildSrt(displayedWords, effectiveMode, includeEmojis);
      const blob = new Blob([srtContent], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const baseName = videoInfo.name.replace(/\.[^.]+$/, '') || 'captionreel';
      a.download = `${baseName}.srt`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    },
    [displayedWords, style.presetId, style.wordsPerLine, videoInfo.name]
  );

  // Trigger canvas repaint once web fonts or optimized media finish loading
  void fontsVersion;
  void mediaReadyVersion;

  return (
    <div
      className="flex min-h-dvh flex-col bg-[#09090B] text-[#FAFAFA] lg:h-dvh lg:overflow-hidden"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        const file = e.dataTransfer.files?.[0];
        if (file) handleVideoFileSelected(file);
      }}
    >
      {/* Hidden mobile-compatible file input (accepts gallery + file managers + missing MIME) */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".mp4,.mov,.m4v,.webm,.3gp,.3g2,.mkv,video/*"
        className="sr-only"
        aria-label="Upload video file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) handleVideoFileSelected(file);
          e.target.value = '';
        }}
      />

      {/* Hidden source video element used to draw frames onto the locked 9:16 canvas */}
      {previewVideoUrl && (
        <video
          ref={videoRef}
          src={previewVideoUrl}
          playsInline
          preload="auto"
          className="pointer-events-none fixed top-0 left-0 h-4 w-4 opacity-[0.001]"
          onLoadedMetadata={(e) => {
            const el = e.currentTarget;
            if (el.videoWidth === 0 || el.videoHeight === 0) {
              // Audio decoded but video codec (e.g. H.265/HEVC) failed to decode frames
              if (videoFile && !optimizeAttemptedRef.current) {
                runBrowserOptimization(videoFile, 'No decodable video track');
              }
              return;
            }
            const safeDur =
              Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 1;
            setVideoInfo((prev) => ({
              ...prev,
              duration: safeDur,
              width: el.videoWidth || prev.width,
              height: el.videoHeight || prev.height,
            }));
            // Automatically switch to fit letterbox for landscape videos so subject isn't cropped
            if (el.videoWidth > el.videoHeight * 1.15) {
              setFitMode('contain');
            } else {
              setFitMode('cover');
            }
            // Seek to 0.1s once so mobile & desktop immediately decode a clear cover frame
            if (!posterSeekDoneRef.current) {
              posterSeekDoneRef.current = true;
              const targetSeek = Math.min(0.1, safeDur * 0.5);
              try {
                el.currentTime = targetSeek;
              } catch {
                // Ignore if media isn't seekable yet
              }
            }
            setMediaReadyVersion((v) => v + 1);
          }}
          onLoadedData={(e) => {
            const el = e.currentTarget;
            if (el.videoWidth === 0 && videoFile && !optimizeAttemptedRef.current) {
              runBrowserOptimization(videoFile, 'Empty decoded frame');
              return;
            }
            if (!posterSeekDoneRef.current && Number.isFinite(el.duration) && el.duration > 0) {
              posterSeekDoneRef.current = true;
              try {
                el.currentTime = Math.min(0.1, el.duration * 0.5);
              } catch {
                // Ignore seek failures
              }
            }
            setMediaReadyVersion((v) => v + 1);
          }}
          onCanPlay={() => {
            setMediaReadyVersion((v) => v + 1);
          }}
          onSeeked={() => {
            setMediaReadyVersion((v) => v + 1);
          }}
          onError={handleVideoElementError}
        />
      )}

      <TopBar
        videoInfo={videoInfo}
        onUploadClick={() => fileInputRef.current?.click()}
        disabled={isTranscribing || isOptimizing}
      />

      {/* Main Responsive Studio Layout: vertical mobile-first, 2-column workbench on desktop */}
      <main className="flex flex-1 flex-col lg:min-h-0 lg:flex-row">
        <PreviewStage
          sourceKind={videoInfo.kind}
          videoRef={videoRef}
          demoImage={demoImage}
          words={displayedWords}
          style={style}
          fitMode={fitMode}
          onToggleFitMode={() => setFitMode((m) => (m === 'cover' ? 'contain' : 'cover'))}
          showSafeZones={showSafeZones}
          onToggleSafeZones={() => setShowSafeZones((s) => !s)}
          isPlaying={isPlaying}
          onTogglePlay={handleTogglePlay}
          currentTime={currentTime}
          duration={videoInfo.duration}
          onSeek={handleSeek}
          isTranscribing={isTranscribing}
          transcribeStatus={transcribeStatus}
          isOptimizing={isOptimizing}
          optimizeProgress={optimizeProgress}
          optimizeMessage={optimizeMessage}
          mediaReadyVersion={mediaReadyVersion}
          mediaError={mediaError}
          onResetToDemo={handleResetToDemo}
        />

        {/* Right / Lower Studio Inspector */}
        <aside
          aria-label="Caption Studio Inspector"
          className="flex flex-1 flex-col border-t border-white/[0.08] bg-[#0E0E12] pb-24 lg:h-full lg:w-[420px] lg:flex-none lg:border-t-0 lg:border-l lg:pb-0 xl:w-[460px]"
        >
          {/* Desktop 4-tab bar */}
          <div
            role="tablist"
            aria-label="Studio sections"
            className="hidden shrink-0 grid-cols-4 border-b border-white/[0.08] bg-[#0B0B0E] px-2 lg:grid"
          >
            {STUDIO_TABS.map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveTab(tab.id)}
                  className={`relative flex min-h-[52px] cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap px-2 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#D4F82A] ${
                    active ? 'text-[#D4F82A]' : 'text-[#A1A1AA] hover:text-white'
                  }`}
                >
                  <Icon className="h-4 w-4" aria-hidden="true" />
                  <span>{tab.label}</span>
                  {active && (
                    <span
                      aria-hidden="true"
                      className="absolute right-2 bottom-0 left-2 h-0.5 rounded-full bg-[#D4F82A]"
                    />
                  )}
                </button>
              );
            })}
          </div>

          {/* Scrollable tab body */}
          <div className="flex-1 overflow-y-auto px-4 py-4 lg:px-5 lg:py-5">
            {activeTab === 'styles' && (
              <StylesTab activePresetId={style.presetId} onSelectPreset={handleSelectPreset} />
            )}

            {activeTab === 'customize' && (
              <CustomizeTab style={style} onUpdateStyle={handleUpdateStyle} />
            )}

            {activeTab === 'edit' && (
              <EditTextTab
                words={words}
                autoRemoveFillers={autoRemoveFillers}
                onToggleRemoveFillers={() => setAutoRemoveFillers((prev) => !prev)}
                fillerCount={fillerCount}
                currentTime={currentTime}
                onSelectWord={(w) => setEditingWord(w)}
                onSeek={handleSeek}
                canRetranscribe={videoInfo.kind === 'upload' && Boolean(videoFile)}
                isTranscribing={isTranscribing}
                onRetranscribe={() => {
                  if (videoFile) {
                    runTranscription(videoFile, videoInfo.duration);
                  }
                }}
                transcribeError={transcribeError}
                transcribeErrorDetails={transcribeErrorDetails}
                onRestoreAllDeleted={handleRestoreAllDeleted}
              />
            )}

            {activeTab === 'export' && (
              <ExportTab
                duration={videoInfo.duration}
                wordCount={displayedWords.length}
                exportState={exportState}
                onStartExport={handleStartExport}
                onCancelExport={handleCancelExport}
                onDownloadSrt={handleDownloadSrt}
              />
            )}
          </div>
        </aside>
      </main>

      {/* Mobile Sticky Bottom Navigation */}
      <BottomNav activeTab={activeTab} onChangeTab={setActiveTab} />

      {/* Word editor bottom sheet / modal */}
      <WordEditorSheet
        word={editingWord}
        duration={videoInfo.duration}
        onClose={() => setEditingWord(null)}
        onSave={handleSaveWord}
      />

      {/* Full-window drag-and-drop overlay */}
      {isDragging && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm"
        >
          <div className="rounded-3xl border-2 border-dashed border-[#D4F82A] bg-[#121216] px-8 py-6 text-center">
            <p className="text-lg font-bold text-[#D4F82A]">Drop video to caption</p>
            <p className="mt-1 text-xs text-[#A1A1AA]">MP4, MOV, M4V, WebM, or 3GP</p>
          </div>
        </div>
      )}
    </div>
  );
}
