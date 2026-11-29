<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { api, t } from './api.js';
  import { formatLocalTimestamp } from './dates.js';
  import type { Camera } from './models.js';
  import { recordingTime, type RecordingGroup } from '../../shared/recording-groups.js';
  import type { Recording, TimelinePhoto } from '../../shared/recordings.js';
  import { zoneView, type DetectionZone } from '../../shared/detection-zones.js';
  import { scanPeriod, scanIssue, type Scan, type ScanIssue } from './hotspot-video.js';
  import type { HotspotMethod, Period } from '../../shared/hotspots.js';
  import HotspotMap from './HotspotMap.svelte';
  import InfoTip from './InfoTip.svelte';

  let { open, camera, date, groups, photos, streams, cameraTime, onScanning }: {
    open: boolean; camera: Camera; date: string; cameraTime?: string | null; onScanning: (active: boolean) => void; groups: RecordingGroup[]; photos: TimelinePhoto[]; streams: readonly Recording['stream'][];
  } = $props();
  const base = $derived('/api/v1/cameras/' + camera.id);
  const canMask = $derived(camera.capabilities.detectionZones?.available && camera.capabilities.detectionZones.types.some(d => d.group === 'motionZone'));
  type Range = { id: number; startDate: string; startTime: string; endDate: string; endTime: string; result?: Scan; scanned?: Period; error?: ScanIssue };
  let nextId = 0;
  function makeRange(from: number, until: number): Range {
    const start = new Date(from).toISOString(), end = new Date(until).toISOString();
    return { id: ++nextId, startDate: start.slice(0, 10), startTime: start.slice(11, 19), endDate: end.slice(0, 10), endTime: end.slice(11, 19) };
  }
  const dayStart = (date: string) => recordingTime(date + 'T00:00:00');
  const dayStamp = (time: number) => new Date(time).toISOString().slice(0, 10);
  const rangeStamp = (time: number) => new Date(time).toISOString().slice(0, 19).replace('T', ' ');
  let seededDate = untrack(() => date);
  let followLatest = true;
  let ranges = $state<Range[]>([makeRange(dayStart(seededDate), dayStart(seededDate) + 300_000)]);
  $effect(() => {
    const day = date, midnight = dayStart(day);
    const latestVideo = groups.reduce((end, clip) => Math.max(end, recordingTime(clip.end)), midnight);
    const latest = photos.reduce((end, photo) => Math.max(end, recordingTime(photo.capturedAt)), latestVideo);
    const clock = cameraTime ?? formatLocalTimestamp(Date.now()).replace(' ', 'T');
    const fallback = clock.slice(0, 10) === day ? recordingTime(clock) : midnight + 300_000;
    untrack(() => {
      if (day !== seededDate) {
        stop();
        const shift = midnight - dayStart(seededDate);
        seededDate = day;
        if (!followLatest) {
          for (const r of ranges) {
            if (r.startDate) r.startDate = dayStamp(dayStart(r.startDate) + shift);
            if (r.endDate) r.endDate = dayStamp(dayStart(r.endDate) + shift);
            r.error = undefined;
          }
        }
      }
      if (followLatest) {
        const until = Math.max(midnight + 1_000, Math.min(midnight + 86_399_000, latest > midnight ? latest : fallback));
        const start = rangeStamp(Math.max(midnight, until - 300_000)), end = rangeStamp(until);
        Object.assign(ranges[0], { startDate: start.slice(0, 10), startTime: start.slice(11), endDate: end.slice(0, 10), endTime: end.slice(11) });
      }
    });
  });
  const period = (r: Range) => ({
    from: recordingTime(r.startDate + 'T' + r.startTime), until: recordingTime(r.endDate + 'T' + r.endTime)
  });
  const stale = (r: Range) => Boolean(r.scanned && (r.scanned.from !== period(r).from || r.scanned.until !== period(r).until));
  const controlId = $props.id();
  let method = $state<HotspotMethod>('brightness');
  let minimum = $state(2), maximum = $state(24);
  const scaleKey = () => 'reolink-wui-hotspot-scale-' + camera.id;
  onMount(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(scaleKey()) ?? 'null');
      if (Array.isArray(saved) && saved.length === 2 && saved.every(Number.isInteger) && saved[0] >= 0 && saved[0] < saved[1] && saved[1] <= 255) {
        [minimum, maximum] = saved;
      }
    } catch { /* Browser storage can be unavailable. */ }
  });
  function setScale(low: number, high: number) {
    minimum = low; maximum = high;
    try { localStorage.setItem(scaleKey(), JSON.stringify([low, high])); } catch { /* Use the scale in this tab. */ }
  }
  const valid = $derived(ranges.every(r => { const p = period(r); return p.from < p.until; }));
  let current = $state<number>(), images = $state(0);
  let showMask = $state(false), zone = $state<DetectionZone>(), maskError = $state<ScanIssue>();
  let work: AbortController | undefined, maskRead: AbortController | undefined;

  function stop() {
    if (!work) return;
    work.abort();
    work = undefined;
    current = undefined;
    onScanning(false);
  }
  function edit(range: Range) { followLatest = false; range.error = undefined; }
  function addPeriod() {
    followLatest = false;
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
  $effect(() => {
    if (open) {
      if (canMask) untrack(readMask);
    } else {
      untrack(stop);
      maskRead?.abort();
      maskRead = undefined;
    }
  });
  async function analyze() {
    if (!valid || work) return;
    followLatest = false;
    const changed = ranges.filter(r => !r.result || r.error || r.result.issue || stale(r));
    const pending = changed.length ? changed : ranges;
    const controller = new AbortController();
    work = controller;
    onScanning(true);
    try {
      for (const range of pending) {
        controller.signal.throwIfAborted();
        current = range.id;
        images = 0;
        range.error = undefined;
        try {
          const started = period(range);
          const result = await scanPeriod({
            base, period: started, streams, includePhotos: Boolean(camera.capabilities.timeLapsePhotos), signal: controller.signal,
            progress: count => { if (!controller.signal.aborted) images = count; }
          });
          controller.signal.throwIfAborted();
          if (result.issue && !result.pairs && range.result?.pairs) {
            range.error = result.issue;
          } else {
            range.result = result;
            range.scanned = started;
          }
        } catch (error) {
          if (controller.signal.aborted) return;
          range.error = scanIssue(error);
        }
      }
    } finally { if (work === controller) { work = undefined; current = undefined; onScanning(false); } }
  }
  onDestroy(() => { stop(); maskRead?.abort(); });
</script>

<section id="recording-hotspots" class="panel" hidden={!open} aria-labelledby="recording-hotspots-title">
  <div class="row"><h3 id="recording-hotspots-title">{t('hotspot-title')}</h3>
    <InfoTip label={t('hotspot-title')} text={t('hotspot-help')}/></div>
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
      <div class="method">
        <div class="row">
          <label for={controlId + '-method'}>{t('hotspot-method')}</label>
          <InfoTip label={t('hotspot-method')} text={t('hotspot-method-help')}/>
        </div>
        <select id={controlId + '-method'} bind:value={method}>
          <option value="brightness">{t('hotspot-method-brightness')}</option>
          <option value="compensated">{t('hotspot-method-compensated')}</option>
          <option value="contours">{t('hotspot-method-contours')}</option>
        </select>
      </div>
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
    {#if ranges.some(r => r.result?.pairs)}
      <div class="scale" role="group" aria-label={t('hotspot-scale')}>
        <label for={controlId + '-minimum'}>{t('hotspot-minimum')} <output for={controlId + '-minimum'}>{minimum}</output>
          <input id={controlId + '-minimum'} type="range" min="0" max={maximum - 1} value={minimum} oninput={e => setScale(Number(e.currentTarget.value), maximum)}/>
        </label>
        <label for={controlId + '-maximum'}>{t('hotspot-maximum')} <output for={controlId + '-maximum'}>{maximum}</output>
          <input id={controlId + '-maximum'} type="range" min={minimum + 1} max="255" value={maximum} oninput={e => setScale(minimum, Number(e.currentTarget.value))}/>
        </label>
        <InfoTip label={t('hotspot-scale')} text={t('hotspot-scale-help')}/>
      </div>
    {/if}
    {#if ranges.some(r => r.result || r.error)}
      <div class="results">
        {#each ranges as range, i (range.id)}
          {@const map = range.result}
          {@const issue = range.error ?? map?.issue}
          {#if map || issue}
            <article class="result">
              {#if ranges.length > 1}<strong>{t('hotspot-period', { n: i + 1 })}</strong>{/if}
              {#if stale(range) && range.scanned}
                <p class="notice" role="status">{t('hotspot-outdated', { from: rangeStamp(range.scanned.from), until: rangeStamp(range.scanned.until) })}</p>
              {/if}
              {#if map?.pairs}
                <HotspotMap {map} {method} {minimum} {maximum} zone={showMask && canMask ? zone : undefined} label={t('hotspot-method-' + method)}/>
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
</section>

<style>
  .method { display: grid; gap: .25rem; min-width: 0; max-width: 100%; }
  .method select { width: 100%; }
  .scale { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem 1.25rem; }
  .scale label { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: .25rem .65rem; min-width: 0; }
  .scale input { width: 100%; grid-column: 1 / -1; }
  .scale output { font-variant-numeric: tabular-nums; }
  .hotspot-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; margin-block-start: .75rem; }
  .hotspot-body p { margin: 0; }
  .range, .result { display: grid; gap: .5rem; align-content: start; min-width: 0; }
  .range-heading, .actions, .buttons, .mask-checkbox, .fields { display: flex; align-items: center; flex-wrap: wrap; }
  .range-heading { justify-content: space-between; gap: .5rem; }
  .bounds, .results { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 28rem), 1fr)); gap: .75rem 1rem; }
  fieldset { margin: 0; min-inline-size: 0; }
  .fields { gap: .5rem; }
  .fields input { min-inline-size: 0; max-inline-size: 100%; width: auto; flex: 1 1 13.5rem; }
  .actions { align-items: end; gap: .75rem 1.25rem; }
  .buttons, .mask-checkbox { gap: .5rem; }
  .mask-checkbox { flex-wrap: nowrap; }
  .result { margin: 0; }
</style>
