import { useEffect, useState } from 'react';
import { X, Trash2, RotateCcw, Check } from 'lucide-react';
import type { CaptionWord } from '../types/captions';

const QUICK_EMOJIS = ['🔥', '🚀', '⚡', '🎬', '💡', '👀', '💰', '✅', '🎯', '💬', '⏱️', '🙌'];

interface WordEditorSheetProps {
  word: CaptionWord | null;
  duration: number;
  onClose: () => void;
  onSave: (updated: CaptionWord) => void;
}

export function WordEditorSheet({ word, duration, onClose, onSave }: WordEditorSheetProps) {
  const [text, setText] = useState('');
  const [emoji, setEmoji] = useState('');
  const [start, setStart] = useState('0');
  const [end, setEnd] = useState('0.5');

  useEffect(() => {
    if (!word) return;
    setText(word.word);
    setEmoji(word.emoji ?? '');
    setStart(word.start.toFixed(2));
    setEnd(word.end.toFixed(2));
  }, [word]);

  useEffect(() => {
    if (!word) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [word, onClose]);

  if (!word) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedText = text.trim();
    if (!cleanedText) return;
    const parsedStart = Math.max(0, Number.parseFloat(start) || word.start);
    const rawEnd = Number.parseFloat(end) || parsedStart + 0.25;
    const clampedStart = Math.min(parsedStart, Math.max(0, duration - 0.08));
    const clampedEnd = Math.min(duration, Math.max(clampedStart + 0.08, rawEnd));

    onSave({
      ...word,
      word: cleanedText,
      emoji: emoji.trim() || undefined,
      start: Number(clampedStart.toFixed(3)),
      end: Number(clampedEnd.toFixed(3)),
    });
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 backdrop-blur-sm lg:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="Edit caption word"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md rounded-t-3xl border border-white/10 bg-[#141418] p-5 pb-7 shadow-2xl lg:rounded-2xl lg:pb-5"
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-base font-bold text-[#FAFAFA]">Edit Word</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close word editor"
            className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-xl bg-white/[0.06] text-[#A1A1AA] hover:text-white"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="edit-word-text" className="text-xs font-semibold text-[#A1A1AA]">
              Text & punctuation
            </label>
            <input
              id="edit-word-text"
              type="text"
              value={text}
              onChange={(e) => setText(e.target.value)}
              autoFocus
              className="min-h-[46px] w-full rounded-xl bg-[#0C0C0F] px-3.5 text-base font-semibold text-white ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-[#D4F82A]"
            />
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label htmlFor="edit-word-emoji" className="text-xs font-semibold text-[#A1A1AA]">
                Emoji Pop tag
              </label>
              {emoji && (
                <button
                  type="button"
                  onClick={() => setEmoji('')}
                  className="cursor-pointer text-[11px] font-semibold text-[#A1A1AA] hover:text-white"
                >
                  Clear
                </button>
              )}
            </div>
            <input
              id="edit-word-emoji"
              type="text"
              value={emoji}
              onChange={(e) => setEmoji(e.target.value)}
              placeholder="Optional emoji"
              className="min-h-[42px] w-full rounded-xl bg-[#0C0C0F] px-3.5 text-sm text-white ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-[#D4F82A]"
            />
            <div className="grid grid-cols-6 gap-1.5">
              {QUICK_EMOJIS.map((em) => (
                <button
                  key={em}
                  type="button"
                  onClick={() => setEmoji(em)}
                  aria-label={`Select emoji ${em}`}
                  className={`flex h-10 cursor-pointer items-center justify-center rounded-xl text-lg transition-colors ${
                    emoji === em
                      ? 'bg-[#D4F82A]/20 ring-1 ring-[#D4F82A]'
                      : 'bg-[#1D1D24] hover:bg-[#272731]'
                  }`}
                >
                  {em}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label htmlFor="edit-word-start" className="text-xs font-semibold text-[#A1A1AA]">
                Start (sec)
              </label>
              <input
                id="edit-word-start"
                type="number"
                step="0.05"
                min="0"
                max={duration}
                value={start}
                onChange={(e) => setStart(e.target.value)}
                className="font-mono-tabular min-h-[42px] w-full rounded-xl bg-[#0C0C0F] px-3 text-sm text-white ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-[#D4F82A]"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="edit-word-end" className="text-xs font-semibold text-[#A1A1AA]">
                End (sec)
              </label>
              <input
                id="edit-word-end"
                type="number"
                step="0.05"
                min="0"
                max={duration}
                value={end}
                onChange={(e) => setEnd(e.target.value)}
                className="font-mono-tabular min-h-[42px] w-full rounded-xl bg-[#0C0C0F] px-3 text-sm text-white ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-[#D4F82A]"
              />
            </div>
          </div>

          <div className="flex items-center gap-2.5 pt-2">
            <button
              type="button"
              onClick={() => {
                onSave({ ...word, deleted: !word.deleted });
                onClose();
              }}
              className="inline-flex min-h-[46px] cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[#22222A] px-4 text-xs font-semibold text-[#E4E4E7] hover:bg-[#2c2c36]"
            >
              {word.deleted ? (
                <>
                  <RotateCcw className="h-4 w-4" aria-hidden="true" />
                  <span>Restore</span>
                </>
              ) : (
                <>
                  <Trash2 className="h-4 w-4 text-rose-400" aria-hidden="true" />
                  <span>Remove</span>
                </>
              )}
            </button>

            <button
              type="submit"
              className="inline-flex min-h-[46px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[#D4F82A] px-4 text-sm font-bold text-[#09090B] hover:bg-[#e1ff57]"
            >
              <Check className="h-4 w-4 stroke-[2.5]" aria-hidden="true" />
              <span>Save Word</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
