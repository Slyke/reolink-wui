import { randomUUID } from 'node:crypto';
import type { DiagnosticCamera, DiagnosticState } from '../shared/diagnostics.js';
import type { CameraRef } from './db.js';
import type { Runtime } from './runtime.js';
import { DiagnosticArchive, diagnosticLimit } from './diagnostic-archive.js';
import { supportReport } from './diagnostic-report.js';
import { Failure, recordError } from './errors.js';
import { jsonResponse, responseBytes } from './net.js';

type Poll = {
  diagnostic_storage: DiagnosticCamera['storage'];
  diagnostic_days: number | null;
  diagnostic_limit: number | null;
  minutes: number | null; last_pull: number | string | null; next_pull: number | string | null; outcome: DiagnosticCamera['outcome'];
};

export class CameraDiagnostics {
  readonly archive: DiagnosticArchive;
  private busy = new Set<string>();
  private interval?: ReturnType<typeof setInterval>;
  private background?: Promise<void>;
  private nextPrune = 0;
  private closed = false;
  private stop = new AbortController();

  constructor(private runtime: Runtime) {
    this.archive = new DiagnosticArchive(runtime.sql);
  }

  start() {
    this.interval = setInterval(() => {
      if (this.closed || this.background) return;
      this.background = this.tick().catch(() => { recordError({key:'DIAGNOSTICS_FAILED',caller:'diagnostics::poll'}); })
        .finally(() => { this.background = undefined; });
    },10_000);
    this.interval.unref();
  }

  async close() {
    this.closed = true;
    clearInterval(this.interval);
    this.stop.abort();
    await this.background;
  }

  private target(row: CameraRef) {
    const bridge = this.runtime.bridges.get(row.bridge_id);
    const route = bridge?.remoteId(row.remote_id);
    if (!bridge || !route || !row.verified_uid || row.verified_uid !== row.remote_id ||
        bridge.hardware(route)?.source !== 'uid' || !bridge.hasDiagnostics(route)) return;
    return {bridge,route};
  }

  async state(): Promise<DiagnosticState> {
    const rows = await this.runtime.sql.query<CameraRef & Poll>(
      'SELECT c.*,p.minutes,p.next_pull,p.last_pull,p.outcome FROM cameras c LEFT JOIN diagnostic_polls p ON p.camera=c.id ' +
      'WHERE c.verified_uid IS NOT NULL ORDER BY c.bridge_id,c.last_display_name,c.last_route,c.id');
    const cameras = rows.map(row => {
      const target = this.target(row);
      const bridge = this.runtime.bridges.get(row.bridge_id);
      const contactRoute = target?.route ?? bridge?.communicationRoute(row.remote_id);
      const route = contactRoute ?? row.last_route ?? '';
      return {id:row.id,bridge:row.bridge_id,name:row.last_display_name || route || row.id,route,
        storage:row.diagnostic_storage,retentionDays:row.diagnostic_days,maxReports:row.diagnostic_limit,
        available:Boolean(target),disabled:Boolean(contactRoute && bridge?.disabled(contactRoute)),minutes:row.minutes, next:row.next_pull === null ? null : Number(row.next_pull),
        last:row.last_pull === null ? null : Number(row.last_pull),outcome:row.outcome};
    });
    return {settings:await this.archive.settings(),cameras};
  }

  async schedule(camera: string, minutes: number | null) {
    const [row] = await this.runtime.sql.query<CameraRef>('SELECT * FROM cameras WHERE id=$1',camera);
    if (!row) throw new Failure('CAMERA_UNKNOWN',404);
    if (minutes === null) {
      await this.runtime.sql.query('DELETE FROM diagnostic_polls WHERE camera=$1',camera);
      return;
    }
    if (!this.target(row)) throw new Failure('UNSUPPORTED',422);
    const changed = await this.runtime.sql.transaction(query => query(
      "INSERT INTO diagnostic_polls(camera,minutes,next_pull) SELECT c.id,$2,$3 FROM instance_settings s JOIN cameras c ON c.id=$1 " +
      "WHERE s.id=1 AND s.diagnostic_directory<>'' AND COALESCE(c.diagnostic_storage,'')<>'off' " +
      'ON CONFLICT(camera) DO UPDATE SET minutes=excluded.minutes,next_pull=excluded.next_pull RETURNING camera',
      camera,minutes,Date.now()+minutes*60_000));
    if (!changed.length) throw new Failure('BAD_INPUT',400);
  }

