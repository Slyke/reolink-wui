<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import { api, t, errorFeedback, type Feedback } from '$lib/api.js';
  import { formatLocalTimestamp } from '$lib/dates.js';
  import { useWorkspace } from '$lib/workspace.js';
  import { downloadDiagnostic } from '$lib/diagnostic-download.js';
  import SearchSelect from '$lib/SearchSelect.svelte';
  import RequestFeedback from '$lib/RequestFeedback.svelte';
  import DiagnosticHistory from '$lib/DiagnosticHistory.svelte';
  import { minPollMinutes, maxPollMinutes, type DiagnosticState, type DiagnosticOverrides } from '../../../../../../shared/diagnostics.js';

  const root = '/api/v1/admin/diagnostics';
  const workspace = useWorkspace();
  const csrf = $derived(workspace.current().csrf);
  let view = $state<DiagnosticState>(), selected = $state(''), working = $state(false), pulling = $state(false);
  let error = $state<Feedback>(''), message = $state('');
  let directory = $state(''), saveRaw = $state(false), retentionDays = $state(7), maxReports = $state(100);
  let polling = $state(false), minutes = $state(60);
  let storage = $state<NonNullable<DiagnosticOverrides['storage']> | ''>('');
  let days = $state<number | undefined>(), limit = $state<number | undefined>();
  const policy = $derived<DiagnosticOverrides>({storage:storage || null,retentionDays:days ?? null,maxReports:limit ?? null});
  const camera = $derived(view?.cameras.find(item=>item.id===selected));

  const policyChanged = $derived(camera && (camera.storage !== policy.storage ||
    camera.retentionDays !== policy.retentionDays || camera.maxReports !== policy.maxReports));

  function select(value: string) {
    selected = value;
    const item = view?.cameras.find(item=>item.id===value);
    polling = Boolean(item?.minutes);
    minutes = item?.minutes ?? 60;
    storage = item?.storage ?? '';
    days = item?.retentionDays ?? undefined;
    limit = item?.maxReports ?? undefined;
    error = message = '';
  }

  function apply(data: DiagnosticState) {
    view = data;
    ({directory,saveRaw,retentionDays,maxReports} = data.settings);
    const requested = selected || page.url.searchParams.get('camera');
    select(requested ?? data.cameras.find(item=>item.available)?.id ?? data.cameras[0]?.id ?? '');
  }

  async function load() {
    working = true;
    try { apply(await api<DiagnosticState>({path:root})); }
    catch (cause) { error = errorFeedback(cause); }
    finally { working = false; }
  }

  onMount(()=>{
    void load();
    const timer=setInterval(async()=>{
      if (!view || working || document.hidden) return;
      const fresh = await api<DiagnosticState>({path:root}).catch(()=>null);
      if (fresh && !working && view) view.cameras = fresh.cameras;
    },15000);
    return ()=>clearInterval(timer);
  });

  async function save(archive: boolean) {
    if (!view || working) return;
    const enabled = directory.trim().length > 0;
    const privateFiles = enabled && saveRaw;
    if (archive && privateFiles && !confirm(t('diag-save-confirm'))) return;
    if (archive && view.settings.directory && !enabled && !confirm(t('diag-stop-confirm'))) return;
    if (archive && enabled && (retentionDays < view.settings.retentionDays || maxReports < view.settings.maxReports)
        && !confirm(t('diag-truncate-confirm'))) return;
    working = true;
    error = message = '';
    try {
      const body = archive ? {directory,retentionDays,maxReports,saveRaw:privateFiles,...(privateFiles?{acknowledgePrivate:true}:{})}
        : {minutes:polling?minutes:null};
      const next = await api<DiagnosticState>({path:archive?root:root+'/'+selected+'/poll',method:'PUT',csrf,body});
      if (archive) apply(next);
      else view.cameras = next.cameras;
      message = t(archive?'diag-storage-saved':'diag-poll-saved');
    } catch (cause) { error = errorFeedback(cause); }
    finally { working = false; }
  }

  async function saveCamera() {
    if (!view || !camera || working || !policyChanged) return;
    const defaults = view.settings;
    const privateFiles = storage==='private' || (!storage && defaults.saveRaw);
    if (privateFiles && !confirm(t('diag-camera-confirm'))) return;
    if (defaults.directory && ((days ?? defaults.retentionDays) < (camera.retentionDays ?? defaults.retentionDays)
        || (limit ?? defaults.maxReports) < (camera.maxReports ?? defaults.maxReports))
        && !confirm(t('diag-truncate-confirm'))) return;
    working = true;
    error = message = '';
    try {
      const next = await api<DiagnosticState>({path:root+'/'+selected+'/storage',method:'PUT',csrf,
        body:{...policy,...(privateFiles?{acknowledgePrivate:true}:{})}});
      view.cameras = next.cameras;
      if (storage==='off') polling = false;
      message = t('diag-camera-saved');
    } catch (cause) { error = errorFeedback(cause); }
    finally { working = false; }
  }

  async function pull(raw: boolean) {
    if (working || !camera?.available || camera.disabled || (raw && !confirm(t('diag-raw-confirm')))) return;
    working = pulling = true;
    error = message = '';
    try {
      const ok = await downloadDiagnostic('/api/v1/cameras/'+camera.id+'/diagnostics',raw,csrf);
      if (ok) message = t('diag-download-started');
      else error = t('diag-archive-failed');
    } catch (cause) { error = errorFeedback(cause); }
    finally { working = pulling = false; }
  }
