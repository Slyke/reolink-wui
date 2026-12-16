<script lang="ts">
  import { api, errorFeedback, t, type Feedback } from './api.js';
  import { formatLocalTimestamp } from './dates.js';
  import type { Camera } from './models.js';
  import RequestFeedback from './RequestFeedback.svelte';
  import SettingsDisclosure from './SettingsDisclosure.svelte';

  let { camera, csrf, refresh }: { camera: Camera; csrf: string; refresh: () => Promise<void> } = $props();
  let duration = $state('timed'), minutes = $state(30), busy = $state(false), error = $state<Feedback>('');
  const disabled = $derived(camera.availability.disabled);

  async function change() {
    if (busy) return;
    const body = disabled ? {mode:'enabled'} : duration === 'timed' ? {mode:'timed',seconds:minutes*60} : {mode:'untilRestart'};
    busy = true;
    error = '';
    try {
      await api({path:'/api/v1/cameras/'+camera.id+'/communication',method:'PUT',csrf,body});
      await refresh();
    } catch (cause) { error = errorFeedback(cause); }
    finally { busy = false; }
  }
</script>

<SettingsDisclosure title={t('contact-title')} help={t('contact-help')}>
  <form class="stack" onsubmit={event=>{event.preventDefault();void change();}}>
    {#if disabled}
      <p class="notice">{camera.communication?.disabledUntil ? t('contact-until',{time:formatLocalTimestamp(camera.communication.disabledUntil)}) : t('contact-restart')}</p>
    {:else}
      <div class="form-grid">
        <label>{t('contact-duration')}
          <select bind:value={duration} disabled={busy}>
            <option value="timed">{t('contact-timed')}</option>
            <option value="untilRestart">{t('contact-restart')}</option>
          </select>
        </label>
        {#if duration === 'timed'}
          <label>{t('contact-minutes')}<input type="number" min="1" max="525600" step="1" required bind:value={minutes} disabled={busy}/></label>
        {/if}
      </div>
    {/if}
    <div class="row">
      <button class:primary={disabled} disabled={busy}>{t(disabled?'contact-enable':'contact-disable')}</button>
      {#if camera.diagnostics}<a class="button" href={'/settings/diagnostics?camera='+camera.id}>{t('diagnostics')}</a>{/if}
    </div>
  </form>
  {#if error}<p class="error" role="alert"><RequestFeedback value={error} failed/></p>{/if}
</SettingsDisclosure>
