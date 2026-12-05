<script lang="ts">
  import RequestFeedback from './RequestFeedback.svelte';
  import { untrack, type Snippet } from 'svelte';
  import type { CameraNetwork, NetworkInterface, RtspSettings } from '../../shared/network.js';
  import { validWifiName, validWifiPassword } from '../../shared/network.js';
  import { api, errorFeedback, operationId, outcomeFeedback, t, type Outcome, type Feedback } from './api.js';
  import SettingsDisclosure from './SettingsDisclosure.svelte';

  let {base, csrf, access, children}: {
    base: string; csrf: string; access: {read: boolean; write: boolean; available: boolean; rtsp?: boolean}; children?: Snippet;
  } = $props();
  const listId = $props.id();
  let network = $state<CameraNetwork>(), busy = $state(false), error = $state<Feedback>(''), message = $state<Feedback>('');
  let ssid = $state(''), password = $state(''), openNetwork = $state(false);
  let rtsp = $state<RtspSettings>(), choice = $state<boolean | undefined>();
  let rtspBusy = $state(false), rtspError = $state<Feedback>(''), rtspMessage = $state<Feedback>('');
  const canEdit = $derived(access.available && access.write && (!access.read || network?.wifi?.configurable === true));
  const valid = $derived(validWifiName(ssid) && validWifiPassword(password,openNetwork));

  const canRead = $derived(access.available && access.read);
  const canReadRtsp = $derived(canRead && access.rtsp === true);

  $effect(() => {
    if (canRead) untrack(() => void readNetwork());
    else { network = undefined; ssid = ''; password = ''; }
  });
  $effect(() => {
    if (canReadRtsp) untrack(() => void readRtsp());
    else { rtsp = undefined; choice = undefined; }
  });

  async function readNetwork() {
    if (!canRead || busy) return;
    busy = true; error = ''; message = ''; password = ''; openNetwork = false;
    try {
      const next = await api<CameraNetwork>({path:base+'/network'});
      if (canRead) { network = next; ssid = next.wifi?.ssid ?? ''; }
    } catch (err) { network = undefined; error = errorFeedback(err); }
    finally { busy = false; }
  }
  async function readRtsp() {
    if (!canReadRtsp || rtspBusy) return;
    rtspBusy = true; rtspError = ''; rtspMessage = '';
    try {
      const next = await api<RtspSettings>({path:base+'/network/rtsp'});
      if (canReadRtsp) { rtsp = next; choice = next.supported ? next.enabled : undefined; }
    } catch (err) { rtsp = undefined; choice = undefined; rtspError = errorFeedback(err); }
    finally { rtspBusy = false; }
  }
  export async function refresh() {
    if (!busy && !rtspBusy) await Promise.all([readNetwork(), readRtsp()]);
  }
  async function saveRtsp() {
    if (!access.write || choice === undefined || rtspBusy || busy) return;
    rtspBusy = true; rtspError = ''; rtspMessage = '';
    try {
      const value = await api<Outcome>({path:base+'/network/rtsp',method:'PUT',csrf,body:{operationId:operationId(),enabled:choice}});
      if (value.outcome === 'confirmed') {
        rtsp = {supported:true,enabled:value.data.enabled,port:value.data.port};
        rtspMessage = outcomeFeedback(value, t('network-rtsp-saved'));
      } else {
        rtspError = outcomeFeedback(value);
        if (value.outcome === 'unknown') {rtsp=undefined;choice=undefined;}
      }
    } catch (err) {rtspError=errorFeedback(err);rtsp=undefined;choice=undefined;}
    finally {rtspBusy=false;}
  }
  async function switchWifi(enabled:boolean) {
    if (!access.write || !network?.wifiSwitchAvailable || busy || rtspBusy || !confirm(t(enabled?'network-reconnect-confirm':'network-disconnect-confirm'))) return;
    busy=true;error='';message='';
    try {
      const result=await api<Outcome>({path:base+'/network/wifi',method:'PUT',csrf,body:{operationId:operationId(),enabled,confirmation:true}});
      if(result.outcome==='confirmed') message=outcomeFeedback(result); else error=outcomeFeedback(result);
      const fresh=await api<CameraNetwork>({path:base+'/network'});
      network=fresh;
    } catch(err){error=errorFeedback(err);}
    finally{busy=false;}
  }
  export function working() { return busy || rtspBusy; }
  async function save() {
    if (!canEdit || busy || !valid || !confirm(t('network-confirm', {name:ssid}))) return;
    busy=true; error=''; message='';
    try {
      const result=await api<Outcome>({path:base+'/network',method:'PUT',csrf,body:{operationId:operationId(),ssid,password,open:openNetwork,confirmation:true}});
      if (result.outcome === 'confirmed') message = outcomeFeedback(result, t('network-saved'));
      else if (result.outcome === 'unverified') message = outcomeFeedback(result, t(result.data?.ssidVerified ? 'network-ssid-saved' : 'network-unverified'));
      else error = outcomeFeedback(result);
      if ((result.outcome === 'confirmed' || result.data?.ssidVerified) && network?.wifi) network = {...network, wifi: {...network.wifi, ssid}};
    } catch (err) { error=errorFeedback(err); }
    finally {password='';busy=false;}
  }
