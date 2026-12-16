import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { z as schema } from 'zod';
import { Bridge } from './bridge.js';
import { mergeBridgeCredentials } from './bridge-configuration.js';
import { availableEventSources, bridgeSchema, eventSourcesSchema, type BridgeConfig, type Config } from './config.js';
import type { EventSource } from '../shared/events.js';
import { camerasFor, type Account, type CameraRef, type Sql } from './db.js';
import { Auth } from './auth.js';
import { Operations } from './operations.js';
import { Failure, recordError } from './errors.js';
import { available, capabilities, information } from './cameras.js';
import type { Permission } from '../shared/access.js';
import { defaultInventoryIntervalSeconds, type InventoryState } from '../shared/upstreams.js';
import { EventHistory } from './event-history.js';
import { CameraDiagnostics } from './diagnostics.js';
import { appearanceOverrides, defaultAppearance } from '../shared/appearance.js';

export const uuid = schema.uuid({ version: 'v4' });
export const shortLabel = schema.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/);
export const username = schema.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_.-]{2,63}$/);
export const password = schema.string().min(12).max(512);
export const input = <T extends z.ZodType>({ schema, value }: { schema: T; value: unknown }): z.infer<T> => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Failure('BAD_INPUT', 400);
  return parsed.data;
};

export class Runtime {
  readonly bridges: Map<string, Bridge>;
  readonly auth: Auth;
  readonly ops: Operations;
  readonly history: EventHistory;
  readonly diagnostics: CameraDiagnostics;
  private readonly historyKeys = new Map<string,string>();
  private readonly eventObservers = new Map<string, () => void>();
  private readonly bridgeChanges = new EventEmitter().setMaxListeners(0);
  private checking?: Promise<boolean>;
  private monitor?: ReturnType<typeof setInterval>;
  private inventoryInterval = defaultInventoryIntervalSeconds;
  private inventoryTask?: Promise<void>;
  private inventoryUpdates = Promise.resolve();
  private bridgeUpdates = Promise.resolve();
  private closing = false;

  constructor(readonly config: Config, readonly sql: Sql) {
    this.bridges = new Map();
    this.auth = new Auth(config, sql);
    this.ops = new Operations(sql);
    this.history = new EventHistory(config.eventHistory, sql);
    this.diagnostics = new CameraDiagnostics(this);
  }

  async start() {
    await this.history.start();
    const configurations = new Map(this.config.bridges.map(config => [config.id,config]));
    const overrides = await this.sql.query<{ id: string; connection_config: string }>(
      'SELECT id,connection_config FROM bridges WHERE connection_config IS NOT NULL'
    );
    for (const row of overrides) {
      const saved = JSON.parse(row.connection_config);
      const config = bridgeSchema.parse(saved);
      configurations.set(row.id, config);
      if (saved.http && Object.hasOwn(saved.http, 'adminToken')) {
        delete saved.http.adminToken;
        await this.sql.query('UPDATE bridges SET connection_config=$1 WHERE id=$2 AND connection_config=$3',
          JSON.stringify(saved), row.id, row.connection_config);
      }
    }
    if (configurations.size > 32) throw new Failure('BAD_INPUT',400);
    for (const config of configurations.values()) {
      const sources = await this.sql.transaction(async query => {
        const initial = JSON.stringify(config.events ?? availableEventSources({config}));
        await query('INSERT INTO bridges(id,event_sources) VALUES ($1,$2) ON CONFLICT DO NOTHING',config.id,initial);
        await query('UPDATE bridges SET event_sources=$1 WHERE id=$2 AND event_sources IS NULL',initial,config.id);
        const [row] = await query<{event_sources:string}>('SELECT event_sources FROM bridges WHERE id=$1',config.id);
        const available = availableEventSources({config});
        const preferred = eventSourcesSchema.parse(JSON.parse(row.event_sources)).filter(source => available.includes(source));
        const selected = preferred.length ? preferred : available;
        if (JSON.stringify(selected) !== row.event_sources) {
          await query('UPDATE bridges SET event_sources=$1 WHERE id=$2',JSON.stringify(selected),config.id);
        }
        return selected;
      });
      const bridge = new Bridge(config,sources);
      const id = config.id;
      this.bridges.set(id, bridge);
      this.followBridge(bridge);
    }
    await this.sync();
    await this.refreshAddressRecovery();
    const { inventoryIntervalSeconds } = await this.settings();
    this.scheduleInventory({ seconds: inventoryIntervalSeconds });
    this.pollInventory();
  }

