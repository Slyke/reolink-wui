import { createSubscriber } from 'svelte/reactivity';
import { api, responseError, UiError, url } from './api.js';
import { TimelineScanQueue } from '../../shared/timeline-scan-queue.js';
import { ScannedPhotoTimes } from '../../shared/recording-timeline.js';
import type { TimelinePhoto } from '../../shared/recordings.js';
import { recordingTime, type RecordingGroup } from '../../shared/recording-groups.js';
import { RecordingPreviewCache, recordingPreviewLifetime, type RecordingFrame } from '../../shared/recording-preview-cache.js';

type Frame = RecordingFrame<Blob>;
type ViewedFrame = {src: string; offset: number; jpeg: Blob; time:number};
type Job = { result: Promise<Frame>; controller: AbortController; readers: number };

async function retryBusy<T>(signal:AbortSignal, load:() => Promise<T>):Promise<T> {
  try { return await load(); }
  catch (error) {
    const status = error instanceof UiError ? error.status : error instanceof Error ? error.cause : undefined;
    if (signal.aborted || (status !== 429 && status !== 503)) throw error;
    await new Promise(resolve => setTimeout(resolve,500));
    signal.throwIfAborted();
    return load();
  }
}

// One cache per camera on the signed-in Recordings page. Cards, table and timeline share it.
export class RecordingPreviews extends RecordingPreviewCache<Blob> {
  private jobs = new Map<string, Job>();
  private frames = new TimelineScanQueue<ViewedFrame>(2);
  private lookups = new TimelineScanQueue<TimelinePhoto|null>(2);
  private scannedPhotos = new ScannedPhotoTimes();
  private photoMisses = new Map<string, number>();

  // The bounded warm cache can evict speculative frames. Scrubbed frames live with the selected day.
  private viewed = new Map<string, Map<number, ViewedFrame>>();
  private objectUrls = new Map<Blob, {src:string; decoded:Promise<void>}>();
  private closed = false;
  private byTime:ViewedFrame[] = [];
  private sweeps:{from:number;to:number}[] = [];
  private notifyViewed?:() => void;
  private trackViewed = createSubscriber(update => {
    this.notifyViewed = update;
    return () => { this.notifyViewed = undefined; };
  });

