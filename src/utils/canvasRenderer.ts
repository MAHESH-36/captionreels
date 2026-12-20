import type { CaptionLine, CaptionStyle, CaptionWord, FitMode } from '../types/captions';
import {
  computeFitRect,
  findActiveLine,
  groupWordsIntoLines,
  wrapWordsToWidth,
} from './captions';
import { computeCaptionCacheKey } from './captionCache';
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  SAFE_MARGIN_LEFT,
  SAFE_MARGIN_RIGHT,
  SAFE_TOP_RATIO,
  SAFE_BOTTOM_RATIO,
  getFontConfig,
} from './presets';

/**
 * Reusable offscreen 1080x1920 transparent layer holding the most recently drawn caption.
 * Avoids re-measuring text, stroking, and applying expensive shadowBlur on unchanged frames.
 */
export class CaptionOverlayCache {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D | null;
  lastKey: string | null = null;

  constructor(width = CANVAS_WIDTH, height = CANVAS_HEIGHT) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    this.ctx = this.canvas.getContext('2d');
  }

  invalidate() {
    this.lastKey = null;
  }

  dispose() {
    this.lastKey = null;
    this.canvas.width = 0;
    this.canvas.height = 0;
  }
}

export interface RenderFrameOptions {
  ctx: CanvasRenderingContext2D;
  source: HTMLVideoElement | HTMLImageElement | null;
  sourceWidth: number;
  sourceHeight: number;
  isDemoPoster?: boolean;
  fitMode: FitMode;
  words: CaptionWord[];
  preGroupedLines?: CaptionLine[];
  overlayCache?: CaptionOverlayCache;
  style: CaptionStyle;
  currentTime: number;
  duration: number;
  showSafeZoneGuides?: boolean;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function springPopScale(elapsed: number, peak = 1.16, duration = 0.22): number {
  if (elapsed <= 0) return 0.9;
  if (elapsed >= duration) return 1;
  const t = elapsed / duration;
  // Crisp overshoot spring curve (zero jitter)
  const easeOut = 1 - Math.pow(1 - t, 3);
  const bump = Math.sin(t * Math.PI) * (peak - 1);
  return 0.92 + 0.08 * easeOut + bump;
}

function bounceEntranceScale(elapsed: number, duration = 0.24): number {
  if (elapsed <= 0) return 0.65;
  if (elapsed >= duration) return 1;
  const t = elapsed / duration;
  const c1 = 1.70158;
  const c3 = c1 + 1;
  const eased = 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  return 0.65 + 0.35 * eased;
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return `rgba(${r},${g},${b},${alpha})`;
  }
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${alpha})`;
  }
  return `rgba(0,0,0,${alpha})`;
}

function drawCaptionLayer(
  ctx: CanvasRenderingContext2D,
  line: CaptionLine,
  activeWordIndex: number,
  style: CaptionStyle,
  currentTime: number
) {
  const fontMeta = getFontConfig(style.fontFamily);
  const maxLineWidth = CANVAS_WIDTH - SAFE_MARGIN_LEFT - SAFE_MARGIN_RIGHT;
  const safeCenterX = SAFE_MARGIN_LEFT + maxLineWidth / 2;
  const baseY = style.safeZoneY * CANVAS_HEIGHT;

  const transformWord = (text: string) =>
    style.uppercase ? text.toUpperCase() : text;

  // Auto-scale font down slightly if a single very long word would exceed safe width
  let fontSize = style.fontSize;
  ctx.font = `${fontMeta.weight} ${fontSize}px ${fontMeta.cssFamily}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';

  const longestWord = line.words.reduce(
    (max, w) => Math.max(max, ctx.measureText(transformWord(w.word)).width),
    0
  );
  if (longestWord > maxLineWidth * 0.92 && longestWord > 0) {
    fontSize = Math.max(36, Math.floor(fontSize * ((maxLineWidth * 0.92) / longestWord)));
    ctx.font = `${fontMeta.weight} ${fontSize}px ${fontMeta.cssFamily}`;
  }

  const displayWords = line.words.map((w) => ({
    ...w,
    word: transformWord(w.word),
  }));

  const spaceMultiplier =
    style.presetId === 'karaoke' ? 2.25 : style.presetId === 'minimal' ? 1.1 : 1.55;
  const spaceWidth = ctx.measureText(' ').width * spaceMultiplier;
  const rows = wrapWordsToWidth(
    displayWords,
    maxLineWidth,
    (text) => ctx.measureText(text).width,
    spaceWidth
  );

  const lineHeight = fontSize * (style.presetId === 'minimal' ? 1.32 : 1.18);
  const totalBlockHeight = rows.length * lineHeight;
  const blockTopY = baseY - totalBlockHeight / 2;

  // Minimal Clean draws one sleek translucent rounded pill behind the full caption block
  if (style.presetId === 'minimal') {
    const rowWidths = rows.map(
      (r) =>
        r.reduce((acc, w) => acc + ctx.measureText(w.word).width, 0) +
        Math.max(0, r.length - 1) * spaceWidth
    );
    const pillW = Math.min(maxLineWidth + 40, Math.max(...rowWidths) + 56);
    const pillH = totalBlockHeight + 34;
    ctx.save();
    ctx.fillStyle = hexToRgba(style.boxColor || '#09090B', 0.78);
    drawRoundedRect(
      ctx,
      safeCenterX - pillW / 2,
      blockTopY - 17,
      pillW,
      pillH,
      24
    );
    ctx.fill();
    ctx.restore();
  }

  // Emoji Pop: render floating animated emoji above active caption block when available
  if (style.presetId === 'emoji') {
    const activeWord = line.words[activeWordIndex];
    const lineEmoji =
      activeWord?.emoji || line.words.find((w) => Boolean(w.emoji))?.emoji;
    if (lineEmoji) {
      const emojiElapsed = Math.max(0, currentTime - (activeWord?.start ?? line.start));
      const scale = bounceEntranceScale(emojiElapsed, 0.28);
      const floatY = Math.sin(currentTime * 6) * 8;
      ctx.save();
      ctx.translate(safeCenterX, blockTopY - fontSize * 0.85 + floatY);
      ctx.scale(scale, scale);
      ctx.font = `${Math.round(fontSize * 1.15)}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.shadowColor = 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = 18;
      ctx.fillText(lineEmoji, 0, 0);
      ctx.restore();
      // Restore caption font
      ctx.font = `${fontMeta.weight} ${fontSize}px ${fontMeta.cssFamily}`;
    }
  }

  // Draw each wrapped row centered inside the safe zone
  let globalWordIndex = 0;
  for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const row = rows[rowIdx];
    const rowY = blockTopY + rowIdx * lineHeight + lineHeight / 2;

    const measured = row.map((w) => ctx.measureText(w.word).width);
    const rowWidth =
      measured.reduce((a, b) => a + b, 0) + Math.max(0, row.length - 1) * spaceWidth;
    let cursorX = safeCenterX - rowWidth / 2;

    for (let wi = 0; wi < row.length; wi++) {
      const wordObj = row[wi];
      const wordWidth = measured[wi];
      const wordCenterX = cursorX + wordWidth / 2;
      const isActive = globalWordIndex === activeWordIndex;
      const elapsed = Math.max(0, currentTime - wordObj.start);

      ctx.save();
      ctx.translate(wordCenterX, rowY);

      let scale = 1;
      if (style.presetId === 'oneword') {
        scale = bounceEntranceScale(elapsed, 0.22);
      } else if (style.presetId === 'hormozi' && isActive) {
        scale = springPopScale(elapsed, 1.15, 0.18);
      } else if (style.presetId === 'emoji' && isActive) {
        scale = springPopScale(elapsed, 1.12, 0.18);
      } else if (style.presetId === 'karaoke' && isActive) {
        scale = springPopScale(elapsed, 1.07, 0.16);
      } else if (style.presetId === 'neon' && isActive) {
        scale = springPopScale(elapsed, 1.09, 0.18);
      }
      ctx.scale(scale, scale);

      // Karaoke rounded pill behind the active spoken word
      if (style.presetId === 'karaoke' && isActive) {
        const padX = Math.max(18, fontSize * 0.24);
        const padY = Math.max(10, fontSize * 0.16);
        ctx.save();
        ctx.fillStyle = style.boxColor;
        ctx.shadowColor = 'rgba(0,0,0,0.45)';
        ctx.shadowBlur = 16;
        ctx.shadowOffsetY = 6;
        drawRoundedRect(
          ctx,
          -wordWidth / 2 - padX,
          -fontSize / 2 - padY + 4,
          wordWidth + padX * 2,
          fontSize + padY * 2 - 6,
          20
        );
        ctx.fill();
        ctx.restore();
      }

      // Glow / drop shadow setup
      if (style.presetId === 'neon' && isActive) {
        ctx.shadowColor = style.highlightColor;
        ctx.shadowBlur = 34;
      } else if (style.presetId !== 'minimal') {
        ctx.shadowColor = 'rgba(0,0,0,0.85)';
        ctx.shadowBlur = 16;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 7;
      }

      // Thick outer stroke for high readability
      if (style.outlineWidth > 0 && style.presetId !== 'minimal') {
        ctx.lineJoin = 'round';
        ctx.miterLimit = 2;
        ctx.lineWidth = style.outlineWidth * 1.9;
        ctx.strokeStyle = style.outlineColor;
        ctx.strokeText(wordObj.word, 0, 0);
      }

      // Extra magenta bloom pass for Neon Glow active word
      if (style.presetId === 'neon' && isActive) {
        ctx.save();
        ctx.shadowColor = style.boxColor || '#EC4899';
        ctx.shadowBlur = 58;
        ctx.fillStyle = style.highlightColor;
        ctx.fillText(wordObj.word, 0, 0);
        ctx.restore();
      }

      // Final crisp fill
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      if (isActive) {
        ctx.fillStyle =
          style.presetId === 'karaoke' ? '#FFFFFF' : style.highlightColor;
      } else {
        ctx.fillStyle = style.primaryColor;
      }
      ctx.fillText(wordObj.word, 0, 0);

      ctx.restore();

      cursorX += wordWidth + spaceWidth;
      globalWordIndex++;
    }
  }
}

/**
 * Draws a single 1080x1920 vertical frame with zero watermarks.
 * Safe-zone guide overlays are ONLY drawn when `showSafeZoneGuides` is true (preview mode).
 * When `overlayCache` is provided, caption typography is rendered onto an offscreen canvas
 * and blitted with drawImage on unchanged frames for dramatically faster 1080p export & playback.
 */
export function renderCaptionFrame({
  ctx,
  source,
  sourceWidth,
  sourceHeight,
  isDemoPoster = false,
  fitMode,
  words,
  preGroupedLines,
  overlayCache,
  style,
  currentTime,
  duration,
  showSafeZoneGuides = false,
}: RenderFrameOptions) {
  ctx.save();
  ctx.fillStyle = '#09090B';
  ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

  // 1. Background media (strictly fitted to 9:16 1080x1920)
  if (source && sourceWidth > 0 && sourceHeight > 0) {
    if (fitMode === 'contain') {
      // Subtle ambient blurred background fill for non-9:16 clips
      ctx.save();
      ctx.filter = 'blur(38px) brightness(0.45)';
      const bgRect = computeFitRect(sourceWidth, sourceHeight, CANVAS_WIDTH, CANVAS_HEIGHT, 'cover');
      ctx.drawImage(source, bgRect.x, bgRect.y, bgRect.width, bgRect.height);
      ctx.restore();
    }

    const rect = computeFitRect(sourceWidth, sourceHeight, CANVAS_WIDTH, CANVAS_HEIGHT, fitMode);
    if (isDemoPoster) {
      // Gentle Ken Burns push-in for alive demo playback
      const progress = duration > 0 ? Math.min(1, Math.max(0, currentTime / duration)) : 0;
      const zoom = 1 + 0.055 * progress;
      const panX = Math.sin(progress * Math.PI) * -14;
      const panY = -12 * progress;
      ctx.save();
      ctx.translate(CANVAS_WIDTH / 2 + panX, CANVAS_HEIGHT / 2 + panY);
      ctx.scale(zoom, zoom);
      ctx.drawImage(
        source,
        rect.x - CANVAS_WIDTH / 2,
        rect.y - CANVAS_HEIGHT / 2,
        rect.width,
        rect.height
      );
      ctx.restore();
    } else {
      ctx.drawImage(source, rect.x, rect.y, rect.width, rect.height);
    }
  } else {
    // Rich dark studio fallback if media hasn't decoded yet
    const grad = ctx.createLinearGradient(0, 0, 0, CANVAS_HEIGHT);
    grad.addColorStop(0, '#18181D');
    grad.addColorStop(0.55, '#0F0F13');
    grad.addColorStop(1, '#09090B');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  }

  // Subtle bottom readability gradient scrim
  const scrim = ctx.createLinearGradient(0, CANVAS_HEIGHT * 0.48, 0, CANVAS_HEIGHT);
  scrim.addColorStop(0, 'rgba(0,0,0,0)');
  scrim.addColorStop(0.55, 'rgba(0,0,0,0.34)');
  scrim.addColorStop(1, 'rgba(0,0,0,0.68)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, CANVAS_HEIGHT * 0.48, CANVAS_WIDTH, CANVAS_HEIGHT * 0.52);

  // 2. Render active animated caption line inside 9:16 safe margins (cached offscreen when unchanged)
  const effectiveWordsPerLine = style.presetId === 'oneword' ? 1 : style.wordsPerLine;
  const lines = preGroupedLines ?? groupWordsIntoLines(words, effectiveWordsPerLine);
  const hit = findActiveLine(lines, currentTime);

  if (hit) {
    const { line, activeWordIndex } = hit;
    if (overlayCache && overlayCache.ctx) {
      const cacheKey = computeCaptionCacheKey(line, activeWordIndex, style, currentTime);
      if (cacheKey !== overlayCache.lastKey) {
        overlayCache.ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
        overlayCache.ctx.save();
        drawCaptionLayer(overlayCache.ctx, line, activeWordIndex, style, currentTime);
        overlayCache.ctx.restore();
        overlayCache.lastKey = cacheKey;
      }
      ctx.drawImage(overlayCache.canvas, 0, 0);
    } else {
      ctx.save();
      drawCaptionLayer(ctx, line, activeWordIndex, style, currentTime);
      ctx.restore();
    }
  }

  // 3. Preview-only Reels/Shorts safe-zone guides (NEVER drawn during export)
  if (showSafeZoneGuides) {
    ctx.save();
    const safeX = SAFE_MARGIN_LEFT;
    const safeW = CANVAS_WIDTH - SAFE_MARGIN_LEFT - SAFE_MARGIN_RIGHT;
    const safeY = SAFE_TOP_RATIO * CANVAS_HEIGHT;
    const safeH = (SAFE_BOTTOM_RATIO - SAFE_TOP_RATIO) * CANVAS_HEIGHT;

    // Dim unsafe bottom & right areas subtly
    ctx.fillStyle = 'rgba(212, 248, 42, 0.04)';
    ctx.fillRect(safeX, safeY, safeW, safeH);

    ctx.strokeStyle = 'rgba(212, 248, 42, 0.65)';
    ctx.lineWidth = 3;
    ctx.setLineDash([14, 10]);
    ctx.strokeRect(safeX, safeY, safeW, safeH);
    ctx.setLineDash([]);

    // Indicate Reels/Shorts right icon rail & bottom caption bar clearance
    ctx.fillStyle = 'rgba(255,255,255,0.42)';
    ctx.font = '600 22px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('SAFE CAPTION ZONE', safeX + 16, safeY + 34);

    // Subtle right-side Reels icon placeholders
    const railX = CANVAS_WIDTH - 64;
    for (let i = 0; i < 4; i++) {
      ctx.beginPath();
      ctx.arc(railX, CANVAS_HEIGHT * 0.56 + i * 116, 26, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,0.16)';
      ctx.fill();
    }
    // Bottom description bar clearance indicator
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    drawRoundedRect(ctx, 48, CANVAS_HEIGHT * 0.84, 580, 26, 13);
    ctx.fill();
    drawRoundedRect(ctx, 48, CANVAS_HEIGHT * 0.88, 390, 20, 10);
    ctx.fill();
    ctx.restore();
  }

  ctx.restore();
}
