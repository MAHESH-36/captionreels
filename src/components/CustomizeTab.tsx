import type { CaptionFontFamily, CaptionStyle, WordsPerLineMode } from '../types/captions';
import {
  BOX_SWATCHES,
  FONT_FAMILIES,
  HIGHLIGHT_SWATCHES,
  TEXT_SWATCHES,
} from '../utils/presets';
import { SAFE_ZONE_Y_MAX, SAFE_ZONE_Y_MIN } from '../utils/captions';

interface CustomizeTabProps {
  style: CaptionStyle;
  onUpdateStyle: (patch: Partial<CaptionStyle>) => void;
}

function ColorSwatchRow({
  label,
  value,
  swatches,
  onChange,
}: {
  label: string;
  value: string;
  swatches: string[];
  onChange: (color: string) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-[#E4E4E7]">{label}</span>
        <span className="font-mono-tabular text-[11px] text-[#A1A1AA] uppercase">{value}</span>
      </div>
      <div className="flex items-center gap-2">
        {swatches.map((hex) => {
          const active = value.toLowerCase() === hex.toLowerCase();
          return (
            <button
              key={hex}
              type="button"
              onClick={() => onChange(hex)}
              aria-label={`${label} ${hex}`}
              aria-pressed={active}
              className={`h-9 w-9 shrink-0 cursor-pointer rounded-full border transition-transform active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D4F82A] ${
                active ? 'border-[#D4F82A] ring-2 ring-[#D4F82A]/50 scale-105' : 'border-white/20'
              }`}
              style={{ backgroundColor: hex }}
            />
          );
        })}
        <label className="relative flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-full border border-white/25 bg-[#1C1C24] text-[10px] font-bold text-[#E4E4E7]">
          <span aria-hidden="true">+</span>
          <input
            type="color"
            aria-label={`Custom ${label.toLowerCase()}`}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="absolute inset-0 cursor-pointer opacity-0"
          />
        </label>
      </div>
    </div>
  );
}

const WORDS_PER_LINE_OPTIONS: { value: WordsPerLineMode; label: string }[] = [
  { value: 1, label: '1 word' },
  { value: 3, label: '2–3 words' },
  { value: 5, label: '4–5 words' },
];

export function CustomizeTab({ style, onUpdateStyle }: CustomizeTabProps) {
  const safeZonePercent = Math.round(
    ((style.safeZoneY - SAFE_ZONE_Y_MIN) / (SAFE_ZONE_Y_MAX - SAFE_ZONE_Y_MIN)) * 100
  );

  return (
    <div className="space-y-5">
      {/* Font Family */}
      <div className="space-y-2">
        <span className="text-xs font-semibold text-[#E4E4E7]">Font Family</span>
        <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
          {FONT_FAMILIES.map((font) => {
            const active = style.fontFamily === font.id;
            return (
              <button
                key={font.id}
                type="button"
                onClick={() => onUpdateStyle({ fontFamily: font.id as CaptionFontFamily })}
                aria-pressed={active}
                className={`min-h-[42px] shrink-0 cursor-pointer whitespace-nowrap rounded-xl px-3.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D4F82A] ${
                  active
                    ? 'bg-[#D4F82A] font-bold text-[#09090B]'
                    : 'bg-[#17171D] font-medium text-[#E4E4E7] ring-1 ring-white/10 hover:bg-[#22222B]'
                }`}
                style={{ fontFamily: font.cssFamily }}
              >
                {font.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Words Per Line */}
      <div className="space-y-2">
        <span className="text-xs font-semibold text-[#E4E4E7]">Words Per Line</span>
        <div className="grid grid-cols-3 gap-1.5 rounded-xl bg-[#141418] p-1 ring-1 ring-white/[0.08]">
          {WORDS_PER_LINE_OPTIONS.map((opt) => {
            const active = style.wordsPerLine === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => onUpdateStyle({ wordsPerLine: opt.value })}
                aria-pressed={active}
                className={`min-h-[40px] cursor-pointer whitespace-nowrap rounded-lg text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D4F82A] ${
                  active
                    ? 'bg-[#262630] text-[#FAFAFA] ring-1 ring-white/15'
                    : 'text-[#A1A1AA] hover:text-white'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Sliders: Font Size, Outline Thickness, Safe-Zone Y */}
      <div className="space-y-3 border-t border-white/[0.07] pt-4">
        <div>
          <div className="flex items-center justify-between text-xs">
            <label htmlFor="slider-font-size" className="font-semibold text-[#E4E4E7]">
              Font Size
            </label>
            <span className="font-mono-tabular text-[#A1A1AA]">{style.fontSize}px</span>
          </div>
          <input
            id="slider-font-size"
            type="range"
            min={44}
            max={124}
            step={2}
            value={style.fontSize}
            onChange={(e) => onUpdateStyle({ fontSize: Number(e.target.value) })}
            className="studio-slider"
          />
        </div>

        <div>
          <div className="flex items-center justify-between text-xs">
            <label htmlFor="slider-outline" className="font-semibold text-[#E4E4E7]">
              Outline Thickness
            </label>
            <span className="font-mono-tabular text-[#A1A1AA]">{style.outlineWidth}px</span>
          </div>
          <input
            id="slider-outline"
            type="range"
            min={0}
            max={18}
            step={1}
            value={style.outlineWidth}
            onChange={(e) => onUpdateStyle({ outlineWidth: Number(e.target.value) })}
            className="studio-slider"
          />
        </div>

        <div>
          <div className="flex items-center justify-between text-xs">
            <label htmlFor="slider-safe-y" className="font-semibold text-[#E4E4E7]">
              Safe-Zone Y Position
            </label>
            <span className="font-mono-tabular text-[#A1A1AA]">{safeZonePercent}% down</span>
          </div>
          <input
            id="slider-safe-y"
            type="range"
            min={SAFE_ZONE_Y_MIN}
            max={SAFE_ZONE_Y_MAX}
            step={0.01}
            value={style.safeZoneY}
            onChange={(e) => onUpdateStyle({ safeZoneY: Number(e.target.value) })}
            className="studio-slider"
          />
          <p className="text-[11px] text-[#71717A]">
            Locked inside Reels & Shorts safe margins to clear icons and caption bars.
          </p>
        </div>
      </div>

      {/* Color Swatches */}
      <div className="space-y-4 border-t border-white/[0.07] pt-4">
        <ColorSwatchRow
          label="Primary Text Color"
          value={style.primaryColor}
          swatches={TEXT_SWATCHES}
          onChange={(primaryColor) => onUpdateStyle({ primaryColor })}
        />
        <ColorSwatchRow
          label="Active Word Highlight"
          value={style.highlightColor}
          swatches={HIGHLIGHT_SWATCHES}
          onChange={(highlightColor) => onUpdateStyle({ highlightColor })}
        />
        <ColorSwatchRow
          label="Highlight Box / Glow Color"
          value={style.boxColor}
          swatches={BOX_SWATCHES}
          onChange={(boxColor) => onUpdateStyle({ boxColor })}
        />
      </div>

      {/* Case Toggle */}
      <div className="flex items-center justify-between border-t border-white/[0.07] pt-4">
        <span className="text-xs font-semibold text-[#E4E4E7]">Uppercase Text</span>
        <button
          type="button"
          role="switch"
          aria-checked={style.uppercase}
          onClick={() => onUpdateStyle({ uppercase: !style.uppercase })}
          className={`relative inline-flex h-8 w-14 shrink-0 cursor-pointer items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D4F82A] ${
            style.uppercase ? 'bg-[#D4F82A]' : 'bg-[#272730]'
          }`}
        >
          <span className="sr-only">Toggle uppercase text</span>
          <span
            className={`inline-block h-6 w-6 rounded-full bg-white shadow transition-transform duration-150 ${
              style.uppercase ? 'translate-x-7 bg-[#09090B]' : 'translate-x-1'
            }`}
          />
        </button>
      </div>
    </div>
  );
}
