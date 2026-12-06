<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { api, errorFeedback, operationId, outcomeFeedback, t, type Outcome, type Feedback } from './api.js';
  import type { Camera } from './models.js';
  import { orderedPresets, type Preset } from '../../shared/presets.js';

  let { camera, csrf, onframe, onnotice }: {
    camera: Camera; csrf: string; onframe: (frame: Blob) => void; onnotice: (text: Feedback, failed: boolean) => void
  } = $props();
  let slots = $state<Preset[]>([]), active = $state<number>(), revision = $state(0), disposed = false;
  const maxShortcuts = 8;
  const online = $derived(camera.availability.online === true && !camera.availability.stale);

  $effect(() => {
    const id = camera.id, allowed = online;
    void revision;
    if (!allowed) return;
    const controller = new AbortController();
    untrack(() => {
      void api<Outcome>({path:'/api/v1/cameras/'+id+'/ptz',method:'POST',csrf,signal:controller.signal,
        body:{operationId:operationId(),action:{op:'list_presets'}}}).then(result=>{
        if (controller.signal.aborted) return;
        if (result.outcome === 'confirmed') {
          slots = orderedPresets(result.data?.presets ?? [],result.data?.preferences?.order ?? []).slice(0,maxShortcuts);
        } else { onnotice(outcomeFeedback(result), true); }
      }).catch(err=>{ if (!controller.signal.aborted) { onnotice(errorFeedback(err), true); } });
    });
    return () => controller.abort();
  });
  const changed = (event: Event) => { if ((event as CustomEvent<string>).detail === camera.id) revision++; };
  onMount(() => {
    window.addEventListener('camera-presets',changed);
    return () => window.removeEventListener('camera-presets',changed);
  });
  const capture = async (id: number) => {
    if (active !== undefined) return;
    active = id;
    onnotice(t('preset-photo-wait', { id }), false);
    try {
      const result = await api<Blob | Outcome>({path:'/api/v1/cameras/'+camera.id+'/ptz/preset-snapshot',
        method:'POST',image:true,csrf,body:{operationId:operationId(),presetId:id}});
      if (disposed) return;
      if (result instanceof Blob) { onframe(result); onnotice('', false); }
      else onnotice(outcomeFeedback(result), true);
    } catch (err) { if (!disposed) onnotice(errorFeedback(err), true); }
    finally { if (!disposed) active = undefined; }
  };
  const hintPrefix = $props.id();
  let hint = $state<number>();
  let touch: { slot: number; pointer: number; x: number; y: number } | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let suppressClick: number | undefined;

  function finishTouch() {
    clearTimeout(holdTimer);
    if (touch) hint = undefined;
    touch = undefined;
  }
  function beginPress(event: PointerEvent, slot: number) {
    if (!event.isPrimary || event.button !== 0) return;
    finishTouch();
    suppressClick = undefined;
    if (event.pointerType === 'mouse') return;
    hint = undefined;
    touch = { slot, pointer: event.pointerId, x: event.clientX, y: event.clientY };
    holdTimer = setTimeout(() => { hint = slot; suppressClick = slot; }, 450);
  }
  function movePress(event: PointerEvent) {
    if (!touch || touch.pointer !== event.pointerId) return;
    if (Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > 10) {
      suppressClick = touch.slot;
      finishTouch();
    }
  }
  function releasePress(event: PointerEvent) {
    if (touch?.pointer === event.pointerId) finishTouch();
  }
  function activate(event: MouseEvent, slot: number) {
    if (suppressClick === slot && event.detail !== 0) {
      suppressClick = undefined;
      return;
    }
    hint = undefined;
    void capture(slot);
  }
  onDestroy(()=>{ clearTimeout(holdTimer); disposed = true; onnotice('', false); });
</script>

<svelte:window onkeydown={e => { if (e.key === 'Escape') hint = undefined; }} />

{#if slots.length}
  <div class="preset-keys" class:full={slots.length === maxShortcuts} role="group" aria-label={t('preset-shortcuts')}>
    {#each slots as slot (slot.id)}
      {@const name = slot.name?.trim() || String(slot.id)}
      {@const hintId = hintPrefix + '-' + slot.id}
      <span class="preset-key">
        <button type="button" disabled={!online || active !== undefined} aria-label={t('preset-photo-at',{id:slot.id,name})}
          aria-describedby={hint === slot.id ? hintId : undefined}
          onpointerenter={e => { if (e.pointerType === 'mouse') hint = slot.id; }}
          onpointerleave={e => { if (e.pointerType === 'mouse' && hint === slot.id) hint = undefined; }}
          onfocus={e => { if (e.currentTarget.matches(':focus-visible')) hint = slot.id; }}
          onblur={() => { if (hint === slot.id) hint = undefined; }}
          onpointerdown={e => beginPress(e,slot.id)} onpointermove={movePress} onpointerup={releasePress} onpointercancel={releasePress}
          oncontextmenu={e => { if (touch?.slot === slot.id || suppressClick === slot.id) e.preventDefault(); }}
          onclick={e => activate(e,slot.id)}>{slot.id}</button>
        {#if hint === slot.id}<span id={hintId} class="preset-hint" role="tooltip">{name}</span>{/if}
      </span>
    {/each}
  </div>
{/if}
