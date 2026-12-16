import { communicationState, type Communication } from '../shared/communication.js';
import { maxCameraReadRetries } from '../shared/bridges.js';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Agent } from 'undici';
import type { ActionResult } from './operations.js';
import { availableEventSources, type BridgeConfig } from './config.js';
import type { ConnectionState, Transport, Upstream, UpstreamConnection } from '../shared/upstreams.js';
import { at, dispatcher, jsonResponse } from './net.js';
import { ApiChannel, BrokerChannel, SocketChannel, record, type ChannelChanges, type Envelope } from './bridge-channels.js';
import { Failure, recordError } from './errors.js';
import { isLiveStream } from '../shared/playback.js';
import { settingsGroups, type SettingsGroup } from '../shared/access.js';
import { correlationPattern, segment } from '../shared/urls.js';

import { displayText, eventData, information, type CameraEvent } from './cameras.js';
import type { EventSource, FeedConnectionFailure, FeedGap } from '../shared/events.js';

type BridgeInterruption = Extract<FeedGap, { cause: 'bridge-connection' }>;
type FeedState = {
  transport: BridgeInterruption['transport'];
  cache: Map<string, Map<string, Envelope>>;
  pending: Map<string, Map<string, Envelope>>;
  ready?: boolean;
  failure?: FeedConnectionFailure;
};

export type BridgeUpdate = { kind: 'feed' }
  | { kind: 'gap'; details: Extract<FeedGap, { cause: 'bridge-connection' | 'bridge-backlog' }> }
  | { kind: 'preview'; camera: string; etag: string }
  | { kind: 'snapshot'; camera: string; topic: string }
  | { kind: 'event'; camera: string; topic: string; entry: CameraEvent };

type Link = { url: URL; token: string; agent: Agent };

const request = ({ link, path, search, stableId, method, data, correlation, ifNoneMatch, range, signal }: {
  link: Link; path: string; search?: string; stableId?: string; method?: string; data?: unknown; correlation?: string;
  ifNoneMatch?: string; range?: string; signal: AbortSignal
}) => {
  const options: RequestInit & { dispatcher: Agent } = {
    dispatcher: link.agent, method, redirect: 'error', signal,
    headers: {
      authorization: 'Bearer ' + link.token,
      ...(stableId ? { 'x-camera-stable-id': stableId } : {}),
      ...(data !== undefined ? { 'content-type': data instanceof ArrayBuffer ? 'application/octet-stream' : 'application/json' } : {}),
      ...(correlation ? { 'x-correlation-id': correlation } : {}),
      ...(ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {}),
      ...(range ? { range } : {})
    },
    body: data instanceof ArrayBuffer ? data : data === undefined ? undefined : JSON.stringify(data)
  };
  return fetch(at({ base: link.url, path, search }), options);
};

