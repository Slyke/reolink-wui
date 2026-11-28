<script lang="ts">
  import RequestFeedback from './RequestFeedback.svelte';
  import SettingsDisclosure from './SettingsDisclosure.svelte';
  import { api, errorFeedback, operationId, outcomeFeedback, t, type Outcome, type Feedback } from './api.js';

  let { base, csrf, online }: { base: string; csrf: string; online: boolean } = $props();
  let busy = $state(false), status = $state(''), message = $state<Feedback>(''), error = $state<Feedback>('');

  export function setStatus(value: string) { status = value; message = ''; error = ''; }
  const rotate = async ({ action }: { action?: 'rotate' | 'reconcile' } = {}) => {
    if (action === 'rotate' && !confirm(t('rotate-confirm'))) return;
    busy = true;
    error = '';
    try {
      const path = base + '/rotation';
      if (action) {
        const value = await api<Outcome>({ path, method: 'POST', csrf, body: { operationId: operationId(), action, confirmation: true } });
        status = value.data?.status ?? '';
        message = status === 'not-started' ? '' : outcomeFeedback(value);
      } else {
        status = (await api<{ status: string }>({ path })).status;
        message = '';
      }
    } catch (err) {
      error = errorFeedback(err);
    } finally {
      busy = false;
    }
  };
</script>

<SettingsDisclosure title={t('rotation')} ontoggle={expanded => { if (expanded && !status && !busy) void rotate(); }}>
  <p class="muted">{t('rotation-help')}</p>
  {#if error}<p class="error" role="alert"><RequestFeedback value={error} failed /></p>{/if}
  {#if message}<p role="status"><RequestFeedback value={message} /></p>{/if}
  {#if status}<p role="status">{t('enrollment-status-' + status)}</p>{/if}
  <div class="row">
    <button disabled={busy} onclick={() => rotate()}>{t('refresh')}</button>
    <button class="danger" disabled={busy || !online || ['recovery-required', 'in-progress', 'restart-required'].includes(status)}
      onclick={() => rotate({ action: 'rotate' })}>{t('rotate')}</button>
    <button disabled={busy} onclick={() => rotate({ action: 'reconcile' })}>{t('reconcile')}</button>
  </div>
</SettingsDisclosure>
