import { recordingTime, recordingVariant, type RecordingGroup } from './recording-groups.js';
import type { Recording } from './recordings.js';

const dayMs = 86_400_000;
export type Period = { from: number; until: number };
export type ClipSpan = { clip: Recording; origin: number; from: number; end: number };

// Camera wall times use a UTC-shaped calendar, independent of the viewer's timezone.
export function* periodDays({ from, until }: Period) {
  if (!Number.isFinite(from) || !Number.isFinite(until) || until < from) return;
  for (let midnight = Math.floor(from / dayMs) * dayMs; midnight <= until; midnight += dayMs) {
    yield {
      date: new Date(midnight).toISOString().slice(0, 10),
      from: Math.max(from, midnight),
      until: Math.min(until, midnight + dayMs - 1)
    };
  }
}

// Use one encoder for overlapping footage. Include any lead-in or tail available only on the other encoder.
export function recordingSpans(groups: RecordingGroup[], period: Period): ClipSpan[] {
  const candidates: ClipSpan[] = [];
  function add(clip: Recording, from: number, end: number) {
    if (end > from) candidates.push({ clip, origin: recordingTime(clip.start), from, end });
  }
  for (const group of groups) {
    const clip = recordingVariant({ group, stream: 'sub' });
    const start = recordingTime(clip.start), end = recordingTime(clip.end);
    add(clip, start, end);
    for (const other of group.variants) {
      if (other.id === clip.id) continue;
      const left = recordingTime(other.start), right = recordingTime(other.end);
      add(other, left, Math.min(right, start));
      add(other, Math.max(left, end), right);
    }
  }
  candidates.sort((a, b) => a.from - b.from || b.end - a.end);
  const spans: ClipSpan[] = [];
  let covered = period.from;
  for (const candidate of candidates) {
    const from = Math.max(covered, candidate.from), end = Math.min(period.until + 1, candidate.end);
    if (from < end) {
      spans.push({ ...candidate, from, end });
      covered = end;
    }
  }
  return spans;
}

// Some cameras can filter JPEGs by time without returning their timestamps. Only assign a
// second when the ID belongs exclusively to that side of a pair of disjoint camera searches.
export async function locatePhotoTimes(
  ids: string[], first: number, last: number, search: (from: number, to: number) => Promise<string[]>
) {
  const times = new Map<string, number>();
  async function locate(candidates: string[], from: number, to: number) {
    if (!candidates.length) return;
    if (from === to) {
      for (const id of candidates) times.set(id, from);
      return;
    }
    const middle = Math.floor((from + to) / 2);
    const left = new Set(await search(from, middle));
    const right = new Set(await search(middle + 1, to));
    await locate(candidates.filter(id => left.has(id) && !right.has(id)), from, middle);
    await locate(candidates.filter(id => right.has(id) && !left.has(id)), middle + 1, to);
  }
  if (first === last && ids.length) {
    const neighbor = first === 86_399 ? first - 1 : first + 1;
    const adjacent = new Set(await search(neighbor, neighbor));
    ids = ids.filter(id => !adjacent.has(id));
  }
  await locate(ids, first, last);
  return times;
}

export type HotspotMethod = 'brightness' | 'compensated' | 'contours';
export type HotspotTotals = Record<HotspotMethod, Float64Array>;

function medianShift(histogram: Uint32Array, pixels: number) {
  let seen = 0, lower = 0;
  for (let bin = 0; bin < histogram.length; bin++) {
    if (!histogram[bin]) continue;
    const shift = bin - 255;
    // At an even split, use the median closest to zero to avoid inventing a lighting shift.
    if (seen === pixels / 2) return Math.max(lower, Math.min(0, shift));
    seen += histogram[bin];
    if (seen > pixels / 2) return shift;
    lower = shift;
  }
  return 0;
}

// Retain only the previous pixel descriptors and the running totals, regardless of scan length.
export function hotspotComparison(width: number, height: number) {
  const pixels = width * height;
  const totals: HotspotTotals = {
    brightness: new Float64Array(pixels),
    compensated: new Float64Array(pixels),
    contours: new Float64Array(pixels)
  };
  const luma = new Float32Array(pixels), delta = new Float32Array(pixels);
  const edgeX = new Int8Array(pixels), edgeY = new Int8Array(pixels);
  const histogram = new Uint32Array(511);
  let hasPrevious = false;

  function addFrame(rgba: Uint8ClampedArray) {
    histogram.fill(0);
    for (let i = 0, p = 0; i < pixels; i++, p += 4) {
      const previous = luma[i];
      luma[i] = .2126 * rgba[p] + .7152 * rgba[p + 1] + .0722 * rgba[p + 2];
      delta[i] = luma[i] - previous;
      histogram[Math.round(delta[i]) + 255]++;
    }
    const shift = hasPrevious ? medianShift(histogram, pixels) : 0;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      const above = Math.max(0, y - 1) * width, below = Math.min(height - 1, y + 1) * width;
      for (let x = 0; x < width; x++) {
        const i = row + x, left = Math.max(0, x - 1), right = Math.min(width - 1, x + 1);
        // Sobel's 3×3 gradients smooth across an edge and preserve its direction.
        const gx = luma[above + right] - luma[above + left] + 2 * (luma[row + right] - luma[row + left])
          + luma[below + right] - luma[below + left];
        const gy = luma[below + left] - luma[above + left] + 2 * (luma[below + x] - luma[above + x])
          + luma[below + right] - luma[above + right];
        const magnitude = Math.sqrt(gx * gx + gy * gy);
        // Ignore weak gradients. Strong outlines keep the same weight as their contrast changes.
        // A vertical step of 6 brightness levels gives a Sobel magnitude of 24, and 24 gives 96.
        const scale = magnitude <= 24 ? 0 : 127 * Math.min(1, (magnitude - 24) / 72) / magnitude;
        const nextX = Math.round(gx * scale), nextY = Math.round(gy * scale);
        if (hasPrevious) {
          totals.brightness[i] += Math.abs(delta[i]);
          totals.compensated[i] += Math.min(255, Math.abs(delta[i] - shift));
          // The same outline can go from light-on-dark to dark-on-light. Small direction
          // changes also occur when a gradual lighting gradient crosses a stationary edge.
          const px = edgeX[i], py = edgeY[i];
          const polarity = nextX * px + nextY * py < 0 ? -1 : 1;
          const dx = nextX - polarity * px, dy = nextY - polarity * py;
          const distance = Math.sqrt(dx * dx + dy * dy);
          totals.contours[i] += Math.min(255, Math.max(0, distance - 8) * (255 / (127 - 8)));
        }
        edgeX[i] = nextX;
        edgeY[i] = nextY;
      }
    }
    hasPrevious = true;
  }
  return { totals, addFrame };
}