  private timeIndex(time:number) {
    let low = 0, high = this.byTime.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (this.byTime[mid].time < time) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  rememberSweep(from:number, to:number) {
    const start = Math.min(from,to), end = Math.max(from,to);
    const i = this.sweeps.findIndex(range => range.to >= start);
    if (i === -1) this.sweeps.push({from:start,to:end});
    else {
      const first = this.sweeps[i];
      if (first.from <= start && first.to >= end) return;
      let j = i;
      while (j < this.sweeps.length && this.sweeps[j].from <= end) j++;
      this.sweeps.splice(i,j-i,{from:Math.min(start,first.from),to:Math.max(end,this.sweeps[j-1]?.to ?? end)});
    }
    this.notifyViewed?.();
  }

  timelineFrame(recording:string|undefined, offset:number, time:number) {
    this.trackViewed();
    const exact = recording && this.viewedFrame(recording,offset);
    if (exact) return exact;
    const range = this.sweeps.find(range => range.from <= time && time <= range.to);
    if (range) {
      const i = this.timeIndex(time);
      const before = this.byTime[i-1], after = this.byTime[i];
      const left = before && before.time >= range.from ? before : undefined;
      const right = after && after.time <= range.to ? after : undefined;
      if (left && right) return time-left.time <= right.time-time ? left : right;
      if (left || right) return left ?? right;
    }
    let nearest:ViewedFrame|undefined;
    for (const frame of recording ? this.viewed.get(recording)?.values() ?? [] : []) {
      if (!nearest || Math.abs(frame.offset-offset) < Math.abs(nearest.offset-offset)) nearest = frame;
    }
    return nearest;
  }

  viewedFrame(clip:string, offset:number) {
    return this.viewed.get(clip)?.get(offset);
  }

  private async keepViewed(clip:string, offset:number, startTime:number, frame:Frame):Promise<ViewedFrame> {
    const previous = this.viewedFrame(clip, offset);
    if (previous) return previous;
    if (this.closed) throw new DOMException('Timeline closed','AbortError');
    let image = this.objectUrls.get(frame.jpeg);
    if (!image) {
      const decoded = new Image();
      const src = URL.createObjectURL(frame.jpeg);
      decoded.src = src;
      image = {src, decoded:decoded.decode().catch(error => {
        this.objectUrls.delete(frame.jpeg);
        URL.revokeObjectURL(src);
        throw error;
      })};
      this.objectUrls.set(frame.jpeg, image);
    }
    await image.decoded;
    if (this.closed) throw new DOMException('Timeline closed','AbortError');
    const result = {src:image.src, offset:frame.offsetMs, jpeg:frame.jpeg, time:startTime + frame.offsetMs};
    let frames = this.viewed.get(clip);
    if (!frames) { frames = new Map(); this.viewed.set(clip,frames); }
    frames.set(offset,result);
    if (!frames.has(frame.offsetMs)) frames.set(frame.offsetMs,result);
    const i = this.timeIndex(result.time);
    if (this.byTime[i]?.time !== result.time) this.byTime.splice(i,0,result);
    this.notifyViewed?.();
    return result;
  }
  override exact(clip:string,offset:number){
    const pinned=this.viewedFrame(clip,offset);
    return pinned?{jpeg:pinned.jpeg,offsetMs:pinned.offset}:super.exact(clip,offset);
  }
  cachedPhoto(second:number,radius:number) {
    const visited = this.scannedPhotos.lookup(second,radius);
    if (visited !== undefined) return visited;
    const expires = this.photoMisses.get(second+'/'+radius);
    return expires !== undefined && expires > Date.now() ? null : undefined;
  }

  constructor(private camera: string, private date: string) { super(); }

  private async load(recording: string, offset: number, signal: AbortSignal, background: boolean) {
    const resource = recording.startsWith('photo/')
      ? '/time-lapse/photos/' + recording.slice(6) + '/preview?date=' + this.date
      : '/recordings/' + recording + '/preview?offsetMs=' + offset;
    const path = url('/api/v1/cameras/' + this.camera + resource);
    const response = await fetch(path, { signal, priority: background ? 'low' : 'auto' });
    if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'image/jpeg') {
      throw await responseError(response, 'MEDIA_UNAVAILABLE');
    }
    const jpeg = await response.blob();
    signal.throwIfAborted();
    const selected = response.headers.get('x-preview-offset-ms');
    const frame = { jpeg, offsetMs: selected !== null && /^\d+$/.test(selected) && Number(selected) <= offset ? Number(selected) : offset };
    this.store(recording, offset, frame, jpeg.size);
    return frame;
  }