  private followBridge(bridge: Bridge) {
    const id = bridge.config.id;
    this.eventObservers.get(id)?.();
    this.eventObservers.set(id, bridge.observe(update => {
      if (update.kind === 'preview') return;
      if (update.kind !== 'event') return;
      const stable = bridge.stableId(update.camera);
      if (!stable || bridge.remoteId(stable) !== update.camera) return;
      const key = id + '/' + stable;
      const add = () => {
        const storage = this.historyKeys.get(key);
        if (storage) this.history.add({ camera: id + '/' + storage, entry: update.entry });
      };
      if (this.historyKeys.has(key)) add();
      else void this.sync().then(add).catch(() => recordError({key:'INTERNAL', caller:'runtime::inventory'}));
    }));
  }

  observeBridgeChanges(listener: (id: string) => void) {
    this.bridgeChanges.on('change',listener);
    return () => this.bridgeChanges.off('change',listener);
  }

  private updateBridges<T>(work: () => Promise<T>) {
    const pending = this.bridgeUpdates.then(work);
    this.bridgeUpdates = pending.then(() => {}, () => {});
    return pending;
  }

  private async installBridge(config: BridgeConfig, sources: EventSource[]) {
    const previous = this.bridges.get(config.id);
    const bridge = new Bridge(config,sources);
    this.bridges.set(config.id,bridge);
    this.followBridge(bridge);
    await bridge.check().catch(() => false);
    await bridge.scanInventory().catch(() => false);
    await this.sync();
    this.bridgeChanges.emit('change',config.id);
    await previous?.close();
    return bridge;
  }

  configureBridge({value,id}: {value: Record<string,unknown>; id: string}) {
    return this.updateBridges(async () => {
      if (!this.bridges.has(id) && this.bridges.size >= 32) throw new Failure('BAD_INPUT',400);
      const {config,sources} = await this.sql.transaction(async query => {
        const [row] = await query<{event_sources:string;connection_config:string|null}>(
          'SELECT event_sources,connection_config FROM bridges WHERE id=$1',id
        );
        const previous = row?.connection_config ? bridgeSchema.parse(JSON.parse(row.connection_config))
          : this.bridges.get(id)?.config;
        const config = input({schema:bridgeSchema,value:mergeBridgeCredentials({value,previous,id})});
        const available = availableEventSources({config});
        const preferred = row?.event_sources ? eventSourcesSchema.parse(JSON.parse(row.event_sources)) : config.events ?? available;
        const selected = preferred.filter(source => available.includes(source));
        const sources = selected.length ? selected : available;
        await query(
          'INSERT INTO bridges(id,event_sources,connection_config) VALUES ($1,$2,$3) ON CONFLICT (id) DO UPDATE SET event_sources=excluded.event_sources,connection_config=excluded.connection_config',
          id,JSON.stringify(sources),JSON.stringify(config)
        );
        return {config,sources};
      });
      await this.installBridge(config,sources);
    });
  }

  private syncConnections() {
    return this.updateBridges(async () => {
      const rows = await this.sql.query<{ id: string; event_sources: string; connection_config: string | null }>(
        'SELECT id,event_sources,connection_config FROM bridges'
      );
      for (const row of rows) {
        const config = row.connection_config ? bridgeSchema.parse(JSON.parse(row.connection_config))
          : this.config.bridges.find(config => config.id === row.id);
        if (!config) continue;
        const sources = eventSourcesSchema.parse(JSON.parse(row.event_sources));
        const current = this.bridges.get(row.id);
        if (!current || JSON.stringify(current.config) !== JSON.stringify(config)) await this.installBridge(config,sources);
        else current.setEventSources(sources);
      }
    });
  }

