<script lang="ts">
  import RequestFeedback from './RequestFeedback.svelte';
  import { onMount } from 'svelte';
  import { aiClasses, type AiClass, type SettingsGroup, type TimeLapse } from '../../shared/access.js';
  import { api, errorFeedback, operationId, outcomeFeedback, t, type Outcome, type Feedback } from './api.js';
  import TimeLapseEditor from './TimeLapseEditor.svelte';
  import InfoTip from './InfoTip.svelte';
  import type { Camera } from './models.js';

  let { camera, base, csrf, online, groups, showAlerts=false }: { camera: Camera; base: string; csrf: string; online: boolean; groups:readonly SettingsGroup[]; showAlerts?:boolean } = $props();

  type Values = {
    time_lapse?: TimeLapse;
    image?: { hflip?: boolean; vflip?: boolean; rotation?: number };
    spotlight?: { enabled?: boolean; brightness?: number; mode?: number; held?: boolean; temporary_until?: string | null };
    leds?: { status_led?: boolean; ir_mode?: 'auto' | 'off' };
    motion_detection?: { enabled?: boolean; sensitivity?: number };
  } & Partial<Record<`ai_${AiClass}`, { sensitivity?: number; delay_seconds?: number }>>;
  type Rule = { id?: string; type?: string; name?: string; source: string; enabled?: boolean };
  type Field = 'brightness' | 'motionSensitivity' | 'aiSensitivity' | 'aiDelay';
  type ReadSettings = { group: SettingsGroup; fresh: boolean; alert?: boolean };

  const fieldId = $props.id();
  const capabilities = $derived(camera.capabilities.settings);
  const shown = $derived(groups.filter(group => capabilities[group]?.read || capabilities[group]?.write || capabilities[group]?.unavailable));
  const bounds = $derived(capabilities.spotlight?.range as { min: number; max: number } | undefined);
  const classes = $derived((capabilities.ai?.classes ?? {}) as Partial<Record<AiClass, { sensitivity?: boolean; delaySeconds?: boolean }>>);
  let preferredClass = $state<AiClass>('person');
  const selectedClass = $derived(classes[preferredClass] ? preferredClass : aiClasses.find(value => classes[value]));

  let values = $state<Partial<Record<SettingsGroup, Values>>>({});
  let alertData = $state<{ values: Values; rules: Rule[] }>();
  let drafts = $state<Partial<Record<Field, number | null>>>({});
  let lightDuration = $state(60);
  let busy = $state(false), reading = $state(false), message = $state<Feedback>(''), failed = $state(false);
  let refreshError = $state<Feedback>('');
  let messageGroup = $state<SettingsGroup>();
  let inFlight: Promise<void> | undefined;

  const lights = $derived(values.spotlight?.spotlight);
  let temporaryActive = $state(false);
  $effect(() => {
    const remaining = Date.parse(lights?.temporary_until ?? '') - Date.now();
    temporaryActive = remaining > 0;
    if (remaining > 0) {
      const timer = setTimeout(() => { temporaryActive = false; }, remaining);
      return () => clearTimeout(timer);
    }
  });
  const leds = $derived(values.leds?.leds);
  const motion = $derived(values.motion?.motion_detection);
  const ai = $derived(selectedClass ? values.ai?.[`ai_${selectedClass}`] : undefined);
  const alertMotion = $derived(motion?.enabled ?? alertData?.values.motion_detection?.enabled);
  const disabled = $derived(!online || busy || reading);
  const displayed = ({ field, reported }: { field: Field; reported?: number }) => {
    const draft = drafts[field];
    return draft === null ? undefined : draft ?? reported;
  };
  const edit = ({ field, input }: { field: Field; input: HTMLInputElement }) => {
    drafts[field] = Number.isNaN(input.valueAsNumber) ? null : input.valueAsNumber;
  };
  const changed = ({ field, reported }: { field: Field; reported?: number }) => {
    const draft = drafts[field];
    return typeof draft === 'number' && draft !== reported ? draft : undefined;
  };
  const brightness = $derived(changed({ field: 'brightness', reported: lights?.brightness }));
  const sensitivity = $derived(changed({ field: 'motionSensitivity', reported: motion?.sensitivity }));
  const aiSensitivity = $derived(changed({ field: 'aiSensitivity', reported: ai?.sensitivity }));
  const aiDelay = $derived(changed({ field: 'aiDelay', reported: ai?.delay_seconds }));

  const resetAi = () => {
    delete drafts.aiSensitivity;
    delete drafts.aiDelay;
  };
  const resetDrafts = ({ group }: { group: SettingsGroup }) => {
    if (group === 'spotlight') delete drafts.brightness;
    if (group === 'motion') delete drafts.motionSensitivity;
    if (group === 'ai') resetAi();
  };
  const read = async ({ group, fresh, alert }: ReadSettings) => {
    const path = base + (alert ? '/alerts' : '/settings/' + group) + (fresh ? '?fresh=true' : '');
    const data = await api<{ values: Values; rules?: Rule[] }>({ path });
    if (alert) alertData = { values: data.values, rules: data.rules ?? [] };
    else {
      values[group] = data.values;
      resetDrafts({ group });
    }
  };
  const load = async ({ manual = false }: { manual?: boolean } = {}) => {
    if (inFlight) await inFlight;
    if (busy) return;
    const groups = shown.filter(group => capabilities[group]?.read);
    const fresh = manual && online && camera.capabilities.freshSettings;
    reading = true;
    refreshError = '';
    if (manual) { messageGroup = undefined; message = t('pending'); failed = false; }
    const reads = groups.map(group => read({
      group, fresh: fresh || (group === 'time_lapse' && online && camera.capabilities.freshSettings)
    }));
    if (showAlerts && camera.capabilities.alerts.read) reads.push(read({ group: 'motion', alert: true, fresh: fresh && !groups.includes('motion') }));
    const pending = Promise.allSettled(reads).then(results => {
      const index = results.findIndex(result => result.status === 'rejected');
      const failure = results[index];
      if (!manual && index >= 0) messageGroup = groups[index];
      failed = !!failure;
      message = failure?.status === 'rejected' ? errorFeedback(failure.reason) : '';
    });
    inFlight = pending;
    try { await pending; return !failed; }
    finally {
      if (inFlight === pending) {
        inFlight = undefined;
        reading = false;
      }
    }
  };
  export const refresh = () => load({ manual: true });
  export const working = () => reading || busy;
  onMount(() => { void load(); });

  const merge = ({ group, received }: { group: SettingsGroup; received: Values }) => {
    const current = values[group] ?? {};
    values[group] = {
      ...current,
      ...Object.fromEntries(Object.entries(received).map(([key, value]) => [key, { ...current[key as keyof Values], ...value }]))
    };
  };

  const change = async ({ group, fields, alert = false }: { group: SettingsGroup; fields: Record<string, unknown>; alert?: boolean }) => {
    if (disabled) return;
    busy = true; refreshError = ''; messageGroup = group; message = t('pending'); failed = false;
    try {
      const value = await api<Outcome>({
        path: base + (alert ? '/alerts/motion' : '/settings/' + group), method: 'PATCH', csrf,
        body: { operationId: operationId(), change: fields }
      });
      const rejection = value.reason === 'CAMERA_TIME_LAPSE_REJECTED' && value.cameraStatus !== undefined
        ? t('lapse-camera-status', {status:value.cameraStatus}) : undefined;
      message = outcomeFeedback(value, rejection);
      failed = ['rejected', 'unknown'].includes(value.outcome) || (group === 'time_lapse' && value.outcome === 'unverified');
      const received = value.data as Values | undefined;
      if (value.outcome === 'confirmed' && received) {
        if (alert && alertData) alertData = { ...alertData, values: { ...alertData.values, ...received } };
        if (!alert || capabilities.motion?.read) merge({ group, received });
        if (received.spotlight?.brightness !== undefined && fields.setting === 'spotlight_brightness') delete drafts.brightness;
        if (received.motion_detection?.sensitivity !== undefined && fields.sensitivity !== undefined) delete drafts.motionSensitivity;
        if (fields.setting === 'ai_detection') resetAi();
      }
    } catch (error) {
      message = errorFeedback(error); failed = true;
    } finally {
      if (failed && group === 'time_lapse' && online && capabilities.time_lapse?.read && camera.capabilities.freshSettings) {
        try { await read({group, fresh:true}); }
        catch (error) { refreshError = errorFeedback(error); }
      }
      busy = false;
    }
  };
