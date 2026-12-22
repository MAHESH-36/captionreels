import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSrt,
  clampSafeZoneY,
  computeFitRect,
  filterFillerWords,
  findActiveLine,
  formatTimecode,
  groupWordsIntoLines,
  parseGeminiTranscript,
  repairTimestamps,
  validateVideoFile,
  wrapWordsToWidth,
} from './captions';
import { computeCaptionCacheKey, getCaptionAnimationDuration } from './captionCache';
import {
  DEFAULT_VIDEO_COLOR_SPACE,
  EXPORT_AUDIO_BITRATE,
  EXPORT_AUDIO_CHANNELS,
  EXPORT_AUDIO_SAMPLE_RATE,
  H264_CODEC_CANDIDATES,
  buildVideoEncoderConfigs,
  ensureEvenDimension,
  formatExportError,
  nextMonotonicTimestampUs,
  sanitizeVideoChunkMetadata,
  withTimeout,
} from './exportConfig';
import {
  RETRY_BACKOFF_MS,
  TRANSCRIBE_FALLBACK_MODELS,
  isRetryableHttpStatus,
  isTransientApiError,
  runWithModelFallback,
} from './transcribeRetry';
import { createStyleFromPreset } from './presets';

test('validateVideoFile accepts mobile .mov/.mp4/.m4v/.3gp with empty MIME type', () => {
  const iosMov = validateVideoFile({ name: 'IMG_4821.MOV', type: '', size: 1024000 });
  assert.equal(iosMov.valid, true);
  assert.equal(iosMov.extension, '.mov');
  assert.equal(iosMov.needsServerAudioFallback, true);

  const android3gp = validateVideoFile({
    name: 'clip.3gp',
    type: 'application/octet-stream',
    size: 512000,
  });
  assert.equal(android3gp.valid, true);
  assert.equal(android3gp.needsServerAudioFallback, true);

  const m4v = validateVideoFile({ name: 'reel.m4v', type: '', size: 2048 });
  assert.equal(m4v.valid, true);

  const webm = validateVideoFile({ name: 'capture.webm', type: 'video/webm', size: 4096 });
  assert.equal(webm.valid, true);
  assert.equal(webm.needsServerAudioFallback, false);
});

test('validateVideoFile rejects non-video and empty files', () => {
  const txt = validateVideoFile({ name: 'notes.txt', type: 'text/plain', size: 500 });
  assert.equal(txt.valid, false);
  assert.ok(txt.error);

  const empty = validateVideoFile({ name: 'clip.mp4', type: 'video/mp4', size: 0 });
  assert.equal(empty.valid, false);
});

test('repairTimestamps handles NaN, inverted, overlapping, and out-of-range timings', () => {
  const repaired = repairTimestamps(
    [
      { word: 'Hello', start: Number.NaN, end: -1 },
      { word: 'world', start: 0.1, end: 0.05 },
      { word: 'now', start: 0.2, end: 5.0 },
    ],
    2.5
  );
  assert.equal(repaired.length, 3);
  for (let i = 0; i < repaired.length; i++) {
    assert.ok(Number.isFinite(repaired[i].start));
    assert.ok(Number.isFinite(repaired[i].end));
    assert.ok(repaired[i].end > repaired[i].start);
    assert.ok(repaired[i].end <= 2.5);
    if (i > 0) {
      assert.ok(repaired[i].start >= repaired[i - 1].start);
    }
  }
});

test('parseGeminiTranscript handles markdown fences and wrapped objects', () => {
  const fenced = '```json\n{"words":[{"word":"Hi","start":0.1,"end":0.4,"emoji":"👋"},{"word":"there","start":0.42,"end":0.8}]}\n```';
  const res = parseGeminiTranscript(fenced, 5);
  assert.equal(res.error, undefined);
  assert.equal(res.words.length, 2);
  assert.equal(res.words[0].emoji, '👋');

  const bad = parseGeminiTranscript('not json at all');
  assert.equal(bad.words.length, 0);
  assert.ok(bad.error);
});

test('filterFillerWords removes um/uh/like without mutating source', () => {
  const input = [
    { id: '1', word: 'So', start: 0, end: 0.2 },
    { id: '2', word: 'um,', start: 0.2, end: 0.4 },
    { id: '3', word: 'this', start: 0.4, end: 0.6 },
    { id: '4', word: 'like', start: 0.6, end: 0.8 },
    { id: '5', word: 'works!', start: 0.8, end: 1.1 },
    { id: '6', word: 'uh', start: 1.1, end: 1.3 },
  ];
  const filtered = filterFillerWords(input);
  assert.deepEqual(
    filtered.map((w) => w.word),
    ['So', 'this', 'works!']
  );
  assert.equal(input.length, 6);
});

