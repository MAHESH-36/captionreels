import type { Context } from '@netlify/functions';
import { GoogleGenAI, Type } from '@google/genai';
import { parseGeminiTranscript } from '../../src/utils/captions';

const MAX_AUDIO_BYTES = 10 * 1024 * 1024; // 10 MB limit for compressed mono audio
const CANDIDATE_MODELS = ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-3.5-flash-lite'] as const;

function isModelUnavailableError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    status === 400 ||
    status === 404 ||
    msg.includes('unknown_model') ||
    msg.includes('not_found') ||
    msg.includes('no longer available') ||
    msg.includes('model not found') ||
    msg.includes('unable to find suitable provider')
  );
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json',
    },
  });
}

function inferMimeType(filename?: string, rawMime?: string): string {
  const lower = (filename || '').toLowerCase();
  if (lower.endsWith('.mp3')) return 'audio/mp3';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.m4a') || lower.endsWith('.aac') || lower.endsWith('.mp4')) return 'audio/mp4';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.webm')) return 'audio/webm';
  if (rawMime && rawMime.startsWith('audio/')) return rawMime;
  return 'audio/mp3';
}

export default async function handler(req: Request, _context: Context): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use POST.' }, 405);
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return jsonResponse(
      {
        error: 'Transcription service is not configured. Set GEMINI_API_KEY in Netlify environment variables.',
        details: 'Missing GEMINI_API_KEY on server.',
      },
      503
    );
  }

  let audioBase64 = '';
  let mimeType = 'audio/mp3';
  let payloadBytes = 0;
  let durationSec: number | undefined;

  const contentType = (req.headers.get('content-type') || '').toLowerCase();

  try {
    if (contentType.includes('multipart/form-data')) {
      const form = await req.formData();
      const audioEntry = form.get('audio');
      const durationEntry = form.get('duration');

      if (durationEntry !== null) {
        const parsed = Number.parseFloat(String(durationEntry));
        if (Number.isFinite(parsed) && parsed > 0) durationSec = parsed;
      }

      if (!audioEntry || typeof audioEntry === 'string') {
        return jsonResponse(
          {
            error: 'No audio track was received for transcription.',
            details: 'Expected multipart file field "audio".',
          },
          400
        );
      }

      const arrayBuffer = await audioEntry.arrayBuffer();
      payloadBytes = arrayBuffer.byteLength;
      if (payloadBytes === 0) {
        return jsonResponse({ error: 'Uploaded audio file is empty.' }, 400);
      }
      if (payloadBytes > MAX_AUDIO_BYTES) {
        return jsonResponse(
          {
            error: 'Compressed audio exceeds the 10 MB limit. Try a shorter clip.',
            details: `Payload size: ${(payloadBytes / (1024 * 1024)).toFixed(2)} MB`,
          },
          413
        );
      }

      audioBase64 = Buffer.from(arrayBuffer).toString('base64');
      mimeType = inferMimeType(audioEntry.name, audioEntry.type);
    } else if (contentType.includes('application/json')) {
      const body = (await req.json()) as {
        audioBase64?: unknown;
        mimeType?: unknown;
        duration?: unknown;
      };
      if (typeof body.audioBase64 !== 'string' || !body.audioBase64.trim()) {
        return jsonResponse(
          {
            error: 'No audio data provided.',
            details: 'Expected JSON field "audioBase64".',
          },
          400
        );
      }
      audioBase64 = body.audioBase64.trim();
      payloadBytes = Buffer.byteLength(audioBase64, 'base64');
      if (payloadBytes > MAX_AUDIO_BYTES) {
        return jsonResponse(
          {
            error: 'Compressed audio exceeds the 10 MB limit. Try a shorter clip.',
            details: `Payload size: ${(payloadBytes / (1024 * 1024)).toFixed(2)} MB`,
          },
          413
        );
      }
      mimeType = inferMimeType(undefined, typeof body.mimeType === 'string' ? body.mimeType : undefined);
      const parsedDur = Number.parseFloat(String(body.duration ?? ''));
      if (Number.isFinite(parsedDur) && parsedDur > 0) durationSec = parsedDur;
    } else {
      return jsonResponse(
        {
          error: 'Unsupported Content-Type.',
          details: 'Send multipart/form-data with field "audio" or application/json with "audioBase64".',
        },
        415
      );
    }
  } catch (err) {
    return jsonResponse(
      {
        error: 'Could not read audio upload.',
        details: err instanceof Error ? err.message : String(err),
      },
      400
    );
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      baseUrl: 'https://generativelanguage.googleapis.com',
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const durationHint = durationSec
    ? `The total audio duration is ${durationSec.toFixed(2)} seconds. Keep every word timestamp between 0 and ${durationSec.toFixed(2)}.`
    : 'Keep timestamps accurate in seconds starting from 0.';

  const prompt = [
    'Transcribe all spoken words from this audio with exact word-by-word timestamps.',
    'Preserve filler words such as "um", "uh", and "like" verbatim so the editor can toggle them later.',
    durationHint,
    'Include a single relevant emoji tag on key high-energy or visual nouns/verbs when natural; omit emoji on ordinary filler or glue words.',
    'Return ONLY valid JSON matching the schema.',
  ].join(' ');

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      words: {
        type: Type.ARRAY,
        description: 'Chronological list of spoken words with start and end times in seconds.',
        items: {
          type: Type.OBJECT,
          properties: {
            word: { type: Type.STRING, description: 'Single spoken word with punctuation.' },
            start: { type: Type.NUMBER, description: 'Start timestamp in seconds.' },
            end: { type: Type.NUMBER, description: 'End timestamp in seconds, strictly greater than start.' },
            emoji: { type: Type.STRING, description: 'Optional single emoji for a key word.' },
          },
          required: ['word', 'start', 'end'],
        },
      },
    },
    required: ['words'],
  };

  try {
    let lastModelErr: unknown = null;
    let rawText = '';
    let modelUsed: string = CANDIDATE_MODELS[0];

    for (const model of CANDIDATE_MODELS) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType,
                    data: audioBase64,
                  },
                },
                {
                  text: prompt,
                },
              ],
            },
          ],
          config: {
            systemInstruction:
              'You are a precision speech-to-caption aligner for short-form 9:16 vertical videos. Produce strictly monotonic, accurate word-level timestamps in seconds.',
            responseMimeType: 'application/json',
            responseSchema,
          },
        });

        rawText = response.text ?? '';
        modelUsed = model;
        lastModelErr = null;
        break;
      } catch (err) {
        lastModelErr = err;
        if (!isModelUnavailableError(err)) {
          throw err;
        }
      }
    }

    if (lastModelErr) {
      throw lastModelErr;
    }

    const result = parseGeminiTranscript(rawText, durationSec);
    if (result.error) {
      return jsonResponse(
        {
          error: result.error,
          details: `model=${modelUsed}, mimeType=${mimeType}, audioBytes=${payloadBytes}`,
        },
        422
      );
    }

    return jsonResponse({
      words: result.words,
      duration: durationSec ?? null,
      audioBytes: payloadBytes,
      modelUsed,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = (err as { status?: number })?.status;

    if (msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED') || status === 403) {
      return jsonResponse(
        {
          error: 'The configured GEMINI_API_KEY was rejected. Check your Netlify environment variables.',
          details: msg,
        },
        403
      );
    }
    if (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('429') || status === 429) {
      return jsonResponse(
        {
          error: 'Rate limit reached. Please wait a moment and try again.',
          details: msg,
        },
        429
      );
    }
    return jsonResponse(
      {
        error: 'Gemini transcription request failed.',
        details: msg,
      },
      502
    );
  }
}
