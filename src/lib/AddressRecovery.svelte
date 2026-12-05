<script lang="ts">
  import { getContext, untrack } from 'svelte';
  import { api, errorFeedback, operationId, outcomeFeedback, t, type Feedback, type Outcome } from './api.js';
  import { useWorkspace } from './workspace.js';
  import RequestFeedback from './RequestFeedback.svelte';

  let { cameraId, seconds, defaultSeconds, onsave }: {
    cameraId?:string; seconds:number | null; defaultSeconds:number; onsave:()=>Promise<unknown>;
  } = $props();
  const workspace = useWorkspace();
  const headingLevel = getContext<number>('camera-disclosure-level') ?? 2;
  let inherit = $state(untrack(() => seconds === null));
  let interval = $state<number | undefined>(untrack(() => seconds ?? defaultSeconds));
  let busy = $state(false);
  let feedback = $state<Feedback>('');
  const selected = $derived(cameraId && inherit ? null : interval);
  async function save() {
    if (selected === undefined || (selected !== null && (!Number.isInteger(selected) || selected < 1 || selected > 86400))) return;
    busy = true;
    feedback = '';
    try {
      const outcome = await api<Outcome>({path:'/api/v1/admin/address-recovery',method:'PUT',csrf:workspace.current().csrf,
        body:{operationId:operationId(),cameraId,seconds:selected}});
      feedback = outcomeFeedback(outcome);
      await onsave();
    } catch (error) { feedback = errorFeedback(error); }
    finally { busy = false; }
  }
</script>

<section class="panel stack">
  <svelte:element this={'h' + headingLevel}>{t('address-recovery')}</svelte:element>
  <p class="muted">{t('address-recovery-help')}</p>
  <form class="stack" onsubmit={event => { event.preventDefault(); void save(); }}>
    {#if cameraId}
      <label class="row"><input type="checkbox" bind:checked={inherit} disabled={busy}/>
        {t('address-recovery-inherit',{seconds:defaultSeconds})}</label>
    {/if}
    <div class="inventory-interval">
      <label>{t(cameraId ? 'address-recovery-camera' : 'address-recovery-default')}
        <input type="number" min="1" max="86400" step="1" required bind:value={interval} disabled={busy || Boolean(cameraId && inherit)}/>
      </label>
      <button class="primary" disabled={busy || selected === seconds || selected === undefined}>{t('address-recovery-save')}</button>
    </div>
  </form>
  {#if feedback}<div role="status"><RequestFeedback value={feedback}/></div>{/if}
</section>