test('groupWordsIntoLines respects wordsPerLine modes and pauses', () => {
  const words = repairTimestamps([
    { word: 'One', start: 0, end: 0.3 },
    { word: 'two', start: 0.32, end: 0.6 },
    { word: 'three', start: 0.62, end: 0.9 },
    { word: 'four', start: 2.0, end: 2.3 },
    { word: 'five', start: 2.35, end: 2.6 },
  ]);

  const single = groupWordsIntoLines(words, 1);
  assert.equal(single.length, 5);

  const triple = groupWordsIntoLines(words, 3);
  assert.equal(triple.length, 2);
  assert.equal(triple[0].words.length, 3);
  assert.equal(triple[1].words.length, 2);
});

test('wrapWordsToWidth prevents text from overflowing safe margins', () => {
  const words = repairTimestamps([
    { word: 'SUPERLONG', start: 0, end: 0.3 },
    { word: 'VERTICAL', start: 0.3, end: 0.6 },
    { word: 'CAPTION', start: 0.6, end: 0.9 },
  ]);
  const rows = wrapWordsToWidth(words, 120, (t) => t.length * 10, 8);
  assert.equal(rows.length, 3);
});

test('findActiveLine locates current line and active word index', () => {
  const words = repairTimestamps([
    { word: 'Hello', start: 0.2, end: 0.5 },
    { word: 'world', start: 0.52, end: 0.9 },
  ]);
  const lines = groupWordsIntoLines(words, 3);
  const hit = findActiveLine(lines, 0.6);
  assert.ok(hit);
  assert.equal(hit.activeWordIndex, 1);
  assert.equal(findActiveLine(lines, 3.0), null);
});

test('buildSrt outputs valid SRT cues and timestamps', () => {
  const words = repairTimestamps([
    { word: 'Hello', start: 0.5, end: 1.0 },
    { word: 'world', start: 1.05, end: 1.75, emoji: '🌍' },
  ]);
  const srt = buildSrt(words, 3, true);
  assert.ok(srt.includes('00:00:00,500 --> 00:00:01,750'));
  assert.ok(srt.includes('Hello world 🌍'));
});

test('computeFitRect and clampSafeZoneY keep geometry bounded', () => {
  const contained = computeFitRect(1920, 1080, 1080, 1920, 'contain');
  assert.equal(contained.width, 1080);
  assert.ok(contained.height < 1920);
  assert.ok(contained.y > 0);

  const covered = computeFitRect(1920, 1080, 1080, 1920, 'cover');
  assert.equal(covered.height, 1920);
  assert.ok(covered.width > 1080);

  assert.equal(clampSafeZoneY(0.01), 0.18);
  assert.equal(clampSafeZoneY(0.99), 0.78);
  assert.equal(formatTimecode(65.4), '1:05.4');
});

test('computeCaptionCacheKey reuses settled frames and invalidates on change', () => {
  const words = repairTimestamps([
    { word: 'Fast', start: 0.0, end: 0.6 },
    { word: 'export', start: 0.62, end: 1.2 },
  ]);
  const lines = groupWordsIntoLines(words, 3);
  const hormozi = createStyleFromPreset('hormozi');
  const minimal = createStyleFromPreset('minimal');

  assert.equal(computeCaptionCacheKey(null, 0, hormozi, 0.2), null);
  assert.equal(getCaptionAnimationDuration('minimal'), 0);

  // During Hormozi pop entrance (< 0.18s), animation buckets change
  const early = computeCaptionCacheKey(lines[0], 0, hormozi, 0.01);
  const mid = computeCaptionCacheKey(lines[0], 0, hormozi, 0.09);
  assert.notEqual(early, mid);

  // After entrance settles (>= 0.18s), cache key stays identical for instant blit
  const settled1 = computeCaptionCacheKey(lines[0], 0, hormozi, 0.25);
  const settled2 = computeCaptionCacheKey(lines[0], 0, hormozi, 0.55);
  assert.equal(settled1, settled2);

  // Active word switch invalidates cache
  const nextWord = computeCaptionCacheKey(lines[0], 1, hormozi, 0.9);
  assert.notEqual(settled1, nextWord);

  // Minimal preset has zero entrance animation (cache hit immediately)
  assert.equal(
    computeCaptionCacheKey(lines[0], 0, minimal, 0.01),
    computeCaptionCacheKey(lines[0], 0, minimal, 0.5)
  );
});

