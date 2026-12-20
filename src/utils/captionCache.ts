import type { CaptionLine, CaptionStyle, PresetId } from '../types/captions';

/**
 * Returns the entrance animation duration (seconds) for a given preset.
 * After this window passes on the active word, the caption typography is static
 * and can be blitted directly from an offscreen canvas cache at zero text cost.
 */
export function getCaptionAnimationDuration(presetId: PresetId): number {
  switch (presetId) {
    case 'minimal':
      return 0;
    case 'karaoke':
      return 0.16;
    case 'hormozi':
    case 'neon':
    case 'emoji':
      return 0.18;
    case 'oneword':
      return 0.22;
    default:
      return 0.18;
  }
}

/**
 * Builds a deterministic cache key describing the rendered caption overlay.
 * Returns null when no caption line is active (so the caller skips drawing completely).
 *
 * When the active word's entrance spring animation has finished, the key stabilizes
 * to "settled" so every subsequent frame reuses the exact same offscreen bitmap.
 */
export function computeCaptionCacheKey(
  line: CaptionLine | null,
  activeWordIndex: number,
  style: CaptionStyle,
  currentTime: number
): string | null {
  if (!line || line.words.length === 0) return null;

  const activeWord = line.words[activeWordIndex];
  const elapsed = Math.max(0, currentTime - (activeWord?.start ?? line.start));
  const animDuration = getCaptionAnimationDuration(style.presetId);

  const hasFloatingEmoji =
    style.presetId === 'emoji' &&
    Boolean(activeWord?.emoji || line.words.some((w) => Boolean(w.emoji)));

  let animPhase = 'settled';
  if (hasFloatingEmoji) {
    // Emoji floats continuously — quantize to 30fps steps to stay smooth while still avoiding duplicate redraws
    animPhase = `f${Math.floor(Math.max(0, currentTime) * 30)}`;
  } else if (animDuration > 0 && elapsed < animDuration) {
    animPhase = `a${Math.floor(elapsed * 30)}`;
  }

  const lineWordsKey = line.words
    .map((w) => `${w.word}~${w.emoji ?? ''}`)
    .join('|');

  return [
    line.start.toFixed(3),
    lineWordsKey,
    activeWordIndex,
    style.presetId,
    style.fontFamily,
    style.fontSize,
    style.wordsPerLine,
    style.primaryColor,
    style.highlightColor,
    style.boxColor,
    style.outlineColor,
    style.outlineWidth,
    style.uppercase ? 1 : 0,
    style.safeZoneY.toFixed(4),
    animPhase,
  ].join('::');
}
