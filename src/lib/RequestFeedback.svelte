<script lang="ts">
  import { t, type CallResult, type Feedback } from './api.js';
  import InfoTip from './InfoTip.svelte';

  let { value, failed = false, context }: { value?: Feedback; failed?: boolean; context?: string } = $props();
  const labels: Partial<Record<CallResult['status'], string>> = {
    failed: 'feedback-failed', unknown: 'feedback-unknown', unverified: 'acknowledged'
  };
  const result = $derived<CallResult | undefined>(typeof value === 'string'
    ? (value && failed ? { status: 'failed', detail: value } : undefined) : value);
  const isError = $derived(result?.status === 'failed' || result?.status === 'rejected' || result?.status === 'unknown'
    || (result?.status === 'unverified' && (failed || result.verificationFailed)));
  const reference = $derived.by(() => {
    if (!result) return;
    const { correlationId, bridgeCorrelationId } = result;
    if (correlationId && bridgeCorrelationId && correlationId !== bridgeCorrelationId) {
      return t('feedback-references', { wui: correlationId, bridge: bridgeCorrelationId });
    }
    return bridgeCorrelationId || correlationId;
  });
</script>

{#if result}
  <span class="request-feedback" data-outcome={result.status} class:request-error={isError}>
    <strong>{t(labels[result.status] ?? result.status)}</strong>
    {#if reference}<InfoTip label={t('correlation')} buttonLabel={t('correlation')} text={reference} />{/if}
    {#if context || result.detail}<span class="request-detail">{context ?? ''}{context && result.detail ? ' · ' : ''}{result.detail ?? ''}</span>{/if}
  </span>
{:else if typeof value === 'string'}{value}{/if}
