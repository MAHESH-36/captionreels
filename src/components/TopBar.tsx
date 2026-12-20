import { Upload } from 'lucide-react';
import type { VideoSourceInfo } from '../types/captions';
import { formatTimecode } from '../utils/captions';

interface TopBarProps {
  videoInfo: VideoSourceInfo;
  onUploadClick: () => void;
  disabled?: boolean;
}

export function TopBar({ videoInfo, onUploadClick, disabled }: TopBarProps) {
  return (
    <header className="sticky top-0 z-30 flex h-12 shrink-0 items-center justify-between gap-4 border-b border-white/[0.08] bg-[#09090B]/95 px-4 backdrop-blur-md lg:h-14 lg:px-6">
      <div className="flex min-w-0 items-center gap-3">
        <a
          href="#studio"
          className="flex shrink-0 items-center gap-2 whitespace-nowrap text-base font-extrabold tracking-tight text-[#FAFAFA] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D4F82A] lg:text-lg"
        >
          <span
            aria-hidden="true"
            className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-[#D4F82A] text-[11px] font-black text-[#09090B]"
          >
            9:16
          </span>
          <span>CaptionReel</span>
        </a>

        <div className="hidden min-w-0 items-center gap-2 text-xs text-[#A1A1AA] md:flex">
          <span aria-hidden="true" className="text-white/20">/</span>
          <span className="truncate max-w-[240px] text-[#E4E4E7]">{videoInfo.name}</span>
          <span aria-hidden="true" className="text-white/20">·</span>
          <span className="font-mono-tabular whitespace-nowrap">
            {formatTimecode(videoInfo.duration)}
          </span>
          <span aria-hidden="true" className="text-white/20">·</span>
          <span className="whitespace-nowrap">1080×1920</span>
        </div>
      </div>

      <button
        type="button"
        onClick={onUploadClick}
        disabled={disabled}
        className="inline-flex min-h-[36px] shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#D4F82A] px-3.5 py-1.5 text-xs font-bold text-[#09090B] transition-transform duration-150 hover:bg-[#e0ff4f] active:scale-[0.97] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white lg:min-h-[40px] lg:px-4 lg:text-sm"
      >
        <Upload className="h-3.5 w-3.5 lg:h-4 lg:w-4" aria-hidden="true" />
        <span>Upload Video</span>
      </button>
    </header>
  );
}
