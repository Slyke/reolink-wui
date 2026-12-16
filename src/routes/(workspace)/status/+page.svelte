<script lang="ts">
  import RequestFeedback from '$lib/RequestFeedback.svelte';
  import { onMount } from 'svelte';
  import { api, errorFeedback, t, type Feedback } from '$lib/api.js';
  import { useWorkspace } from '$lib/workspace.js';
  import type { Upstream } from '../../../../shared/upstreams.js';
  import type { PageData } from './$types';

  type BuildInfo = PageData['uiBuild'];
  let { data }: { data: PageData } = $props();
  const workspace = useWorkspace();
  let apiBuild = $state<BuildInfo | null>(null);
  const unreported = t('build-unreported');
  const builtAtUtc = (value: string | null) => {
    const timestamp = value ? Date.parse(value) : NaN;
    return Number.isFinite(timestamp) ? new Date(timestamp).toISOString().slice(0, 19).replace('T', ' ') : unreported;
  };
  type Disabled = {id:string;name?:string;disabledUntil?:string|null};
  let disabled = $state<Disabled[]>([]);
  let upstreams = $state<Upstream[]>([]);
  let busy = $state(false);
  let loaded = $state(false);
  let error = $state<Feedback>('');

  const refresh = async () => {
    if (busy) return;
    busy = true;
    try {
      const status = await api<{ upstreams: Upstream[]; disabledCameras:Disabled[]; build?: BuildInfo }>({ path: '/api/v1/status' });
      upstreams = status.upstreams;
      disabled = status.disabledCameras ?? [];
      apiBuild = status.build ?? null;
      error = '';
    } catch (err) {
      apiBuild = null;
      upstreams = [];
      disabled = [];
      error = errorFeedback(err);
    } finally {
      busy = false;
      loaded = true;
    }
  };

  onMount(() => {
    void refresh();
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
    return () => clearInterval(timer);
  });
</script>

<svelte:head><title>{t('status-page')} · {t('title')}</title></svelte:head>

{#snippet buildDetails(label: string, build: BuildInfo | null)}
  <section class="stack" aria-label={label}>
    <h3>{label}</h3>
    {#if build}
      <dl class="build-facts">
        <dt>{t('build-version')}</dt><dd>{build.version ?? unreported}</dd>
        <dt>{t('build-short-commit')}</dt><dd><code>{build.buildHash ?? unreported}</code></dd>
        <dt>{t('build-full-commit')}</dt><dd><code>{build.gitSha ?? unreported}</code></dd>
        <dt>{t('build-time-utc')}</dt><dd>{builtAtUtc(build.buildDate)}</dd>
        <dt>{t('build-source-tree')}</dt><dd>{build.gitDirty == null ? unreported : t(build.gitDirty ? 'build-modified' : 'build-clean')}</dd>
        <dt>{t('build-ci-run')}</dt><dd>{build.ciRunId ?? unreported}</dd>
      </dl>
    {:else}
      <p class="muted">{t(loaded ? 'build-unreported' : 'loading')}</p>
    {/if}
  </section>
{/snippet}

<div class="row between">
  <h1>{t('status-page')}</h1>
  <button disabled={busy} onclick={refresh}>{t('refresh')}</button>
</div>
{#if error}<p class="error" role="alert"><RequestFeedback value={error} failed /></p>{/if}
{#if disabled.length}
  <section class="panel stack">
    <h2>{t('contact-disabled-cameras')}</h2>
    {#each disabled as item (item.id)}
      <div class="row between">
        <a href={'/settings/cameras?camera='+item.id}>{item.name ?? t('camera-noun')}</a>
        <span class="pill" data-status="disabled">{t('disabled')}</span>
      </div>
    {/each}
  </section>
{/if}
<section class="panel stack" aria-labelledby="build-title">
  <h2 class="panel-title" id="build-title">{t('build-information')}</h2>
  {#if data.uiBuild.gitSha && apiBuild?.gitSha && data.uiBuild.gitSha !== apiBuild.gitSha}
    <p class="notice">{t('build-commit-mismatch')}</p>
  {/if}
  <div class="grid">
    {@render buildDetails(t('build-web-ui'), data.uiBuild)}
    {@render buildDetails(t('build-api'), apiBuild)}
  </div>
</section>
<section class="panel stack" aria-labelledby="upstream-title">
  <h2 class="panel-title" id="upstream-title">{t('upstream-connections')}</h2>
  {#if !loaded}
    <p role="status">{t('loading')}</p>
  {:else if upstreams.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scroll region must accept keyboard focus.) -->
    <div class="table-scroll" role="region" aria-labelledby="upstream-title" tabindex="0">
      <table class="status-table">
        <thead>
          <tr>
            <th scope="col">{t('upstream')}</th>
            <th scope="col">{t('transport')}</th>
            <th scope="col">{t('connection-use')}</th>
            <th scope="col">{t('connection-state')}</th>
          </tr>
        </thead>
        <tbody>
          {#each upstreams as upstream (upstream.id)}
            {#each upstream.connections as connection (connection.id)}
              <tr>
                <th scope="row">
                  {upstream.label}{#if connection.id === 'mqtt'}{' '}<sup class="muted status-via">({t('via')})</sup>{' '}{t('upstream-broker')}{/if}
                </th>
                <td><code>{connection.transport}</code></td>
                <td>
                  {connection.uses.map(use => t('connection-' + use)).join(', ')}
                  {#if connection.feed}<small class="muted"> · {t('connection-feed-' + connection.feed)}</small>{/if}
                </td>
                <td><span class="pill" data-status={connection.state}>{t(connection.state)}</span></td>
              </tr>
            {/each}
          {/each}
        </tbody>
      </table>
    </div>
  {:else if !error}
    <p class="muted">{t(workspace.current().user.admin ? 'inventory-no-bridge' : 'status-no-upstreams')}</p>
    {#if workspace.current().user.admin}
      <div class="row"><a class="button" href="/settings/bridges">{t('bridges')}</a></div>
    {/if}
  {/if}
</section>

<style>
  .build-facts {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: .35rem .85rem;
    margin: 0;
  }
  .build-facts dt { color: var(--color-text-muted); }
  .build-facts dd { margin: 0; overflow-wrap: anywhere; }
  .build-facts code { user-select: all; }
</style>
