import { RefreshCw, AlertCircle, RotateCcw } from 'lucide-react';
import type { CaptionWord } from '../types/captions';
import { formatTimecode, isFillerWord } from '../utils/captions';

interface EditTextTabProps {
  words: CaptionWord[];
  autoRemoveFillers: boolean;
  onToggleRemoveFillers: () => void;
  fillerCount: number;
  currentTime: number;
  onSelectWord: (word: CaptionWord) => void;
  onSeek: (time: number) => void;
  canRetranscribe: boolean;
  isTranscribing: boolean;
  onRetranscribe: () => void;
  transcribeError: string | null;
  transcribeErrorDetails?: string | null;
  onRestoreAllDeleted: () => void;
}

export function EditTextTab({
  words,
  autoRemoveFillers,
  onToggleRemoveFillers,
  fillerCount,
  currentTime,
  onSelectWord,
  onSeek,
  canRetranscribe,
  isTranscribing,
  onRetranscribe,
  transcribeError,
  transcribeErrorDetails,
  onRestoreAllDeleted,
}: EditTextTabProps) {
  const deletedCount = words.filter((w) => w.deleted).length;

  return (
    <div className="space-y-4">
      {/* Auto-Remove Filler Words Toggle */}
      <div className="flex items-center justify-between gap-3 rounded-2xl bg-[#141418] px-4 py-3 ring-1 ring-white/[0.08]">
        <div className="min-w-0">
          <p className="text-xs font-bold text-[#FAFAFA]">Auto-Remove Filler Words</p>
          <p className="text-[11px] text-[#A1A1AA]">
            Hides “um”, “uh”, and “like” ({fillerCount} found)
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={autoRemoveFillers}
          onClick={onToggleRemoveFillers}
          className={`relative inline-flex h-8 w-14 shrink-0 cursor-pointer items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D4F82A] ${
            autoRemoveFillers ? 'bg-[#D4F82A]' : 'bg-[#272730]'
          }`}
        >
          <span className="sr-only">Auto-remove filler words</span>
          <span
            className={`inline-block h-6 w-6 rounded-full shadow transition-transform duration-150 ${
              autoRemoveFillers ? 'translate-x-7 bg-[#09090B]' : 'translate-x-1 bg-white'
            }`}
          />
        </button>
      </div>

      {/* Transcription error banner with retry */}
      {transcribeError && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl bg-rose-500/10 p-3 text-xs text-rose-200 ring-1 ring-rose-500/30"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
          <div className="min-w-0 flex-1 space-y-2">
            <p className="font-semibold leading-relaxed">{transcribeError}</p>
            {transcribeErrorDetails && (
              <p className="font-mono-tabular break-words rounded-lg bg-black/35 px-2.5 py-1.5 text-[11px] leading-snug text-rose-100/90 ring-1 ring-rose-500/20">
                {transcribeErrorDetails}
              </p>
            )}
            {canRetranscribe && (
              <button
                type="button"
                onClick={onRetranscribe}
                className="inline-flex min-h-[34px] cursor-pointer items-center gap-1.5 rounded-lg bg-rose-500/20 px-3 text-xs font-semibold text-white hover:bg-rose-500/30"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Retry Transcription</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Header row */}
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-[#A1A1AA]">
          Tap any word to edit text, emoji, or timing
        </p>
        <div className="flex items-center gap-2">
          {deletedCount > 0 && (
            <button
              type="button"
              onClick={onRestoreAllDeleted}
              className="inline-flex min-h-[34px] cursor-pointer items-center gap-1 rounded-lg bg-[#1A1A20] px-2.5 text-[11px] font-semibold text-[#E4E4E7] hover:bg-[#24242d]"
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />
              <span>Restore ({deletedCount})</span>
            </button>
          )}
          {canRetranscribe && (
            <button
              type="button"
              disabled={isTranscribing}
              onClick={onRetranscribe}
              className="inline-flex min-h-[34px] cursor-pointer items-center gap-1.5 rounded-lg bg-[#1A1A20] px-2.5 text-[11px] font-semibold text-[#D4F82A] ring-1 ring-white/10 hover:bg-[#25252f] disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3 w-3 ${isTranscribing ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Re-transcribe</span>
            </button>
          )}
        </div>
      </div>

      {/* Interactive word grid */}
      <div
        className="flex flex-wrap gap-2 rounded-2xl bg-[#111115] p-3 ring-1 ring-white/[0.07]"
        data-testid="transcript-word-list"
      >
        {words.length === 0 ? (
          <p className="w-full py-6 text-center text-xs text-[#A1A1AA]">
            No transcript words yet. Upload a video clip to generate captions automatically.
          </p>
        ) : (
          words.map((w) => {
            const filler = isFillerWord(w.word);
            const hiddenByFiller = autoRemoveFillers && filler;
            const isActive = currentTime >= w.start - 0.03 && currentTime <= w.end + 0.05;

            return (
              <button
                key={w.id}
                type="button"
                onClick={() => {
                  onSeek(w.start);
                  onSelectWord(w);
                }}
                aria-label={`Edit word ${w.word} at ${formatTimecode(w.start)}`}
                className={`inline-flex min-h-[40px] cursor-pointer items-center gap-1.5 rounded-xl px-3 py-1.5 text-sm font-semibold transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D4F82A] ${
                  w.deleted || hiddenByFiller
                    ? 'bg-transparent text-[#71717A] line-through ring-1 ring-white/[0.07] opacity-60'
                    : isActive
                    ? 'bg-[#D4F82A] text-[#09090B]'
                    : 'bg-[#1B1B22] text-[#FAFAFA] ring-1 ring-white/[0.08] hover:bg-[#25252f]'
                }`}
              >
                <span>{w.word}</span>
                {w.emoji && !w.deleted && !hiddenByFiller && (
                  <span className="text-sm leading-none" aria-hidden="true">
                    {w.emoji}
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
