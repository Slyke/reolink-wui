<script lang="ts">
  import { t } from './api.js';
  import { formatLocalTimestamp } from './dates.js';
  import type { Camera } from './models.js';
  import { useWorkspace } from './workspace.js';

  let {camera}:{camera:Camera} = $props();
  const workspace = useWorkspace();
</script>

<div class="stack">
  <p class="muted">{camera.communication?.disabledUntil ? t('contact-until',{time:formatLocalTimestamp(camera.communication.disabledUntil)}) : t('contact-restart')}</p>
  {#if workspace.current().user.admin}
    <a class="button" href={'/settings/cameras?camera='+camera.id}>{t('camera-settings')}</a>
  {/if}
</div>
