<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { api, t } from './api.js';
  import type { Camera } from './models.js';
  import { recordingTime, type RecordingGroup } from '../../shared/recording-groups.js';
  import type { Recording, TimelinePhoto } from '../../shared/recordings.js';
  import { zoneView, type DetectionZone } from '../../shared/detection-zones.js';
  import { scanPeriod, scanIssue, type Scan, type ScanIssue } from './hotspot-video.js';
  import HotspotMap from './HotspotMap.svelte';
  import InfoTip from './InfoTip.svelte';

  let { camera, date, groups, photos, streams }: {
    camera: Camera; date: string; groups: RecordingGroup[]; photos: TimelinePhoto[]; streams: readonly Recording['stream'][];
  } = $props();
  const base = $derived('/api/v1/cameras/' + camera.id);
  const canMask = $derived(camera.capabilities.detectionZones?.available && camera.capabilities.detectionZones.types.some(d => d.group === 'motionZone'));
  type Range = { id: number; startDate: string; startTime: string; endDate: string; endTime: string; result?: Scan; error?: ScanIssue };
  let nextId = 0;
  function makeRange(from: number, until: number): Range {
    const start = new Date(from).toISOString(), end = new Date(until).toISOString();
    return { id: ++nextId, startDate: start.slice(0, 10), startTime: start.slice(11, 19), endDate: end.slice(0, 10), endTime: end.slice(11, 19) };
  }
  let ranges = $state<Range[]>(untrack(() => {
    const day = recordingTime(date + 'T00:00:00');
    const latest = Math.max(day, ...groups.map(g => recordingTime(g.end)), ...photos.map(p => recordingTime(p.capturedAt)));
    const until = Math.max(day + 1_000, Math.min(day + 86_399_000, latest > day ? latest : day + 300_000));
    return [makeRange(Math.max(day, until - 300_000), until)];
  }));
  const period = (r: Range) => ({
    from: recordingTime(r.startDate + 'T' + r.startTime), until: recordingTime(r.endDate + 'T' + r.endTime)
  });
  const valid = $derived(ranges.every(r => { const p = period(r); return p.from < p.until; }));
  let current = $state<number>(), images = $state(0);
  let showMask = $state(false), zone = $state<DetectionZone>(), maskError = $state<ScanIssue>();
  let work: AbortController | undefined, maskRead: AbortController | undefined;

  function stop() { work?.abort(); work = undefined; current = undefined; }
  function edit(range: Range) { range.result = undefined; range.error = undefined; }
  function addPeriod() {
    const { from, until } = period(ranges[ranges.length - 1]);
    ranges.push(makeRange(from - (until - from), from));
  }
  function remove(id: number) { ranges = ranges.filter(r => r.id !== id); }
  async function readMask() {
    if (!canMask || zone || maskRead) return;
    const controller = new AbortController();
    maskRead = controller;
    maskError = undefined;
    try {
      const data = await api<{ zone?: DetectionZone }>({ path: base + '/options/motionZone', signal: controller.signal });
      const saved = zoneView.safeParse(data.zone);
      if (controller.signal.aborted) return;
      if (saved.success) zone = saved.data;
      else maskError = { message: t('zone-unavailable') };
    } catch (error) { if (!controller.signal.aborted) maskError = scanIssue(error); }
    finally { if (maskRead === controller) maskRead = undefined; }
  }
  function toggle(open: boolean) {
    if (open) void readMask();
    else { stop(); maskRead?.abort(); maskRead = undefined; }
  }
  async function analyze() {
    if (!valid || work) return;
    const pending = ranges.some(r => !r.result || r.error || r.result.issue) ? ranges.filter(r => !r.result || r.error || r.result.issue) : ranges;
    const controller = new AbortController();
    work = controller;
    try {
      for (const range of pending) {
        controller.signal.throwIfAborted();
        current = range.id;
        images = 0;
        range.error = undefined;
        try {
          const result = await scanPeriod({
            base, period: period(range), streams, includePhotos: Boolean(camera.capabilities.timeLapsePhotos), signal: controller.signal,
            progress: count => { if (!controller.signal.aborted) images = count; }
          });
          controller.signal.throwIfAborted();
          range.result = result;
        } catch (error) {
          if (controller.signal.aborted) return;
          range.result = undefined;
          range.error = scanIssue(error);
        }
      }
    } finally { if (work === controller) { work = undefined; current = undefined; } }
  }
  onDestroy(() => { stop(); maskRead?.abort(); });
</script>

