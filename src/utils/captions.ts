import type {
  CaptionLine,
  CaptionWord,
  FitMode,
  Rect,
  WordsPerLineMode,
} from '../types/captions';

export const ALLOWED_VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.3gp',
  '.3g2',
  '.mkv',
  '.avi',
  '.mts',
]);

export const FILLER_WORD_TOKENS = new Set([
  'um',
  'uh',
  'uhh',
  'umm',
  'er',
  'erm',
  'ah',
  'hmm',
  'like',
]);

export const SAFE_ZONE_Y_MIN = 0.18;
export const SAFE_ZONE_Y_MAX = 0.78;

export interface FileValidationResult {
  valid: boolean;
  extension: string;
  needsServerAudioFallback: boolean;
  error?: string;
}

export function getFileExtension(filename: string): string {
  const clean = filename.trim().split('?')[0].split('#')[0];
  const idx = clean.lastIndexOf('.');
  if (idx < 0 || idx === clean.length - 1) return '';
  return clean.slice(idx).toLowerCase();
}

/**
 * Validates mobile video uploads using BOTH MIME type and file extension fallback.
 * iOS Safari and Android file managers frequently omit file.type or report
 * application/octet-stream for .mov/.m4v/.3gp recordings.
 */
export function validateVideoFile(file: {
  name: string;
  type: string;
  size?: number;
}): FileValidationResult {
  const ext = getFileExtension(file.name);
  const mime = (file.type || '').toLowerCase().trim();

  if (typeof file.size === 'number' && file.size === 0) {
    return {
      valid: false,
      extension: ext,
      needsServerAudioFallback: false,
      error: 'Selected file is empty. Please choose another video clip.',
    };
  }

  const mimeIsVideo = mime.startsWith('video/');
  const extIsVideo = ALLOWED_VIDEO_EXTENSIONS.has(ext);
  const mimeIsGeneric = mime === '' || mime === 'application/octet-stream';

  if (!mimeIsVideo && !(extIsVideo && (mimeIsGeneric || mime.startsWith('audio/') || mime === 'video/quicktime'))) {
    if (!extIsVideo) {
      return {
        valid: false,
        extension: ext,
        needsServerAudioFallback: false,
        error: `Unsupported file (${ext || mime || 'unknown'}). Upload .mp4, .mov, .m4v, .webm, or .3gp.`,
      };
    }
  }

  // HEVC .mov / .3gp / .mkv frequently fail browser decodeAudioData and benefit from server fallback
  const needsServerAudioFallback =
    ext === '.mov' || ext === '.3gp' || ext === '.3g2' || ext === '.mkv' || ext === '.mts' || ext === '.avi';

  return {
    valid: true,
    extension: ext || (mimeIsVideo ? `.${mime.split('/')[1]?.replace('quicktime', 'mov') || 'mp4'}` : '.mp4'),
    needsServerAudioFallback,
  };
}

export function normalizeWordToken(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^[^a-z0-9']+|[^a-z0-9']+$/gi, '');
}

export function isFillerWord(word: string): boolean {
  return FILLER_WORD_TOKENS.has(normalizeWordToken(word));
}

export function filterFillerWords(words: CaptionWord[]): CaptionWord[] {
  const out: CaptionWord[] = [];
  for (let i = 0; i < words.length; i++) {
    const curr = words[i];
    if (curr.deleted) continue;
    const token = normalizeWordToken(curr.word);
    // Remove multi-word "you know" filler phrase
    if (
      token === 'you' &&
      i + 1 < words.length &&
      !words[i + 1].deleted &&
      normalizeWordToken(words[i + 1].word) === 'know'
    ) {
      const next = words[i + 1];
      const gap = next.start - curr.end;
      if (gap < 0.35 && /[,.…—-]?$/.test(next.word)) {
        i += 1;
        continue;
      }
    }
    if (FILLER_WORD_TOKENS.has(token)) {
      continue;
    }
    out.push(curr);
  }
  return out;
}

/**
 * Repairs missing, NaN, negative, inverted, or overlapping word timestamps so
 * caption rendering and SRT export never break or flicker.
 */
