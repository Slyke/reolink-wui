import assert from 'node:assert/strict';
import test from 'node:test';
import { groupRecordings, recordingTime } from '../dist/shared/recording-groups.js';
import { hotspotComparison, locatePhotoTimes, periodDays, recordingSpans } from '../dist/shared/hotspots.js';
import { launch, fixtureBridge, eventually, uuid } from './support.mjs';

test('hotspots include each day and avoid counting overlapping stream coverage twice', () => {
  const date = '2026-11-24T22:00:';
  const clip = (id, stream, start, end) => ({ id, stream, start: date + start, end: date + end });
  const groups = groupRecordings({ recordings: [
    clip('fluent', 'sub', '01', '10'), clip('clear', 'main', '00', '11'), clip('next', 'main', '10', '16')
  ] });
  const start = recordingTime(date + '00');
  const spans = recordingSpans(groups, { from: start + 500, until: start + 13_000 });
  assert.deepEqual(spans.map(s => [s.clip.id, s.from - start, s.end - start]), [
    ['clear', 500, 1000], ['fluent', 1000, 10_000], ['next', 10_000, 13_001]
  ]);
  const days = [...periodDays({ from: start, until: start + 16 * 86_400_000 })];
  assert.equal(days.length, 17);
  assert.equal(days[0].from, start);
  assert.equal(days.at(-1).until, start + 16 * 86_400_000);
  assert.equal(days[1].from, days[0].until + 1);
  assert.equal(days.at(-1).date, '2026-12-10');
});

test('heat accumulates an intermediate brightness change even with identical endpoints', () => {
  const dark = new Uint8ClampedArray([0, 0, 0, 255, 80, 80, 80, 255]);
  const light = new Uint8ClampedArray([100, 100, 100, 255, 80, 80, 80, 255]);
  const scan = hotspotComparison(2, 1);
  for (const frame of [dark, light, dark]) scan.addFrame(frame);
  assert.deepEqual([...scan.totals.brightness], [200, 0]);
  assert.deepEqual([...scan.totals.compensated], [200, 0]);
});

function scene(left, light = v => v) {
  const rgba = new Uint8ClampedArray(32 * 20 * 4);
  for (let y = 0; y < 20; y++) {
    for (let x = 0; x < 32; x++) {
      const level = x >= left && x < left + 8 && y >= 5 && y < 15 ? 150 : 30;
      const pixel = (y * 32 + x) * 4;
      rgba.fill(light(level, x), pixel, pixel + 3);
      rgba[pixel + 3] = 255;
    }
  }
  return rgba;
}

test('a stationary outline stays quiet when the room brightens, dims or changes contrast', () => {
  const scan = hotspotComparison(32, 20);
  for (const offset of [0, 50, -15]) scan.addFrame(scene(5, v => v + offset));
  assert.ok(scan.totals.brightness.every(heat => heat === 115));
  assert.ok(scan.totals.compensated.every(heat => heat === 0));
  assert.ok(scan.totals.contours.every(heat => heat === 0));
  scan.addFrame(scene(5, (v, x) => .6 * v + 20 + x));
  assert.ok(scan.totals.contours.every(heat => heat === 0));
  scan.addFrame(scene(5, v => 220 - v));
  assert.ok(scan.totals.contours.every(heat => heat === 0));
});

test('contours follow the old and new object boundaries while compensated brightness retains the moving interior', () => {
  const scan = hotspotComparison(32, 20);
  scan.addFrame(scene(3));
  scan.addFrame(scene(19, v => v + 35));
  const { brightness, compensated, contours } = scan.totals;
  const row = 10 * 32;
  assert.equal(brightness[row], 35);
  assert.equal(compensated[row], 0);
  for (const middle of [6, 22]) {
    assert.equal(compensated[row + middle], 120);
    assert.equal(contours[row + middle], 0);
  }
  for (const edge of [3, 10, 19, 26]) assert.ok(contours[row + edge] > 245);
});

test('time-filtering cameras can locate JPEGs and ignored time filters never assign arbitrary timestamps', async () => {
  const all = new Map([['a', 1], ['b', 4], ['c', 4], ['d', 6]]);
  const search = async (from, to) => [...all].filter(([, t]) => t >= from && t <= to).map(([id]) => id).concat('untimed');
  const found = await locatePhotoTimes([...all.keys(), 'untimed'], 0, 7, search);
  assert.deepEqual(found, all);
  assert.deepEqual([...await locatePhotoTimes(['untimed'], 2, 2, search)], []);
});

test('the scoped photo list includes timed matches and opaque IDs for undated matches', async t => {
  const bridge = await fixtureBridge({recordings:true});
  t.after(() => bridge.close());
  const {app, seed, signIn, incoming} = await launch({bridges:[bridge.config]});
  t.after(() => app.close());
  await seed({username:'observer', admin:true});
  const headers = await signIn('observer');
  const camera = await eventually(async () => (await incoming({path:'/cameras',headers})).json().cameras[0]);
  const list = query => incoming({path:'/cameras/' + camera.id + '/time-lapse/photos?' + query,headers});
  const full = await list('date=2026-11-17');
  assert.equal(full.json().photos.length, 2);
  assert.equal('undatedIds' in full.json(), false);
  const filtered = await list('date=2026-11-17&from=09:14:00&to=09:16:00');
  assert.equal(filtered.json().photos[0].capturedAt, '2026-11-17T09:15:00');
  assert.equal(filtered.json().photos.length, 1);
  assert.deepEqual((await list('date=2026-11-18&from=10:30:00&to=10:30:00')).json().undatedIds, ['3'.repeat(64)]);
  assert.equal((await list('date=2026-11-18&from=10:31:00')).statusCode, 400);
  assert.equal((await list('date=2026-11-18&from=10:31:00&to=10:30:00')).statusCode, 400);
});

