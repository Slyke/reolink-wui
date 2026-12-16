import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, fixtureBridge, eventually } from './support.mjs';
import { supportReport } from '../dist/server/diagnostic-report.js';

const sample = Buffer.from([
  'board_info:[IPC_NT1NA45MP] v3.1.0.4417_2412122130 UID=9527000SECRET',
  'ssid=network-secret password=private-fixture token=admin http://internal.lan/',
  'WRN:_NMR_VdoTrig_TrigAndWait() [VDOTRIG][1] input frame idx = 42, size not enough, drop frame, time = 123456 us',
  'wlan0    Link encap:Ethernet  HWaddr AA:BB:CC:DD:EE:FF',
  '   RX packets:120 errors:2 dropped:3 overruns:0',
  '   TX packets:100 errors:0 dropped:1 overruns:0',
  '--- 10.7.1.1 ping statistics ---',
  '6 packets transmitted, 5 packets received, 16% packet loss',
  'round-trip min/avg/max = 1.0/2.3/4.5 ms',
  'FAT-fs (mmcblk0p1): Volume was not properly unmounted.'
].join('\0\r\n'));
const noSecrets = /private-fixture|9527000|ssid|password|10\.7|aa:bb|token|secret|\.lan|http|admin/i;

test('support reports reformat recognized metrics and never fall back to dumping unknown camera output', () => {
  const report = supportReport(sample,0).toString();
  for (const pattern of [/VDOTRIG/,/123456/,/120/,/16%/,/2\.3/,/FAT-fs/,/v3\.1\.0\.4417_2412122130/]) assert.match(report,pattern);
  assert.doesNotMatch(report,noSecrets);
  assert.doesNotMatch(supportReport(Buffer.from('private-fixture\nboard_info:[SECRET]\xff'),0).toString(),noSecrets);
});

const root='/admin/diagnostics';
const support={raw:false}, raw={raw:true,acknowledgePrivate:true};
async function setup(t) {
  const directory=await mkdtemp(join(tmpdir(),'wui-diagnostics-'));
  const fixture=await fixtureBridge();
  const ids={alpha:'952700TEST000001',beta:'952700TEST000002'};
  await fixture.reportInventory(Object.keys(ids),ids,{alpha:{identitySource:'uid'},beta:{identitySource:'uid'}});
  const {app,runtime,seed,signIn,incoming}=await launch({bridges:[fixture.config]});
  t.after(async()=>{await app.close(); await fixture.close(); await rm(directory,{recursive:true,force:true});});
  await runtime.bridges.get('lab').refreshInventory();
  await runtime.sync();
  await seed({username:'operator',admin:true});
  const admin=await signIn('operator');
  const call=(path, payload, method=payload?'POST':'GET', headers=admin)=>incoming({path,headers,method,payload});
  const settings=async()=> (await call(root)).json();
  const cameraRows=(await settings()).cameras;
  const byRoute=route=>cameraRows.find(c=>c.route===route).id;
  const alpha=byRoute('alpha'), beta=byRoute('beta');
  const pull=(id,body=support,headers=admin)=>call('/cameras/'+id+'/diagnostics',body,'POST',headers);
  const save=(options={})=>call(root,{directory,retentionDays:7,maxReports:5,saveRaw:false,...options},'PUT');
  const search=async (options={})=> (await call(root+'/search',{cameras:[],query:'',...support,...options})).json();
  return {fixture,runtime,seed,signIn,call,settings,alpha,beta,pull,save,search,directory,admin};
}

