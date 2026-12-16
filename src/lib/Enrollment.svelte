<script lang="ts">
  import InfoTip from './InfoTip.svelte';
  import RequestFeedback from './RequestFeedback.svelte';
  import { onDestroy, onMount, tick } from 'svelte';
  import type { IScannerControls } from '@zxing/browser';
  import { api, errorFeedback, operationId, outcomeFeedback, t, type Outcome, type Feedback } from './api.js';
  import type { BridgeSummary } from './models.js';
  import QrDialog, { type QrDialogHandle } from './QrDialog.svelte';
  import SearchSelect from './SearchSelect.svelte';
  import { enrollmentText, parseDeviceLabel, validIdentifiers, wifiBytes } from './qr.js';

  let { csrf, bridges, refreshInventory }: { csrf: string; bridges: BridgeSummary[]; refreshInventory: () => Promise<void> } = $props();
  let uid = $state(''), serial = $state('');
  let uidInput: HTMLInputElement;
  let wifiUidError = $state(false);
  let bridge = $state(''), target = $state(''), method = $state('initialize'), confirmed = $state(false);
  let targets = $state<string[]>([]), targetsLoaded = $state(false);
  type CameraIdentity = { target: string; address: string; port: number; uid: string; serial?: string | null; model?: string | null };
  let addressLookup = $state(false), namedTarget = $state(false);
  let firstPasswordByAddress = $state(false), initialPassword = $state('');
  const setupByAddress = $derived(method === 'setup');
  let address = $state(''), port = $state<number | undefined>(undefined);
  let identified = $state<CameraIdentity | null>(null);
  let lookupState = $state<'idle' | 'loading' | 'finished'>('idle');
  const identifying = $derived(lookupState === 'loading');
  let lookupGeneration = 0;
  const useAddress = $derived(addressLookup && !namedTarget);
  const labelMatches = $derived(!!identified && (!uid || uid.toUpperCase() === identified.uid.toUpperCase())
    && (!serial || (identified.serial ? serial.toUpperCase() === identified.serial.toUpperCase() : !!uid)));
  let ssid = $state(''), password = $state('');
  let wifiDialog: QrDialogHandle, identityDialog: QrDialogHandle;
  let video = $state<HTMLVideoElement>();
  let scanOn = $state(false), scanHint = $state('');
  let scanner: IScannerControls | undefined, scanStream: MediaStream | undefined;
  let renew: ReturnType<typeof setTimeout> | undefined;
  let scanGeneration = 0, targetGeneration = 0;
  let message = $state<Feedback>(''), failure = $state<Feedback>(''), busy = $state(false);
  let selected = $state('');
  let enrollments = $state<{ id: string; bridge_id: string }[]>([]);
  let canEnableRtsp = $state(false), enableRtsp = $state(true);
  type EnrollmentProgress = { status: string; cameraId?: string; rtsp?:string };
  let progress = $state<EnrollmentProgress>();
  const verified = $derived(validIdentifiers({ uid, serial }));
  const validInitialPassword = $derived(/^[ -~]{8,31}$/.test(initialPassword));
  const showPasswordHint = $derived(!!initialPassword && !validInitialPassword);
  const canStart = $derived(setupByAddress
    ? firstPasswordByAddress && verified && !!uid && !!address.trim() && validInitialPassword
      && (port === undefined || Number.isInteger(port) && port >= 1 && port <= 65535)
    : useAddress ? labelMatches : verified && !!target && (method !== 'initialize' || !!uid));
  const setUid = (value: string) => { uid = value; wifiUidError = false; confirmed = false; if (!scanOn) scanHint = ''; };

  const closeWifi = () => {
    clearTimeout(renew);
    wifiDialog?.close();
  };
  const wipeWifi = () => {
    ssid = '';
    password = '';
    wifiUidError = false;
    closeWifi();
  };
  const generateWifi = async (form: HTMLFormElement) => {
    failure = '';
    if (!validIdentifiers({ uid, serial: '' })) {
      closeWifi();
      wifiUidError = true;
      await tick();
      uidInput.focus();
      return;
    }
    if (!form.reportValidity()) return;
    try {
      const payload = wifiBytes({ ssid, password, code: uid.slice(-4) });
      if (await wifiDialog.show({ code: payload })) {
        clearTimeout(renew);
        renew = setTimeout(closeWifi, 120_000);
      }
    } catch {
      closeWifi();
      failure = t('wifi-invalid');
    }
  };
  const makeIdentity = async () => {
    try {
      await identityDialog.show({ code: enrollmentText({ uid, serial }) });
    } catch {
      failure = t('error-BAD_INPUT');
    }
  };
  const stopScan = () => {
    scanGeneration++;
    scanner?.stop();
    scanner = undefined;
    scanStream?.getTracks().forEach(track => track.stop());
    scanStream = undefined;
    scanOn = false;
    scanHint = '';
  };
  const scan = async () => {
    if (scanOn) { stopScan(); return; }
    failure = ''; message = ''; scanHint = '';
    if (!navigator.mediaDevices?.getUserMedia) { failure = t('scan-unavailable'); return; }
    scanOn = true;
    scanHint = t('scan-starting');
    const generation = ++scanGeneration;
    try {
      const { scanLabels } = await import('./label-scanner.js');
      if (generation !== scanGeneration) return;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }
      });
      if (generation !== scanGeneration) { stream.getTracks().forEach(track => track.stop()); return; }
      scanStream = stream;
      if (!video) throw new Error('Missing webcam preview');
      scanHint = t('scan-aim');
      const controls = await scanLabels(stream, video, text => {
        if (generation !== scanGeneration) return;
        const parsed = parseDeviceLabel({ value: text });
        if (!parsed) {
          scanHint = t(text.trimStart().startsWith('<QR>') ? 'scan-wifi-code' : 'scan-other-code');
          return;
        }
        setUid(parsed.uid);
        serial = parsed.serial;
        stopScan();
        scanHint = t('scan-complete');
      }, () => {
        if (generation !== scanGeneration) return;
        stopScan();
        failure = t('scan-read-error');
      });
      if (generation === scanGeneration) scanner = controls;
      else controls.stop();
    } catch (error) {
      if (generation !== scanGeneration) return;
      stopScan();
      failure = t(error instanceof DOMException && error.name === 'NotAllowedError' ? 'scan-denied' : 'scan-unavailable');
    }
  };
  const resetLookup = () => {
    ++lookupGeneration;
    identified = null; lookupState = 'idle'; confirmed = false; failure = ''; message = '';
  };
  const identifyCamera = async () => {
    resetLookup();
    const generation = lookupGeneration;
    const query = new URLSearchParams({ address: address.trim(), method });
    if (port !== undefined) query.set('port', String(port));
    lookupState = 'loading';
    try {
      const result = await api<CameraIdentity>({ path: '/api/v1/admin/bridges/' + bridge + '/enrollment-targets/identify?' + query });
      if (generation === lookupGeneration) identified = result;
    } catch (error) { if (generation === lookupGeneration) failure = errorFeedback(error); }
    finally { if (generation === lookupGeneration) lookupState = 'finished'; }
  };
  const loadTargets = async () => {
    resetLookup();
    initialPassword = ''; firstPasswordByAddress = false;
    method = 'initialize';
    canEnableRtsp = false; enableRtsp = true;
    addressLookup = false; namedTarget = false; address = ''; port = undefined;
    targets = []; target = ''; targetsLoaded = false; confirmed = false; failure = '';
    const generation = ++targetGeneration;
    if (!bridge) return;
    try {
      const data = await api<{ targets: string[]; addressLookup?: boolean; firstPasswordByAddress?: boolean; enableRtsp?: boolean }>({ path: '/api/v1/admin/bridges/' + bridge + '/enrollment-targets' });
      if (generation === targetGeneration) {
        canEnableRtsp = data.enableRtsp === true;
        firstPasswordByAddress = data.firstPasswordByAddress === true;
        addressLookup = data.addressLookup === true;
        targets = data.targets;
        target = targets.length === 1 ? targets[0] : '';
        targetsLoaded = true;
      }
    } catch (error) { if (generation === targetGeneration) failure = errorFeedback(error); }
  };
  const load = async (restore = false) => {
    try {
      enrollments = (await api<{ enrollments: typeof enrollments }>({ path: '/api/v1/enrollments' })).enrollments;
      if (restore && !selected && !busy && enrollments.length) {
        selected = enrollments[0].id;
        await enroll('status');
      }
    } catch (error) { failure = errorFeedback(error); }
  };
  const enroll = async (action: 'start' | 'resume' | 'import' | 'status') => {
    busy = true; failure = ''; message = ''; progress = undefined;
    const id = operationId();
    try {
      if (action === 'start') {
        const camera = useAddress && !setupByAddress ? identified : null;
        if (!confirmed || !canStart) return;
        selected = id;
        const value = await api<Outcome>({
          path: '/api/v1/enrollments', method: 'POST', csrf,
          body: { operationId: id, bridge, ...(setupByAddress
            ? { address:address.trim(), port, initialPassword, method:'initialize' }
            : { target:camera?.target ?? target, address:camera?.address, port:camera?.port, method }),
            uid: camera?.uid ?? (uid || undefined), serial: camera ? camera.serial || undefined : serial || undefined,
            enableRtsp: canEnableRtsp && enableRtsp ? true : undefined, confirmation: confirmed }
        });
        progress = value.data;
        message = outcomeFeedback(value);
        initialPassword = ''; wipeWifi(); confirmed = false; identityDialog?.close();
        await load();
      } else if (selected) {
        const path = '/api/v1/enrollments/' + selected;
        if (action === 'status') {
          progress = await api<EnrollmentProgress>({ path });
        } else {
          const value = await api<Outcome>({ path: path + '/resume', method: 'POST', csrf, body: { operationId: id, method: action === 'import' ? 'import' : undefined } });
          progress = value.data;
          message = outcomeFeedback(value);
        }
      }
      if (progress?.status === 'active' && progress.cameraId) await refreshInventory();
    } catch (error) { failure = errorFeedback(error); }
    finally { busy = false; }
  };
  onMount(() => {
    void load(true);
    const available = bridges.filter(item => item.enrollment);
    if (available.length === 1) { bridge = available[0].id; void loadTargets(); }
  });
  onDestroy(() => { wipeWifi(); stopScan(); });