test('recording and gallery reads retry only explicit bridge admission failures', async t => {
  const fixture = await fixtureBridge({recordings:true});
  t.after(() => fixture.close());
  const {app,runtime,seed,signIn,incoming} = await launch({bridges:[fixture.config]});
  t.after(() => app.close());
  await seed({username:'reader',admin:true});
  const headers = await signIn('reader');
  const camera = await eventually(async () => (await incoming({path:'/cameras',headers})).json().cameras[0]);
  const bridge = runtime.bridges.get('lab'), original = bridge.api.bind(bridge);
  let failures, key;
  const attempts = [];
  bridge.api = args => {
    if (!args.path.endsWith('/recordings') && !args.path.endsWith('/time-lapse/photos')) return original(args);
    attempts.push(args.correlation);
    if (failures-- > 0) return Promise.resolve(Response.json({errorKey:key,correlation_id:args.correlation},{status:503}));
    return original(args);
  };
  const read = async (path, count, upstreamKey = 'API_READ_BUSY') => {
    attempts.length = 0; failures = count; key = upstreamKey;
    return incoming({path:'/cameras/'+camera.id+path+'?date=2026-11-17',headers});
  };
  const clips = await read('/recordings',2);
  assert.equal(clips.statusCode,200,clips.body);
  assert.ok(clips.json().recordings.length);
  assert.equal(attempts.length,3);
  assert.equal(new Set(attempts).size,1);
  bridge.config.cameraReadRetries = 1;
  const photos = await read('/time-lapse/photos',3);
  assert.equal(photos.statusCode,503);
  assert.equal(photos.json().errorKey,'BRIDGE_READ_BUSY');
  assert.equal(photos.json().details.bridgeCorrelationId,photos.json().correlationId);
  assert.equal(attempts.length,2);
  const other = await read('/recordings',1,'API_DEVICE_UNAVAILABLE');
  assert.equal(other.json().errorKey,'RECORDING_SEARCH_FAILED');
  assert.equal(attempts.length,1);
  bridge.config.cameraReadRetries = 0;
  assert.equal((await read('/recordings',1)).json().errorKey,'BRIDGE_READ_BUSY');
  assert.equal(attempts.length,1);
});

test('firmware packages require a camera grant and CSRF, and replay cannot transfer the package twice',async t=>{
  const fixture=await fixtureBridge({websocket:true});
  t.after(()=>fixture.close());
  const {app,runtime,seed,signIn,incoming}=await launch({bridges:[fixture.config]});
  t.after(()=>app.close());
  await seed({username:'firmware-admin',admin:true});
  await seed({username:'ordinary-user'});
  const admin=await signIn('firmware-admin'), viewer=await signIn('ordinary-user');
  const bridge=runtime.bridges.get('lab');
  const camera=await eventually(async()=>(await incoming({path:'/cameras',headers:admin})).json().cameras[0]);
  const path='/cameras/'+camera.id+'/firmware', source='a'.repeat(64);
  const view={model:'Fixture',hardware:'IPC_FIXTURE',installed:'1',source,canInstall:true,updateAvailable:false,progress:null};
  const original=bridge.api.bind(bridge);
  let writes=0;
  bridge.hasFirmware=()=>true;
  bridge.api=async options=>{
    if(!options.path.endsWith('/firmware'))return original(options);
    if(options.method!=='POST')return Response.json(view);
    writes++;
    if(options.data===undefined)return Response.json({errorKey:'API_FIRMWARE_NO_OFFER'},{status:409});
    assert.deepEqual([...new Uint8Array(options.data)],[10,20,30]);
    return Response.json({outcome:'acknowledged',correlation_id:options.correlation},{status:202});
  };
  assert.deepEqual((await incoming({path:path+'?check=true',headers:admin})).json(),view);
  const query='?source='+source+'&confirm=true&operationId='+uuid();
  const send=(headers,bytes)=>incoming({method:'POST',path:path+query+'&file=Fixture.pak',
    headers:{...headers,'content-type':'application/octet-stream'},payload:Buffer.from(bytes)});
  assert.ok((await send(viewer,[10,20,30])).statusCode>=400);
  assert.ok((await send({cookie:admin.cookie},[10,20,30])).statusCode>=400);
  assert.equal(writes,0);
  assert.equal((await send(admin,[10,20,30])).json().outcome,'unverified');
  assert.equal((await send(admin,[10,20,30])).json().outcome,'unverified');
  assert.ok((await send(admin,[1])).statusCode>=400);
  assert.equal(writes,1);
  const none=await incoming({method:'POST',path:path+'?source='+source+'&confirm=true&operationId='+uuid(),headers:admin});
  assert.equal(none.json().reason,'FIRMWARE_NO_OFFER');
});
