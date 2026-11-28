import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod';
import { defaultCameraReadRetries } from '../shared/bridges.js';
import { recordingStages } from '../shared/recordings.js';
import { correlationPattern } from '../shared/urls.js';
import type { Bridge } from './bridge.js';
import { record } from './bridge-channels.js';
import { Failure } from './errors.js';
import { jsonResponse } from './net.js';

type CameraRead = {
  bridge: Bridge; stableId: string; path: string; search?: string; correlation: string;
  timeoutMs?: number; signal?: AbortSignal;
};
type IndexError = 'RECORDING_SEARCH_FAILED' | 'STORAGE_READ_FAILED';

export async function mediaFailure({ response, body }: { response: Response; body?: Record<string, unknown> }) {
  body ??= record(await jsonResponse({ response, limit: 16_384 }).catch(() => ({})));
  const stage = recordingStages.find(value => value === body.stage) ?? 'preparation';
  return new Failure('MEDIA_UNAVAILABLE', [404,413,422,503,504].includes(response.status) ? response.status : 502, undefined, {
    upstreamStatus: response.status, bridgeCorrelationId: correlationId(body), playbackReason: stage
  });
}

function correlationId(body: Record<string, unknown>) {
  return typeof body.correlation_id === 'string' && correlationPattern.test(body.correlation_id) ? body.correlation_id : undefined;
}

// Admission can fail before the bridge's device-read retry policy ever runs. Only issue GETs here.
export async function recordingRead({ bridge, timeoutMs = 48_000, signal, ...query }: CameraRead, key: IndexError | 'MEDIA_UNAVAILABLE') {
  const deadline = AbortSignal.timeout(timeoutMs);
  const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const retries = bridge.config.cameraReadRetries ?? bridge.cameraReadRetries ?? defaultCameraReadRetries;
  for (let attempt = 0; ; attempt++) {
    const response = await bridge.api({ ...query, signal: readSignal });
    if (response.ok || (key === 'MEDIA_UNAVAILABLE' && response.status === 404)) return response;
    const body = record(await jsonResponse({ response, limit: 16_384 }).catch(() => ({})));
    const details = { upstreamStatus: response.status, bridgeCorrelationId: correlationId(body) };
    const busy = response.status === 503 && body.errorKey === 'API_READ_BUSY';
    const legacyStorage = attempt === 0 && key === 'STORAGE_READ_FAILED' && bridge.cameraReadRetries === undefined
      && response.status === 502 && body.errorKey === 'API_STORAGE_READ_FAILED';
    if (attempt < retries && (busy || legacyStorage)) {
      await delay(Math.min(1250 * 2 ** attempt, 4000), undefined, { signal: readSignal }).catch(() => {
        throw new Failure(busy ? 'BRIDGE_READ_BUSY' : key, response.status, undefined, details);
      });
      continue;
    }
    if (busy) throw new Failure('BRIDGE_READ_BUSY', 503, undefined, details);
    if (key === 'MEDIA_UNAVAILABLE') throw await mediaFailure({ response, body });
    if (response.status === 422 && body.errorKey === 'API_MEDIA_UNSUPPORTED') throw new Failure('UNSUPPORTED', 422, undefined, details);
    throw new Failure(key, [503,504].includes(response.status) ? response.status : 502, undefined, details);
  }
}

export async function readRecordingIndex<T>({ schema, limit, failureKey, ...query }: CameraRead & {
  schema: z.ZodType<T>; limit?: number; failureKey: IndexError;
}): Promise<T> {
  const response = await recordingRead(query, failureKey);
  const parsed = schema.safeParse(await jsonResponse({ response, limit }).catch(() => undefined));
  if (!parsed.success) throw new Failure(failureKey, 502);
  return parsed.data;
}
