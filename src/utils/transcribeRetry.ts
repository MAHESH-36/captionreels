export const TRANSCRIBE_FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-2.5-pro',
] as const;

export const RETRY_BACKOFF_MS = [800, 1600] as const;

export const CLIENT_RETRY_DELAY_MS = 1500;

function extractErrorInfo(err: unknown): { status?: number; message: string } {
  const obj = err as { status?: number; code?: number; statusCode?: number } | null;
  const status =
    typeof obj?.status === 'number'
      ? obj.status
      : typeof obj?.statusCode === 'number'
      ? obj.statusCode
      : typeof obj?.code === 'number'
      ? obj.code
      : undefined;
  const message = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return { status, message };
}

export function isAuthError(err: unknown): boolean {
  const { status, message } = extractErrorInfo(err);
  return (
    status === 401 ||
    status === 403 ||
    message.includes('api_key_invalid') ||
    message.includes('permission_denied') ||
    message.includes('invalid api key')
  );
}

export function isModelUnavailableError(err: unknown): boolean {
  const { status, message } = extractErrorInfo(err);
  return (
    status === 400 ||
    status === 404 ||
    message.includes('unknown_model') ||
    message.includes('not_found') ||
    message.includes('no longer available') ||
    message.includes('model not found') ||
    message.includes('unable to find suitable provider')
  );
}

export function isTransientApiError(err: unknown): boolean {
  const { status, message } = extractErrorInfo(err);
  if (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  ) {
    return true;
  }
  return (
    message.includes('unavailable') ||
    message.includes('high demand') ||
    message.includes('overloaded') ||
    message.includes('resource_exhausted') ||
    message.includes('rate limit') ||
    message.includes('quota') ||
    message.includes('bad gateway') ||
    message.includes('gateway timeout') ||
    message.includes('internal error') ||
    message.includes('service unavailable') ||
    message.includes('econnreset') ||
    message.includes('fetch failed') ||
    message.includes('"code":503') ||
    message.includes('"code":429') ||
    message.includes('"code":500') ||
    message.includes('"code":502') ||
    message.includes('"code":504') ||
    message.includes('503') ||
    message.includes('429') ||
    message.includes('502') ||
    message.includes('504')
  );
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

export interface FallbackResult<T> {
  value: T;
  modelUsed: string;
  attempts: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Executes a Gemini transcription request across an ordered fallback chain of models.
 * - Transient errors (503, 429, 500, 502, 504): retries up to 2 times with 800ms then 1600ms backoff before advancing to the next model.
 * - Model unavailable errors (400/404): immediately advances to the next model.
 * - Auth errors (401/403): throws immediately without wasting retries.
 */
export async function runWithModelFallback<T>(
  models: readonly string[],
  executeForModel: (model: string) => Promise<T>,
  sleepFn: (ms: number) => Promise<void> = defaultSleep
): Promise<FallbackResult<T>> {
  let lastError: unknown;
  let attempts = 0;

  for (const model of models) {
    for (let retryIdx = 0; retryIdx <= RETRY_BACKOFF_MS.length; retryIdx++) {
      attempts++;
      try {
        const value = await executeForModel(model);
        return { value, modelUsed: model, attempts };
      } catch (err) {
        lastError = err;

        if (isAuthError(err)) {
          throw err;
        }
        if (isModelUnavailableError(err)) {
          break; // Immediately advance to next fallback model
        }
        if (isTransientApiError(err)) {
          if (retryIdx < RETRY_BACKOFF_MS.length) {
            await sleepFn(RETRY_BACKOFF_MS[retryIdx]);
            continue;
          }
          break; // Exhausted 2 retries for this model -> fall through to next model
        }
        // Any other unexpected error -> fall through to next model only if another remains
        break;
      }
    }
  }

  throw lastError ?? new Error('All transcription fallback models failed.');
}