</script>

<svelte:head><title>{t('diagnostics')} · {t('title')}</title></svelte:head>

<section class="panel stack">
  <div class="row between panel-title">
    <h2>{t('diagnostics')}</h2>
    <button onclick={load} disabled={working}>{t('refresh')}</button>
  </div>
  <p class="muted">{t('diag-help')}</p>
  {#if view?.cameras.length}
    <SearchSelect label={t('camera-noun')} value={selected} disabled={working} onchange={({value})=>select(value)}
      options={view.cameras.map(item=>({value:item.id,label:item.name,detail:item.bridge+' / '+item.route+(item.disabled?' · '+t('disabled'):'')}))}/>
    {#if camera}
      {#if camera.disabled || !camera.available}<p class="notice">{t(camera.disabled?'disabled':'diag-unsupported')}</p>{/if}
      <div class="row">
        <button class="primary" disabled={working || !camera.available || camera.disabled} onclick={()=>pull(false)}>{t('diag-report')}</button>
        <button disabled={working || !camera.available || camera.disabled} onclick={()=>pull(true)}>{t('diag-raw')}</button>
      </div>
      <p class="notice">{t('diag-warning')}</p>
      {#if pulling}<p role="status">{t('diag-running')}</p>{/if}
      <form class="stack" onsubmit={event=>{event.preventDefault();void saveCamera();}}>
        <h3 class="panel-title">{t('diag-per-camera',{camera:camera.name})}</h3>
        <label>{t('diag-mode')}
          <select bind:value={storage} disabled={working}>
            <option value="">{t('diag-default-mode',{mode:t(view.settings.saveRaw?'diag-private':'diag-reports')})}</option>
            <option value="off">{t('diag-off')}</option>
            <option value="reports">{t('diag-reports')}</option>
            <option value="private">{t('diag-private')}</option>
          </select>
        </label>
        {#if storage==='off'}<p class="muted">{t('diag-camera-off')}</p>{/if}
        <div class="form-grid">
          <label>{t('diag-override-days')}
            <input type="number" min="1" max="3650" bind:value={days} disabled={working}
              placeholder={t('diag-inherit',{value:view.settings.retentionDays})}/>
          </label>
          <label>{t('diag-override-count')}
            <input type="number" min="1" max="10000" bind:value={limit} disabled={working}
              placeholder={t('diag-inherit',{value:view.settings.maxReports})}/>
          </label>
        </div>
        <p class="muted">{t('diag-inherit-help')}</p>
        <button disabled={working || !policyChanged}>{t('diag-camera-save')}</button>
      </form>
      {#if !view.settings.directory}
        <p class="muted">{t('diag-poll-hint')}</p>
      {:else if camera.storage !== 'off'}
        <form class="stack" onsubmit={event=>{event.preventDefault();void save(false);}}>
          <h3 class="panel-title">{t('diag-schedule')}</h3>
          <p class="muted">{t('diag-poll-help')}</p>
          <label class="row"><input type="checkbox" disabled={working || (!camera.available && !camera.minutes)} bind:checked={polling}/>{t('diag-poll')}</label>
          {#if polling}
            <label>{t('diag-minutes')}<input type="number" min={minPollMinutes} max={maxPollMinutes} step="1" required bind:value={minutes} disabled={working}/></label>
          {/if}
          {#if camera.last && camera.outcome}<p>{t('diag-last',{time:formatLocalTimestamp(camera.last),outcome:t('diag-result-'+camera.outcome)})}</p>{/if}
          {#if camera.next}<p class="muted">{t('diag-next',{time:formatLocalTimestamp(camera.next)})}</p>{/if}
          <button disabled={working || (polling && !camera.available) || (polling?minutes:null)===camera.minutes}>{t('diag-poll-save')}</button>
        </form>
      {/if}
    {/if}
  {:else if view}<p class="notice">{t('diag-unsupported')}</p>
  {:else if working}<p role="status">{t('loading')}</p>{/if}
</section>

{#if error}<p role="alert"><RequestFeedback value={error} failed/></p>{/if}
{#if message}<p role="status">{message}</p>{/if}
{#if view}
  <form class="stack panel" onsubmit={event=>{event.preventDefault();void save(true);}}>
    <h2 class="panel-title">{t('diag-archive')}</h2>
    <label>{t('diag-directory')}<input bind:value={directory} disabled={working} placeholder="/data" autocomplete="off" maxlength="1024"/></label>
    <p class="muted">{t('diag-directory-help')}</p>
    <p class="muted">{t('diag-defaults')}</p>
    <div class="form-grid">
      <label>{t('diag-days')}<input type="number" bind:value={retentionDays} min="1" max="3650" required disabled={working}/></label>
      <label>{t('diag-count')}<input type="number" bind:value={maxReports} min="1" max="10000" required disabled={working}/></label>
    </div>
    <p class="muted">{t('diag-truncate')}</p>
    <label class="row"><input type="checkbox" bind:checked={saveRaw} disabled={working || !directory.trim()}/>{t('diag-save-raw')}</label>
    {#if saveRaw}<p class="notice">{t('diag-warning')}</p>{/if}
    <button class="primary" disabled={working}>{t('diag-save')}</button>
  </form>
  {#if view.settings.directory}
    {#key view.settings.directory}<DiagnosticHistory cameras={view.cameras} {csrf}/>{/key}
  {/if}
{/if}
