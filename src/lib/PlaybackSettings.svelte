<script lang="ts">
  import RequestFeedback from './RequestFeedback.svelte';
  import SettingsDisclosure from './SettingsDisclosure.svelte';
  import { onMount } from 'svelte';
  import InfoTip from './InfoTip.svelte';
  import { minPreviewIntervalMs, maxPreviewIntervalMs, previewAlerts, type PreviewAlert } from '../../shared/playback.js';
  import { api, errorFeedback, operationId, outcomeFeedback, t, type Outcome, type Feedback } from './api.js';

  let { base, csrf, bridgePreview }: { base: string; csrf: string; bridgePreview: boolean } = $props();
  let source = $state<'direct' | 'proxy'>('direct');
  let proxyUrl = $state('');
  const fieldId = $props.id();
  let previewIntervalSeconds = $state(2);
  let refreshOnAlert = $state<PreviewAlert>('off');
  let busy = $state(false);
  let loaded = $state(false);
  let error = $state<Feedback>('');
  let message = $state<Feedback>('');
  const path = $derived(base + '/playback');

  const load = async () => {
    busy = true;
    try {
      const settings = await api<{
        source: 'direct' | 'proxy'; proxyUrl?: string; previewIntervalMs: number; refreshOnAlert: PreviewAlert
      }>({ path });
      previewIntervalSeconds = settings.previewIntervalMs / 1000;
      source = settings.source;
      proxyUrl = settings.proxyUrl ?? '';
      refreshOnAlert = settings.refreshOnAlert;
      loaded = true;
      error = '';
    } catch (err) { error = errorFeedback(err); }
    finally { busy = false; }
  };
  const save = async () => {
    busy = true;
    error = '';
    message = '';
    try {
      const value = await api<Outcome>({
        path, csrf, method: 'PUT',
        body: {
          operationId: operationId(), source, refreshOnAlert, previewIntervalMs: Math.round(previewIntervalSeconds * 1000),
          ...(source === 'proxy' ? { proxyUrl: proxyUrl.trim() } : {})
        }
      });
      if (value.outcome === 'confirmed') {
        proxyUrl = value.data?.proxyUrl ?? '';
        message = outcomeFeedback(value, t('playback-saved'));
      } else error = outcomeFeedback(value);
    } catch (err) { error = errorFeedback(err); }
    finally { busy = false; }
  };
  export const refresh = load;
  export const working = () => busy;
  onMount(() => { void load(); });
</script>

<SettingsDisclosure title={t('playback-preferences')}>
  {#if error}<p class="error" role="alert"><RequestFeedback value={error} failed /></p>{/if}
  {#if message}<p role="status"><RequestFeedback value={message} /></p>{/if}
  {#if loaded}
    <form class="stack" onsubmit={event => { event.preventDefault(); void save(); }}>
      <label>{t('playback-source')}
        <select bind:value={source}>
          <option value="direct">{t('playback-direct')}</option>
          <option value="proxy">{t('playback-proxy')}</option>
        </select>
      </label>
      {#if source === 'proxy'}
        <label>{t('playback-proxy-url')}
          <input type="url" inputmode="url" autocomplete="off" maxlength="2048" bind:value={proxyUrl}
            placeholder="rtsp://frigate:8554/camera-name" required />
        </label>
        <p class="muted">{t('playback-proxy-hint')}</p>
      {:else}
        <p class="muted">{t('playback-direct-hint')}</p>
      {/if}
      <label>{t('preview-alert')}
        <select bind:value={refreshOnAlert}>
          {#each previewAlerts as value}<option {value}>{t(value === 'any' ? 'preview-alert-any' : value)}</option>{/each}
        </select>
      </label>
      <div class="field">
        <div class="field-heading"><label for={fieldId + '-interval'}>{t('preview-poll-interval')}</label><InfoTip label={t('preview-poll-interval')} text={t('preview-poll-hint')} /></div>
        <input id={fieldId + '-interval'} type="number" min={minPreviewIntervalMs / 1000} max={maxPreviewIntervalMs / 1000}
          step="0.001" required bind:value={previewIntervalSeconds} />
      </div>
      {#if !bridgePreview}<p class="muted">{t('preview-bridge-configure')}</p>{/if}
      <div class="row"><button class="primary" disabled={busy}>{t('save')}</button></div>
    </form>
  {:else if busy}
    <p role="status">{t('loading')}</p>
  {:else}
    <div class="row"><button onclick={load}>{t('retry')}</button></div>
  {/if}
</SettingsDisclosure>
