<script lang="ts">
  import { api, t, errorFeedback, type Feedback } from './api.js';
  import { diagnosticAccess, downloadDiagnostic } from './diagnostic-download.js';
  import { formatLocalTimestamp } from './dates.js';
  import RequestFeedback from './RequestFeedback.svelte';
  import InfoTip from './InfoTip.svelte';
  import type { DiagnosticCamera, DiagnosticCursor, DiagnosticPage } from '../../shared/diagnostics.js';

  let { cameras, csrf }:{ cameras: DiagnosticCamera[]; csrf:string } = $props();
  const root = '/api/v1/admin/diagnostics';
  let selected = $state<string[]>([]), query = $state(''), raw = $state(false);
  let result = $state<DiagnosticPage>(), error = $state<Feedback>(''), busy = $state(false);
  const label = (item: DiagnosticCamera) => item.name + ' · ' + item.bridge + '/' + item.route;
  const names = $derived(new Map(cameras.map(item=>[item.id,label(item)])));

  async function search(before?: DiagnosticCursor) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      const next = await api<DiagnosticPage>({path:root+'/search',method:'POST',csrf,
        body:{query,cameras:selected,before,...diagnosticAccess(raw)}});
      result = before && result ? {...next,results:[...result.results,...next.results],unavailable:result.unavailable+next.unavailable} : next;
    } catch (cause) { error = errorFeedback(cause); }
    finally { busy = false; }
  }

  async function download(id:string, privateFile:boolean) {
    if (busy || (privateFile && !confirm(t('diag-raw-confirm')))) return;
    busy = true;
    error = '';
    try { await downloadDiagnostic(root+'/'+id+'/download',privateFile,csrf); }
    catch (cause) { error = errorFeedback(cause); }
    finally { busy = false; }
  }
</script>

<section class="stack panel">
  <div class="field-heading panel-title">
    <h2>{t('diag-history')}</h2>
    <InfoTip label={t('diag-history')} text={t('diag-query-hint')}/>
  </div>
  <form class="stack" onsubmit={event=>{event.preventDefault();void search();}} oninput={()=>{result=undefined;}}>
    <label>{t('diag-query')}
      <input type="search" bind:value={query} maxlength="160" autocomplete="off" spellcheck="false" disabled={busy}/>
    </label>
    <fieldset class="stack" disabled={busy}>
      <legend>{t('cameras')}</legend>
      <label class="row">
        <input type="checkbox" checked={!selected.length} onchange={()=>{selected=[];result=undefined;}} disabled={!selected.length}/>
        {t('diag-all')}
      </label>
      <div class="camera-options">
        {#each cameras as item (item.id)}
          <label class="row"><input type="checkbox" bind:group={selected} value={item.id}/>{label(item)}</label>
        {/each}
      </div>
    </fieldset>
    <div class="field-heading">
      <label class="row"><input type="checkbox" checked={raw} disabled={busy} onchange={event=>{
        raw = event.currentTarget.checked && confirm(t('diag-search-confirm'));
        event.currentTarget.checked = raw;
        result = undefined;
      }}/>{t('diag-search-raw')}</label>
      <InfoTip label={t('diag-search-raw')} text={t('diag-warning')}/>
    </div>
    <button class="primary" disabled={busy}>{t('diag-search')}</button>
  </form>
  {#if error}<p role="alert"><RequestFeedback value={error} failed/></p>{/if}
  {#if busy}<p role="status">{t('loading')}</p>{/if}
  {#if result}
    {#if result.unavailable}<p class="notice">{t('diag-unavailable',{count:result.unavailable})}</p>{/if}
    {#each result.results as hit (hit.id)}
      <article class="stack match">
        <div class="row between"><strong>{names.get(hit.camera) ?? t('camera-noun')}</strong>
          <time datetime={new Date(hit.created).toISOString()}>{formatLocalTimestamp(hit.created)}</time>
        </div>
        {#if hit.snippet}<pre>{hit.snippet}</pre>{/if}
        <div class="row">
          <button disabled={busy} onclick={()=>download(hit.id,false)}>{t('diag-report')}</button>
          {#if hit.hasRaw}<button disabled={busy} onclick={()=>download(hit.id,true)}>{t('diag-raw')}</button>{/if}
        </div>
      </article>
    {:else}
      <p role="status">{t(result.next?'diag-empty-page':'diag-empty')}</p>
    {/each}
    {#if result.next}<button disabled={busy} onclick={()=>search(result?.next)}>{t('diag-more')}</button>{/if}
  {/if}
</section>

<style>
  .camera-options { max-height:14rem; overflow:auto; display:grid; gap:.65rem; }
  .camera-options label, .match { overflow-wrap:anywhere; min-width:0; }
  .match { border-top:1px solid var(--color-border); padding-top:1rem; }
  pre { white-space:pre-wrap; margin:0; font-size:.9em; }
</style>
