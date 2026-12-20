import { useState } from 'react';
import { Download, FileText, Film, CheckCircle2, AlertCircle, X } from 'lucide-react';
import type { ExportProgressState } from '../types/captions';
import { formatTimecode } from '../utils/captions';

interface ExportTabProps {
  duration: number;
  wordCount: number;
  exportState: ExportProgressState;
  onStartExport: () => void;
  onCancelExport: () => void;
  onDownloadSrt: (includeEmojis: boolean) => void;
}

function formatMb(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ExportTab({
  duration,
  wordCount,
  exportState,
  onStartExport,
  onCancelExport,
  onDownloadSrt,
}: ExportTabProps) {
  const [includeEmojiInSrt, setIncludeEmojiInSrt] = useState(false);

  const isBusy =
    exportState.status === 'preparing' ||
    exportState.status === 'rendering' ||
    exportState.status === 'muxing';

  return (
    <div className="space-y-4">
      {/* Export Spec Summary */}
      <div className="rounded-2xl bg-[#141418] p-4 ring-1 ring-white/[0.08]">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-[#FAFAFA]">Ready to Export</h2>
            <p className="mt-0.5 text-xs text-[#A1A1AA]">
              Watermark-free vertical video for Reels, Shorts & TikTok
            </p>
          </div>
          <Film className="h-5 w-5 shrink-0 text-[#D4F82A]" aria-hidden="true" />
        </div>

        <div className="mt-3.5 grid grid-cols-3 gap-3 border-t border-white/[0.07] pt-3 text-left">
          <div>
            <p className="text-[11px] text-[#71717A]">Format</p>
            <p className="text-xs font-semibold text-[#FAFAFA]">H.264 MP4</p>
          </div>
          <div>
            <p className="text-[11px] text-[#71717A]">Resolution</p>
            <p className="font-mono-tabular text-xs font-semibold text-[#FAFAFA]">1080×1920</p>
          </div>
          <div>
            <p className="text-[11px] text-[#71717A]">Length</p>
            <p className="font-mono-tabular text-xs font-semibold text-[#FAFAFA]">
              {formatTimecode(duration)} · {wordCount}w
            </p>
          </div>
        </div>
      </div>

      {/* Progress bar during rendering/muxing */}
      {isBusy && (
        <div
          className="space-y-2.5 rounded-2xl bg-[#141418] p-4 ring-1 ring-[#D4F82A]/30"
          role="status"
          aria-live="polite"
        >
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-[#FAFAFA]">{exportState.message}</span>
            <span className="font-mono-tabular font-bold text-[#D4F82A]">
              {exportState.progress}%
            </span>
          </div>
          <div className="h-2.5 w-full overflow-hidden rounded-full bg-white/10">
            <div
              className="h-full rounded-full bg-[#D4F82A] transition-all duration-200"
              style={{ width: `${Math.max(2, exportState.progress)}%` }}
            />
          </div>
          <button
            type="button"
            onClick={onCancelExport}
            className="inline-flex min-h-[38px] w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-white/[0.06] text-xs font-semibold text-[#E4E4E7] hover:bg-white/10"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Cancel Export</span>
          </button>
        </div>
      )}

      {/* Completed state with prominent green Download Ready button for mobile Chrome */}
      {exportState.status === 'done' && exportState.downloadUrl && (
        <div
          className="space-y-3 rounded-2xl bg-[#071f15] p-4 ring-1 ring-emerald-400/50"
          data-testid="export-ready-card"
        >
          <div className="flex items-center gap-2 text-emerald-400">
            <CheckCircle2 className="h-5 w-5 shrink-0" aria-hidden="true" />
            <div>
              <p className="text-sm font-bold text-white">Your video is ready — no watermark</p>
              <p className="text-[11px] text-emerald-200/80">
                {exportState.engineLabel}
                {exportState.sizeBytes ? ` · ${formatMb(exportState.sizeBytes)}` : ''}
              </p>
            </div>
          </div>

          <a
            href={exportState.downloadUrl}
            download={exportState.filename}
            data-testid="download-mp4-button"
            className="flex min-h-[54px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 text-sm font-extrabold text-[#042317] shadow-lg shadow-emerald-950/50 transition-transform active:scale-[0.98] hover:bg-emerald-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <Download className="h-5 w-5 shrink-0 stroke-[2.5]" aria-hidden="true" />
            <span>
              {exportState.filename.endsWith('.webm')
                ? 'Download Ready — Tap to Save Video'
                : 'Download Ready — Tap to Save MP4'}
            </span>
          </a>

          <p className="text-center text-[11px] text-[#A1A1AA]">
            Tap above if your browser blocked the automatic download.
          </p>

          <button
            type="button"
            onClick={onStartExport}
            className="min-h-[40px] w-full cursor-pointer rounded-xl bg-white/[0.06] text-xs font-semibold text-[#E4E4E7] hover:bg-white/10"
          >
            Re-render Updated Video
          </button>
        </div>
      )}

      {/* Export error */}
      {exportState.status === 'error' && exportState.error && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl bg-rose-500/10 p-3 text-xs text-rose-200 ring-1 ring-rose-500/30"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
          <p className="min-w-0 break-words leading-relaxed">{exportState.error}</p>
        </div>
      )}

      {/* Primary Render Button */}
      {!isBusy && exportState.status !== 'done' && (
        <button
          type="button"
          onClick={onStartExport}
          className="flex min-h-[48px] w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-[#D4F82A] px-4 text-sm font-bold text-[#09090B] transition-transform active:scale-[0.98] hover:bg-[#e1ff57] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
        >
          <Film className="h-4 w-4" aria-hidden="true" />
          <span>Export Video (.MP4)</span>
        </button>
      )}

      {/* SRT Subtitle Download */}
      <div className="space-y-3 border-t border-white/[0.07] pt-4">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold text-[#E4E4E7]">Include emojis in .SRT</p>
            <p className="text-[11px] text-[#71717A]">Keep plain text off for YouTube/Premiere</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={includeEmojiInSrt}
            onClick={() => setIncludeEmojiInSrt((prev) => !prev)}
            className={`relative inline-flex h-8 w-14 shrink-0 cursor-pointer items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D4F82A] ${
              includeEmojiInSrt ? 'bg-[#D4F82A]' : 'bg-[#272730]'
            }`}
          >
            <span className="sr-only">Include emojis in SRT download</span>
            <span
              className={`inline-block h-6 w-6 rounded-full shadow transition-transform duration-150 ${
                includeEmojiInSrt ? 'translate-x-7 bg-[#09090B]' : 'translate-x-1 bg-white'
              }`}
            />
          </button>
        </div>

        <button
          type="button"
          onClick={() => onDownloadSrt(includeEmojiInSrt)}
          disabled={wordCount === 0}
          className="flex min-h-[46px] w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-[#1A1A22] px-4 text-xs font-bold text-[#FAFAFA] ring-1 ring-white/10 transition-colors hover:bg-[#23232e] disabled:opacity-45"
        >
          <FileText className="h-4 w-4 text-[#A1A1AA]" aria-hidden="true" />
          <span>Download .SRT</span>
        </button>
      </div>
    </div>
  );
}