</script>

{#snippet facts(info:NetworkInterface, wifi = false)}
  <dl class="network-facts">
    {#if info.active != null}
      <dt>{t('network-bridge-path')}</dt><dd>{t(info.active ? 'network-active-link' : 'network-other-link')}</dd>
    {/if}
    {#if !info.active && info.enabled != null}
      <dt>{t('network-interface-status')}</dt><dd>{t(info.enabled ? 'network-enabled' : 'network-disabled')}</dd>
    {/if}
    <dt>{t('network-ip')}</dt><dd>{info.addresses.join(', ') || t(wifi && network?.interfaces?.ethernet?.active && network.interfaces.ethernet.addresses.length ? 'network-ip-wired-only' : 'network-ip-unreported')}</dd>
    {#if info.dhcp!==null}<dt>{t('network-addressing')}</dt><dd>{info.dhcp ? 'DHCP' : t('network-static')}</dd>{/if}
    {#if info.active && network?.link?.netmask}<dt>{t('network-netmask')}</dt><dd>{network.link.netmask}</dd>{/if}
    {#if info.active && network?.link?.gateway}<dt>{t('network-gateway')}</dt><dd>{network.link.gateway}</dd>{/if}
  </dl>
{/snippet}

<SettingsDisclosure title={t('camera-network')} ontoggle={show => { if (!show) password = ''; }}>
  {#if !access.available && (access.read || access.write)}
    <p class="muted">{t('network-bridge-update')}</p>
  {:else if access.available && (access.read || access.write)}
    {#if access.rtsp}
      <fieldset class="stack"><legend>{t('network-rtsp')}</legend>
        {#if rtsp?.supported && rtsp.port}<p>{t('network-rtsp-port',{port:String(rtsp.port)})}</p>{/if}
        {#if rtsp?.supported === false}<p class="muted">{t('network-rtsp-unsupported')}</p>
        {:else if access.write && (rtsp?.supported || !access.read)}
          <form class="row network-rtsp-actions" onsubmit={e=>{e.preventDefault();void saveRtsp();}}>
            <label>{t('network-rtsp-service')}
              <select bind:value={choice} disabled={busy || rtspBusy}>
                {#if choice === undefined}<option value={undefined} disabled>{t('choose-option')}</option>{/if}
                <option value={true}>{t('on')}</option><option value={false}>{t('off')}</option>
              </select>
            </label>
            <button class="primary" disabled={busy || rtspBusy || choice === undefined || (rtsp?.supported && choice === rtsp.enabled)}>{t('network-rtsp-save')}</button>
          </form>
        {:else if rtsp?.supported}<p>{t('network-rtsp-service')} · {t(rtsp.enabled ? 'on' : 'off')}</p>{/if}
        {#if rtspError}<p class="error" role="alert"><RequestFeedback value={rtspError} failed /></p>{/if}
        {#if rtspMessage}<p role="status"><RequestFeedback value={rtspMessage} /></p>{/if}
      </fieldset>
    {/if}
    {#if network?.link?.address && !network.interfaces?.wifi?.active && !network.interfaces?.ethernet?.active}
      <dl class="network-facts"><dt>{t('network-camera-ip')}</dt><dd>{network.link.address}</dd></dl>
    {/if}
    {#if network?.interfaces?.ethernet}
      <SettingsDisclosure title={t('network-ethernet')} open>
        {@render facts(network.interfaces.ethernet)}
      </SettingsDisclosure>
    {/if}
    {#if network?.interfaces?.wifi || network?.wifi || !access.read && canEdit}
      <SettingsDisclosure title={t('network-wifi')} open>
      {#if network?.interfaces?.wifi}
        {@render facts(network.interfaces.wifi, true)}
        {#if network.interfaces.wifi.enabled !== false}
          {@const associated = network.wifiStatus?.associated ?? (network.interfaces.wifi.active ? true : null)}
          <dl class="network-facts">
            <dt>{t('network-wifi-association')}</dt><dd>{associated === true ? network.wifiStatus?.ssid || t('network-associated') : t(associated === false ? 'network-disassociated' : 'network-association-unreported')}</dd>
            {#if network.wifiSignal!=null}
              <dt>{t('network-signal')}</dt><dd>{network.wifiSignal<0 ? network.wifiSignal+' dBm' : t('network-signal-raw',{value:network.wifiSignal})}</dd>
            {:else if network.wifiStatus?.signal}
              <dt>{t('network-signal')}</dt><dd>{network.wifiStatus.signal}</dd>
            {/if}
          </dl>
        {/if}
      {/if}
      {#if network?.wifi?.ssid}<p>{t('network-current-ssid', {name:network.wifi.ssid})}</p>{/if}
      {#if canEdit}
        <form class="stack" onsubmit={event=>{event.preventDefault();void save();}}>
          <p class="muted">{t('network-wired-help')}</p>
          <div class="form-grid">
            <label>{t('wifi-ssid')}<input list={listId} disabled={busy} autocomplete="off" bind:value={ssid} required /></label>
            {#if !openNetwork}<label>{t('wifi-password')}<input type="password" autocomplete="new-password" disabled={busy} bind:value={password} required /></label>{/if}
          </div>
          <datalist id={listId}>{#each network?.wifi?.nearby ?? [] as name}<option value={name}></option>{/each}</datalist>
          <label class="row"><input type="checkbox" disabled={busy} bind:checked={openNetwork} onchange={()=>password=''} />{t('network-open')}</label>
          <div class="row"><button class="primary" disabled={busy || !valid}>{t('network-save')}</button></div>
        </form>
      {:else if network && !network.wifi?.configurable}
        <p class="muted">{t('network-no-wifi')}</p>
      {/if}
      {#if access.write && network?.wifiSwitchAvailable && network.interfaces?.wifi?.enabled != null}
        {@const enabled=network.interfaces.wifi.enabled}
        <div class="row"><button type="button" disabled={busy || rtspBusy} onclick={()=>switchWifi(!enabled)}>{t(enabled?'network-disconnect':'network-reconnect')}</button></div>
      {:else if access.write && network?.interfaces?.ethernet && network?.interfaces?.wifi?.enabled!==false}
        <p class="muted">{t(network.interfaces.ethernet.active?'network-no-switch':'network-disconnect-requires-lan')}</p>
      {/if}
      </SettingsDisclosure>
    {/if}
    {#if message}<p role="status"><RequestFeedback value={message} /></p>{/if}
    {#if error}<p class="error" role="alert"><RequestFeedback value={error} failed /></p>{/if}
    {#if access.read}<div class="row"><button disabled={busy || rtspBusy} onclick={refresh}>{t('network-reload')}</button></div>{/if}
    {#if busy}<p role="status">{t('loading')}</p>{/if}
  {/if}
  {@render children?.()}
</SettingsDisclosure>
