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

export function accumulateChange(before: Uint8ClampedArray, after: Uint8ClampedArray, sum: Float64Array) {
  for (let i = 0, p = 0; i < sum.length; i++, p += 4) {
    // Absolute change in BT.709 luma, in 8-bit brightness levels.
    sum[i] += Math.abs(.2126 * (after[p] - before[p]) + .7152 * (after[p + 1] - before[p + 1]) + .0722 * (after[p + 2] - before[p + 2]));
  }
}