type AddressRecovery = { defaultSeconds:number; cameras:Record<string,number> };
const validSeconds = (n:unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 86400;
const parseRecovery = (v:Envelope):AddressRecovery | undefined => {
  if (!validSeconds(v.defaultSeconds) || !v.cameras || typeof v.cameras !== 'object' || Array.isArray(v.cameras)) return;
  const cameras:Record<string,number> = Object.create(null);
  for (const [id,n] of Object.entries(v.cameras)) {
    if (!validSeconds(n) || !segment.test(id)) return;
    cameras[id] = n;
  }
  return {defaultSeconds:v.defaultSeconds,cameras};
};
const sameRecovery = (a:AddressRecovery,b:AddressRecovery) => a.defaultSeconds === b.defaultSeconds &&
  Object.keys(a.cameras).length === Object.keys(b.cameras).length && Object.entries(a.cameras).every(([id,n]) => b.cameras[id] === n);

export class Bridge {
  private communicationStates = new Map<string,Communication>();

  // Only the local switch may use a unique previous binding during a disconnect.
  // The bridge checks that binding again before changing its own state.
  communicationRoute(stable: string) {
    const live = this.remoteId(stable);
    if (live) return live;
    if (this.inventoryUnavailable) return;
    const matches = [...this.unresolved].filter(([,item])=>item.stable===stable);
    return matches.length === 1 ? matches[0][0] : undefined;
  }

  communication(camera: string) {
    return this.communicationStates.get(camera);
  }

  disabled(camera: string) {
    return this.communication(camera)?.disabled ?? (this.state(camera).get('availability')?.reason === 'disabled');
  }

  updateCommunication(camera: string, state: Communication) {
    this.communicationStates.set(camera,state);
    this.channel.emit('update',{kind:'feed'});
  }

  private readonly channel = new EventEmitter().setMaxListeners(0);
  private readonly feeds = new Map<EventSource, FeedState>();
  private lastFeed?: EventSource;
  private readonly recent = new Map<string, { source: EventSource; expires: number }>();
  private inventoryIds?: Map<string, string>;
  private displayNames = new Map<string,string>();
  displayName(stable: string) { return this.displayNames.get(stable); }
  private hardwareInventory = new Map<string, { source: string; previous: string; serial?: string }>();
  private inventoryIdentitySupport = false;
  // Configured routes lacking a hardware identity can only supply offline roster status.
  private unverifiedRoutes = new Set<string>();
  private offlineRoutes = new Set<string>();
  reportedOffline(route:string | null, stable:string) {
    return (route !== null && this.offlineRoutes.has(route)) ||
      [...this.unresolved].some(([route,camera]) => camera.stable === stable && this.offlineRoutes.has(route));
  }
  offlineRoute(route: string | null, stable:string) {
    return this.inventoryIds !== undefined && !this.inventoryFailed &&
      ((route !== null && this.unverifiedRoutes.has(route) && (!this.unresolved.get(route) || this.unresolved.get(route)?.stable === stable))
        || [...this.unresolved].some(([id,camera]) => camera.stable === stable && this.offlineRoutes.has(id)));
  }
  get inventoryUnavailable() { return this.inventoryFailed || this.inventoryIds === undefined; }

  private unresolved = new Map<string, { stable: string; name: string }>();

  pendingCamera(stable: string) {
    for (const camera of this.unresolved.values()) if (camera.stable === stable) return camera;
    return undefined;
  }

  waitingForCamera(route:string | null, stable:string) {
    return this.inventoryUnavailable || Boolean(this.pendingCamera(stable)) || this.offlineRoute(route,stable);
  }

  private requireIdentity(camera:string, stable:string | undefined) {
    if (stable && this.stableId(camera) === stable) return;
    if (stable && this.waitingForCamera(camera,stable)) throw new Failure('CAMERA_OFFLINE',409);
    throw new Failure('CAMERA_UNKNOWN',404);
  }

  get waitingForContract() {
    return Boolean(this.http && this.httpState !== true && !this.bridgeVersion.v1);
  }
  private readonly allowed = new Set<string>();
  private readonly broker?: BrokerChannel;
  private socket?: SocketChannel;
  private apiChannel?: ApiChannel;
  private priority: EventSource[] = [];
  private readonly http?: Link;
  private readonly bridgeVersion = { v1: false, terminate: false, detectionZones: false, inventory: false, media: false, enrollment: false, callbacks: false, rtspSettings: false, deviceOptions: false, ftpDestination: false, talk: false, privacyMaskEditing: false, previewNotifications: false, settings: undefined as SettingsGroup[] | undefined };
  private scanning?: Promise<boolean>;
  private inventoryFailed = false;
  private readonly mediaStreams = new Map<string, string[]>();
  private readonly previewTags = new Map<string,string>();
  private previewCameras = new Set<string>();
  private mediaFileCameras = new Set<string>();
  private timeLapsePhotoCameras = new Set<string>();
  private recordingCameras = new Set<string>();
  private recordingMetadataCameras = new Set<string>();
  private recordingPreviewCameras = new Set<string>();
  private diagnosticCameras = new Set<string>();
  private networkCameras = new Set<string>();
  private encodingCameras = new Set<string>();
  private firmwareCameras = new Set<string>();
  private clockCameras = new Set<string>();
  private displayCameras = new Set<string>();
  private userCameras = new Set<string>();
  private storageCameras = new Set<string>();
  private httpState?: boolean;
  cameraReadRetries?: number;
  private desiredRecovery?: AddressRecovery;
  private appliedRecovery?: AddressRecovery;
  private recoveryUpdate: Promise<void> = Promise.resolve();

  setAddressRecovery(settings: AddressRecovery) {
    this.desiredRecovery = settings;
    return this.applyAddressRecovery();
  }

  private applyAddressRecovery() {
    this.recoveryUpdate = this.recoveryUpdate.then(async () => {
      const desired = this.desiredRecovery, current = this.appliedRecovery;
      if (!desired || !current || sameRecovery(desired,current)) return;
      const response = await this.api({ path:'/settings/address-recovery', method:'PUT', data:desired, signal:AbortSignal.timeout(3000) });
      const applied = parseRecovery(record(await jsonResponse({response})));
      if (!response.ok || !applied || !sameRecovery(applied,desired)) throw new Error('Bridge rejected address recovery settings');
      this.appliedRecovery = applied;
    }).catch(() => { recordError({key:'BRIDGE_UNAVAILABLE', caller:'bridge::applyAddressRecovery', context:{bridge:this.config.id}}); });
    return this.recoveryUpdate;
  }

  private interruption?: BridgeInterruption;
  private coversCamera(source: EventSource, camera: string) {
    return source !== 'mqtt' || !this.config.mqtt?.cameraIds || this.config.mqtt.cameraIds.includes(camera);
  }

  private activeSource(camera?: string) {
    return this.priority.find(source => this.feeds.get(source)?.ready && (camera === undefined || this.coversCamera(source, camera)));
  }

  private get activeFeed() { return this.activeSource(); }
  cameraFeedReady(camera: string) { return this.activeSource(camera) !== undefined; }

  get feedReady() { return this.activeFeed !== undefined; }
  get feedGap() { return this.interruption; }

  get availableEventSources() { return availableEventSources({ config: this.config }); }
  get eventSources() { return [...this.priority]; }

  constructor(readonly config: BridgeConfig, sources: EventSource[]) {
    // A broker-only connection needs exact discovery seeds. HTTP and WS discover their own cameras.
    const scope = !config.http && !config.ws && !config.cameraIds.length ? config.mqtt?.cameraIds ?? [] : config.cameraIds;
    scope.forEach(id => this.allowed.add(id));

    if (config.http) this.http = { ...config.http, agent: dispatcher(config.http) };
    const secureSocket = config.ws ? config.ws.url.protocol === 'wss:' : config.http?.url.protocol === 'https:';
    const transports: Record<EventSource, Transport> = {
      ws: secureSocket ? 'WSS' : 'WS',
      mqtt: config.mqtt?.url.protocol === 'mqtts:' ? 'MQTT TLS' : 'MQTT',
      api: config.http?.url.protocol === 'https:' ? 'HTTPS' : 'HTTP'
    };
    for (const source of this.availableEventSources) {
      this.feeds.set(source, { transport: transports[source], cache: new Map(), pending: new Map() });
    }
    if (config.mqtt) this.broker = new BrokerChannel(
      config.mqtt, config.mqtt?.cameraIds ?? scope, config.commands === 'mqtt' || !!config.capture,
      this.channelChanges({ source: 'mqtt', feed: this.feeds.get('mqtt')! }), sources.includes('mqtt')
    );
    this.setEventSources(sources);
  }

  setEventSources(sources: EventSource[]) {
    if (this.priority.join(',') === sources.join(',')) return;
    const previous = this.activeFeed;
    this.priority = [...sources];
    const { config } = this;
    const ws = config.ws ?? (config.http && {
      url: at({ base: config.http.url, path: '/ws' }), token: config.http.token, ca: config.http.ca, rejectUnauthorized: config.http.rejectUnauthorized
    });
    if (ws && !config.ws) ws.url.protocol = ws.url.protocol === 'https:' ? 'wss:' : 'ws:';
    if (sources.includes('ws') && ws && !this.socket) {
      this.socket = new SocketChannel(ws, [...this.allowed], this.channelChanges({ source: 'ws', feed: this.feeds.get('ws')! }));
    }
    if (!sources.includes('ws') && this.socket) {
      this.socket.close();
      this.socket = undefined;
      this.feeds.get('ws')!.ready = false;
    }
    if (sources.includes('api') && this.http && !this.apiChannel) {
      this.apiChannel = new ApiChannel(this.http, [...this.allowed], this.channelChanges({ source: 'api', feed: this.feeds.get('api')! }));
    }
    if (!sources.includes('api') && this.apiChannel) {
      void this.apiChannel.close();
      this.apiChannel = undefined;
      this.feeds.get('api')!.ready = false;
    }
    this.broker?.setEvents(sources.includes('mqtt'));
    if (this.activeFeed) this.lastFeed = this.activeFeed;
    if (previous !== this.activeFeed) this.channel.emit('update', { kind: 'feed' });
  }

  private channelChanges({ source, feed }: { source: EventSource; feed: FeedState }): ChannelChanges {
    const bridgeSource = { bridge: this.config.label, transport: feed.transport };
    const updateBrokerTargets = () => {
      // Legacy bridges can disclose the exact camera IDs in their WebSocket snapshots.
      if (source !== 'mqtt' && !this.config.mqtt?.cameraIds && !this.inventoryIds && !this.allowed.size && !this.bridgeVersion.inventory) {
        this.broker?.setCameraIds([...feed.cache.keys()]);
      }
    };
    return {
      refresh: () => { feed.cache.clear(); feed.pending.clear(); },
      connected: (ready, failure) => {
        if (!ready && failure && (feed.ready !== false || feed.failure !== failure)) {
          const keys = { ws:'BRIDGE_WS_FEED_FAILED',mqtt:'BRIDGE_MQTT_FEED_FAILED',api:'BRIDGE_API_FEED_FAILED' } as const;
          recordError({ key:keys[source],caller:'bridge::feed',context:{ bridge:this.config.id,source,failure } });
        }
        feed.failure = ready ? undefined : failure;
        const previous = this.activeFeed;
        const changed = feed.ready !== ready;
        feed.ready = ready;
        if (ready) updateBrokerTargets();
        const active = this.activeFeed;
        if (active) {
          this.lastFeed = active;
          if (this.interruption) {
            this.channel.emit('update', {
              kind: 'gap', details: { ...this.interruption, recoveredAt: Date.now() }
            });
            this.interruption = undefined;
          }
        } else if (failure && (previous || [...this.feeds.values()].every(item => item.ready === false))
          && (this.interruption?.failure !== failure || this.interruption.transport !== feed.transport)) {
          this.interruption = {
            id: this.interruption?.id ?? randomUUID(), detectedAt: this.interruption?.detectedAt ?? Date.now(),
            cause: 'bridge-connection', ...bridgeSource, failure
          };
          this.channel.emit('update', { kind: 'gap', details: this.interruption });
        }
        const partialFallback = active === 'mqtt' && source !== 'mqtt' && this.config.mqtt?.cameraIds !== undefined;
        if (previous !== active || (active === source && ready) || (changed && partialFallback)) this.channel.emit('update', { kind: 'feed' });
      },
      gap: () => {
        if (this.activeFeed !== source && !this.ids().some(camera => this.activeSource(camera) === source)) return;
        recordError({ key:'BRIDGE_FEED_GAP',caller:'bridge::feed',context:{ bridge:this.config.id,source } });
        this.channel.emit('update', {
          kind: 'gap', details: { id: randomUUID(), detectedAt: Date.now(), cause: 'bridge-backlog', ...bridgeSource }
        });
      },
      snapshot: (message) => {
        const { camera_id: camera, topic } = message;
        if (typeof camera !== 'string' || !this.inScope(camera) || typeof topic !== 'string'
          || !/^(availability|info|capabilities|rules|state\/[a-zA-Z0-9_:-]{1,96})$/.test(topic)) return;
        const payload = record(message.payload);
        const identity = payload.stable_id === undefined ? camera : payload.stable_id;
        if (typeof identity !== 'string' || !segment.test(identity)) return;
        // A restarted bridge may publish its retained snapshots before HTTP inventory confirms a new identity.
        const pending = this.inventoryIds !== undefined && this.inventoryIds.get(camera) !== identity;
        const cache = pending ? feed.pending : feed.cache;
        let topics = cache.get(camera);
        if (topics?.size && topics.values().next().value?.stable_id !== payload.stable_id) topics.clear();

        if (!topics) {
          if (cache.size >= 128) return;
          topics = new Map();
          cache.set(camera, topics);
          if (!pending && feed.ready) updateBrokerTargets();
        }
        if (!topics.has(topic) && topics.size >= 256) return;
        topics.set(topic, payload);
        if (pending) {
          void this.scanInventory().catch(() => {});
          return;
        }
        if (topic === 'availability' && this.communication(camera) && this.disabled(camera) !== (payload.reason === 'disabled')) {
          void this.scanInventory().catch(()=>{});
        }
        if (topic === 'state/preview' && (source === 'ws' || source === 'mqtt')) {
          const { etag } = record(record(message.payload).preview);
          if (typeof etag === 'string' && /^"[a-f0-9]{64}"$/.test(etag) && this.previewTags.get(camera) !== etag) {
            this.previewTags.set(camera,etag);
            this.channel.emit('update', { kind: 'preview', camera, etag });
          }
          return;
        }
        if (this.activeSource(camera) === source) this.channel.emit('update', { kind: 'snapshot', camera, topic });
      },
      event: (payload) => {
        const { camera_id: camera, type: topic } = payload;
        if (typeof camera !== 'string' || this.activeSource(camera) !== source || !this.includes(camera) || typeof topic !== 'string' || !this.matchesIdentity(camera, payload)) return;
        if ((payload.stable_id ?? camera) !== this.wireId(camera)) return;
        const now = Date.now();
        if (typeof payload.received_at === 'string') {
          const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('base64url');
          const delivered = this.recent.get(fingerprint);
          // Multiple feeds can deliver the same bridge event on opposite sides of a failover.
          if (delivered && delivered.source !== source && delivered.expires > now) return;
          this.recent.delete(fingerprint);
          this.recent.set(fingerprint, { source, expires: now + 10_000 });
          if (this.recent.size > 512) this.recent.delete(this.recent.keys().next().value!);
        }
        this.channel.emit('update', {
          kind: 'event', camera, topic, entry: { id: randomUUID(), observedAt: now, event: eventData({ raw: payload }) }
        });
      }
    };
  }

  private cameraTopics(camera: string) {
    const live = this.activeSource(camera);
    const previous = this.lastFeed && this.coversCamera(this.lastFeed, camera) ? this.lastFeed : undefined;
    const source = live ?? previous ?? this.priority.find(item => this.coversCamera(item, camera) && this.feeds.get(item)?.cache.has(camera));
    return source ? this.feeds.get(source)?.cache.get(camera) : undefined;
  }

  private inScope(camera: string) {
    return segment.test(camera) && (this.allowed.size === 0 || this.allowed.has(camera));
  }

  includes(camera: string) {
    return this.inScope(camera) && (!this.inventoryIds || this.inventoryIds.has(camera));
  }

  ids() {
    if (this.inventoryIds) return [...this.inventoryIds.keys()];
    if (this.allowed.size) return [...this.allowed];
    const reported = new Set(this.priority.flatMap(source => [...(this.feeds.get(source)?.cache.keys() ?? [])]));
    return [...reported].filter(camera => this.cameraTopics(camera));
  }

  private matchesIdentity(camera: string, payload: Envelope) {
    if (payload.stable_id === null) return false;
    const identity = payload.stable_id ?? camera;
    if (typeof identity !== 'string' || !segment.test(identity)) return false;
    if (this.inventoryIds?.has(camera) && this.inventoryIds.get(camera) !== identity) {
      void this.scanInventory().catch(() => {});
      return false;
    }
    return true;
  }

  private wireId(camera: string): string | undefined {
    if (!this.includes(camera)) return;
    if (this.inventoryIds) return this.inventoryIds.get(camera);
    const first = this.state(camera).values().next().value;
    if (first?.stable_id === null) return;
    if (typeof first?.stable_id === 'string') return first.stable_id;
    if (this.http && (this.httpState === undefined || this.bridgeVersion.inventory)) return;
    return camera;
  }

  hardware(camera: string): { value: string; source: string; previous: string; serial?: string } | undefined {
    const wire = this.wireId(camera);
    if (!wire) return;
    const entry = this.hardwareInventory.get(camera);
    const snapshot = this.state(camera).get('info');
    const source = entry?.source ?? snapshot?.identity_source;
    if (source === 'uid' || source === 'serial' || source === 'mac') return { value: wire, source, previous: entry?.previous ?? camera, serial: entry?.serial };
    // Pin existing installations before their bridge is upgraded. Its old wire guard still expects the alias.
    for (const section of ['onvif','baichuan']) {
      const raw = record(snapshot?.[section]).serial_number;
      if (typeof raw !== 'string' || /^\d+$/.test(raw.trim())) continue;
      const value = raw.trim().toUpperCase();
      if (segment.test(value) && !/^(UNKNOWN|NONE|NULL|DEFAULT|NA|12345678|01234567|00000001|0+|F+)$/.test(value)) {
        return { value, source: 'serial', previous: wire };
      }
    }
  }

  stableId(camera: string) {
    return this.hardware(camera)?.value ?? this.wireId(camera);
  }

  // SQLite/PostgreSQL and event history keep the stable ID. Only bridge traffic uses the current route.
  remoteId(stable: string): string | undefined {
    const matches = this.ids().filter(camera => this.stableId(camera) === stable);
    return matches.length === 1 ? matches[0] : undefined;
  }

  observe(listener: (update: BridgeUpdate) => void) {
    this.channel.on('update', listener);
    return () => this.channel.off('update', listener);
  }

  state(camera: string) {
    return this.cameraTopics(camera) ?? new Map<string, Envelope>();
  }

  async command({ camera, stableId, id, command, correlation, capture = false }: {
    camera: string; stableId: string; id: string; command: Envelope; correlation: string; capture?: boolean
  }) {
    this.requireIdentity(camera,stableId);
    if (this.disabled(camera)) throw new Failure('CAMERA_DISABLED',423);
    const wire = this.wireId(camera);
    const route = capture ? this.config.capture : this.config.commands;
    if (route === 'mqtt' && this.broker) {
      const supportsIdentity = this.inventoryIdentitySupport || typeof this.state(camera).values().next().value?.stable_id === 'string';
      return this.broker.request({ camera, id, command, snapshot: capture, stableId: supportsIdentity ? wire : undefined });
    }
    if (route !== 'http' || !this.http) throw new Failure('UNSUPPORTED', 422);
    try {
      const response = await request({
        link: this.http, path: '/api/cameras/' + camera + '/command/exec', stableId: wire, method: 'POST', data: { id, command },
        correlation, signal: AbortSignal.timeout(23_000)
      });
      const reply = record(await jsonResponse({ response }));
      if (reply.id !== id || typeof reply.ok !== 'boolean') {
        if ([401, 403, 404].includes(response.status)) throw new Failure('BRIDGE_UNAVAILABLE', 502);
        throw new Failure('OUTCOME_UNKNOWN', 502, 'unknown');
      }
      return reply;
    } catch (error) {
      if (error instanceof Failure && error.key === 'BRIDGE_UNAVAILABLE') throw error;
      throw new Failure('OUTCOME_UNKNOWN', 504, 'unknown');
    }
  }

  async callbacks(input: (
    | { action: 'list' }
    | { action: 'add' | 'update'; callback: { id: string; url: string; cameras: string[]; events: string[] } }
    | { action: 'remove'; id: string }
  ) & { correlation: string }) {
    if (!this.config.callbacks || !this.has('callbacks')) throw new Failure('UNSUPPORTED', 422);
    const request: Parameters<Bridge['api']>[0] = { path: '/callbacks', correlation: input.correlation };
    switch (input.action) {
      case 'list': break;
      case 'add':
        request.method = 'POST';
        request.data = input.callback;
        break;
      case 'update':
        request.path += '/' + input.callback.id;
        request.method = 'PUT';
        request.data = input.callback;
        break;
      case 'remove':
        request.path += '/' + input.id;
        request.method = 'DELETE';
        break;
    }
    try {
      const response = await this.api(request);
      const payload = record(await jsonResponse({ response }));
      if (typeof payload.ok === 'boolean') return payload;
    } catch (error) {
      if (error instanceof Failure) throw error;
    }
    if (input.action === 'list') throw new Failure('BRIDGE_UNAVAILABLE', 502);
    throw new Failure('OUTCOME_UNKNOWN', 502, 'unknown');
  }

  has(feature: 'v1' | 'terminate' | 'detectionZones' | 'media' | 'enrollment' | 'callbacks' | 'rtspSettings' | 'deviceOptions' | 'ftpDestination' | 'privacyMaskEditing' | 'talk') {
    return this.bridgeVersion[feature];
  }

  canCommand(camera: string) {
    return this.config.commands === 'http' || (this.config.commands === 'mqtt' && !!this.broker?.includes(camera));
  }

  canCapture(camera: string) {
    return this.config.capture === 'mqtt' && Boolean(this.broker?.includes(camera))
      && Boolean(this.state(camera).get('capabilities')?.baichuan);
  }

  streams(camera: string) {
    return this.has('media') ? this.mediaStreams.get(camera) ?? [] : [];
  }

  hasEncoding(camera: string) { return this.has('v1') && this.encodingCameras.has(camera); }
  hasFirmware(camera: string) { return this.has('v1') && this.firmwareCameras.has(camera); }
  hasClock(camera: string) { return this.has('v1') && this.clockCameras.has(camera); }
  hasDisplay(camera: string) { return this.has('v1') && this.displayCameras.has(camera); }
  hasDiagnostics(camera: string) { return this.has('v1') && this.diagnosticCameras.has(camera); }
  hasNetwork(camera: string) { return this.has('v1') && this.networkCameras.has(camera); }
  hasUsers(camera: string) { return this.has('v1') && this.userCameras.has(camera); }

  supportsSetting(group: SettingsGroup) { return this.bridgeVersion.settings?.includes(group); }

  hasStorage(camera: string) { return this.has("v1") && this.storageCameras.has(camera); }

  hasMediaFiles(camera:string) { return this.has('v1') && this.mediaFileCameras.has(camera); }
  hasTimeLapsePhotos(camera: string) { return this.has('v1') && this.timeLapsePhotoCameras.has(camera); }

  hasRecordingMetadata(camera: string) { return this.hasRecordings(camera) && this.recordingMetadataCameras.has(camera); }

  hasRecordingPreview(camera: string) { return this.has('v1') && this.recordingPreviewCameras.has(camera); }

  hasRecordings(camera: string) {
    return this.has('v1') && this.recordingCameras.has(camera);
  }

  previewPush(camera: string) {
    return this.hasPreview(camera) && this.bridgeVersion.previewNotifications
      && this.priority.some(source => (source === 'ws' || source === 'mqtt') && this.coversCamera(source, camera) && this.feeds.get(source)?.ready);
  }

  previewState(camera: string) {
    if (!this.http) return 'unavailable';
    if (!this.has('v1')) {
      if (this.httpState === undefined) return 'unknown';
      return this.httpState ? 'unsupported' : 'offline';
    }
    return this.previewCameras.has(camera) ? 'configured' : 'unconfigured';
  }
  hasPreview(camera: string) {
    return this.has('v1') && this.previewCameras.has(camera);
  }

  async api({ path, search, stableId, data, correlation, ifNoneMatch, range, signal, method = data === undefined ? 'GET' : 'POST' }: {
    path: string; search?: string; stableId?: string; data?: unknown; correlation?: string;
    ifNoneMatch?: string; range?: string; signal?: AbortSignal; method?: string
  }) {
    const link = this.http;
    if (!link) throw new Failure('UNSUPPORTED', 422);
    const camera = path.startsWith('/cameras/') ? path.split('/')[2] : undefined;
    const localSwitch = camera && method === 'PUT' && path === '/cameras/'+camera+'/communication';
    if (camera && localSwitch) {
      if (!stableId || this.communicationRoute(stableId) !== camera) throw new Failure('CAMERA_UNKNOWN',409);
    } else if (camera) {
      this.requireIdentity(camera,stableId);
      if (this.disabled(camera)) throw new Failure('CAMERA_DISABLED',423);
    }
    try {
      return await request({
        link, path: '/api' + path, search, stableId: camera && !localSwitch ? this.wireId(camera) : stableId, method,
        data, correlation, ifNoneMatch, range, signal: signal ?? AbortSignal.timeout(18_000)
      });
    } catch {
      if (method === 'GET' || method === 'HEAD') throw new Failure('BRIDGE_UNAVAILABLE', 502);
      throw new Failure('OUTCOME_UNKNOWN', 502, 'unknown');
    }
  }

  upstream(): Upstream {
    const connections: UpstreamConnection[] = [];
    const state = ({ connected }: { connected?: boolean }): ConnectionState => {
      if (connected === undefined) return 'checking';
      return connected ? 'online' : 'offline';
    };
    const { config } = this;

    if (config.http) {
      const uses: UpstreamConnection['uses'] = ['api'];
      if (config.commands === 'http') uses.push('commands');
      if (config.callbacks && this.has('callbacks')) uses.push('callbacks');
      connections.push({
        id: 'http', transport: config.http.url.protocol === 'https:' ? 'HTTPS' : 'HTTP',
        uses, state: state({ connected: this.httpState })
      });
    }
    const eventRole = ({ source }: { source: EventSource }): UpstreamConnection['feed'] => {
      if (this.priority.length < 2 || !this.priority.includes(source) || !this.feeds.get(source)?.ready) return undefined;
      return this.activeFeed === source ? 'active' : 'standby';
    };
    const socket = this.feeds.get('ws');
    if (socket && this.priority.includes('ws')) {
      connections.push({
        id: 'ws', transport: socket.transport, uses: ['events'],
        state: state({ connected: socket.ready }), feed: eventRole({ source: 'ws' })
      });
    }
    const api = this.feeds.get('api');
    if (api && this.priority.includes('api')) connections.push({
      id: 'api', transport: api.transport, uses: ['events'],
      state: state({ connected: api.ready }), feed: eventRole({ source: 'api' })
    });
    const uses: UpstreamConnection['uses'] = [];
    if (this.priority.includes('mqtt')) uses.push('events');
    if (config.commands === 'mqtt') uses.push('commands');
    if (config.capture) uses.push('capture');
    if (!uses.length) uses.push('connectivity');
    if (config.mqtt && this.broker) connections.push({
      id: 'mqtt', transport: config.mqtt.url.protocol === 'mqtts:' ? 'MQTT TLS' : 'MQTT',
      uses, state: state({ connected: this.broker?.ready }), feed: eventRole({ source: 'mqtt' })
    });
    return { id: config.id, label: config.label, connections };
  }

  scanInventory() {
    if (!this.bridgeVersion.inventory) return Promise.resolve(false);
    this.scanning ??= this.api({ path: '/inventory', signal: AbortSignal.timeout(2000) }).then(async response => {
      const inventory = record(await jsonResponse({ response })).cameras;
      if (!response.ok || !Array.isArray(inventory)) throw new Failure('BRIDGE_UNAVAILABLE', 502);
      const cameras = inventory.map(record).filter((item): item is Envelope & { id: string } => (
        typeof item.id === 'string' && this.inScope(item.id)
      )).slice(0, 128);
      const ids = new Map<string,string>();
      const names = new Map<string,string>();
      const hardware = new Map<string,{ source: string; previous: string; serial?: string }>();
      const unresolved = new Map<string, { stable: string; name: string }>();
      for (const camera of cameras) {
        const name = displayText(camera.displayName);
        if ('identitySource' in camera) {
          if (camera.stableId === null) {
            // Keep the last verified name for the roster only. The route stays out of ids() and remoteId().
            const previous = this.unresolved.get(camera.id);
            const saved = typeof camera.lastKnownStableId === 'string' && segment.test(camera.lastKnownStableId) ? camera.lastKnownStableId : undefined;
            const stable = this.hardwareInventory.has(camera.id) ? this.inventoryIds?.get(camera.id) : previous?.stable ?? saved;
            if (camera.active !== false && stable) {
              if (name) names.set(stable,name);
              unresolved.set(camera.id, { stable, name: name ?? previous?.name ?? information({ state: this.state(camera.id) }).name ?? camera.id });
            }
            continue;
          }
          if (camera.identitySource === 'uid' && (typeof camera.stableId !== 'string' || !/^[A-Z0-9]{8,40}$/.test(camera.stableId))) throw new Failure('BRIDGE_UNAVAILABLE',502);
          if (camera.identitySource !== 'uid' && camera.identitySource !== 'serial' && camera.identitySource !== 'mac') throw new Failure('BRIDGE_UNAVAILABLE',502);
          hardware.set(camera.id, { source: camera.identitySource,
            serial: typeof camera.hardwareSerial === 'string' && segment.test(camera.hardwareSerial) ? camera.hardwareSerial : undefined,
            previous: typeof camera.previousId === 'string' && segment.test(camera.previousId) ? camera.previousId : camera.id });
        }
        const stable = camera.stableId ?? camera.id;
        if (typeof stable !== 'string' || !segment.test(stable) || ids.has(camera.id)) throw new Failure('BRIDGE_UNAVAILABLE',502);
        ids.set(camera.id,stable);
        if (name) names.set(stable,name);
      }
      if (new Set(ids.values()).size !== ids.size) throw new Failure('BRIDGE_UNAVAILABLE',502);
      const active = new Set(cameras.filter(camera => camera.active !== false).map(camera => camera.id));
      const mqttIds = this.config.mqtt?.cameraIds?.filter(id => active.has(id)) ?? [...active];
      let restored = false;
      for (const { cache, pending } of this.feeds.values()) {
        for (const [id, topics] of cache) {
          const identity = topics.values().next().value?.stable_id ?? id;
          if (!active.has(id) || ids.get(id) !== identity) {
            cache.delete(id);
            this.previewTags.delete(id);
          }
        }
        for (const [id, topics] of pending) {
          const identity = topics.values().next().value?.stable_id ?? id;
          if (active.has(id) && ids.get(id) === identity) {
            cache.set(id, new Map([...topics, ...(cache.get(id) ?? [])]));
            pending.delete(id);
            restored = true;
          } else if (!active.has(id) && this.inventoryIds?.has(id)) {
            pending.delete(id);
          }
        }
      }
      const communication = new Map<string,Communication>();
      for (const camera of cameras) {
        const parsed = communicationState.safeParse(camera.communication);
        if (parsed.success && active.has(camera.id)) communication.set(camera.id,parsed.data);
      }
      const communicationChanged = communication.size !== this.communicationStates.size || [...communication].some(([route, value]) => {
        const old = this.communication(route);
        return value.disabled !== old?.disabled || value.disabledUntil !== old.disabledUntil;
      });
      this.communicationStates = communication;
      const previous = this.inventoryIds;
      const namesChanged = names.size !== this.displayNames.size || [...names].some(([id,name]) => this.displayNames.get(id) !== name);
      this.displayNames = names;
      const pendingChanged = unresolved.size !== this.unresolved.size || [...unresolved].some(([route, item]) => this.unresolved.get(route)?.stable !== item.stable);
      const offlineRoutes = new Set(cameras.filter(c => c.active !== false && c.stableId === null && c.online === false).map(c => c.id));
      const offlineChanged = offlineRoutes.size !== this.offlineRoutes.size || [...offlineRoutes].some(id => !this.offlineRoutes.has(id));
      this.offlineRoutes = offlineRoutes;
      this.unverifiedRoutes = new Set(cameras.filter(camera => camera.active !== false && camera.stableId === null).map(camera => camera.id));
      this.unresolved = unresolved;
      this.inventoryFailed = false;
      this.hardwareInventory = hardware;
      this.inventoryIds = ids;
      this.inventoryIdentitySupport = cameras.some(camera => typeof camera.stableId === 'string');
      const topicsChanged = this.broker?.setCameraIds(mqttIds);
      if (restored || topicsChanged || communicationChanged || namesChanged || pendingChanged || offlineChanged || !previous || ids.size !== previous.size || [...ids].some(([id, stable]) => previous.get(id) !== stable)) {
        this.channel.emit('update', { kind: 'feed' });
      }
      return true;
    }).catch(error => {
      if (!this.inventoryFailed) recordError({ key:'BRIDGE_INVENTORY_FAILED',caller:'bridge::inventory',context:{ bridge:this.config.id } });
      this.inventoryFailed = true;
      throw error;
    }).finally(() => { this.scanning = undefined; });
    return this.scanning;
  }

  async refreshInventory() {
    if (this.http) {
      await this.check();
      if (await this.scanInventory()) return;
    }
    if (!this.feedReady) throw new Failure('BRIDGE_UNAVAILABLE', 502);
    if (this.socket?.ready) await this.socket.refreshSnapshots();
  }

  private updateContract(contract: Envelope) {
    const previous = JSON.stringify([this.bridgeVersion, [...this.diagnosticCameras], [...this.mediaStreams], [...this.previewCameras], [...this.recordingCameras], [...this.recordingPreviewCameras], [...this.recordingMetadataCameras], [...this.storageCameras], [...this.timeLapsePhotoCameras], [...this.mediaFileCameras], [...this.userCameras], [...this.networkCameras], [...this.displayCameras], [...this.clockCameras], [...this.firmwareCameras], [...this.encodingCameras]]);
    const ok = contract.version === 1;
    this.appliedRecovery = ok ? parseRecovery(record(contract.addressRecovery)) : undefined;
    const retries = contract.cameraReadRetries;
    this.cameraReadRetries = ok && typeof retries === 'number' && Number.isInteger(retries) && retries >= 0 && retries <= maxCameraReadRetries ? retries : undefined;
    const reportedSettings = contract.settings;
    this.bridgeVersion.settings = ok ? settingsGroups.filter(group => Array.isArray(reportedSettings) && reportedSettings.includes(group)) : undefined;
    this.bridgeVersion.v1 = ok;
    this.bridgeVersion.terminate = ok && contract.terminate === true && contract.terminationOptions === true;
    this.bridgeVersion.previewNotifications = ok && contract.previewNotifications === true;
    this.bridgeVersion.inventory = ok && contract.inventory === true;
    this.bridgeVersion.media = ok && this.config.http?.relay === true && contract.media === true;
    this.bridgeVersion.enrollment = ok && contract.enrollment === true;
    this.bridgeVersion.talk = ok && contract.talk === true;
    this.bridgeVersion.detectionZones = ok && contract.detectionZones === true;
    this.bridgeVersion.privacyMaskEditing = ok && contract.privacyMaskEditing === true;
    this.bridgeVersion.ftpDestination = ok && contract.ftpDestination === true;
    this.bridgeVersion.deviceOptions = ok && contract.deviceOptions === true;
    this.bridgeVersion.rtspSettings = ok && contract.rtspSettings === true;
    this.bridgeVersion.callbacks = ok && contract.callbacks === true;
    this.mediaStreams.clear();
    if (this.bridgeVersion.media) {
      for (const [camera, streams] of Object.entries(record(contract.mediaCameras))) {
        if (this.inScope(camera) && Array.isArray(streams)) {
          this.mediaStreams.set(camera, streams.filter(isLiveStream));
        }
      }
    }
    this.recordingMetadataCameras = new Set(ok && Array.isArray(contract.recordingMetadataCameras)
      ? contract.recordingMetadataCameras.slice(0,128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    this.mediaFileCameras = new Set(ok && Array.isArray(contract.mediaFileCameras)
      ? contract.mediaFileCameras.slice(0,128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    this.timeLapsePhotoCameras = new Set(ok && Array.isArray(contract.timeLapsePhotoCameras)
      ? contract.timeLapsePhotoCameras.slice(0,128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    this.recordingPreviewCameras = new Set(ok && Array.isArray(contract.recordingPreviewCameras)
      ? contract.recordingPreviewCameras.slice(0,128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    this.recordingCameras = new Set(ok && Array.isArray(contract.recordingsCameras)
      ? contract.recordingsCameras.slice(0,128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    this.encodingCameras = new Set(ok && Array.isArray(contract.encodingCameras)
      ? contract.encodingCameras.slice(0,128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    this.firmwareCameras = new Set(ok && Array.isArray(contract.firmwareCameras)
      ? contract.firmwareCameras.slice(0,128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    this.clockCameras = new Set(ok && Array.isArray(contract.clockCameras)
      ? contract.clockCameras.slice(0,128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    this.displayCameras = new Set(ok && Array.isArray(contract.displayCameras)
      ? contract.displayCameras.slice(0,128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    this.diagnosticCameras = new Set(ok && Array.isArray(contract.diagnosticCameras)
      ? contract.diagnosticCameras.slice(0,128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    this.networkCameras = new Set(ok && Array.isArray(contract.networkCameras)
      ? contract.networkCameras.slice(0,128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    this.userCameras = new Set(ok && Array.isArray(contract.userCameras)
      ? contract.userCameras.slice(0,128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    const storage = Array.isArray(contract.storageCameras) ? contract.storageCameras : contract.recordingsCameras;
    this.storageCameras = new Set(ok && Array.isArray(storage)
      ? storage.slice(0,128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    this.previewCameras = new Set(ok && Array.isArray(contract.previewCameras) ? contract.previewCameras
      .slice(0, 128).filter((camera): camera is string => typeof camera === 'string' && this.inScope(camera)) : []);
    if (previous !== JSON.stringify([this.bridgeVersion, [...this.diagnosticCameras], [...this.mediaStreams], [...this.previewCameras], [...this.recordingCameras], [...this.recordingPreviewCameras], [...this.recordingMetadataCameras], [...this.storageCameras], [...this.timeLapsePhotoCameras], [...this.mediaFileCameras], [...this.userCameras], [...this.networkCameras], [...this.displayCameras], [...this.clockCameras], [...this.firmwareCameras], [...this.encodingCameras]])) this.channel.emit('update', { kind: 'feed' });
    return ok;
  }

  private async checkHttp(link: Link) {
    try {
      const response = await this.api({ path: '/contract', signal: AbortSignal.timeout(2000) });
      if (response.ok) {
        const ready = this.updateContract(record(await jsonResponse({ response })));
        if (ready) await this.applyAddressRecovery();
        const desired = this.config.cameraReadRetries;
        if (ready && this.cameraReadRetries !== undefined && desired !== undefined && desired !== this.cameraReadRetries) {
          try {
            const applied = await this.api({ path: '/settings/camera-read-retries', method: 'PUT', data: {retries:desired}, signal: AbortSignal.timeout(3000) });
            const result = record(await jsonResponse({response:applied}));
            if (!applied.ok || result.retries !== desired) throw new Error('Camera read retry setting was not accepted');
            this.cameraReadRetries = desired;
          } catch {
            recordError({key:'BRIDGE_UNAVAILABLE', caller:'bridge::applyReadRetries', context:{bridge:this.config.id, retries:desired}});
          }
        }
        return ready;
      }
      await response.body?.cancel();
      if (response.status < 500 && response.status !== 429 && response.status !== 408) this.updateContract({});
      if (response.status !== 404) return false;
      // Older bridges can serve commands and exact MQTT topics without inventory discovery.
      const probe = await request({ link, path: '/livez', signal: AbortSignal.timeout(2000) });
      await probe.body?.cancel();
      return probe.ok;
    } catch {
      // A transport failure provides no new evidence about the bridge's supported APIs.
      return false;
    }
  }

  async check() {
    if (this.http) {
      const ready = await this.checkHttp(this.http);
      if (!ready && this.httpState !== false) recordError({ key:'BRIDGE_HTTP_CHECK_FAILED',caller:'bridge::check',context:{ bridge:this.config.id } });
      if (this.httpState !== ready) {
        this.httpState = ready;
        this.channel.emit('update', { kind: 'feed' });
      }
    }
    const knownInventory = this.inventoryIds !== undefined || this.ids().length > 0 || this.socket?.ready;
    return this.httpState !== false && !!knownInventory && this.feedReady && (this.config.commands !== 'mqtt' || this.broker?.ready === true);
  }

  async close() {
    this.socket?.close();
    await Promise.all([this.apiChannel?.close(), this.broker?.close(), this.http?.agent.destroy()]);
  }
}

const rejectedBeforeWrite = new Set([
  'API_CAMERA_IDENTITY_CHANGED', 'CONTROL_ID_CONFLICT', 'CONTROL_VALIDATION_FAILED', 'CONTROL_TRANSPORT_DISABLED', 'CONTROL_QUEUE_UNAVAILABLE',
  'CONTROL_CAPABILITIES_UNAVAILABLE', 'CONTROL_UNSUPPORTED', 'CONTROL_SETTING_UNSUPPORTED',
  'PTZ_CAPABILITIES_UNAVAILABLE', 'PTZ_UNSUPPORTED', 'PTZ_TRANSPORT_DISABLED', 'PTZ_SPEED_UNSUPPORTED',
  'PTZ_ZOOM_OUT_OF_RANGE', 'PTZ_PRESET_UNKNOWN', 'PTZ_REQUEST_EXPIRED', 'PTZ_QUEUED_MOVE_CANCELLED', 'PTZ_MOVE_CANCELLED',
  'CALLBACK_CONFIG_INVALID', 'CALLBACK_UPDATE_MISSING', 'CALLBACK_REMOVE_MISSING',
  'CALLBACK_CONFIG_CHANGED', 'CALLBACK_DESTINATION_DENIED', 'API_SCOPE_DENIED'
]);

export const result = ({ reply, write }: { reply: Envelope; write: boolean }): ActionResult => {
  const bridgeCorrelationId = typeof reply.correlation_id === 'string' && correlationPattern.test(reply.correlation_id)
    ? reply.correlation_id : undefined;
  if (reply.ok !== true) {
    if (reply.errorKey === 'SNAPSHOT_CAPTURE_BUSY') return {outcome:'rejected',reason:'SNAPSHOT_CAPTURE_BUSY',bridgeCorrelationId};
    if (reply.errorKey === 'CONTROL_TIME_LAPSE_REJECTED') {
      const status = reply.cameraStatus;
      return {outcome:'rejected', reason:'CAMERA_TIME_LAPSE_REJECTED', bridgeCorrelationId,
        ...(typeof status === 'number' && Number.isInteger(status) && status >= 0 && status <= 65535 && {cameraStatus:status})};
    }
    const known = !write || (typeof reply.errorKey === 'string' && rejectedBeforeWrite.has(reply.errorKey));
    return {
      outcome: known ? 'rejected' : 'unknown', bridgeCorrelationId,
      reason: known ? 'COMMAND_REJECTED' : 'OUTCOME_UNKNOWN'
    };
  }
  return { outcome: reply.verified === false ? 'unverified' : 'confirmed', bridgeCorrelationId, reason: undefined };
};