export function repairTimestamps(
  rawWords: Partial<CaptionWord>[],
  durationSec?: number
): CaptionWord[] {
  const maxDur =
    typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
      ? durationSec
      : undefined;

  const minWordDur = 0.08;
  const cleaned: CaptionWord[] = [];

  for (let i = 0; i < rawWords.length; i++) {
    const entry = rawWords[i];
    const wordText = typeof entry.word === 'string' ? entry.word.trim() : '';
    if (!wordText) continue;

    let start =
      typeof entry.start === 'number' && Number.isFinite(entry.start)
        ? Math.max(0, entry.start)
        : Number(entry.start);
    let end =
      typeof entry.end === 'number' && Number.isFinite(entry.end)
        ? Math.max(0, entry.end)
        : Number(entry.end);

    if (!Number.isFinite(start) || start < 0) {
      const prevEnd = cleaned.length > 0 ? cleaned[cleaned.length - 1].end : 0;
      start = prevEnd + 0.02;
    }
    if (!Number.isFinite(end) || end <= start) {
      end = start + 0.28;
    }

    // Prevent overlap with previous word
    if (cleaned.length > 0) {
      const prev = cleaned[cleaned.length - 1];
      if (start < prev.start + minWordDur) {
        start = prev.start + minWordDur;
      }
      if (prev.end > start) {
        prev.end = Number(Math.max(prev.start + minWordDur, start).toFixed(3));
      }
      if (end <= start) {
        end = start + minWordDur;
      }
    }

    const emoji =
      typeof entry.emoji === 'string' && entry.emoji.trim().length > 0
        ? entry.emoji.trim().slice(0, 8)
        : undefined;

    cleaned.push({
      id: typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `w-${cleaned.length}-${i}`,
      word: wordText,
      start: Number(start.toFixed(3)),
      end: Number(end.toFixed(3)),
      ...(emoji ? { emoji } : {}),
      ...(entry.deleted ? { deleted: true } : {}),
    });
  }

  // Clamp to clip duration while keeping every word strictly monotonic
  if (maxDur && cleaned.length > 0) {
    const lastEnd = cleaned[cleaned.length - 1].end;
    if (lastEnd > maxDur && lastEnd > 0) {
      const scale = maxDur / lastEnd;
      for (const w of cleaned) {
        w.start = Number(Math.min(Math.max(0, w.start * scale), Math.max(0, maxDur - 0.04)).toFixed(3));
        w.end = Number(Math.min(maxDur, Math.max(w.start + 0.04, w.end * scale)).toFixed(3));
      }
    }
  }

  return cleaned;
}

/**
 * Parses and validates raw JSON returned by Gemini (handling optional markdown
 * code fences or wrapped objects like `{ words: [...] }`).
 */
export function parseGeminiTranscript(
  rawText: string,
  durationSec?: number
): { words: CaptionWord[]; error?: string } {
  if (!rawText || typeof rawText !== 'string') {
    return { words: [], error: 'Empty transcription response from AI.' };
  }

  let cleaned = rawText.trim();
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Attempt to extract outermost JSON array or object
    const arrStart = cleaned.indexOf('[');
    const arrEnd = cleaned.lastIndexOf(']');
    const objStart = cleaned.indexOf('{');
    const objEnd = cleaned.lastIndexOf('}');
    try {
      if (objStart >= 0 && objEnd > objStart && (arrStart < 0 || objStart < arrStart)) {
        parsed = JSON.parse(cleaned.slice(objStart, objEnd + 1));
      } else if (arrStart >= 0 && arrEnd > arrStart) {
        parsed = JSON.parse(cleaned.slice(arrStart, arrEnd + 1));
      } else {
        return { words: [], error: 'Could not parse JSON transcript returned by AI.' };
      }
    } catch {
      return { words: [], error: 'AI returned malformed JSON transcript.' };
    }
  }

  let candidateArray: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    candidateArray = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.words)) candidateArray = obj.words;
    else if (Array.isArray(obj.transcript)) candidateArray = obj.transcript;
    else if (Array.isArray(obj.segments)) candidateArray = obj.segments;
  }

  if (!candidateArray) {
    return { words: [], error: 'Transcript JSON did not contain a word list.' };
  }

  const normalized: Partial<CaptionWord>[] = candidateArray
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item, idx) => ({
      id: `ai-${idx}`,
      word: String(item.word ?? item.text ?? '').trim(),
      start: Number(item.start ?? item.startTime ?? item.from),
      end: Number(item.end ?? item.endTime ?? item.to),
      emoji: typeof item.emoji === 'string' ? item.emoji : undefined,
    }));

  const repaired = repairTimestamps(normalized, durationSec);
  if (repaired.length === 0) {
    return { words: [], error: 'No spoken words detected in this audio clip.' };
  }
  return { words: repaired };
}

export function groupWordsIntoLines(
  words: CaptionWord[],
  mode: WordsPerLineMode,
  pauseSplitSec = 0.65
): CaptionLine[] {
  const active = words.filter((w) => !w.deleted);
  if (active.length === 0) return [];

  const maxWords = mode === 1 ? 1 : mode === 3 ? 3 : 5;
  const maxChars = mode === 1 ? 14 : mode === 3 ? 22 : 34;

  const lines: CaptionLine[] = [];
  let bucket: CaptionWord[] = [];
  let charCount = 0;

  const flush = () => {
    if (bucket.length === 0) return;
    lines.push({
      words: bucket,
      start: bucket[0].start,
      end: bucket[bucket.length - 1].end,
    });
    bucket = [];
    charCount = 0;
  };

  for (let i = 0; i < active.length; i++) {
    const word = active[i];
    const prev = bucket[bucket.length - 1];
    const pause = prev ? word.start - prev.end : 0;

    if (prev && pause >= pauseSplitSec) {
      flush();
    }

    const projectedChars = charCount + (bucket.length > 0 ? 1 : 0) + word.word.length;
    if (bucket.length >= maxWords || (bucket.length > 0 && projectedChars > maxChars)) {
      flush();
    }

    bucket.push(word);
    charCount += (bucket.length > 1 ? 1 : 0) + word.word.length;

    // Respect strong sentence boundaries
    if (/[.!?]$/.test(word.word) && mode > 1) {
      flush();
    }
  }
  flush();

  return lines;
}

