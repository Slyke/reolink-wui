export type DiagnosticSettings = {
  directory: string;
  retentionDays: number;
  maxReports: number;
  saveRaw: boolean;
};

export type DiagnosticOverrides = {
  storage: 'off' | 'reports' | 'private' | null;
  retentionDays: number | null;
  maxReports: number | null;
};

export type DiagnosticCamera = DiagnosticOverrides & {
  id: string;
  bridge: string;
  name: string;
  route: string;
  available: boolean;
  disabled: boolean;
  minutes: number | null;
  next: number | null;
  last: number | null;
  outcome: 'saved' | 'failed' | 'busy' | 'disabled' | null;
};

export type DiagnosticState = { settings: DiagnosticSettings; cameras: DiagnosticCamera[] };
export type DiagnosticCursor = { created: number; id: string };
export type DiagnosticMatch = DiagnosticCursor & { camera: string; snippet: string; hasRaw: boolean };
export type DiagnosticPage = { results: DiagnosticMatch[]; next?: DiagnosticCursor; unavailable: number };

export const minPollMinutes = 2;
export const maxPollMinutes = 10080;
