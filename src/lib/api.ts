import { buildApiUrl } from '../../shared/urls.js';
import messages from './en-US.json';

export const t = (key: string, values: Record<string, string | number> = {}) => {
  const text = (messages as Record<string, string>)['reolink-wui-' + key] ?? key;
  return text.replace(/\{\$([A-Za-z0-9_]+)\}/g, (match, name: string) => String(values[name] ?? match));
};

export const url = (path: string) => buildApiUrl({
  url: path, apiBasePath: typeof document === 'undefined' ? '/api' : document.documentElement.dataset.apiBasePath
});

type References = { correlationId?: string; bridgeCorrelationId?: string };

export class UiError extends Error {
  constructor(readonly reason: string, readonly correlation?: string, readonly status?: number, readonly bridgeCorrelationId?: string) { super(reason); }
}

type OperationStatus = 'confirmed' | 'pending' | 'unverified' | 'unknown' | 'rejected';
export type Outcome = References & { id?: string; outcome: OperationStatus; data?: any; reason?: string; cameraStatus?: number };
export type CallResult = References & { status: OperationStatus | 'acknowledged' | 'failed'; detail?: string; verificationFailed?: boolean };
export type Feedback = string | CallResult;

type ApiRequest = {
  path: string; method?: string; body?: unknown; csrf?: string; image?: boolean; keepalive?: boolean; signal?: AbortSignal
};

type ApiFailure = References & { reason?: string; error?: string; details?: { bridgeCorrelationId?: string } };

export async function responseError(response: Response, fallback: string, value?: ApiFailure) {
  let body = value;
  if (!body && response.headers.get('content-type')?.includes('json')) body = await response.json().catch(() => undefined);
  else if (!body) await response.body?.cancel();
  return new UiError(body?.reason ?? body?.error ?? fallback, body?.correlationId ?? response.headers.get('x-correlation-id') ?? undefined,
    response.status, body?.bridgeCorrelationId ?? body?.details?.bridgeCorrelationId);
}

export const apiResponse = async <T>({ path, method = 'GET', body, csrf, image = false, keepalive, signal }: ApiRequest): Promise<{ data: T; correlationId?: string }> => {
  try {
    const response = await fetch(url(path), {
      method, cache: 'no-store', keepalive, signal,
      headers: {
        accept: image ? 'image/png, image/jpeg' : 'application/json',
        ...(csrf ? { 'x-csrf-token': csrf } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const correlationId = response.headers.get('x-correlation-id') ?? undefined;
    if (response.status === 204) return { data: undefined as T, correlationId };
    if (image && response.ok && ['image/png', 'image/jpeg'].includes(response.headers.get('content-type') ?? '')) {
      return { data: await response.blob() as T, correlationId };
    }
    const value = await response.json().catch(() => { throw new UiError('PROXY_UNAVAILABLE', correlationId, response.status); });
    if (!response.ok && !value?.id) throw await responseError(response, 'INTERNAL', value);
    if (value?.outcome && !value.correlationId && correlationId) value.correlationId = correlationId;
    return { data: value as T, correlationId };
  } catch (error) {
    if (error instanceof UiError) throw error;
    throw new UiError('PROXY_UNAVAILABLE');
  }
};

export const api = async <T>(request: ApiRequest): Promise<T> => (await apiResponse<T>(request)).data;

export const fetchPreview = async ({ path, etag, signal }: {
  path: string; etag?: string; signal: AbortSignal
}): Promise<{ image?: Blob; etag?: string }> => {
  try {
    const response = await fetch(url(path), {
      cache: 'no-store', signal,
      headers: { accept: 'image/jpeg, image/png', ...(etag ? { 'if-none-match': etag } : {}) }
    });
    const nextEtag = response.headers.get('etag') ?? undefined;
    if (response.status === 304 && etag) return { etag: nextEtag ?? etag };
    if (response.ok && ['image/jpeg', 'image/png'].includes(response.headers.get('content-type') ?? '')) {
      return { image: await response.blob(), etag: nextEtag };
    }
    throw await responseError(response, 'MEDIA_UNAVAILABLE');
  } catch (error) {
    if (error instanceof UiError) throw error;
    throw new UiError('PROXY_UNAVAILABLE');
  }
};

export const errorFeedback = (error: unknown): CallResult => error instanceof UiError
  ? { status: 'failed', detail: t('error-' + error.reason), correlationId: error.correlation, bridgeCorrelationId: error.bridgeCorrelationId }
  : { status: 'failed', detail: t('error-INTERNAL') };

export function outcomeFeedback(value: Outcome, detail?: string): CallResult {
  const explanation = value.reason === 'CAMERA_ACCOUNT_REJECTED' && value.cameraStatus !== undefined
    ? t('camera-account-device-rejected', { code: value.cameraStatus })
    : value.reason ? t('error-' + value.reason)
    : value.outcome === 'unverified' || value.outcome === 'unknown' ? t('feedback-detail-' + value.outcome) : undefined;
  const status = value.outcome === 'unverified' && value.reason === 'STORAGE_FORMAT_ACCEPTED'
    ? 'acknowledged' : value.outcome;
  return {
    status, detail: detail ?? explanation, correlationId: value.correlationId, bridgeCorrelationId: value.bridgeCorrelationId,
    verificationFailed: status === 'unverified' && !!value.reason
  };
}

export const operationId = () => crypto.randomUUID();