test('buildVideoEncoderConfigs enforces even dimensions, latencyMode quality, and hardware fallback order', () => {
  assert.equal(ensureEvenDimension(1081), 1080);
  assert.equal(ensureEvenDimension(1920), 1920);
  assert.equal(ensureEvenDimension(1), 2);

  const configs = buildVideoEncoderConfigs(1081, 1921, 30, 8_000_000);
  assert.equal(configs.length, H264_CODEC_CANDIDATES.length * 2);

  for (const cfg of configs) {
    assert.equal(cfg.width % 2, 0);
    assert.equal(cfg.height % 2, 0);
    assert.equal(cfg.latencyMode, 'quality');
  }

  // First 4 prefer hardware (High, Main, Baseline, Constrained Baseline); next 4 use no-preference
  assert.deepEqual(
    configs.slice(0, 4).map((c) => c.codec),
    ['avc1.64002a', 'avc1.4d002a', 'avc1.42002a', 'avc1.42E01E']
  );
  assert.equal(configs[0].hardwareAcceleration, 'prefer-hardware');
  assert.equal(configs[4].hardwareAcceleration, 'no-preference');
  assert.equal(EXPORT_AUDIO_SAMPLE_RATE, 48_000);
  assert.equal(EXPORT_AUDIO_CHANNELS, 2);
  assert.equal(EXPORT_AUDIO_BITRATE, 128_000);

  // Strict monotonic timestamp guard
  assert.equal(nextMonotonicTimestampUs(0, -1), 0);
  assert.equal(nextMonotonicTimestampUs(0, 0), 1);
  assert.equal(nextMonotonicTimestampUs(0.033, 33_000), 33_001);
  assert.equal(nextMonotonicTimestampUs(0.05, 33_001), 50_000);

  assert.equal(formatExportError(new Error('Unsupported profile')), 'Unsupported profile');
});

test('withTimeout resolves fast promises and rejects stalled operations', async () => {
  const fast = await withTimeout(Promise.resolve('ok'), 200, 'Fast op');
  assert.equal(fast, 'ok');

  await assert.rejects(
    () => withTimeout(new Promise(() => {}), 30, 'Video encoder flush'),
    /Video encoder flush timed out/
  );
});

test('runWithModelFallback follows exact model order with 800ms/1600ms backoff on 503/429/5xx', async () => {
  assert.deepEqual(TRANSCRIBE_FALLBACK_MODELS, [
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-4-hydrogen',
    'gemini-2.5-pro',
  ]);
  assert.deepEqual(RETRY_BACKOFF_MS, [800, 1600]);
  assert.equal(isRetryableHttpStatus(503), true);
  assert.equal(isRetryableHttpStatus(429), true);
  assert.equal(isRetryableHttpStatus(500), true);
  assert.equal(isRetryableHttpStatus(422), false);
  assert.equal(isTransientApiError(Object.assign(new Error('high demand'), { status: 503 })), true);

  const calls: string[] = [];
  const waits: number[] = [];

  const result = await runWithModelFallback(
    TRANSCRIBE_FALLBACK_MODELS,
    async (model) => {
      calls.push(model);
      if (model === 'gemini-3.5-flash-lite') {
        throw Object.assign(new Error('503 UNAVAILABLE'), { status: 503 });
      }
      if (model === 'gemini-3.8-flash') {
        throw Object.assign(new Error('model not found'), { status: 404 });
      }
      if (model === 'gemini-4-hydrogen') {
        return 'ok-hydrogen';
      }
      throw new Error('should not reach');
    },
    async (ms) => {
      waits.push(ms);
    }
  );

  assert.equal(result.value, 'ok-hydrogen');
  assert.equal(result.modelUsed, 'gemini-4-hydrogen');
  assert.deepEqual(calls, [
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-4-hydrogen',
  ]);
  assert.deepEqual(waits, [800, 1600]);

  // Auth error fails fast without retrying or advancing
  const authCalls: string[] = [];
  await assert.rejects(
    () =>
      runWithModelFallback(
        TRANSCRIBE_FALLBACK_MODELS,
        async (model) => {
          authCalls.push(model);
          throw Object.assign(new Error('API_KEY_INVALID'), { status: 403 });
        },
        async () => {}
      ),
    /API_KEY_INVALID/
  );
  assert.deepEqual(authCalls, ['gemini-3.5-flash-lite']);
});

test('sanitizeVideoChunkMetadata guards null meta, decoderConfig, and colorSpace', () => {
  assert.equal(sanitizeVideoChunkMetadata(undefined), undefined);
  assert.equal(sanitizeVideoChunkMetadata(null), undefined);
  assert.equal(sanitizeVideoChunkMetadata({} as EncodedVideoChunkMetadata), undefined);

  const nullColorSpace = sanitizeVideoChunkMetadata({
    decoderConfig: {
      codec: 'avc1.64002a',
      colorSpace: null as unknown as VideoColorSpaceInit,
    },
  });
  assert.deepEqual(nullColorSpace?.decoderConfig?.colorSpace, DEFAULT_VIDEO_COLOR_SPACE);

  const customColorSpace: VideoColorSpaceInit = {
    primaries: 'smpte170m',
    transfer: 'iec61966-2-1',
    matrix: 'bt470bg',
    fullRange: true,
  };
  const preserved = sanitizeVideoChunkMetadata({
    decoderConfig: {
      codec: 'avc1.64002a',
      colorSpace: customColorSpace,
    },
  });
  assert.deepEqual(preserved?.decoderConfig?.colorSpace, customColorSpace);
});