  async read(recording: string, offset: number, signal: AbortSignal, background = false) {
    signal.throwIfAborted();
    const hit = this.exact(recording, offset);
    if (hit) return hit;
    const key = recording + '/' + offset;
    let job = this.jobs.get(key);
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      const result = this.load(recording, offset, AbortSignal.any([controller.signal, AbortSignal.timeout(recording.startsWith('photo/') ? 140_000 : 45_000)]), background);
      job = { controller, result, readers: 0 };
      this.jobs.set(key, job);
    }
    const shared = job;
    shared.readers++;
    let attached = true;
    const release = () => {
      if (!attached) return;
      attached = false;
      if (--shared.readers === 0) {
        shared.controller.abort();
        if (this.jobs.get(key) === shared) this.jobs.delete(key);
      }
    };
    signal.addEventListener('abort', release, { once: true });
    try {
      const frame = await shared.result;
      signal.throwIfAborted();
      return frame;
    } finally { signal.removeEventListener('abort', release); release(); }
  }

  scanFrame(clip:string, offset:number, startTime:number, current:boolean):Promise<ViewedFrame> {
    const viewed = this.viewedFrame(clip,offset);
    if (viewed) return Promise.resolve(viewed);
    if (current) {
      const warm = this.exact(clip,offset);
      if (warm) return this.keepViewed(clip,offset,startTime,warm);
      if (!this.viewed.has(clip)) {
        const nearby = super.nearest(clip,offset);
        if (nearby) void this.keepViewed(clip,nearby.offsetMs,startTime,nearby).catch(() => {});
      }
    }
    return this.frames.request(clip+'/'+offset, current, async signal => {
      const frame = await retryBusy(signal,() => this.read(clip,offset,signal));
      return this.keepViewed(clip,offset,startTime,frame);
    });
  }

  scanPhoto(second:number,radius:number,current:boolean) {
    const cached = this.cachedPhoto(second,radius);
    if (cached !== undefined) return Promise.resolve(cached);
    return this.lookups.request(second+'/'+radius, current, async signal => {
      const photo = await retryBusy(signal,() => this.nearestPhoto(second,radius,signal));
      if (photo) void this.scanFrame('photo/'+photo.id,0,recordingTime(photo.capturedAt),false).catch(() => {});
      return photo;
    });
  }

  private async nearestPhoto(second:number,radius:number,signal:AbortSignal) {
    const key = second+'/'+radius;
    const hit = this.cachedPhoto(second,radius);
    if (hit !== undefined) return hit;
    const query = new URLSearchParams({date:this.date,second:String(second),radius:String(radius)});
    const {photo} = await api<{photo:TimelinePhoto|null}>({path:'/api/v1/cameras/'+this.camera+'/time-lapse/photos/nearest?'+query,signal});
    signal.throwIfAborted();
    if (this.closed) throw new DOMException('Timeline closed','AbortError');
    if (photo) {
      const capturedSecond = (recordingTime(photo.capturedAt)-recordingTime(this.date+'T00:00:00'))/1000;
      this.scannedPhotos.remember(second,capturedSecond,photo);
    } else {
      // New photos can arrive while this day is open.
      if (this.photoMisses.size >= 1024) this.photoMisses.delete(this.photoMisses.keys().next().value!);
      this.photoMisses.set(key,Date.now()+recordingPreviewLifetime);
    }
    return photo;
  }

  async warm(recordings: RecordingGroup[], start: number, end: number, width: number, signal: AbortSignal) {
    const until = Date.now() + recordingPreviewLifetime;
    const midnight = recordingTime(this.date + 'T00:00:00');
    const failedClips = new Set<string>();
    for (const [recording, offset] of timelineFrames(recordings, start, end, width, midnight)) {
      await this.frames.whenIdle();
      if (signal.aborted || Date.now() >= until) return;
      if (failedClips.has(recording) || this.exact(recording, offset)) continue;
      try { await this.read(recording, offset, signal, true); }
      catch (error) {
        if (signal.aborted || !(error instanceof Error) || ![404, 502].includes(Number(error.cause))) return;
        failedClips.add(recording);
      }
      if (this.full) return;
    }
  }

  close() {
    this.closed = true;
    this.lookups.close();
    this.frames.close();
    for (const job of this.jobs.values()) job.controller.abort();
    this.jobs.clear();
    this.photoMisses.clear();
    this.scannedPhotos.clear();
    for (const image of this.objectUrls.values()) URL.revokeObjectURL(image.src);
    this.objectUrls.clear();this.viewed.clear();this.byTime.length = 0;this.sweeps.length = 0;
    this.clear();
  }
}

// Cover the whole rail first, including short clips narrower than one pixel. Then fill in individual seconds.
function* timelineFrames(groups: RecordingGroup[], start: number, end: number, width: number, midnight: number): Generator<[string, number]> {
  const clips = groups.map(group => group.variants[0]);
  for (const clip of clips) yield [clip.id, 0];
  const perPixel = (end - start) / Math.max(1, Math.ceil(width));
  for (const clip of clips) {
    const from = recordingTime(clip.start), to = recordingTime(clip.end);
    let last = 0;
    for (let x = Math.max(0, Math.ceil((from - start) / perPixel)); x < width && start + x * perPixel < to; x++) {
      const offset = Math.max(0, Math.floor(Math.min(start + x * perPixel - from, to - from - 1000) / 1000) * 1000);
      if (offset !== last) { yield [clip.id, offset]; last = offset; }
    }
  }
  for (const clip of clips) {
    const from = recordingTime(clip.start);
    const duration = Math.min(recordingTime(clip.end), midnight + 86_400_000) - from;
    for (let offset = Math.max(1000, midnight - from); offset <= duration - 1000; offset += 1000) yield [clip.id, offset];
  }
}
