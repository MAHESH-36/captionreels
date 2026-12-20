import { Check } from 'lucide-react';
import type { CaptionPreset, PresetId } from '../types/captions';
import { CAPTION_PRESETS, getFontConfig } from '../utils/presets';

interface StylesTabProps {
  activePresetId: PresetId;
  onSelectPreset: (id: PresetId) => void;
}

function PresetThumbnail({ preset }: { preset: CaptionPreset }) {
  const font = getFontConfig(preset.defaults.fontFamily);
  return (
    <div
      className="relative flex h-[76px] w-full flex-col items-center justify-center overflow-hidden rounded-xl bg-gradient-to-b from-[#1e1e26] to-[#0f0f13] px-2"
      aria-hidden="true"
    >
      {preset.id === 'emoji' && preset.sampleEmoji && (
        <span className="-mb-0.5 text-lg leading-none drop-shadow">{preset.sampleEmoji}</span>
      )}
      <div
        className={`flex max-w-full flex-wrap items-center justify-center gap-x-1 leading-tight ${
          preset.id === 'minimal' ? 'rounded-md bg-black/75 px-2.5 py-1' : ''
        }`}
        style={{
          fontFamily: font.cssFamily,
          fontWeight: font.weight,
          fontSize: preset.id === 'oneword' ? '22px' : preset.id === 'minimal' ? '12px' : '13px',
          textTransform: preset.defaults.uppercase ? 'uppercase' : 'none',
        }}
      >
        {preset.sampleWords.map((word, idx) => {
          const isActive = idx === preset.activeSampleIndex;
          const style: React.CSSProperties = {
            color: isActive
              ? preset.id === 'karaoke'
                ? '#FFFFFF'
                : preset.defaults.highlightColor
              : preset.defaults.primaryColor,
            textShadow:
              preset.id === 'neon' && isActive
                ? `0 0 10px ${preset.defaults.highlightColor}, 0 0 18px ${preset.defaults.boxColor}`
                : preset.id === 'minimal'
                ? 'none'
                : '0 2px 6px rgba(0,0,0,0.9)',
            WebkitTextStroke:
              preset.defaults.outlineWidth > 0 && preset.id !== 'minimal'
                ? '1.2px #000'
                : undefined,
            paintOrder: 'stroke fill',
          };

          if (preset.id === 'karaoke' && isActive) {
            return (
              <span
                key={`${preset.id}-${idx}`}
                className="rounded px-1.5 py-0.5 shadow"
                style={{ ...style, backgroundColor: preset.defaults.boxColor }}
              >
                {word}
              </span>
            );
          }

          return (
            <span
              key={`${preset.id}-${idx}`}
              className={isActive && preset.id !== 'minimal' ? 'scale-105 inline-block' : 'inline-block'}
              style={style}
            >
              {word}
            </span>
          );
        })}
      </div>
    </div>
  );
}

export function StylesTab({ activePresetId, onSelectPreset }: StylesTabProps) {
  return (
    <div className="space-y-4">
      <div className="flex items-baseline justify-between">
        <h2 className="text-sm font-bold text-[#FAFAFA]">Caption Presets</h2>
        <span className="text-xs text-[#A1A1AA]">6 styles · 9:16 tuned</span>
      </div>

      <div className="grid grid-cols-2 gap-2.5">
        {CAPTION_PRESETS.map((preset) => {
          const selected = preset.id === activePresetId;
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => onSelectPreset(preset.id)}
              aria-pressed={selected}
              className={`group relative flex min-h-[124px] cursor-pointer flex-col rounded-2xl p-2 text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D4F82A] ${
                selected
                  ? 'bg-[#1b1c18] ring-2 ring-[#D4F82A]'
                  : 'bg-[#141418] ring-1 ring-white/[0.08] hover:bg-[#1a1a20]'
              }`}
            >
              <PresetThumbnail preset={preset} />
              <div className="mt-2 flex items-start justify-between gap-1 px-0.5">
                <div className="min-w-0">
                  <p className="truncate text-xs font-bold text-[#FAFAFA]">{preset.name}</p>
                  <p className="truncate text-[11px] text-[#A1A1AA]">{preset.subtitle}</p>
                </div>
                {selected && (
                  <span
                    className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#D4F82A] text-[#09090B]"
                    aria-hidden="true"
                  >
                    <Check className="h-3 w-3 stroke-[3]" />
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