test('manual downloads require an admin, CSRF and explicit private access. No retries or overlapping pulls',async t=>{
  const {fixture,runtime,seed,signIn,call,settings,alpha,beta,pull,admin,directory}=await setup(t);
  assert.equal((await settings()).settings.directory,'');
  await seed({username:'guest'});
  const guest=await signIn('guest');
  assert.equal((await call(root,undefined,'GET',guest)).statusCode,403);
  assert.equal((await call(root+'/search',support,'POST',guest)).statusCode,403);
  assert.equal((await pull(alpha,support,guest)).statusCode,403);
  assert.equal((await pull(alpha,support,{cookie:admin.cookie})).statusCode,403);
  assert.equal((await pull(alpha,{raw:true})).statusCode,400);
  await runtime.diagnostics.tick();
  assert.equal(fixture.diagnosticCalls.length,0);
  const gate=Promise.withResolvers();
  fixture.setDiagnosticResult(id=>id==='alpha'?gate.promise:sample);
  const pending=Promise.resolve(pull(alpha));
  await eventually(()=>fixture.diagnosticCalls.length===1);
  try {
    assert.equal((await pull(alpha)).statusCode,409);
    const privateFile=await pull(beta,raw);
    assert.deepEqual(privateFile.rawPayload,sample);
    assert.match(privateFile.headers['cache-control'],/no-store/);
    assert.match(privateFile.headers['content-disposition'],/attachment/);
  } finally {gate.resolve(sample);}
  const response=await pending;
  assert.equal(response.statusCode,200);
  assert.doesNotMatch(response.body,noSecrets);
  assert.match(response.body,/VDOTRIG/);
  assert.deepEqual(fixture.diagnosticCalls[0],{cameraId:'alpha',method:'POST',stableId:'952700TEST000001'});
  assert.deepEqual(await readdir(directory),[]);
  fixture.setDiagnosticResult(()=>null);
  const failure=await pull(alpha);
  assert.equal(failure.statusCode,502);
  assert.doesNotMatch(failure.body,/private-fixture/);
  fixture.setDiagnosticResult(()=>Buffer.alloc(4*1024*1024+1));
  assert.equal((await pull(alpha)).statusCode,502);
  assert.equal(fixture.diagnosticCalls.length,4);
  assert.doesNotMatch(JSON.stringify(await runtime.sql.query('SELECT * FROM audit')),/private-fixture/);
});

test('private archive opt-in, complete capture rotation and scoped case-insensitive searches',async t=>{
  const {runtime,fixture,directory,alpha,beta,pull,call,search,save}=await setup(t);
  assert.equal((await save({directory:'../escape'})).statusCode,400);
  assert.equal((await save({saveRaw:true})).statusCode,400);
  assert.equal((await save()).statusCode,200);
  const folder=join(directory,'reolink-diagnostics');
  assert.equal((await stat(folder)).mode & 0o777,0o700);
  await writeFile(join(folder,'unrelated.txt'),'unrelated');
  assert.equal((await pull(alpha,raw)).statusCode,200);
  const first=(await search()).results[0];
  assert.equal(first.hasRaw,false);
  assert.doesNotMatch(await readFile(join(folder,first.id+'.txt'),'utf8'),noSecrets);
  assert.equal((await call(root+'/'+first.id+'/download',raw)).statusCode,404);
  const privateSettings={saveRaw:true,acknowledgePrivate:true};
  assert.equal((await save(privateSettings)).statusCode,200);
  await pull(alpha);
  await pull(beta);
  assert.equal((await search({query:'PACKET LOSS'})).results.length,3);
  assert.equal((await search({cameras:[alpha,beta]})).results.length,3);
  assert.equal((await search({cameras:[alpha]})).results.length,2);
  assert.equal((await search({query:'private-fixture'})).results.length,0);
  assert.equal((await call(root+'/search',{cameras:[],query:'',raw:true})).statusCode,400);
  const hits=await search({...raw,query:'private-FixTure',cameras:[beta]});
  assert.equal(hits.results.length,1);
  const match=hits.results[0];
  assert.match(match.snippet,/private-fixture-beta/);
  assert.equal(match.camera,beta);
  const rawPath=join(folder,match.id+'.bin');
  assert.equal((await stat(rawPath)).mode & 0o777,0o600);
  const download=await call(root+'/'+match.id+'/download',raw);
  assert.deepEqual(download.rawPayload,await readFile(rawPath));
  assert.equal(fixture.diagnosticCalls.length,3,'search and downloads of saved captures never contact cameras');
  assert.doesNotMatch(JSON.stringify(await runtime.sql.query('SELECT * FROM audit')),/private-fixture/);
  await save({...privateSettings,maxReports:1});
  assert.equal((await search()).results.length,2);
  assert.ok(!(await readdir(folder)).includes(first.id+'.txt'));
  await runtime.sql.query('UPDATE diagnostic_captures SET created=0 WHERE camera=$1',alpha);
  await save({retentionDays:1});
  assert.deepEqual((await search()).results.map(row=>row.camera),[beta]);
  assert.equal(await readFile(join(folder,'unrelated.txt'),'utf8'),'unrelated');
  await unlink(rawPath);
  await symlink(join(folder,'unrelated.txt'),rawPath);
  assert.equal((await call(root+'/'+match.id+'/download',raw)).statusCode,500);
  assert.equal((await search({...raw,query:'unrelated'})).unavailable,1);
});

