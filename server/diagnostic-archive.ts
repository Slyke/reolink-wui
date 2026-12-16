import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, open, realpath, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { DiagnosticCursor, DiagnosticPage, DiagnosticSettings, DiagnosticOverrides } from '../shared/diagnostics.js';
import type { Sql } from './db.js';
import { Failure } from './errors.js';

export const diagnosticLimit = 4 * 1024 * 1024;
type Capture = {
  id: string; camera: string; created: number | string; report_hash: string; raw_hash: string | null;
};
type Search = { cameras: string[]; query: string; raw: boolean; before?: DiagnosticCursor };

// Use the same policy for the initial read and the final consent check after file I/O.
const storageMode = "COALESCE(c.diagnostic_storage,CASE WHEN s.diagnostic_raw=1 THEN 'private' ELSE 'reports' END)";
const storageError = () => new Failure('DIAGNOSTIC_STORAGE', 500);
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const filename = (root: string, id: string, raw: boolean) => {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw storageError();
  return join(root,id + (raw ? '.bin' : '.txt'));
};

// Settings select a parent on the API host. Never serve a path supplied by a
// download or search request, follow a symlink, or index unrelated files.
async function folder(directory: string, create = false) {
  if (!isAbsolute(directory) || dirname(directory) === directory || resolve(directory) !== directory) {
    throw new Failure('BAD_INPUT',400);
  }
  const path = join(directory,'reolink-diagnostics');
  try {
    if (create) {
      if (await realpath(directory) !== directory) throw storageError();
      await mkdir(path,{mode:0o700}).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
    if (await realpath(path) !== path) throw storageError();
    const info = await stat(path);
    if (!info.isDirectory() || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())) throw storageError();
    if (create) await access(path, constants.W_OK | constants.X_OK | constants.R_OK);
    return path;
  } catch { throw storageError(); }
}

async function read(root: string, row: Capture, raw: boolean) {
  const expected = raw ? row.raw_hash : row.report_hash;
  if (!expected) throw new Failure('BAD_INPUT',404);
  const file = await open(filename(root,row.id,raw), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > diagnosticLimit || (info.mode & 0o077)) throw storageError();
    const data = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(data);
    if (bytesRead !== data.length || hash(data) !== expected) throw storageError();
    return data;
  } finally { await file.close(); }
}

export class DiagnosticArchive {
  constructor(private sql: Sql) {}

  async settings(camera?: string): Promise<DiagnosticSettings> {
    const [row] = await this.sql.query<{directory:string; days:number; cap:number; mode:string}>(
      'SELECT s.diagnostic_directory AS directory, COALESCE(c.diagnostic_days,s.diagnostic_days) AS days, ' +
      'COALESCE(c.diagnostic_limit,s.diagnostic_limit) AS cap, '+storageMode+' AS mode ' +
      'FROM instance_settings s LEFT JOIN cameras c ON c.id=$1 WHERE s.id=1',camera ?? null);
    return {directory:row.mode==='off'?'':row.directory,retentionDays:row.days,maxReports:row.cap,saveRaw:row.mode==='private'};
  }

  async configureCamera(camera: string, policy: DiagnosticOverrides & {acknowledgePrivate?: boolean}) {
    const {storage,retentionDays,maxReports,acknowledgePrivate} = policy;
    await this.sql.transaction(async query => {
      const [defaults] = await query<{diagnostic_raw:number}>('SELECT diagnostic_raw FROM instance_settings WHERE id=1');
      if ((storage==='private' || (storage===null && defaults.diagnostic_raw===1)) && !acknowledgePrivate) {
        throw new Failure('BAD_INPUT',400);
      }
      const rows = await query(
        'UPDATE cameras SET diagnostic_storage=$1,diagnostic_days=$2,diagnostic_limit=$3 ' +
        'WHERE id=$4 AND verified_uid IS NOT NULL RETURNING id',storage,retentionDays,maxReports,camera);
      if (!rows.length) throw new Failure('CAMERA_UNKNOWN',404);
      if (storage==='off') await query('DELETE FROM diagnostic_polls WHERE camera=$1',camera);
    });
    // Old files still expire even when archiving new downloads is off.
    await this.prune(await this.settings(),camera);
  }

  async configure(settings: DiagnosticSettings) {
    const {directory,retentionDays,maxReports,saveRaw} = settings;
    if (directory) await folder(directory,true);
    await this.sql.transaction(async query => {
      await query('UPDATE instance_settings SET diagnostic_directory=$1,diagnostic_days=$2,diagnostic_limit=$3,diagnostic_raw=$4 WHERE id=1',
        directory,retentionDays,maxReports,Number(saveRaw));
      if (!directory) await query('DELETE FROM diagnostic_polls');
    });
    if (directory) await this.prune(settings);
  }