</script>

{#if shown.length || (groups.includes('image') && camera.capabilities.imageOrientation) || (showAlerts && (camera.capabilities.alerts.read || camera.capabilities.alerts.write))}
  <div class="stack">
    {#if message && messageGroup !== 'time_lapse'}<p class:error={failed} role={failed ? 'alert' : 'status'}><RequestFeedback value={message} {failed} /></p>{/if}
    <div class="grid">
      {#each shown as group (group)}
        {@const caps = capabilities[group]}
        <article class="panel stack">
          <h3>{t(group)}</h3>
          {#if caps?.unavailable}
            <p class="muted">{t('camera-setting-' + caps.unavailable)}</p>
          {:else if group === 'spotlight'}
            {#if lights?.enabled !== undefined}<p class="muted">{t(lights.enabled ? 'on' : 'off')}</p>{/if}
            {#if caps?.hold || (Array.isArray(caps?.modes) && caps.modes.length)}
              <fieldset class="stack">
                <legend>{t('spotlight-automatic')}</legend>
                {#if lights?.mode !== undefined && lights.mode !== 0 && lights.mode !== 1}
                  <span>{t('spotlight-current-mode', { mode: String(lights.mode) })}</span>
                {/if}
                <div class="row">
                  {#if caps.hold}
                    <button type="button" aria-pressed={lights?.held === true} disabled={disabled || !caps.write}
                      onclick={() => change({ group, fields: { setting: 'spotlight_hold' } })}>{t('spotlight-stay-on')}</button>
                  {/if}
                  {#each (Array.isArray(caps.modes) ? caps.modes : []) as mode (mode)}
                    {@const selected = !temporaryActive && !lights?.held && lights?.mode === (mode === 'off' ? 0 : 1)}
                    <button type="button" aria-pressed={selected} disabled={disabled || !caps.write}
                      onclick={() => change({ group, fields: { setting: 'spotlight_mode', mode } })}>
                      {t(mode === 'off' ? 'spotlight-always-off' : 'spotlight-motion-night')}
                    </button>
                  {/each}
                </div>
              </fieldset>
            {/if}
            {#if caps?.write && caps.manual}
              <form class="stack" onsubmit={event => {
                event.preventDefault();
                void change({ group, fields: { setting: 'spotlight', enabled: true, duration_seconds: lightDuration } });
              }}>
                <label>{t('spotlight-duration')}<input type="number" min="1" max="180" step="1" required bind:value={lightDuration} /></label>
                <div class="row">
                  <button disabled={disabled} aria-pressed={temporaryActive}>{t('spotlight-temporary')}</button>
                  {#if !Array.isArray(caps.modes) || !caps.modes.includes('off')}
                    <button type="button" disabled={disabled} onclick={() => change({ group, fields: { setting: 'spotlight', enabled: false } })}>{t('turn-off')}</button>
                  {/if}
                </div>
              </form>
            {/if}
            {#if temporaryActive && lights?.temporary_until}
              <p role="status">{t('spotlight-until', { time: new Date(lights.temporary_until).toLocaleTimeString() })}</p>
            {/if}
            {#if caps?.write && caps.brightness && bounds}
              <form class="stack" onsubmit={event => {
                event.preventDefault();
                if (brightness !== undefined) void change({ group, fields: { setting: 'spotlight_brightness', brightness } });
              }}>
                <label>{t('brightness')}
                  <input type="number" min={bounds.min} max={bounds.max} value={displayed({ field: 'brightness', reported: lights?.brightness })}
                    readonly={reading || busy} oninput={event => edit({ field: 'brightness', input: event.currentTarget })} />
                </label>
                <button disabled={disabled || brightness === undefined}>{t('save')}</button>
              </form>
            {:else if lights?.brightness !== undefined}
              <p>{t('brightness')} · {lights.brightness}</p>
            {/if}
          {:else if group === 'leds'}
            {#if caps?.statusLed}
              <p>{t('status-led')} · {t(leds?.status_led === undefined ? 'empty-value' : (leds.status_led ? 'on' : 'off'))}</p>
              {#if caps.write}
                <div class="row">
                  <button disabled={disabled} onclick={() => change({ group, fields: { setting: 'status_led', enabled: true } })}>{t('turn-on')}</button>
                  <button disabled={disabled} onclick={() => change({ group, fields: { setting: 'status_led', enabled: false } })}>{t('turn-off')}</button>
                </div>
              {/if}
            {/if}
            {#if caps?.irLed}
              <p>{t('infrared')} · {t(leds?.ir_mode ?? 'empty-value')}</p>
              {#if caps.write}
                <div class="row">
                  {#each ['auto','off'] as mode}
                    <button disabled={disabled} onclick={() => change({ group, fields: { setting: 'ir_led', mode } })}>{t(mode)}</button>
                  {/each}
                </div>
              {/if}
            {/if}
          {:else if group === 'motion'}
            {#if motion?.enabled !== undefined}<p class="muted">{t(motion.enabled ? 'on' : 'off')}</p>{/if}
            {#if caps?.write && caps.enabled}
              <div class="row">
                <button disabled={disabled} onclick={() => change({ group, fields: { setting: 'motion_detection', enabled: true } })}>{t('turn-on')}</button>
                <button disabled={disabled} onclick={() => change({ group, fields: { setting: 'motion_detection', enabled: false } })}>{t('turn-off')}</button>
              </div>
            {/if}
            {#if caps?.write && caps.sensitivity}
              <form class="stack" onsubmit={event => {
                event.preventDefault();
                if (sensitivity !== undefined) void change({ group, fields: { setting: 'motion_detection', sensitivity } });
              }}>
                <div class="field">
                  <div class="field-heading">
                    <label for={fieldId + '-motion-sensitivity'}>{t('sensitivity')}</label>
                    <InfoTip label={t('sensitivity')} text={t('motion-sensitivity-help')} />
                  </div>
                  <input id={fieldId + '-motion-sensitivity'} type="number" min="1" max="50" value={displayed({ field: 'motionSensitivity', reported: motion?.sensitivity })}
                    readonly={reading || busy} oninput={event => edit({ field: 'motionSensitivity', input: event.currentTarget })} />
                </div>
                <button disabled={disabled || sensitivity === undefined}>{t('save')}</button>
              </form>
            {:else if motion?.sensitivity !== undefined}
              <div class="field-heading">
                <span>{t('sensitivity')} · {motion.sensitivity}</span>
                <InfoTip label={t('sensitivity')} text={t('motion-sensitivity-help')} />
              </div>
            {/if}
          {:else if group === 'image'}
            {#if values.image?.image}
              {@const orientation = values.image.image}
              <dl class="event-metadata">
                {#if orientation.hflip !== undefined}<dt>{t('image-hflip')}</dt><dd>{t(orientation.hflip ? 'on' : 'off')}</dd>{/if}
                {#if orientation.vflip !== undefined}<dt>{t('image-vflip')}</dt><dd>{t(orientation.vflip ? 'on' : 'off')}</dd>{/if}
                {#if orientation.rotation !== undefined}<dt>{t('image-rotation')}</dt><dd>{orientation.rotation}°</dd>{/if}
              </dl>
            {/if}
            {#if !caps?.rotation}<p class="muted">{t('image-rotation-unsupported')}</p>{/if}
            {#if caps?.write}
              <div class="row">
                {#each ['hflip','vflip','clockwise','counterclockwise'] as action}
                  {@const supported = (action === 'hflip' && caps.hflip) || (action === 'vflip' && caps.vflip) || (['clockwise','counterclockwise'].includes(action) && caps.rotation)}
                  <button disabled={disabled || !supported} title={!supported ? t('image-control-unavailable') : undefined}
                    onclick={() => change({ group, fields: { setting: 'image_orientation', action } })}>{t('image-' + action)}</button>
                {/each}
              </div>
            {/if}
          {:else if group === 'time_lapse'}
            {#if values.time_lapse?.time_lapse}
              {#key values.time_lapse.time_lapse}
                <TimeLapseEditor value={values.time_lapse.time_lapse} writable={!!caps?.write} {disabled}
                  save={fields => change({ group, fields })} />
              {/key}
            {:else}<p class="muted">{t('settings-not-read')}</p>{/if}
            {#if message && messageGroup === group}<p class:error={failed} role={failed ? 'alert' : 'status'}><RequestFeedback value={message} {failed} /></p>{/if}
            {#if refreshError && messageGroup === group}<p role="alert"><RequestFeedback value={refreshError} /></p>{/if}
          {:else if selectedClass}
            {@const type = selectedClass}
            {@const name = t(type)}
            {@const allowSensitivity = !!(caps?.write && classes[type]?.sensitivity)}
            {@const allowDelay = !!(caps?.write && classes[type]?.delaySeconds)}
            <label>{t('ai-class')}
              <select value={type} disabled={busy || reading} onchange={event => {
                preferredClass = event.currentTarget.value as AiClass;
                resetAi();
              }}>
                {#each aiClasses.filter(item => classes[item]) as item}<option value={item}>{t(item)}</option>{/each}
              </select>
            </label>
            <form class="stack" onsubmit={event => {
              event.preventDefault();
              if (aiSensitivity !== undefined || aiDelay !== undefined) void change({
                group, fields: { setting: 'ai_detection', class: type, sensitivity: aiSensitivity, delay_seconds: aiDelay }
              });
            }}>
              <fieldset class="stack ai-settings">
                <legend>{t('ai-class-settings', { name })}</legend>
                {#if allowSensitivity}
                  <div class="field">
                    <div class="field-heading">
                      <label for={fieldId + '-ai-sensitivity'}>{t('ai-class-sensitivity', { name })}</label>
                      <InfoTip label={t('ai-class-sensitivity', { name })} text={t('ai-sensitivity-help')} />
                    </div>
                    <input id={fieldId + '-ai-sensitivity'} type="number" min="0" max="100" value={displayed({ field: 'aiSensitivity', reported: ai?.sensitivity })}
                      readonly={reading || busy} oninput={event => edit({ field: 'aiSensitivity', input: event.currentTarget })} />
                  </div>
                {:else if ai?.sensitivity !== undefined}
                  <div class="field-heading">
                    <span>{t('ai-class-sensitivity', { name })} · {ai.sensitivity}</span>
                    <InfoTip label={t('ai-class-sensitivity', { name })} text={t('ai-sensitivity-help')} />
                  </div>
                {/if}
                {#if allowDelay}
                  <label>{t('ai-class-delay', { name })}
                    <input type="number" min="0" max="8" value={displayed({ field: 'aiDelay', reported: ai?.delay_seconds })}
                      readonly={reading || busy} oninput={event => edit({ field: 'aiDelay', input: event.currentTarget })} />
                  </label>
                {:else if ai?.delay_seconds !== undefined}
                  <p>{t('delay')} · {ai.delay_seconds}</p>
                {/if}
              </fieldset>
              {#if allowSensitivity || allowDelay}
                <button disabled={disabled || (aiSensitivity === undefined && aiDelay === undefined)}>{t('ai-class-save', { name })}</button>
              {/if}
            </form>
          {/if}
        </article>
      {/each}
      {#if groups.includes('image') && camera.capabilities.imageOrientation && camera.capabilities.imageOrientation !== 'available'}
        <article class="panel stack">
          <h3>{t('image')}</h3>
          <p class="muted">{t('image-' + camera.capabilities.imageOrientation)}</p>
        </article>
      {/if}
      {#if showAlerts && (camera.capabilities.alerts.read || camera.capabilities.alerts.write)}
        <article class="panel stack">
          <h3>{t('alerts')}</h3>
          {#if camera.capabilities.alerts.read}
            <ul class="events">
              {#each alertData?.rules ?? [] as rule}
                <li>{rule.name ?? rule.id ?? rule.type} · {rule.source} · {t(rule.enabled === undefined ? 'empty-value' : (rule.enabled ? 'on' : 'off'))}</li>
              {:else}
                <li class="muted">{t('no-rules')}</li>
              {/each}
            </ul>
            <p>{t('alert-settings')} · {t(alertMotion === undefined ? 'empty-value' : alertMotion ? 'on' : 'off')}</p>
          {/if}
          {#if camera.capabilities.alerts.write && capabilities.motion?.enabled}
            <div class="row">
              {#each [true,false] as enabled}
                <button disabled={disabled} onclick={() => change({ group: 'motion', alert: true, fields: { setting: 'motion_detection', enabled } })}>{t(enabled ? 'turn-on' : 'turn-off')}</button>
              {/each}
            </div>
          {/if}
        </article>
      {/if}
    </div>
  </div>
{/if}