  async sync() {
    const existing = await this.sql.query<CameraRef>('SELECT * FROM cameras');
    const known = new Map(existing.map(camera => [camera.bridge_id + '/' + camera.remote_id,camera]));
    for (const bridge of this.bridges.values()) {
      const owner = bridge.config.id;
      for (const publicId of bridge.ids()) {
        const remote = bridge.stableId(publicId);
        if (!remote || bridge.remoteId(remote) !== publicId) continue;
        const key = owner + '/' + remote;
        const hardware = bridge.hardware(publicId);
        let row = known.get(key);
        const uid = hardware?.source === 'uid' ? hardware.value : null;
        if (!row || (hardware && (!row.hardware_source || (uid && (row.verified_uid !== uid || row.hardware_source !== 'uid'))))) {
          row = await this.sql.transaction(async query => {
            const [current] = await query<CameraRef>('SELECT * FROM cameras WHERE bridge_id=$1 AND remote_id=$2',owner,remote);
            if (current) {
              if (uid && current.verified_uid && current.verified_uid !== uid) throw new Failure('BRIDGE_UNAVAILABLE',502);
              if (hardware && (!current.hardware_source || (uid && (current.verified_uid !== uid || current.hardware_source !== 'uid')))) {
                const [updated] = await query<CameraRef>('UPDATE cameras SET hardware_source=$1, verified_uid=COALESCE($2,verified_uid) WHERE id=$3 RETURNING *',hardware.source,uid,current.id);
                return updated;
              }
              return current;
            }
            if (hardware) {
              // Coordinate a UID upgrade using a verified binding or a serial observed on the same camera.
              // A reused configured name can only adopt a row that has never claimed a hardware identity.
              const [bound] = await query<CameraRef>(
                'UPDATE cameras SET history_key=COALESCE(history_key,remote_id),remote_id=$1,hardware_source=$2,verified_uid=$3'
                + ' WHERE id=(SELECT id FROM cameras WHERE bridge_id=$4 AND (verified_uid=$3'
                + " OR (verified_uid IS NULL AND hardware_source='serial' AND remote_id=$5)"
                + ' OR (verified_uid IS NULL AND hardware_source IS NULL AND remote_id=$6))'
                + ' ORDER BY CASE WHEN verified_uid=$3 THEN 0 WHEN remote_id=$5 THEN 1 ELSE 2 END LIMIT 1) RETURNING *',
                remote,hardware.source,uid,owner,uid ? hardware.serial ?? null : null,hardware.previous);
              if (bound) return bound;
            }
            const id = randomUUID();
            const [reserved] = hardware ? [] : await query('SELECT id FROM cameras WHERE bridge_id=$1 AND history_key=$2',owner,remote);
            const [created] = await query<CameraRef>(
              'INSERT INTO cameras(id,bridge_id,remote_id,preview_interval_ms,hardware_source,history_key,verified_uid) VALUES($1,$2,$3,2000,$4,$5,$6)'
              + ' ON CONFLICT(bridge_id,remote_id) DO UPDATE SET remote_id=excluded.remote_id RETURNING *',
              id,owner,remote,hardware?.source ?? null, hardware || reserved ? id : remote,uid);
            return created;
          });
        }
        if (hardware) {
          const label = information({state:bridge.state(publicId),displayName:bridge.displayName(remote)}).name;
          if (row.last_route !== publicId || (label && row.last_display_name !== label)) {
            await this.sql.query('UPDATE cameras SET last_route=$1,last_display_name=COALESCE($2,last_display_name) WHERE id=$3 AND remote_id=$4',
              publicId,label ?? null,row.id,remote);
          }
        }
        this.historyKeys.set(key,row.history_key ?? row.remote_id);
      }
    }
  }

  private recoveryUpdates = Promise.resolve();
  refreshAddressRecovery() {
    const update = this.recoveryUpdates.then(() => this.sendAddressRecovery());
    this.recoveryUpdates = update.catch(() => {});
    return update;
  }

  private async sendAddressRecovery() {
    const [defaults, cameras] = await Promise.all([
      this.sql.query<{seconds:number}>('SELECT address_recovery_seconds AS seconds FROM instance_settings WHERE id=1'),
      this.sql.query<CameraRef>('SELECT * FROM cameras WHERE address_recovery_seconds IS NOT NULL')
    ]);
    await Promise.all([...this.bridges.values()].map(bridge => bridge.setAddressRecovery({
      defaultSeconds:defaults[0].seconds,
      cameras:Object.fromEntries(cameras.filter(camera => camera.bridge_id === bridge.config.id && camera.hardware_source)
        .map(camera => [camera.verified_uid ?? camera.remote_id,camera.address_recovery_seconds!]))
    })));
  }

  async settings() {
    const [row] = await this.sql.query<{ appearance: string; inventory_interval_seconds: number; address_recovery_seconds: number }>(
      'SELECT appearance,address_recovery_seconds,inventory_interval_seconds FROM instance_settings WHERE id=1'
    );
    return {
      appearanceDefaults: { ...defaultAppearance, ...appearanceOverrides(JSON.parse(row.appearance)) },
      addressRecoverySeconds: row.address_recovery_seconds,
      inventoryIntervalSeconds: row.inventory_interval_seconds
    };
  }

  setInventoryInterval({ seconds }: { seconds: number }) {
    const change = this.inventoryUpdates.then(async () => {
      await this.sql.query('UPDATE instance_settings SET inventory_interval_seconds=$1 WHERE id=1', seconds);
      this.scheduleInventory({ seconds });
    });
    this.inventoryUpdates = change.catch(() => {});
    return change;
  }

