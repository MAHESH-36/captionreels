export type PresetId =
  | 'hormozi'
  | 'karaoke'
  | 'oneword'
  | 'neon'
  | 'minimal'
  | 'emoji';

export type CaptionFontFamily =
  | 'Montserrat'
  | 'Poppins'
  | 'Anton'
  | 'Impact'
  | 'Roboto';

export type WordsPerLineMode = 1 | 3 | 5;

export type FitMode = 'cover' | 'contain';

export type TabId = 'styles' | 'customize' | 'edit' | 'export';

export interface CaptionWord {
  id: string;
  word: string;
  start: number;
  end: number;
  emoji?: string;
  deleted?: boolean;
}

export interface CaptionLine {
  words: CaptionWord[];
  start: number;
  end: number;
}

export interface CaptionStyle {
  presetId: PresetId;
  fontFamily: CaptionFontFamily;
  fontSize: number; // px on 1080x1920 reference canvas (e.g. 52..118)
  uppercase: boolean;
  wordsPerLine: WordsPerLineMode;
  primaryColor: string;
  highlightColor: string;
  boxColor: string;
  outlineColor: string;
  outlineWidth: number; // px on 1080x1920 reference canvas (0..18)
  safeZoneY: number; // normalized ratio inside safe zone (0.18..0.78)
}

export interface CaptionPreset {
  id: PresetId;
  name: string;
  subtitle: string;
  sampleWords: string[];
  activeSampleIndex: number;
  sampleEmoji?: string;
  defaults: Omit<CaptionStyle, 'presetId' | 'safeZoneY'>;
}

export interface VideoSourceInfo {
  kind: 'demo' | 'upload';
  name: string;
  sizeBytes?: number;
  duration: number;
  width: number;
  height: number;
  extension: string;
}

export interface ExportProgressState {
  status: 'idle' | 'preparing' | 'rendering' | 'muxing' | 'done' | 'error';
  progress: number; // 0..100
  message: string;
  downloadUrl: string | null;
  filename: string;
  engineLabel?: string;
  sizeBytes?: number;
  error?: string;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
