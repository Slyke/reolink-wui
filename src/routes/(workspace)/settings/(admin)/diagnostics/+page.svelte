<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import { api, t, errorFeedback, type Feedback } from '$lib/api.js';
  import { formatLocalTimestamp } from '$lib/dates.js';
  import { useWorkspace } from '$lib/workspace.js';
  import { downloadDiagnostic } from '$lib/diagnostic-download.js';
  import InfoTip from '$lib/InfoTip.svelte';
  import SearchSelect from '$lib/SearchSelect.svelte';
  import RequestFeedback from '$lib/RequestFeedback.svelte';
  import DiagnosticHistory from '$lib/DiagnosticHistory.svelte';
  import { minPollMinutes, maxPollMinutes, type DiagnosticState, type DiagnosticSettings, type DiagnosticOverrides } from '../../../../../../shared/diagnostics.js';

  const root = '/api/v1/admin/diagnostics';
  const defaultMinutes = 10;
  // Suggest private storage only during setup. Existing archives keep the admin's choice.
  const rawDefault = (settings: DiagnosticSettings) => !settings.directory || settings.saveRaw;
  const workspace = useWorkspace();
  const csrf = $derived(workspace.current().csrf);
  let view = $state<DiagnosticState>(), selected = $state(''), working = $state(false), pulling = $state(false);
  let error = $state<Feedback>(''), message = $state('');
  let directory = $state(''), saveRaw = $state(true), retentionDays = $state(7), maxReports = $state(100);
  let polling = $state(false), minutes = $state(defaultMinutes);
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
    minutes = item?.minutes ?? defaultMinutes;
    storage = item?.storage ?? '';
    days = item?.retentionDays ?? undefined;
    limit = item?.maxReports ?? undefined;
    error = message = '';
  }

  function apply(data: DiagnosticState) {
    view = data;
    ({directory,retentionDays,maxReports} = data.settings);
    saveRaw = rawDefault(data.settings);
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

{#snippet unavailable()}
  <div class="field-heading">
    <span class="notice">{t('diag-unavailable-status')}</span>
    <InfoTip label={t('diag-unavailable-status')} text={t('diag-unsupported')}/>
  </div>
{/snippet}

<section class="panel stack">
  <div class="row between panel-title">
    <div class="field-heading">
      <h2>{t('diagnostics')}</h2>
      <InfoTip label={t('diagnostics')} text={t('diag-help')}/>
    </div>
    <button onclick={load} disabled={working}>{t('refresh')}</button>
  </div>
  {#if view?.cameras.length}
    <SearchSelect label={t('camera-noun')} value={selected} disabled={working} onchange={({value})=>select(value)}
      options={view.cameras.map(item=>({value:item.id,label:item.name,detail:item.bridge+' / '+item.route+(item.disabled?' · '+t('disabled'):'')}))}/>
    {#if camera}
      {#if camera.disabled}<span class="pill" data-status="disabled">{t('disabled')}</span>
      {:else if !camera.available}{@render unavailable()}{/if}
      <div class="row">
        <button class="primary" disabled={working || !camera.available || camera.disabled} onclick={()=>pull(false)}>{t('diag-report')}</button>
        <div class="field-heading">
          <button disabled={working || !camera.available || camera.disabled} onclick={()=>pull(true)}>{t('diag-raw')}</button>
          <InfoTip label={t('diag-raw')} text={t('diag-warning')}/>
        </div>
      </div>
      {#if pulling}<p role="status">{t('diag-running')}</p>{/if}
      {@const title = t('diag-per-camera',{camera:camera.name})}
      <form class="stack" onsubmit={event=>{event.preventDefault();void saveCamera();}}>
        <div class="field-heading panel-title">
          <h3>{title}</h3>
          <InfoTip label={title} text={t('diag-inherit-help')}/>
        </div>
        <div class="storage-fields">
          <div class="field">
            <div class="field-heading">
              <label for="camera-storage">{t('diag-mode')}</label>
              <InfoTip label={t('diag-mode')} text={storage==='off'?t('diag-camera-off'):t('diag-warning')}/>
            </div>
            <select id="camera-storage" bind:value={storage} disabled={working}>
              <option value="">{t('diag-default-mode',{mode:t(rawDefault(view.settings)?'diag-private':'diag-reports')})}</option>
              <option value="off">{t('diag-off')}</option>
              <option value="reports">{t('diag-reports')}</option>
              <option value="private">{t('diag-private')}</option>
            </select>
          </div>
          <label>{t('diag-override-days')}
            <input type="number" min="1" max="3650" bind:value={days} disabled={working}
              placeholder={t('diag-inherit',{value:view.settings.retentionDays})}/>
          </label>
          <label>{t('diag-override-count')}
            <input type="number" min="1" max="10000" bind:value={limit} disabled={working}
              placeholder={t('diag-inherit',{value:view.settings.maxReports})}/>
          </label>
        </div>
        <button disabled={working || !policyChanged}>{t('diag-camera-save')}</button>
      </form>
      {@const needsDirectory = !view.settings.directory}
      {@const needsStorage = camera.storage==='off'}
      <form class="stack" onsubmit={event=>{event.preventDefault();void save(false);}}>
        <div class="row between poll-settings">
          <div class="field-heading">
            <label class="row">
              <input type="checkbox" bind:checked={polling}
                disabled={working || needsDirectory || needsStorage || (!camera.available && !camera.minutes)}/>
              {t('diag-poll')}
            </label>
            <InfoTip label={t('diag-poll')} text={t('diag-poll-help')+(needsDirectory?' '+t('diag-poll-hint'):needsStorage?' '+t('diag-camera-off'):'')}/>
          </div>
          <label class="row">{t('diag-minutes')}
            <input type="number" min={minPollMinutes} max={maxPollMinutes} step="1" required bind:value={minutes}
              disabled={working || !polling || needsDirectory || needsStorage}/>
          </label>
          {#if needsDirectory}
            <a class="button" href="#diagnostic-directory">{t('diag-set-directory')}</a>
          {:else if needsStorage}
            <a class="button" href="#camera-storage">{t('diag-set-storage')}</a>
          {:else}
            <button disabled={working || (polling && !camera.available) || (polling?minutes:null)===camera.minutes}>{t('diag-poll-save')}</button>
          {/if}
        </div>
        {#if camera.last && camera.outcome}<p>{t('diag-last',{time:formatLocalTimestamp(camera.last),outcome:t('diag-result-'+camera.outcome)})}</p>{/if}
        {#if camera.next}<p class="muted">{t('diag-next',{time:formatLocalTimestamp(camera.next)})}</p>{/if}
      </form>
    {/if}
  {:else if view}{@render unavailable()}
  {:else if working}<p role="status">{t('loading')}</p>{/if}
</section>

{#if error}<p role="alert"><RequestFeedback value={error} failed/></p>{/if}
{#if message}<p role="status">{message}</p>{/if}
{#if view}
  <form class="stack panel" onsubmit={event=>{event.preventDefault();void save(true);}}>
    <div class="field-heading panel-title">
      <h2>{t('diag-archive')}</h2>
      <InfoTip label={t('diag-archive')} text={t('diag-defaults')+' '+t('diag-truncate')}/>
    </div>
    <div class="field">
      <div class="field-heading">
        <label for="diagnostic-directory">{t('diag-directory')}</label>
        <InfoTip label={t('diag-directory')} text={t('diag-directory-help')}/>
      </div>
      <input id="diagnostic-directory" bind:value={directory} disabled={working} placeholder="/data" autocomplete="off" maxlength="1024"/>
    </div>
    <div class="storage-fields">
      <div class="field">
        <div class="field-heading">
          <label for="default-files">{t('diag-default-files')}</label>
          <InfoTip label={t('diag-default-files')} text={t('diag-warning')}/>
        </div>
        <select id="default-files" bind:value={saveRaw} disabled={working}>
          <option value={true}>{t('diag-private')}</option>
          <option value={false}>{t('diag-reports')}</option>
        </select>
      </div>
      <label>{t('diag-days')}<input type="number" bind:value={retentionDays} min="1" max="3650" required disabled={working}/></label>
      <label>{t('diag-count')}<input type="number" bind:value={maxReports} min="1" max="10000" required disabled={working}/></label>
    </div>
    <button class="primary" disabled={working}>{t('diag-save')}</button>
  </form>
  {#if view.settings.directory}
    {#key view.settings.directory}<DiagnosticHistory cameras={view.cameras} {csrf}/>{/key}
  {/if}
{/if}

<style>
  .storage-fields { display: grid; gap: .7rem; grid-template-columns: minmax(0, 1fr); align-items: end; }
  .storage-fields > label { min-width: 0; }
  .poll-settings input[type="number"] { width: 7rem; }
  .poll-settings { border-top: 1px solid var(--color-border); padding-top: 1rem; }
  h3 { min-width: 0; overflow-wrap: anywhere; }
  @media (min-width: 52rem) {
    .storage-fields { grid-template-columns: minmax(18rem, 1.6fr) repeat(2, minmax(0, 1fr)); }
  }
</style>
