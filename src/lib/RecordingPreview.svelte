<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import RequestFeedback from './RequestFeedback.svelte';
  import { errorFeedback, t, type CallResult } from './api.js';
  import type { RecordingPreviews } from './recording-previews.js';

  let { previews, recording, available }: {
    previews: RecordingPreviews; recording: string; available: boolean
  } = $props();
  let element: HTMLDivElement;
  let visible = $state(false), failure = $state<CallResult>();
  let image = $state<{ cache: RecordingPreviews; recording: string; src: string; jpeg: Blob }>();
  const shown = $derived(available && image?.cache === previews && image.recording === recording ? image : undefined);
  onMount(() => {
    if (typeof IntersectionObserver === 'undefined') { visible = true; return; }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) { visible = true; observer.disconnect(); }
    }, { rootMargin: '100px' });
    observer.observe(element);
    return () => observer.disconnect();
  });
  $effect(() => {
    const id = recording, cache = previews;
    failure = undefined;
    if (!available || !visible) return;
    const controller = new AbortController();
    const showCard = async () => {
      const frame = await cache.read(id,0,controller.signal);
      if (controller.signal.aborted || untrack(() => image?.jpeg === frame.jpeg)) return;
      const src = URL.createObjectURL(frame.jpeg);
      try {
        const decoded = new Image(); decoded.src = src;
        await decoded.decode();
        if (controller.signal.aborted) { URL.revokeObjectURL(src); return; }
      } catch (error) { URL.revokeObjectURL(src); throw error; }
      if (image) URL.revokeObjectURL(image.src);
      image = { cache, recording:id, src, jpeg:frame.jpeg };
    };
    void showCard().catch(error => { if (!controller.signal.aborted) failure = errorFeedback(error); });
    return () => controller.abort();
  });
  onDestroy(() => { if (image) URL.revokeObjectURL(image.src); });
</script>

<div class="recording-preview" bind:this={element} aria-busy={available && !failure && !shown}>
  {#if shown}
    <img alt="" src={shown.src} />
  {:else if failure}<RequestFeedback value={failure} context={t('recording-preview-failed')} />
  {:else}<span class="muted">{t(available ? 'loading' : 'recording-preview-failed')}</span>{/if}
</div>