/**
 * Wraps words into visual rows strictly bounded by maxWidth so captions
 * never overflow past left/right 9:16 safe margins.
 */
export function wrapWordsToWidth(
  words: CaptionWord[],
  maxWidth: number,
  measureText: (text: string) => number,
  spaceWidth: number
): CaptionWord[][] {
  if (words.length === 0) return [];
  const rows: CaptionWord[][] = [];
  let currentRow: CaptionWord[] = [];
  let currentWidth = 0;

  for (const word of words) {
    const w = Math.max(0, measureText(word.word));
    const added = currentRow.length === 0 ? w : spaceWidth + w;
    if (currentRow.length > 0 && currentWidth + added > maxWidth) {
      rows.push(currentRow);
      currentRow = [word];
      currentWidth = w;
    } else {
      currentRow.push(word);
      currentWidth += added;
    }
  }
  if (currentRow.length > 0) {
    rows.push(currentRow);
  }
  return rows;
}

export function findActiveLine(
  lines: CaptionLine[],
  currentTime: number
): { line: CaptionLine; lineIndex: number; activeWordIndex: number } | null {
  if (lines.length === 0) return null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nextStart = i + 1 < lines.length ? lines[i + 1].start : Infinity;
    const holdUntil = Math.min(nextStart, line.end + 0.32);

    if (currentTime >= line.start - 0.04 && currentTime <= holdUntil) {
      let activeIdx = line.words.length - 1;
      for (let j = 0; j < line.words.length; j++) {
        const w = line.words[j];
        if (currentTime >= w.start - 0.03 && currentTime <= w.end + 0.05) {
          activeIdx = j;
          break;
        }
        if (currentTime < w.start) {
          activeIdx = Math.max(0, j - 1);
          break;
        }
      }
      return { line, lineIndex: i, activeWordIndex: activeIdx };
    }
  }
  return null;
}

function pad2(n: number): string {
  return String(Math.floor(n)).padStart(2, '0');
}

function formatSrtTimestamp(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const totalMs = Math.round(safe * 1000);
  const hrs = Math.floor(totalMs / 3_600_000);
  const mins = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${pad2(hrs)}:${pad2(mins)}:${pad2(secs)},${String(ms).padStart(3, '0')}`;
}

export function buildSrt(
  words: CaptionWord[],
  wordsPerLine: WordsPerLineMode,
  includeEmojis = false
): string {
  const lines = groupWordsIntoLines(words, wordsPerLine);
  return lines
    .map((line, index) => {
      const start = formatSrtTimestamp(line.start);
      const end = formatSrtTimestamp(Math.max(line.start + 0.1, line.end));
      const text = line.words
        .map((w) => (includeEmojis && w.emoji ? `${w.word} ${w.emoji}` : w.word))
        .join(' ');
      return `${index + 1}\n${start} --> ${end}\n${text}`;
    })
    .join('\n\n');
}

export function formatTimecode(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const tenths = Math.floor((safe - Math.floor(safe)) * 10);
  return `${mins}:${pad2(secs)}.${tenths}`;
}

export function clampSafeZoneY(yRatio: number): number {
  if (!Number.isFinite(yRatio)) return 0.67;
  return Math.max(SAFE_ZONE_Y_MIN, Math.min(SAFE_ZONE_Y_MAX, Number(yRatio.toFixed(3))));
}

/**
 * Computes source-to-9:16 destination rectangle using cover or contain fit
 * so videos of any aspect ratio scale cleanly with zero stretching.
 */
export function computeFitRect(
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
  mode: FitMode
): Rect {
  const sw = Math.max(1, srcWidth);
  const sh = Math.max(1, srcHeight);
  const srcAspect = sw / sh;
  const dstAspect = dstWidth / dstHeight;

  let width = dstWidth;
  let height = dstHeight;

  if (mode === 'cover') {
    if (srcAspect > dstAspect) {
      height = dstHeight;
      width = height * srcAspect;
    } else {
      width = dstWidth;
      height = width / srcAspect;
    }
  } else {
    if (srcAspect > dstAspect) {
      width = dstWidth;
      height = width / srcAspect;
    } else {
      height = dstHeight;
      width = height * srcAspect;
    }
  }

  return {
    x: (dstWidth - width) / 2,
    y: (dstHeight - height) / 2,
    width,
    height,
  };
}