<details class="panel hotspots" ontoggle={e => toggle(e.currentTarget.open)}>
  <summary>{t('hotspot-title')} <InfoTip label={t('hotspot-title')} text={t('hotspot-help')}/></summary>
  <div class="hotspot-body">
    {#each ranges as range, i (range.id)}
      <div class="range">
        {#if ranges.length > 1}
          <div class="range-heading"><strong>{t('hotspot-period', { n: i + 1 })}</strong>
            <button type="button" disabled={current !== undefined} onclick={() => remove(range.id)}>{t('hotspot-remove-period')}</button>
          </div>
        {/if}
        <div class="bounds">
          <fieldset><legend>{t('hotspot-from')}</legend>
            <div class="fields">
              <input type="date" aria-label={t('hotspot-start-date')} bind:value={range.startDate} oninput={() => edit(range)} disabled={current !== undefined}/>
              <input type="time" step="1" aria-label={t('hotspot-start-time')} bind:value={range.startTime} oninput={() => edit(range)} disabled={current !== undefined}/>
            </div>
          </fieldset>
          <fieldset><legend>{t('hotspot-to')}</legend>
            <div class="fields">
              <input type="date" aria-label={t('hotspot-end-date')} bind:value={range.endDate} oninput={() => edit(range)} disabled={current !== undefined}/>
              <input type="time" step="1" aria-label={t('hotspot-end-time')} bind:value={range.endTime} oninput={() => edit(range)} disabled={current !== undefined}/>
            </div>
          </fieldset>
        </div>
      </div>
    {/each}
    <div class="actions">
      <div class="buttons">
        <button disabled={!valid || current !== undefined} onclick={analyze}>{t('hotspot-analyze')}</button>
        {#if current !== undefined}<button onclick={stop}>{t('hotspot-cancel')}</button>
        {:else}<button disabled={!valid} onclick={addPeriod}>{t('hotspot-add-period')}</button>{/if}
      </div>
      {#if canMask}
        <label class="mask-checkbox"><input type="checkbox" bind:checked={showMask} onchange={readMask}/>{t('hotspot-mask')}</label>
        <a href={'/settings/cameras?camera=' + encodeURIComponent(camera.id) + '#detection-zones'}>{t('hotspot-zone-settings')}</a>
      {/if}
    </div>
    {#if current !== undefined}<p role="status">{t('hotspot-loading', { count: images })}</p>{/if}
    {#if showMask && maskError}<p class="error" role="alert">{maskError.message}
      {#if maskError.reference}<InfoTip label={t('firmware-reference')} text={maskError.reference}/>{/if}</p>{/if}
    {#if ranges.some(r => r.result || r.error)}
      <div class="results">
        {#each ranges as range, i (range.id)}
          {@const map = range.result}
          {@const issue = range.error ?? map?.issue}
          {#if map || issue}
            <article class="result">
              {#if ranges.length > 1}<strong>{t('hotspot-period', { n: i + 1 })}</strong>{/if}
              {#if map?.pairs}
                <HotspotMap {map} zone={showMask ? zone : undefined} label={t('hotspot-title')}/>
              {:else if map && !issue && !map.unplaced && !map.truncated}
                <p role="status">{t(map.frames + map.photos === 1 ? 'hotspot-one-image' : 'hotspot-no-images')}</p>
              {/if}
              {#if map?.truncated}<p class="notice">{t('hotspot-incomplete-list')}</p>{/if}
              {#if map?.unplaced}<p class="notice">{t('hotspot-unplaced', { count: map.unplaced })}</p>{/if}
              {#if issue}<p class="error" role="alert">{issue.message}
                {#if issue.reference}<InfoTip label={t('firmware-reference')} text={issue.reference}/>{/if}
                {#if map?.skipped}<span>{t('hotspot-skipped', { count: map.skipped })}</span>{/if}</p>{/if}
            </article>
          {/if}
        {/each}
      </div>
    {/if}
  </div>
</details>

<style>
  .hotspots > summary { cursor: pointer; font-weight: bold; }
  details.hotspots[open] > summary { margin-block-end: 0; min-height: auto; }
  .hotspot-body { display: grid; gap: 1rem; margin-block-start: .75rem; }
  .hotspot-body p { margin: 0; }
  .range, .result { display: grid; gap: .5rem; align-content: start; min-width: 0; }
  .range-heading, .actions, .buttons, .mask-checkbox, .fields { display: flex; align-items: center; flex-wrap: wrap; }
  .range-heading { justify-content: space-between; gap: .5rem; }
  .bounds, .results { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 28rem), 1fr)); gap: .75rem 1rem; }
  fieldset { margin: 0; min-inline-size: 0; }
  .fields { gap: .5rem; }
  .fields input { min-inline-size: 0; max-inline-size: 100%; width: auto; flex: 1 1 13.5rem; }
  .actions { gap: .75rem 1.25rem; }
  .buttons, .mask-checkbox { gap: .5rem; }
  .mask-checkbox { flex-wrap: nowrap; }
  .result { margin: 0; }
</style>
