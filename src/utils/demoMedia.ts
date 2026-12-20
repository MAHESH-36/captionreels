import type { CaptionWord, VideoSourceInfo } from '../types/captions';

// Generated vertical 9:16 studio portrait saved under src/assets/images
export const DEMO_POSTER_URL = '/src/assets/images/demo_creator_clip_1797737469185.jpg';

export const DEMO_DURATION = 11.2;

export const DEMO_VIDEO_INFO: VideoSourceInfo = {
  kind: 'demo',
  name: 'creator-hook-sample.mp4',
  duration: DEMO_DURATION,
  width: 1080,
  height: 1920,
  extension: '.mp4',
};

// Includes realistic filler words ("um", "uh", "like") and emoji tags so every
// studio feature works immediately before uploading a personal clip.
export const DEMO_TRANSCRIPT: CaptionWord[] = [
  { id: 'd-0', word: 'Most', start: 0.15, end: 0.48 },
  { id: 'd-1', word: 'creators', start: 0.5, end: 0.96, emoji: '🎬' },
  { id: 'd-2', word: 'lose', start: 0.98, end: 1.28 },
  { id: 'd-3', word: 'viewers', start: 1.3, end: 1.72, emoji: '👀' },
  { id: 'd-4', word: 'in', start: 1.74, end: 1.9 },
  { id: 'd-5', word: 'um', start: 1.92, end: 2.18 },
  { id: 'd-6', word: 'the', start: 2.2, end: 2.34 },
  { id: 'd-7', word: 'first', start: 2.36, end: 2.7 },
  { id: 'd-8', word: 'two', start: 2.72, end: 2.98 },
  { id: 'd-9', word: 'seconds.', start: 3.0, end: 3.56, emoji: '⏱️' },
  { id: 'd-10', word: 'Here', start: 3.85, end: 4.14 },
  { id: 'd-11', word: 'is', start: 4.16, end: 4.32 },
  { id: 'd-12', word: 'like', start: 4.34, end: 4.6 },
  { id: 'd-13', word: 'the', start: 4.62, end: 4.76 },
  { id: 'd-14', word: 'fastest', start: 4.78, end: 5.26, emoji: '⚡' },
  { id: 'd-15', word: 'fix.', start: 5.28, end: 5.72 },
  { id: 'd-16', word: 'Drop', start: 6.0, end: 6.32 },
  { id: 'd-17', word: 'bold', start: 6.34, end: 6.72, emoji: '🔥' },
  { id: 'd-18', word: 'animated', start: 6.74, end: 7.28 },
  { id: 'd-19', word: 'captions', start: 7.3, end: 7.82, emoji: '💬' },
  { id: 'd-20', word: 'uh', start: 7.85, end: 8.1 },
  { id: 'd-21', word: 'inside', start: 8.12, end: 8.54 },
  { id: 'd-22', word: 'the', start: 8.56, end: 8.7 },
  { id: 'd-23', word: 'safe', start: 8.72, end: 9.08, emoji: '✅' },
  { id: 'd-24', word: 'zone', start: 9.1, end: 9.52 },
  { id: 'd-25', word: 'and', start: 9.54, end: 9.72 },
  { id: 'd-26', word: 'watch', start: 9.74, end: 10.08 },
  { id: 'd-27', word: 'retention', start: 10.1, end: 10.62, emoji: '🚀' },
  { id: 'd-28', word: 'jump.', start: 10.64, end: 11.05 },
];
