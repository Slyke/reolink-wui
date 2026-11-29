<script lang="ts">
  import type { DetectionZone } from '../../shared/detection-zones.js';
  import { height, width, type Scan } from './hotspot-video.js';
  import type { HotspotMethod } from '../../shared/hotspots.js';
  import { t } from './api.js';

  let { map, method, zone, label, minimum, maximum }: { map: Scan; method: HotspotMethod; zone?: DetectionZone; label: string; minimum: number; maximum: number } = $props();
  let canvas: HTMLCanvasElement;
  const excluded = $derived.by(() => {
    if (!zone) return '';
    const path: string[] = [];
    for (let y = 0; y < zone.height; y++) {
      const row = zone.cells.slice(y * zone.width, (y + 1) * zone.width);
      for (const run of row.matchAll(/0+/g)) path.push('M' + run.index + ' ' + y + 'h' + run[0].length + 'v1h-' + run[0].length + 'z');
    }
    return path.join('');
  });
  $effect(() => {
    const ctx = canvas?.getContext('2d');
    if (!ctx || !map.picture || !map.pairs) return;
    const image = new ImageData(width, height);
    const totals = map.totals[method];
    for (let i = 0; i < totals.length; i++) {
      const change = totals[i] / map.pairs;
      const heat = Math.max(0, Math.min(1, (change - minimum) / (maximum - minimum)));
      const opacity = .96 * heat;
      const p = i * 4;
      for (let channel = 0; channel < 3; channel++) {
        const color = channel === 0 ? 255 : channel === 1 ? Math.round(124 + 100 * heat) : 16;
        image.data[p + channel] = map.picture.data[p + channel] * (1 - opacity) * .8 + color * opacity;
      }
      image.data[p + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
  });
</script>

<figure>
  <figcaption>{t('hotspot-counts', { frames: map.frames, photos: map.photos, pairs: map.pairs })}</figcaption>
  <div class="map-image">
    <canvas bind:this={canvas} {width} {height} aria-label={label}></canvas>
    {#if zone && excluded}
      <svg viewBox={'0 0 ' + zone.width + ' ' + zone.height} preserveAspectRatio="none" aria-hidden="true">
        <path d={excluded}/>
      </svg>
    {/if}
  </div>
</figure>

<style>
  figure { margin: 0; min-width: 0; display: grid; gap: .5rem; }
  figcaption { color: var(--text-secondary, inherit); }
  .map-image { position: relative; }
  canvas { display: block; width: 100%; height: auto; }
  svg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; fill: #000; opacity: .72; shape-rendering: crispEdges; }
</style>
