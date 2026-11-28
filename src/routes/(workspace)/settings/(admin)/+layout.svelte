<script lang="ts">
  import RequestFeedback from '$lib/RequestFeedback.svelte';
  import { onMount, setContext } from 'svelte';
  import { api, errorFeedback, operationId, outcomeFeedback, t, type Outcome, type Feedback } from '$lib/api.js';
  import { adminKey, useWorkspace, type AdminContext, type AdminData } from '$lib/workspace.js';

  let { children } = $props();
  const workspace = useWorkspace();
  let data = $state<AdminData>();
  let busy = $state(false), message = $state<Feedback>(''), error = $state<Feedback>('');
  const path = '/api/v1/admin';

  const refresh = async () => {
    if (!workspace.current().user.admin) return;
    try {
      data = await api<AdminData>({ path });
      error = '';
    } catch (err) {
      error = errorFeedback(err);
    }
  };

  const mutate: AdminContext['mutate'] = async ({ suffix, body, method = 'POST', onResult }) => {
    busy = true;
    message = '';
    error = '';
    try {
      const value = await api<Outcome>({
        path: path + suffix, method, csrf: workspace.current().csrf, body: { operationId: operationId(), ...body }
      });
      const result = outcomeFeedback(value);
      if (onResult) onResult(result);
      else message = result;
      await refresh();
      return value.outcome === 'confirmed';
    } catch (err) {
      const result = errorFeedback(err);
      if (onResult) onResult(result);
      else error = result;
      return false;
    } finally {
      busy = false;
    }
  };

  setContext<AdminContext>(adminKey, { current: () => data!, busy: () => busy, refresh, mutate });
  onMount(() => { void refresh(); });
</script>

{#if !workspace.current().user.admin}
  <p class="panel error" role="alert">{t('error-ACCESS_DENIED')}</p>
{:else}
  {#if error}<p class="error" role="alert"><RequestFeedback value={error} failed /></p>{/if}
  {#if message}<p role="status"><RequestFeedback value={message} /></p>{/if}
  {#if data}
    {@render children()}
  {:else if !error}
    <p role="status">{t('loading')}</p>
  {/if}
{/if}