  setEventSources({ bridge, sources }: { bridge: Bridge; sources: EventSource[] }) {
    if (sources.some(source => !bridge.availableEventSources.includes(source))) throw new Failure('BAD_INPUT', 400);
    return this.updateBridges(async () => {
      const current = this.bridges.get(bridge.config.id);
      if (!current || sources.some(source => !current.availableEventSources.includes(source))) throw new Failure('BAD_INPUT',400);
      await this.sql.query('UPDATE bridges SET event_sources=$1 WHERE id=$2', JSON.stringify(sources), bridge.config.id);
      current.setEventSources(sources);
    });
  }

  private scheduleInventory({ seconds }: { seconds: number }) {
    if (this.closing || (this.monitor && this.inventoryInterval === seconds)) return;
    this.inventoryInterval = seconds;
    clearInterval(this.monitor);
    this.monitor = setInterval(this.pollInventory, seconds * 1000);
    this.monitor.unref();
  }

  private pollInventory = () => {
    if (this.closing || this.inventoryTask) return;
    this.inventoryTask = this.ready().then(async () => {
      await Promise.allSettled([...this.bridges.values()].map(bridge => bridge.scanInventory()));
      await this.sync();
    }).catch(() => {}).finally(() => { this.inventoryTask = undefined; });
  };

  inventoryState(): InventoryState {
    if (this.bridges.size === 0) return 'no-bridge';
    if ([...this.bridges.values()].some(bridge => bridge.ids().length > 0)) return 'discovered';
    return [...this.bridges.values()].some(bridge => bridge.feedReady) ? 'empty' : 'waiting';
  }

  async upstreams({ account }: { account: Account }) {
    await this.ready();
    if (account.admin === 1) return [...this.bridges.values()].map(bridge => bridge.upstream());
    const rows = await camerasFor({ sql: this.sql, account });
    const visible = new Set<string>();
    for (const row of rows) {
      if (row.permissions.includes('view') && this.bridges.get(row.bridge_id)?.remoteId(row.remote_id)) {
        visible.add(row.bridge_id);
      }
    }
    return [...this.bridges.values()].filter(bridge => visible.has(bridge.config.id)).map(bridge => bridge.upstream());
  }

  ready() {
    const updates = this.inventoryUpdates;
    this.checking ??= this.syncConnections().then(() => this.refreshAddressRecovery()).then(() => Promise.all([
      this.sql.query<{ inventory_interval_seconds: number }>('SELECT inventory_interval_seconds FROM instance_settings WHERE id=1')
        .then(([row]) => {
          if (row && this.inventoryUpdates === updates) this.scheduleInventory({ seconds: row.inventory_interval_seconds });
          return !!row;
        }, () => false),
      this.history.settings().then(() => true, () => false),
      this.auth.ready(), ...[...this.bridges.values()].map(bridge => bridge.check().catch(() => false))
    ])).then(items => items.every(Boolean)).finally(() => { this.checking = undefined; });
    return this.checking;
  }

  async close() {
    this.closing = true;
    clearInterval(this.monitor);
    await Promise.all([this.inventoryTask, this.inventoryUpdates, this.bridgeUpdates]);
    this.eventObservers.forEach(stop => stop());
    this.bridgeChanges.removeAllListeners();
    await this.diagnostics.close();
    await this.history.close();
    return Promise.all([...this.bridges.values()].map(bridge => bridge.close()).concat([this.sql.close(), Promise.resolve(this.auth.close()).then(() => undefined)]));
  }

  async admin({ request, mutate = false }: { request: FastifyRequest; mutate?: boolean }) {
    const session = await this.auth.require({ request, mutate });
    if (session.account.admin !== 1) throw new Failure('ACCESS_DENIED', 403);
    return session;
  }

  async camera({ request, id, permission, mutate = false }: {
    request: FastifyRequest; id: string; permission: Permission; mutate?: boolean
  }) {
    const session = await this.auth.require({ request, mutate });
    const [row] = await camerasFor({ sql: this.sql, account: session.account, id: input({ schema: uuid, value: id }) });
    const grant = new Set(row?.permissions);
    if (!row || !grant.has(permission)) throw new Failure('ACCESS_DENIED', 403);
    const bridge = this.bridges.get(row.bridge_id);
    const remote = bridge?.remoteId(row.remote_id);
    if (!bridge || !remote) {
      if (bridge?.waitingForCamera(row.last_route,row.remote_id)) throw new Failure('CAMERA_OFFLINE',409);
      throw new Failure('CAMERA_UNKNOWN',404);
    }
    if (permission !== 'view' && bridge.disabled(remote)) throw new Failure('CAMERA_DISABLED',423);
    return { row: { ...row, routeId: remote }, grant, bridge, session };
  }