  async save(settings: DiagnosticSettings, camera: string, created: number, report: Buffer, data: Buffer) {
    const root = await folder(settings.directory);
    const id = randomUUID();
    const files: string[] = [];
    const write = async (raw: boolean, bytes: Buffer) => {
      const path = filename(root,id,raw);
      const file = await open(path,'wx',0o600);
      files.push(path);
      try { await file.writeFile(bytes); } finally { await file.close(); }
    };
    try {
      await write(false,report);
      if (settings.saveRaw) await write(true,data);
      // Only index complete files. Recheck private storage consent after I/O.
      const rows = await this.sql.query(
        'INSERT INTO diagnostic_captures(id,directory,camera,created,report_hash,raw_hash) ' +
        'SELECT $1,$2,c.id,$4,$5,$6 FROM instance_settings s JOIN cameras c ON c.id=$3 ' +
        'WHERE s.id=1 AND s.diagnostic_directory=$2 AND '+storageMode+'=$7 RETURNING id',
        id,settings.directory,camera,created,hash(report),settings.saveRaw ? hash(data) : null,settings.saveRaw?'private':'reports');
      if (!rows.length) throw storageError();
    } catch {
      await Promise.allSettled(files.map(path=>unlink(path)));
      throw storageError();
    }
    await this.prune(settings,camera);
  }

  async prune(settings: DiagnosticSettings, camera?: string) {
    if (!settings.directory) return;
    const root = await folder(settings.directory);
    // Resolve each limit independently at cleanup time so defaults stay live.
    const expired = await this.sql.query<Capture>(
      'SELECT ranked.* FROM (SELECT d.*, ROW_NUMBER() OVER (PARTITION BY camera ORDER BY created DESC,id DESC) AS rank_no ' +
      'FROM diagnostic_captures d WHERE directory=$1' + (camera ? ' AND camera=$3' : '') +
      ') ranked JOIN cameras c ON c.id=ranked.camera JOIN instance_settings s ON s.id=1 AND s.diagnostic_directory=$1 ' +
      'WHERE ranked.created < CAST($2 AS BIGINT) - CAST(COALESCE(c.diagnostic_days,s.diagnostic_days) AS BIGINT)*86400000 ' +
      'OR ranked.rank_no > COALESCE(c.diagnostic_limit,s.diagnostic_limit)',
      settings.directory,Date.now(),...(camera?[camera]:[]));
    for (const row of expired) {
      for (const raw of row.raw_hash ? [true,false] : [false]) {
        await unlink(filename(root,row.id,raw)).catch(error => {
          if (error.code !== 'ENOENT') throw storageError();
        });
      }
      await this.sql.query('DELETE FROM diagnostic_captures WHERE id=$1 AND directory=$2',row.id,settings.directory);
    }
  }

  async download(id: string, raw: boolean) {
    const {directory} = await this.settings();
    const [row] = await this.sql.query<Capture>('SELECT * FROM diagnostic_captures WHERE directory=$1 AND id=$2',directory,id);
    if (!row || (raw && !row.raw_hash)) throw new Failure('BAD_INPUT',404);
    return read(await folder(directory),row,raw).catch(()=>{throw storageError();});
  }

  async search({cameras,query,raw,before}: Search): Promise<DiagnosticPage> {
    const page: DiagnosticPage = {results:[],unavailable:0};
    const {directory} = await this.settings();
    if (!directory) return page;
    const root = await folder(directory);
    const values: (string | number)[] = [directory];
    const clauses = ['directory=$1'];
    if (raw) clauses.push('raw_hash IS NOT NULL');
    if (before) {
      clauses.push('(created<$2 OR (created=$2 AND id<$3))');
      values.push(before.created,before.id);
    }
    if (cameras.length) clauses.push('camera IN ('+cameras.map(id=>'$'+values.push(id)).join(',')+')');
    const rows = await this.sql.query<Capture>('SELECT * FROM diagnostic_captures WHERE ' + clauses.join(' AND ') +
      ' ORDER BY created DESC,id DESC LIMIT 101',...values);
    const needle = query.toLowerCase();
    let bytes = 0;
    for (const [index,row] of rows.entries()) {
      if (index === 100 || bytes >= 32 * 1024 * 1024 || page.results.length === 25) {
        const previous = rows[index-1];
        page.next = {created:Number(previous.created),id:previous.id};
        break;
      }
      let snippet = '';
      if (needle) {
        const data = await read(root,row,raw).catch(()=>null);
        if (!data) { page.unavailable++; continue; }
        bytes += data.length;
        const text = data.toString('utf8').replaceAll('\0','');
        const match = text.toLowerCase().indexOf(needle);
        if (match === -1) continue;
        snippet = text.slice(Math.max(0,match-60),match+needle.length+90).trim();
      }
      page.results.push({id:row.id,camera:row.camera,created:Number(row.created),hasRaw:Boolean(row.raw_hash),snippet});
    }
    return page;
  }
}