test('WUI keeps independent per-camera retention overrides across polling and default changes',async t=>{
  const {runtime,fixture,alpha,beta,call,settings,pull,save,search}=await setup(t);
  const policy=(id,days,limit)=>call(root+'/'+id+'/storage',{storage:null,retentionDays:days,maxReports:limit},'PUT');
  const saved=async id=>(await settings()).cameras.find(camera=>camera.id===id);
  const count=async id=>(await search({cameras:[id]})).results.length;
  await save();
  assert.equal((await saved(alpha)).retentionDays,null);
  assert.equal((await policy(alpha,0,3)).statusCode,400);
  assert.equal((await policy(alpha,null,10001)).statusCode,400);
  assert.equal((await policy(alpha,null,3)).statusCode,200);
  await call(root+'/'+alpha+'/poll',{minutes:10},'PUT');
  await call(root+'/'+alpha+'/poll',{minutes:null},'PUT');
  assert.equal((await saved(alpha)).maxReports,3);
  assert.equal((await saved(beta)).maxReports,null);
  for (let i=0;i<4;i++) {await pull(alpha);await pull(beta);}
  assert.equal(await count(alpha),3);
  assert.equal(await count(beta),4);
  await save({maxReports:2});
  assert.equal(await count(alpha),3);
  assert.equal(await count(beta),2);
  await policy(alpha,10,null);
  assert.equal(await count(alpha),2,'clearing a value applies the current default immediately');
  await runtime.sql.query('UPDATE diagnostic_captures SET created=$1',Date.now()-8*86_400_000);
  await runtime.diagnostics.tick();
  assert.equal(await count(alpha),2);
  assert.equal(await count(beta),0);
  await save({retentionDays:1,maxReports:1});
  assert.equal(await count(alpha),1,'only the count inherits the new default');
  await policy(alpha,null,null);
  assert.equal(await count(alpha),0);
  assert.equal(fixture.diagnosticCalls.length,8,'settings and cleanup never ask the bridge for logs');
});

test('storage choices isolate private files and stop WUI polling when archiving is disabled for a camera',async t=>{
  const {runtime,fixture,alpha,beta,call,seed,signIn,pull,save,search,settings}=await setup(t);
  await save();
  const policy=(id,storage,ack=false,headers)=>call(root+'/'+id+'/storage',
    {storage,retentionDays:null,maxReports:null,...(ack?{acknowledgePrivate:true}:{})},'PUT',headers);
  const schedule=id=>call(root+'/'+id+'/poll',{minutes:5},'PUT');
  await seed({username:'guest'});
  assert.equal((await policy(alpha,'off',false,await signIn('guest'))).statusCode,403);
  assert.equal((await policy(alpha,'private')).statusCode,400);
  assert.equal((await policy(alpha,'private',true)).statusCode,200);
  await schedule(alpha);
  await runtime.sql.query('UPDATE diagnostic_polls SET next_pull=0');
  await runtime.diagnostics.tick();
  await pull(beta,raw);
  assert.deepEqual((await search(raw)).results.map(row=>row.camera),[alpha]);
  await policy(beta,'reports');
  await save({saveRaw:true,acknowledgePrivate:true});
  await pull(beta);
  assert.equal((await search(raw)).results.length,1);
  assert.equal((await policy(beta,null)).statusCode,400,'resuming a private default needs confirmation');
  assert.equal((await policy(alpha,'off')).statusCode,200);
  assert.equal((await settings()).cameras.find(c=>c.id===alpha).minutes,null);
  assert.equal((await schedule(alpha)).statusCode,400);
  assert.equal((await pull(alpha)).statusCode,200);
  assert.equal((await search()).results.length,3,'manual download still works without archiving');
  assert.equal(fixture.diagnosticCalls.length,4);
});

