import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { minPollMinutes, maxPollMinutes } from '../shared/diagnostics.js';
import { audit } from './db.js';
import { input, uuid, type Runtime } from './runtime.js';

const days=z.number().int().min(1).max(3650);
const reports=z.number().int().min(1).max(10000);
const overrides = z.strictObject({
  storage:z.enum(['off','reports','private']).nullable(),
  retentionDays:days.nullable(),maxReports:reports.nullable(),
  acknowledgePrivate:z.literal(true).optional()
});

const options = z.strictObject({
  directory:z.string().trim().max(1024).regex(/^[^\x00-\x1f\x7f]*$/).transform(value => value.replace(/\/+$/,'') || value),
  retentionDays:days,maxReports:reports,
  saveRaw:z.boolean(), acknowledgePrivate:z.literal(true).optional()
}).refine(value=>!value.saveRaw || (value.directory && value.acknowledgePrivate));

const schedule = z.strictObject({minutes:z.number().int().min(minPollMinutes).max(maxPollMinutes).nullable()});
const format = {raw:z.boolean(),acknowledgePrivate:z.literal(true).optional()};
const acknowledged = (value:{raw:boolean;acknowledgePrivate?:boolean})=>!value.raw || value.acknowledgePrivate === true;
const download = z.strictObject(format).refine(acknowledged);
const search = z.strictObject({
  ...format, cameras:z.array(uuid).max(512),query:z.string().trim().max(160),
  before:z.strictObject({id:uuid,created:z.number().int().positive()}).optional()
}).refine(acknowledged);

function attachment(reply: FastifyReply, data: Buffer, raw: boolean) {
  return reply.type(raw?'application/octet-stream':'text/plain; charset=utf-8')
    .header('content-disposition',raw?'attachment; filename="private-diagnostics.bin"':'attachment; filename="support-report.txt"')
    .send(data);
}

export function diagnosticRoutes({api,path,runtime}:{api:FastifyInstance; path:string; runtime:Runtime}) {
  const worker = runtime.diagnostics;
  const root = path + '/admin/diagnostics';
  api.addHook('onReady',async()=>{ worker.start(); });

  api.get(root,async request=>{
    await runtime.admin({request});
    return worker.state();
  });

  api.put(root,async request=>{
    const {account} = await runtime.admin({request,mutate:true});
    const value = input({schema:options,value:request.body});
    await worker.archive.configure(value);
    await audit({query:runtime.sql.query,actor:account.id,resource:'diagnostics',
      action:value.saveRaw?'diagnostics.archive.private':'diagnostics.archive',outcome:'confirmed',correlation:request.id});
    return worker.state();
  });

  api.put<{Params:{id:string}}>(root+'/:id/storage',async request=>{
    const {account} = await runtime.admin({request,mutate:true});
    const id = input({schema:uuid,value:request.params.id});
    const value = input({schema:overrides,value:request.body});
    await worker.archive.configureCamera(id,value);
    await audit({query:runtime.sql.query,actor:account.id,resource:id,
      action:value.acknowledgePrivate?'diagnostics.archive.private':'diagnostics.archive',outcome:'confirmed',correlation:request.id});
    return worker.state();
  });

  api.put<{Params:{id:string}}>(root+'/:id/poll',async request=>{
    const {account} = await runtime.admin({request,mutate:true});
    const id = input({schema:uuid,value:request.params.id});
    const {minutes} = input({schema:schedule,value:request.body});
    await worker.schedule(id,minutes);
    await audit({query:runtime.sql.query,actor:account.id,resource:id,
      action:minutes?'diagnostics.poll.enable':'diagnostics.poll.disable',outcome:'confirmed',correlation:request.id});
    return worker.state();
  });

  api.post<{Params:{id:string}}>(path+'/cameras/:id/diagnostics',async (request,reply)=>{
    const {account} = await runtime.admin({request,mutate:true});
    const id = input({schema:uuid,value:request.params.id});
    const {raw} = input({schema:download,value:request.body});
    await audit({query:runtime.sql.query,actor:account.id,resource:id,
      action:raw?'diagnostics.private':'diagnostics.support',outcome:'requested',correlation:request.id});
    const result = await worker.collect(id,request.id);
    if (result.saved === false) reply.header('x-diagnostic-archive','failed');
    return attachment(reply,raw?result.data:result.report,raw);
  });

  // Search terms can be private. Keep them out of URLs and audit records.
  api.post(root+'/search',async request=>{
    const {account} = await runtime.admin({request,mutate:true});
    const criteria = input({schema:search,value:request.body});
    if (criteria.raw) await audit({query:runtime.sql.query,actor:account.id,resource:'diagnostics',
      action:'diagnostics.search.private',outcome:'requested',correlation:request.id});
    return worker.archive.search(criteria);
  });

  api.post<{Params:{id:string}}>(root+'/:id/download',async (request,reply)=>{
    const {account} = await runtime.admin({request,mutate:true});
    const id = input({schema:uuid,value:request.params.id});
    const {raw} = input({schema:download,value:request.body});
    const data = await worker.archive.download(id,raw);
    await audit({query:runtime.sql.query,actor:account.id,resource:id,
      action:raw?'diagnostics.download.private':'diagnostics.download.support',outcome:'confirmed',correlation:request.id});
    return attachment(reply,data,raw);
  });
}