  private async orderedCameraRows(account: Account, query: Sql['query']) {
    const rows = await camerasFor({ sql: { query }, account });
    const [preferences] = await query<{ camera_order: string }>('SELECT camera_order FROM account_camera_orders WHERE account_id=$1', account.id);
    const order: string[] = JSON.parse(preferences?.camera_order ?? '[]');
    const ranks = new Map(order.map((id, index) => [id, index]));
    return rows.flatMap(row => {
      const bridge = this.bridges.get(row.bridge_id);
      const remote = bridge?.remoteId(row.remote_id);
      const pending = !remote && !bridge?.reportedOffline(row.last_route,row.remote_id) && bridge?.pendingCamera(row.remote_id);
      const offline = !remote && !pending && Boolean(row.hardware_source && bridge?.offlineRoute(row.last_route,row.remote_id));
      const disconnected = !remote && Boolean(row.hardware_source && bridge?.inventoryUnavailable);
      return bridge && (remote || pending || offline || disconnected) && row.permissions.includes('view') ? [{ row, bridge, remote, pending, offline }] : [];
    }).sort((a, b) => (ranks.get(a.row.id) ?? order.length) - (ranks.get(b.row.id) ?? order.length));
  }

  async reorderCameras(account: Account, earlier: string, later: string) {
    return this.sql.transaction(async query => {
      const ids = (await this.orderedCameraRows(account, query)).map(({ row }) => row.id);
      const first = ids.indexOf(earlier);
      const second = ids.indexOf(later);
      if (first < 0 || second < 0) throw new Failure('CAMERA_UNKNOWN', 404);
      if (Math.abs(first - second) !== 1) throw new Failure('OPERATION_CONFLICT', 409);
      if (first > second) {
        [ids[first], ids[second]] = [ids[second], ids[first]];
        await query('INSERT INTO account_camera_orders(account_id,camera_order) VALUES($1,$2) ON CONFLICT(account_id) DO UPDATE SET camera_order=excluded.camera_order', account.id, JSON.stringify(ids));
      }
      return ids;
    });
  }

  async views({ account }: { account: Account }) {
    await this.sync();
    const rows = await this.orderedCameraRows(account, this.sql.query);
    const previous = new Map<string,string[]>();
    const aliases = await this.sql.query<{ id: string; camera_id: string }>('SELECT id,camera_id FROM camera_aliases');
    for (const alias of aliases) {
      const ids = previous.get(alias.camera_id) ?? [];
      ids.push(alias.id);
      previous.set(alias.camera_id,ids);
    }
    const [defaults] = await this.sql.query<{seconds:number}>('SELECT address_recovery_seconds AS seconds FROM instance_settings WHERE id=1');
    return rows.map(({ row, bridge, remote, pending, offline }) => {
      const contactRoute = remote ?? bridge.communicationRoute(row.remote_id);
      const communication = contactRoute ? bridge.communication(contactRoute) : undefined;
      const info = information({ state: remote ? bridge.state(remote) : new Map(), camera: row, displayName:bridge.displayName(row.remote_id), serial: remote ? bridge.hardware(remote)?.serial : undefined });
      return {
        id: row.id, previousIds: previous.get(row.id), ...info, name: info.name ?? row.last_display_name ?? (pending ? pending.name : undefined),
        addressRecoveryConfigurable: Boolean(row.hardware_source), addressRecoveryDefaultSeconds: defaults.seconds, addressRecoverySeconds: row.address_recovery_seconds,
        identityPending: Boolean(pending && !communication?.disabled),
        communication,
        diagnostics: Boolean(remote && bridge.hasDiagnostics(remote) && row.verified_uid && account.admin === 1),
        availability: remote ? available({ bridge, remote }) : { disabled:communication?.disabled ?? false, stale: !offline, online: offline || communication?.disabled ? false : undefined, updatedAt: undefined, addressRoute: undefined },
        previewIntervalMs: row.preview_interval_ms, previewPush: Boolean(remote && bridge.previewPush(remote)), refreshOnAlert: row.preview_refresh_on_alert,
        capabilities: capabilities({ bridge, remote: remote ?? '', grant: new Set(remote && !bridge.disabled(remote) ? row.permissions : []), proxy: Boolean(remote && !bridge.disabled(remote) && row.rtsp_proxy) })
      };
    });
  }
}