</script>

<svelte:window onpagehide={() => { initialPassword = ''; wipeWifi(); stopScan(); }} />

<section class="panel stack">
  <div class="field-heading panel-title">
    <h2>{t('enrollment')}</h2>
    <InfoTip label={t('enrollment')} text={t('enrollment-copy')}/>
  </div>
  {#if failure}<p class="error" role="alert"><RequestFeedback value={failure} failed /></p>{/if}
  {#if message}<p role="status"><RequestFeedback value={message} /></p>{/if}
  <div class="stack">
    <div class="form-grid">
      <label>{t('uid')}<input bind:this={uidInput} value={uid} oninput={event => setUid(event.currentTarget.value)}
        aria-invalid={wifiUidError || undefined} aria-describedby={wifiUidError ? 'wifi-uid-error' : undefined}
        maxlength="40" autocomplete="off" /></label>
      <label>{t('serial')}<input bind:value={serial} oninput={() => confirmed = false} maxlength="64" autocomplete="off" /></label>
    </div>
    {#if wifiUidError}<p id="wifi-uid-error" class="error" role="alert">{t('wifi-uid-required')}</p>{/if}
    <div class="row">
      <button onclick={scan}>{t(scanOn ? 'stop-scan' : 'scan')}</button>
      <button disabled={!verified} onclick={makeIdentity}>{t('enrollment-qr')}</button>
    </div>
    {#if scanHint}<p role="status" class="muted">{scanHint}</p>{/if}
    {#if scanOn}<div class="scan"><video muted playsinline bind:this={video} aria-label={t('scan')}></video></div>{/if}
  </div>
  <details class="panel" ontoggle={event => { if (!event.currentTarget.open) closeWifi(); }}>
    <summary>{t('wifi')}</summary>
    <form class="stack" autocomplete="off" novalidate onsubmit={event => { event.preventDefault(); void generateWifi(event.currentTarget); }}>
      <small>{t('wifi-verified')} {t('wifi-ethernet')}</small>
      <p class="notice">{t('wifi-copy')}</p>
      <label>{t('wifi-ssid')}<input bind:value={ssid} autocomplete="off" maxlength="32" required /></label>
      <label>{t('wifi-password')}<input type="password" bind:value={password} autocomplete="off" maxlength="64" /></label>
      <div class="row">
        <button class="primary">{t('wifi-generate')}</button>
        <button type="button" onclick={wipeWifi}>{t('wifi-clear')}</button>
      </div>
    </form>
  </details>
  {#if bridges.some(item => item.enrollment)}
    <div class="form-grid">
      <SearchSelect label={t('bridge')} bind:value={bridge} onchange={loadTargets}
        options={bridges.filter(item => item.enrollment).map(item => ({ value: item.id, label: item.label }))} />
      {#if !setupByAddress && addressLookup && targets.length}
        <label>{t('enrollment-source')}<select bind:value={namedTarget} onchange={resetLookup}>
          <option value={false}>{t('enrollment-by-address')}</option>
          <option value={true}>{t('enrollment-target')}</option>
        </select></label>
      {/if}
      {#if !setupByAddress && !useAddress}
        <SearchSelect label={t('enrollment-target')} bind:value={target} disabled={!targets.length} onchange={resetLookup}
          options={targets.map(item => ({ value: item, label: item }))} />
      {/if}
      <label>{t('enrollment-method')}<select bind:value={method} onchange={() => { initialPassword = ''; enableRtsp = method === 'initialize'; resetLookup(); }}>
        <option value="initialize">{t(firstPasswordByAddress ? 'enrollment-use-configured-first' : 'enrollment-init')}</option>
        {#if firstPasswordByAddress}<option value="setup">{t('enrollment-first-by-address')}</option>{/if}
        <option value="import">{t('enrollment-import')}</option>
      </select></label>
    </div>
    {#if setupByAddress}
      <div class="form-grid">
        <label>{t('enrollment-address')}<input bind:value={address} oninput={resetLookup} autocomplete="off" required /></label>
        <label>{t('enrollment-port')}<input type="number" min="1" max="65535" bind:value={port} oninput={resetLookup} placeholder="9000" /></label>
        <label>{t('enrollment-new-admin-password')}<input type="password" bind:value={initialPassword} oninput={() => confirmed = false} autocomplete="new-password" minlength="8" maxlength="31" required
          aria-invalid={showPasswordHint} aria-describedby={showPasswordHint ? 'enrollment-password-hint' : undefined} /></label>
      </div>
      {#if showPasswordHint}
        <p id="enrollment-password-hint" class="error">{t('enrollment-first-by-address-help')}</p>
      {/if}
    {:else if useAddress}
      <form class="stack" onsubmit={event => { event.preventDefault(); void identifyCamera(); }}>
        <div class="form-grid">
          <label>{t('enrollment-address')}<input bind:value={address} oninput={resetLookup} autocomplete="off" required /></label>
          <label>{t('enrollment-port')}<input type="number" min="1" max="65535" bind:value={port} oninput={resetLookup} placeholder={t('enrollment-configured-port')} /></label>
        </div>
        <div class="row"><button disabled={busy || identifying || !address.trim()}>{t(identifying ? 'enrollment-identifying' : 'enrollment-identify')}</button></div>
      </form>
      {#if identified}
        <div class="panel stack" role="status">
          <strong>{identified.model ?? identified.target} · {identified.address}:{identified.port}</strong>
          <span>{t('uid')} · {identified.uid}</span>
          {#if identified.serial}<span>{t('serial')} · {identified.serial}</span>{/if}
          {#if !labelMatches}<span class="error">{t('enrollment-label-mismatch')}</span>{/if}
        </div>
      {/if}
      {#if method === 'import' || lookupState !== 'idle'}
        <p class="muted">{t(method === 'initialize' ? 'enrollment-configured-init' : 'enrollment-configured-import')}</p>
      {/if}
    {:else}
      {#if targetsLoaded && !targets.length}<p class="notice" role="status">{t('enrollment-no-targets')}</p>{/if}
      <p class="muted">{t(method === 'initialize' ? 'enrollment-init-help' : 'enrollment-import-help')}</p>
    {/if}
    {#if canEnableRtsp}
      <label class="check"><input type="checkbox" bind:checked={enableRtsp} disabled={busy} />{t('enrollment-enable-rtsp')}</label>
    {/if}
    <label class="check"><input type="checkbox" bind:checked={confirmed} disabled={setupByAddress ? !canStart : useAddress && !labelMatches} />{t('enrollment-confirm')}</label>
    <div class="row"><button class="primary" disabled={busy || !bridge || !confirmed || !canStart} onclick={() => enroll('start')}>{t('enrollment-start')}</button></div>
  {:else}
    <p class="muted">{t('enrollment-unavailable')}</p>
  {/if}
  {#if enrollments.length || selected}
    <SearchSelect label={t('enrollment-open')} bind:value={selected} disabled={busy} onchange={() => enroll('status')}
      options={enrollments.map(item => ({ value: item.id, label: item.bridge_id + ' · ' + item.id.slice(0, 8) }))} />
    <div class="row">
      <button disabled={!selected || busy} onclick={() => enroll('status')}>{t('refresh')}</button>
      {#if progress?.status !== 'active' && progress?.status !== 'verified'}<button disabled={!selected || busy} onclick={() => enroll('resume')}>{t('enrollment-resume')}</button>{/if}
      {#if progress?.status === 'local-setup-required'}<button disabled={busy} onclick={() => enroll('import')}>{t('enrollment-switch')}</button>{/if}
    </div>
  {/if}
  {#if progress?.status}
    <div class="row" role="status">
      <p class="notice">{t('enrollment-status-' + progress.status)}</p>
      {#if progress.rtsp}<p class:notice={progress.rtsp !== 'enabled'}>{t('enrollment-rtsp-' + progress.rtsp)}</p>{/if}
      {#if progress.status === 'active'}
        {#if progress.cameraId}<a href={'/monitor?camera=' + progress.cameraId}>{t('enrollment-open-monitor')}</a>
        {:else}<span class="muted">{t('enrollment-inventory-pending')}</span>{/if}
      {/if}
    </div>
  {/if}
</section>

<QrDialog bind:this={identityDialog} title={t('enrollment-qr-alt')} description={t('enrollment-qr-copy')} imageLabel={t('enrollment-qr-alt')} />
<QrDialog bind:this={wifiDialog} title={t('wifi')} description={t('wifi-copy')} imageLabel={t('wifi-alt')} onclose={() => clearTimeout(renew)} />