test('only enabled cameras poll, schedules are claimed once, and missed intervals are never replayed',async t=>{
  const {runtime,fixture,alpha,beta,call,settings,save,search}=await setup(t);
  const schedule=(id,minutes)=>call(root+'/'+id+'/poll',{minutes},'PUT');
  assert.equal((await schedule(alpha,15)).statusCode,400);
  assert.equal((await save()).statusCode,200);
  assert.equal((await schedule(alpha,1)).statusCode,400);
  assert.equal((await schedule(alpha,15)).statusCode,200);
  const state=async id=>(await settings()).cameras.find(c=>c.id===id);
  assert.equal((await state(beta)).minutes,null);
  assert.equal((await state(alpha)).minutes,15);
  await runtime.diagnostics.tick();
  assert.equal(fixture.diagnosticCalls.length,0);
  await runtime.sql.query('UPDATE diagnostic_polls SET next_pull=0');
  await Promise.all([runtime.diagnostics.tick(),runtime.diagnostics.tick()]);
  assert.equal(fixture.diagnosticCalls.length,1);
  assert.equal(fixture.diagnosticCalls[0].cameraId,'alpha');
  assert.equal((await state(alpha)).outcome,'saved');
  assert.equal((await search()).results.length,1);
  fixture.setDiagnosticResult(()=>null);
  await runtime.sql.query('UPDATE diagnostic_polls SET next_pull=0');
  await runtime.diagnostics.tick();
  await runtime.diagnostics.tick();
  assert.equal(fixture.diagnosticCalls.length,2);
  assert.equal((await state(alpha)).outcome,'failed');
  assert.ok((await state(alpha)).next > Date.now()+14*60_000);
  await schedule(alpha,null);
  assert.equal((await state(alpha)).minutes,null);
  await schedule(beta,3);
  await save({directory:''});
  assert.equal((await state(beta)).minutes,null);
  assert.equal((await search()).results.length,0);
});

test('disabled status follows bridge inventory and suppresses manual, scheduled and media requests until enabled',async t=>{
  const {runtime,fixture,seed,signIn,alpha,beta,call,pull,save,settings}=await setup(t);
  const path='/cameras/'+alpha+'/communication';
  const disable={mode:'untilRestart'};
  const guest=await seed({username:'guest'});
  await runtime.sql.query('INSERT INTO grants VALUES ($1,$2,$3)',guest,alpha,JSON.stringify(['view','settings.network.write']));
  assert.equal((await call(path,disable,'PUT',await signIn('guest'))).statusCode,403);
  assert.equal((await call(path,{mode:'timed',seconds:0},'PUT')).statusCode,400);
  await save();
  await call(root+'/'+alpha+'/poll',{minutes:5},'PUT');
  assert.equal((await call(path,disable,'PUT')).statusCode,200);
  await runtime.bridges.get('lab').refreshInventory();
  const views=(await call('/cameras')).json().cameras;
  assert.equal(views.find(row=>row.id===alpha).availability.disabled,true);
  assert.equal(views.find(row=>row.id===beta).availability.disabled,false);
  assert.equal((await call('/status')).json().disabledCameras[0].id,alpha);
  assert.equal((await call('/cameras/'+alpha+'/preview')).statusCode,423);
  assert.equal((await call('/cameras/'+alpha+'/network')).statusCode,423);
  assert.equal((await pull(alpha)).statusCode,423);
  await runtime.sql.query('UPDATE diagnostic_polls SET next_pull=0');
  await runtime.diagnostics.tick();
  assert.equal((await settings()).cameras.find(row=>row.id===alpha).outcome,'disabled');
  assert.equal(fixture.diagnosticCalls.length,0);
  assert.equal((await pull(beta)).statusCode,200);
  assert.ok((await call(path,{mode:'timed',seconds:120},'PUT')).json().disabledUntil);
  assert.equal((await call(path,{mode:'enabled'},'PUT')).statusCode,200);
  assert.equal((await pull(alpha)).statusCode,200);

  // A reconnect must not strand the administrator or authorize a test with stale identity.
  await fixture.reportInventory(['alpha','beta'],{alpha:null,beta:'952700TEST000002'},
    {alpha:{identitySource:null,lastKnownStableId:'952700TEST000001',online:false},beta:{identitySource:'uid'}},false);
  await runtime.bridges.get('lab').refreshInventory();
  assert.equal((await call(path,disable,'PUT')).statusCode,200);
  assert.equal((await call('/cameras')).json().cameras.find(c=>c.id===alpha).availability.disabled,true);
  assert.equal((await pull(alpha)).statusCode,423);
  assert.equal((await call(path,{mode:'enabled'},'PUT')).statusCode,200);
  assert.equal((await pull(alpha)).statusCode,422);
  assert.equal(fixture.diagnosticCalls.length,2);
});
