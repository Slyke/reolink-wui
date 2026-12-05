<script lang="ts">
  import AddressRecovery from '$lib/AddressRecovery.svelte';
  import { t } from '$lib/api.js';
  import { useAdministration } from '$lib/workspace.js';

  const admin = useAdministration();
</script>

<svelte:head><title>{t('settings-network')} · {t('title')}</title></svelte:head>

<AddressRecovery seconds={admin.current().addressRecoverySeconds}
  defaultSeconds={admin.current().addressRecoverySeconds} onsave={admin.refresh}/>
