import { accumulateChange, locatePhotoTimes, periodDays, recordingSpans, type ClipSpan, type Period } from '../../shared/hotspots.js';
import { groupRecordings, recordingTime } from '../../shared/recording-groups.js';
import type { Recording, RecordingList, TimelinePhoto } from '../../shared/recordings.js';
import { api, t, UiError, url } from './api.js';
import { recordingFrameTimes, RecordingIndexError } from './recording-frames.js';

export const width = 320, height = 180;
type Stream = Recording['stream'];
export type ScanIssue = { message: string; reference?: string };
export type Scan = {
  sum: Float64Array; picture?: ImageData; frames: number; photos: number; pairs: number;
  clips: number; skipped: number; unplaced: number; truncated: boolean; issue?: ScanIssue;
};
type Gallery = { photos: TimelinePhoto[]; undatedCount: number; undatedIds?: string[] };
type Still = { id: string; time: number };

export function scanIssue(error: unknown): ScanIssue {
  if (error instanceof UiError) return { message: t('error-' + error.reason), reference: error.correlation };
  if (error instanceof RecordingIndexError) return { message: t('hotspot-index-failed') };
  return { message: error instanceof Error ? error.message : t('error-INTERNAL') };
}

function waitForFrame(video: HTMLVideoElement, event: 'loadeddata' | 'seeked', signal: AbortSignal, start: () => void) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    function clean() {
      clearTimeout(timer);
      video.removeEventListener(event, ready);
      video.removeEventListener('error', fail);
      signal.removeEventListener('abort', abort);
    }
    function ready() { clean(); resolve(); }
    function fail() { clean(); reject(new Error(t('hotspot-video-failed'))); }
    function abort() { clean(); reject(signal.reason); }
    const timer = setTimeout(fail, event === 'loadeddata' ? 130_000 : 15_000);
    video.addEventListener(event, ready);
    video.addEventListener('error', fail);
    signal.addEventListener('abort', abort, { once: true });
    try { start(); } catch (error) { clean(); reject(error); }
  });
}

async function* videoFrames(base: string, span: ClipSpan, signal: AbortSignal) {
  const path = url(base + '/recordings/' + span.clip.id + '/video');
  const times = await recordingFrameTimes(path, signal);
  const video = document.createElement('video');
  video.playsInline = true;
  video.muted = true;
  video.preload = 'auto';
  try {
    await waitForFrame(video, 'loadeddata', signal, () => { video.src = path; video.load(); });
    for (let i = 0; i < times.length; i++) {
      signal.throwIfAborted();
      const pts = times[i], time = span.origin + pts * 1000;
      if (time >= span.end) break;
      if (time < span.from || pts < 0 || pts >= video.duration || times[i + 1] === pts) continue;
      // Seek inside the presentation interval. An exact boundary can display the preceding frame.
      const end = Math.min(times[i + 1] ?? video.duration, video.duration);
      const seek = (pts + end) / 2;
      if (Math.abs(video.currentTime - seek) > .000001) {
        await waitForFrame(video, 'seeked', signal, () => { video.currentTime = seek; });
      }
      yield { time, video };
    }
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
}

async function dayPhotos(base: string, day: { date: string } & Period, signal: AbortSignal, scan: Scan) {
  const midnight = recordingTime(day.date + 'T00:00:00');
  const second = (time: number) => Math.floor((time - midnight) / 1000);
  const clock = (s: number) => new Date(s * 1000).toISOString().slice(11, 19);
  const list = (from: number, to: number) => api<Gallery>({
    path: base + '/time-lapse/photos?' + new URLSearchParams({ date: day.date, from: clock(from), to: clock(to) }), signal
  });
  const first = second(day.from), last = second(day.until);
  const result = await list(first, last);
  const stills = new Map(result.photos.map(p => [p.id, recordingTime(p.capturedAt)]));
  scan.unplaced += result.undatedCount;
  if (result.undatedIds?.length) {
    try {
      const located = await locatePhotoTimes(result.undatedIds, first, last, async (from, to) => (await list(from, to)).undatedIds ?? []);
      for (const [id, s] of located) stills.set(id, midnight + s * 1000);
      scan.unplaced -= located.size;
    } catch (error) {
      signal.throwIfAborted();
      scan.skipped++;
      scan.issue ??= scanIssue(error);
    }
  }
  return [...stills].filter(([, time]) => time >= day.from && time <= day.until)
    .map(([id, time]) => ({ id, time })).sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
}

export async function scanPeriod(options: {
  base: string; period: Period; streams: readonly Stream[]; includePhotos: boolean;
  signal: AbortSignal; progress: (images: number) => void;
}): Promise<Scan> {
  const { base, period, streams, includePhotos, signal, progress } = options;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error(t('hotspot-video-failed'));
  context.imageSmoothingQuality = 'high';
  const scan: Scan = { sum: new Float64Array(width * height), frames: 0, photos: 0, pairs: 0, clips: 0, skipped: 0, unplaced: 0, truncated: false };
  let previous: ImageData | undefined, lastUpdate = 0;
  const clips = new Set<string>();
  function add(source: CanvasImageSource) {
    context!.drawImage(source, 0, 0, width, height);
    const next = context!.getImageData(0, 0, width, height);
    scan.picture ??= next;
    if (previous) { accumulateChange(previous.data, next.data, scan.sum); scan.pairs++; }
    previous = next;
    if (performance.now() - lastUpdate > 150) {
      progress(scan.pairs + 1);
      lastUpdate = performance.now();
    }
  }
  function failed(error: unknown) {
    signal.throwIfAborted();
    scan.skipped++;
    scan.issue ??= scanIssue(error);
  }
  for (const day of periodDays(period)) {
    signal.throwIfAborted();
    const recordings: Recording[] = [];
    for (const stream of streams) {
      try {
        const listing = await api<RecordingList>({ path: base + '/recordings?' + new URLSearchParams({ date: day.date, stream }), signal });
        recordings.push(...listing.recordings);
        scan.truncated ||= listing.truncated;
      } catch (error) { failed(error); }
    }
    let stills: Still[] = [], index = 0;
    if (includePhotos) {
      try { stills = await dayPhotos(base, day, signal, scan); }
      catch (error) { failed(error); }
    }
    async function photosThrough(time: number) {
      while (index < stills.length && stills[index].time <= time) {
        signal.throwIfAborted();
        const id = stills[index++].id;
        try {
          const blob = await api<Blob>({ path: base + '/time-lapse/photos/' + id + '/preview?date=' + day.date, image: true, signal });
          const image = new Image();
          image.src = URL.createObjectURL(blob);
          try {
            await image.decode();
            signal.throwIfAborted();
            add(image);
            scan.photos++;
          } finally { URL.revokeObjectURL(image.src); }
        } catch (error) { failed(error); }
      }
    }
    for (const span of recordingSpans(groupRecordings({ recordings }), day)) {
      try {
        for await (const { time, video } of videoFrames(base, span, signal)) {
          if (index < stills.length) await photosThrough(time);
          add(video);
          scan.frames++;
          clips.add(span.clip.id);
        }
      } catch (error) { failed(error); }
    }
    await photosThrough(day.until);
  }
  scan.clips = clips.size;
  progress(scan.frames + scan.photos);
  return scan;
}