  async tick() {
    if (this.closed) return;
    const now = Date.now();
    if (now >= this.nextPrune) {
      this.nextPrune = now + 3_600_000;
      await this.archive.prune(await this.archive.settings()).catch(() =>
        recordError({key:'DIAGNOSTIC_STORAGE',caller:'diagnostics::prune'}));
    }
    // Advance the due time atomically before sending anything, even if a camera
    // is offline or busy. Do not replay missed intervals or retry failed tests.
    const due = await this.runtime.sql.query<{camera:string;next_pull:number|string}>(
      'UPDATE diagnostic_polls SET next_pull=CAST($1 AS BIGINT) + minutes * 60000 WHERE next_pull<=$1 AND camera IN ' +
      '(SELECT camera FROM diagnostic_polls WHERE next_pull<=$1 ORDER BY next_pull,camera LIMIT 4) RETURNING camera,next_pull',now);
    await Promise.all(due.map(async ({camera,next_pull}) => {
      let outcome = 'failed';
      try {
        const result = await this.collect(camera,randomUUID(),Number(next_pull));
        if (result.saved) outcome = 'saved';
      } catch (error) {
        if (error instanceof Failure && error.key === 'COMMAND_BUSY') outcome = 'busy';
        if (error instanceof Failure && error.key === 'CAMERA_DISABLED') outcome = 'disabled';
      }
      await this.runtime.sql.query('UPDATE diagnostic_polls SET last_pull=$1,outcome=$2 WHERE camera=$3 AND next_pull=$4',
        Date.now(),outcome,camera,next_pull);
    }));
  }

  async collect(camera: string, correlation: string, due?: number) {
    const [row] = await this.runtime.sql.query<CameraRef>('SELECT * FROM cameras WHERE id=$1',camera);
    if (!row) throw new Failure('CAMERA_UNKNOWN',404);
    const target = this.target(row);
    if (!target) {
      const owner = this.runtime.bridges.get(row.bridge_id);
      const pending = owner?.communicationRoute(row.remote_id);
      if (pending && owner?.disabled(pending)) throw new Failure('CAMERA_DISABLED',423);
      throw new Failure('UNSUPPORTED',422);
    }
    const {bridge,route} = target;
    if (bridge.disabled(route)) throw new Failure('CAMERA_DISABLED',423);
    const settings = await this.archive.settings(camera);
    if (due && (!settings.directory || !(await this.runtime.sql.query(
      'SELECT camera FROM diagnostic_polls WHERE camera=$1 AND next_pull=$2',camera,due)).length)) throw new Failure('BAD_INPUT',400);
    const key = row.verified_uid!;
    if (this.busy.has(key)) throw new Failure('COMMAND_BUSY',409);
    this.busy.add(key);
    try {
      const response = await bridge.api({
        method:'POST',path:'/cameras/'+route+'/diagnostics',stableId:row.remote_id,correlation,
        signal:AbortSignal.any([this.stop.signal,AbortSignal.timeout(90_000)])
      });
      if (!response.ok) {
        const error = await jsonResponse({response,limit:8192}).catch(()=>null) as {errorKey?:string} | null;
        if (error?.errorKey === 'API_DIAGNOSTICS_BUSY') throw new Failure('COMMAND_BUSY',409);
        if (error?.errorKey === 'API_CAMERA_IDENTITY_CHANGED') throw new Failure('CAMERA_UNKNOWN',409);
        throw new Failure('DIAGNOSTICS_FAILED',502);
      }
      if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream' ||
          Number(response.headers.get('content-length')) > diagnosticLimit) {
        await response.body?.cancel();
        throw new Failure('DIAGNOSTICS_FAILED',502);
      }
      const data = await responseBytes({response,limit:diagnosticLimit});
      if (!data.length) throw new Failure('DIAGNOSTICS_FAILED',502);
      const created = Date.now();
      const report = supportReport(data,created);
      let saved: boolean | null = null;
      if (settings.directory) {
        try {
          const current = await this.archive.settings(camera);
          if (current.directory !== settings.directory || (current.saveRaw && !settings.saveRaw)) throw new Failure('DIAGNOSTIC_STORAGE',500);
          await this.archive.save(current,camera,created,report,data);
          saved = true;
        } catch {
          saved = false;
          recordError({key:'DIAGNOSTIC_STORAGE',caller:'diagnostics::save',correlationId:correlation});
        }
      }
      return {report,data,saved};
    } catch (error) {
      if (error instanceof Failure && error.status === 409) throw error;
      throw new Failure('DIAGNOSTICS_FAILED',502);
    } finally { this.busy.delete(key); }
  }
}
