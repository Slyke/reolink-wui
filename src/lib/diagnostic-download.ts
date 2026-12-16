import { responseError, url, UiError } from './api.js';

export const diagnosticAccess = (raw: boolean) => raw ? {raw,acknowledgePrivate:true} : {raw};

export async function downloadDiagnostic(path: string, raw: boolean, csrf: string) {
  const response = await fetch(url(path), {
    method:'POST', cache:'no-store', redirect:'error', signal:AbortSignal.timeout(100_000),
    headers:{'x-csrf-token':csrf,'content-type':'application/json'},
    body:JSON.stringify(diagnosticAccess(raw))
  });
  if (!response.ok) throw await responseError(response,'DIAGNOSTICS_FAILED');
  if (!response.headers.get('content-type')?.startsWith(raw?'application/octet-stream':'text/plain')) {
    throw new UiError('DIAGNOSTICS_FAILED');
  }
  const href = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = href;
  link.download = raw ? 'private-diagnostics.bin' : 'support-report.txt';
  link.click();
  setTimeout(()=>URL.revokeObjectURL(href),30_000);
  return response.headers.get('x-diagnostic-archive') !== 'failed';
}
