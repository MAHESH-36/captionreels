import type { CaptionFontFamily, CaptionPreset, CaptionStyle, PresetId } from '../types/captions';

export const CANVAS_WIDTH = 1080;
export const CANVAS_HEIGHT = 1920;

// Reels / Shorts / TikTok safe zone constants on 1080x1920 frame
export const SAFE_MARGIN_LEFT = 84;
export const SAFE_MARGIN_RIGHT = 132; // Extra room for right-side like/comment/share rail
export const SAFE_TOP_RATIO = 0.14;
export const SAFE_BOTTOM_RATIO = 0.78; // Clears bottom description & audio bar
export const DEFAULT_SAFE_ZONE_Y = 0.67;

export const FONT_FAMILIES: { id: CaptionFontFamily; label: string; cssFamily: string; weight: string }[] = [
  { id: 'Montserrat', label: 'Montserrat', cssFamily: "'Montserrat', sans-serif", weight: '900' },
  { id: 'Poppins', label: 'Poppins', cssFamily: "'Poppins', sans-serif", weight: '800' },
  { id: 'Anton', label: 'Anton', cssFamily: "'Anton', sans-serif", weight: '400' },
  { id: 'Impact', label: 'Impact', cssFamily: "Impact, 'Arial Narrow', sans-serif", weight: '700' },
  { id: 'Roboto', label: 'Roboto', cssFamily: "'Roboto', sans-serif", weight: '900' },
];

export const TEXT_SWATCHES = ['#FFFFFF', '#FEF08A', '#E2E8F0', '#FDE68A', '#67E8F9', '#09090B'];
export const HIGHLIGHT_SWATCHES = ['#FACC15', '#22C55E', '#D4F82A', '#22D3EE', '#F472B6', '#FB923C'];
export const BOX_SWATCHES = ['#2563EB', '#7C3AED', '#E11D48', '#16A34A', '#D4F82A', '#09090B'];

export const CAPTION_PRESETS: CaptionPreset[] = [
  {
    id: 'hormozi',
    name: 'Hormozi Bold',
    subtitle: 'Upper bold · Pop word',
    sampleWords: ['STOP', 'SCROLLING', 'NOW'],
    activeSampleIndex: 1,
    defaults: {
      fontFamily: 'Montserrat',
      fontSize: 82,
      uppercase: true,
      wordsPerLine: 3,
      primaryColor: '#FFFFFF',
      highlightColor: '#FACC15',
      boxColor: '#000000',
      outlineColor: '#000000',
      outlineWidth: 11,
    },
  },
  {
    id: 'karaoke',
    name: 'Karaoke Box',
    subtitle: 'Active word pill',
    sampleWords: ['WATCH', 'THIS', 'TRICK'],
    activeSampleIndex: 1,
    defaults: {
      fontFamily: 'Poppins',
      fontSize: 72,
      uppercase: true,
      wordsPerLine: 3,
      primaryColor: '#FFFFFF',
      highlightColor: '#FFFFFF',
      boxColor: '#7C3AED',
      outlineColor: '#000000',
      outlineWidth: 7,
    },
  },
  {
    id: 'oneword',
    name: 'One-Word Pop',
    subtitle: 'Springy bounce focus',
    sampleWords: ['VIRAL'],
    activeSampleIndex: 0,
    defaults: {
      fontFamily: 'Anton',
      fontSize: 112,
      uppercase: true,
      wordsPerLine: 1,
      primaryColor: '#FFFFFF',
      highlightColor: '#D4F82A',
      boxColor: '#000000',
      outlineColor: '#000000',
      outlineWidth: 12,
    },
  },
  {
    id: 'neon',
    name: 'Neon Glow',
    subtitle: 'Cyan & magenta glow',
    sampleWords: ['BUILD', 'FASTER', 'TODAY'],
    activeSampleIndex: 1,
    defaults: {
      fontFamily: 'Poppins',
      fontSize: 74,
      uppercase: true,
      wordsPerLine: 3,
      primaryColor: '#F8FAFC',
      highlightColor: '#22D3EE',
      boxColor: '#EC4899',
      outlineColor: '#09090B',
      outlineWidth: 6,
    },
  },
  {
    id: 'minimal',
    name: 'Minimal Clean',
    subtitle: 'Soft translucent bar',
    sampleWords: ['Keep', 'your', 'message', 'clear'],
    activeSampleIndex: 2,
    defaults: {
      fontFamily: 'Roboto',
      fontSize: 54,
      uppercase: false,
      wordsPerLine: 5,
      primaryColor: '#F4F4F5',
      highlightColor: '#D4F82A',
      boxColor: '#09090B',
      outlineColor: '#000000',
      outlineWidth: 0,
    },
  },
  {
    id: 'emoji',
    name: 'Emoji Pop',
    subtitle: 'Floating active emoji',
    sampleWords: ['HUGE', 'GROWTH', 'HACK'],
    activeSampleIndex: 1,
    sampleEmoji: '🚀',
    defaults: {
      fontFamily: 'Montserrat',
      fontSize: 78,
      uppercase: true,
      wordsPerLine: 3,
      primaryColor: '#FFFFFF',
      highlightColor: '#22C55E',
      boxColor: '#000000',
      outlineColor: '#000000',
      outlineWidth: 10,
    },
  },
];

export function getPresetById(id: PresetId): CaptionPreset {
  return CAPTION_PRESETS.find((p) => p.id === id) ?? CAPTION_PRESETS[0];
}

export function createStyleFromPreset(id: PresetId, keepSafeZoneY?: number): CaptionStyle {
  const preset = getPresetById(id);
  return {
    presetId: preset.id,
    ...preset.defaults,
    safeZoneY: keepSafeZoneY ?? DEFAULT_SAFE_ZONE_Y,
  };
}

export function getFontConfig(fontFamily: CaptionFontFamily) {
  return FONT_FAMILIES.find((f) => f.id === fontFamily) ?? FONT_FAMILIES[0];
}
