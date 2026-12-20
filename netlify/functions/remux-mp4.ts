import type { Context } from '@netlify/functions';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const TEMP_DIR = path.resolve(os.tmpdir(), 'captionreel-netlify');
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.3gp',
  '.3g2',
  '.mkv',
  '.avi',
  '.mts',
  '.wav',
  '.mp3',
  '.m4a',
  '.aac',
  '.ogg',
]);

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json',
    },
  });
}

function safeTempPath(originalName: string, fallbackExt: string): string {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  const ext = path.extname(originalName || '').toLowerCase();
  const cleanExt = ALLOWED_EXTENSIONS.has(ext) ? ext : fallbackExt;
  const candidate = path.resolve(TEMP_DIR, `${crypto.randomUUID()}${cleanExt}`);
  if (!candidate.startsWith(TEMP_DIR + path.sep)) {
    throw new Error('Invalid temporary file path.');
  }
  return candidate;
}

async function safeUnlink(filePath?: string | null): Promise<void> {
  if (!filePath) return;
  try {
    const resolved = path.resolve(filePath);
    if (resolved.startsWith(TEMP_DIR + path.sep)) {
      await fsp.unlink(resolved);
    }
  } catch {
    // Ignore missing temp files during cleanup
  }
}

async function hasFfmpeg(): Promise<boolean> {
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

export default async function handler(req: Request, _context: Context): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use POST.' }, 405);
  }

  const contentType = (req.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('multipart/form-data')) {
    return jsonResponse(
      { error: 'Expected multipart/form-data upload containing a "video" file.' },
      400
    );
  }

  if (!(await hasFfmpeg())) {
    return jsonResponse(
      {
        error: 'Server-side ffmpeg is not available on this Netlify runtime.',
        details:
          'Export uses browser-side WebCodecs/mp4-muxer directly when supported. For browsers without WebCodecs H.264, install an ffmpeg binary layer or host /api/remux-mp4 on a container with ffmpeg.',
      },
      501
    );
  }

  let videoPath: string | null = null;
  let audioPath: string | null = null;
  let outMp4Path: string | null = null;

  try {
    const form = await req.formData();
    const videoEntry = form.get('video');
    const audioEntry = form.get('audio');

    if (!videoEntry || typeof videoEntry === 'string') {
      return jsonResponse({ error: 'Missing rendered video stream ("video" field).' }, 400);
    }

    const videoBuffer = Buffer.from(await videoEntry.arrayBuffer());
    if (videoBuffer.byteLength === 0) {
      return jsonResponse({ error: 'Uploaded video file is empty.' }, 400);
    }
    if (videoBuffer.byteLength > MAX_UPLOAD_BYTES) {
      return jsonResponse(
        { error: 'Video stream exceeds the serverless upload size limit.' },
        413
      );
    }

    videoPath = safeTempPath(videoEntry.name, '.webm');
    await fsp.writeFile(videoPath, videoBuffer);

    if (audioEntry && typeof audioEntry !== 'string') {
      const audioBuffer = Buffer.from(await audioEntry.arrayBuffer());
      if (audioBuffer.byteLength > 0 && audioBuffer.byteLength <= MAX_UPLOAD_BYTES) {
        audioPath = safeTempPath(audioEntry.name, '.mp4');
        await fsp.writeFile(audioPath, audioBuffer);
      }
    }

    outMp4Path = safeTempPath('captionreel-9x16.mp4', '.mp4');

    const args: string[] = ['-y', '-i', videoPath];
    if (audioPath) {
      args.push('-i', audioPath, '-map', '0:v:0', '-map', '1:a:0?', '-shortest');
    } else {
      args.push('-map', '0:v:0', '-map', '0:a:0?');
    }
    args.push(
      '-vf',
      'scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '20',
      '-pix_fmt',
      'yuv420p',
      '-r',
      '30',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      outMp4Path
    );

    await execFileAsync('ffmpeg', args, { timeout: 60_000 });
    const mp4Bytes = await fsp.readFile(outMp4Path);

    return new Response(mp4Bytes, {
      status: 200,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Disposition': 'attachment; filename="captionreel-9x16.mp4"',
      },
    });
  } catch (err) {
    return jsonResponse(
      {
        error: 'Could not finalize MP4 file.',
        details: err instanceof Error ? err.message : String(err),
      },
      500
    );
  } finally {
    await safeUnlink(videoPath);
    await safeUnlink(audioPath);
    await safeUnlink(outMp4Path);
  }
}
