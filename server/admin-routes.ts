import type { Bridge } from './bridge.js';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { segment } from '../shared/urls.js';
import { maxEventRetention } from '../shared/events.js';
import { palettes, modes, fonts, widths } from '../shared/appearance.js';
import { minInventoryIntervalSeconds, maxInventoryIntervalSeconds } from '../shared/upstreams.js';
import { accountRoles, permissions, presets, type Permission } from '../shared/access.js';
import { audit, type CameraRef } from './db.js';
import { passwordHash, isLocal } from './auth.js';
import { input, password, shortLabel, username, uuid, type Runtime } from './runtime.js';
import { Failure } from './errors.js';
import { information } from './cameras.js';
import { result } from './bridge.js';
import { identityProvider, linkIdentity, providers } from './identities.js';
import { readPolicy, policyKey } from './oidc-groups.js';
import { groupList, groupMode, eventSourcesSchema } from './config.js';
import { historyConnectionInput, historyStorageInput } from '../shared/history.js';
import { bridgeConnections } from './bridge-configuration.js';
import { record } from './bridge-channels.js';
import { jsonResponse } from './net.js';
import { sendOutcome } from './camera-routes.js';

const object = z.strictObject;
const operationId = uuid;
const key = z.string().regex(segment);
const external = object({ subject: z.string().regex(/^[^\x00-\x20\x7f,]{1,180}$/), type: z.enum(['oauth','headers']).optional() });

export const adminRoutes = ({ api, path, runtime }: { api: FastifyInstance; path: string; runtime: Runtime }) => {
  const root = path + '/admin';
  const getBridge = ({ id }: { id: string }) => {
    const bridge = runtime.bridges.get(id);
    if (!bridge) throw new Failure('BAD_INPUT', 404);
    return bridge;
  };
  api.get(root, async request => {
    await runtime.admin({ request });
    await runtime.sync();
    const [cameras, accounts, identities, grants, bridgeRows, settings, group] = await Promise.all([
      runtime.sql.query<CameraRef>('SELECT * FROM cameras ORDER BY bridge_id,remote_id'),
      runtime.sql.query<{ id: string; label: string; username: string | null; admin: number; enabled: number; role: typeof accountRoles[number] }>(
        "SELECT id,label,username,admin,enabled,CASE WHEN admin=1 THEN 'admin' WHEN viewer=1 THEN 'viewer' ELSE 'user' END AS role FROM accounts ORDER BY label,id"
      ),
      runtime.sql.query<{ account_id: string; kind: string }>('SELECT DISTINCT account_id,kind FROM identities ORDER BY kind'),
      runtime.sql.query<{ account_id: string; camera_id: string; permissions: string }>('SELECT g.* FROM grants g JOIN accounts a ON a.id=g.account_id WHERE a.admin=0 ORDER BY g.account_id,g.camera_id'),
      runtime.sql.query<{ id: string; refreshed_at: string | null }>('SELECT id,refreshed_at FROM bridges'),
      runtime.settings(), readPolicy(runtime.config, runtime.sql.query)
    ]);
    const types = new Map<string, string[]>(accounts.map(item => [item.id, item.username ? ['local'] : []]));
    for (const identity of identities) types.get(identity.account_id)?.push(identity.kind);
    return {
      ...settings,
      accounts: accounts.map(item => ({ ...item, types: types.get(item.id) })),
      externalTypes: providers(runtime.config).map(item => item.kind),
      oidcGroups: 'oidc' in runtime.config.auth ? { ...group, fromConfig: runtime.config.auth.oidc.requiredGroups !== undefined } : undefined,
      grants: grants.map(row => ({ ...row, permissions: JSON.parse(row.permissions) })),
      permissions, presets, external: runtime.config.auth.mode !== 'local', local: isLocal({ config: runtime.config }),
      bridges: [...runtime.bridges.values()].map(bridge => ({
        id: bridge.config.id, label: bridge.config.label, connected: bridge.feedReady,
        connections: bridgeConnections(bridge.config, bridge.cameraReadRetries),
        eventSources: bridge.eventSources, availableEventSources: bridge.availableEventSources,
        refreshedAt: bridgeRows.find(row => row.id === bridge.config.id)?.refreshed_at,
        restart: bridge.has('terminate'), enrollment: bridge.has('enrollment'), callbacks: !!bridge.config.callbacks && bridge.has('callbacks')
      })),
      cameras: cameras.flatMap(row => {
        const bridge = runtime.bridges.get(row.bridge_id);
        const remote = bridge?.remoteId(row.remote_id);
        return bridge && remote
          ? [{ id: row.id, bridge: row.bridge_id, label: information({ state: bridge.state(remote), displayName:bridge.displayName(row.remote_id) }).name ?? remote }]
          : [];
      })
    };
  });

  api.put(root + '/bridges/:id/event-sources', async (request, reply) => {
    const { account } = await runtime.admin({ request, mutate: true });
    const { id: bridgeId } = input({ schema: object({ id: key }), value: request.params });
    const bridge = getBridge({ id: bridgeId });
    const { operationId: id, sources } = input({
      schema: object({ operationId, sources: eventSourcesSchema }), value: request.body
    });
    if (sources.some(source => !bridge.availableEventSources.includes(source))) throw new Failure('BAD_INPUT', 400);
    const result = await runtime.ops.run({
      id, actor: account.id, action: 'events.priority', resource: 'bridge:' + bridgeId, correlation: request.id,
      input: sources, execute: async () => {
        await runtime.setEventSources({ bridge, sources });
        return { outcome: 'confirmed', data: { sources } };
      }
    });
    return sendOutcome({ reply, value: result });
  });

  api.get(root + '/event-history', async request => {
    await runtime.admin({ request });
    return runtime.history.settings();
  });
  api.post(root + '/event-history/test', { bodyLimit: 131072 }, async request => {
    await runtime.admin({ request, mutate: true });
    const draft = input({ schema: historyConnectionInput, value: request.body });
    return runtime.history.testConnection(draft, request.id);
  });
  api.put(root + '/appearance-defaults', async (request, reply) => {
    const { account } = await runtime.admin({ request, mutate: true });
    const { operationId: id, appearance } = input({
      schema: object({ operationId, appearance: object({
        palette: z.enum(palettes), theme: z.enum(modes), font: z.enum(fonts), contentWidth: z.enum(widths)
      }) }), value: request.body
    });
    const result = await runtime.ops.run({
      id, actor: account.id, action: 'appearance.defaults', resource: 'appearance', correlation: request.id,
      input: appearance, execute: async () => {
        await runtime.sql.query('UPDATE instance_settings SET appearance=$1 WHERE id=1', JSON.stringify(appearance));
        return { outcome: 'confirmed', data: { appearance } };
      }
    });
    return sendOutcome({ reply, value: result });
  });

  api.put(root + '/address-recovery', async (request, reply) => {
    const { account } = await runtime.admin({request,mutate:true});
    const seconds = z.number().int().min(1).max(86400);
    const body = input({schema:z.union([
      object({operationId, seconds}),
      object({operationId, cameraId:uuid, seconds:seconds.nullable()})
    ]),value:request.body});
    const camera = 'cameraId' in body ? body.cameraId : undefined;
    const result = await runtime.ops.run({
      id:body.operationId, actor:account.id, action:'camera.address-recovery', resource:camera ?? 'instance',
      correlation:request.id, input:{camera,seconds:body.seconds}, execute:async () => {
        if (camera) {
          const [saved] = await runtime.sql.query('UPDATE cameras SET address_recovery_seconds=$1 WHERE id=$2 AND hardware_source IS NOT NULL RETURNING id',body.seconds,camera);
          if (!saved) throw new Failure('CAMERA_UNKNOWN',404);
        } else {
          await runtime.sql.query('UPDATE instance_settings SET address_recovery_seconds=$1 WHERE id=1',body.seconds);
        }
        await runtime.refreshAddressRecovery();
        return {outcome:'confirmed',data:{seconds:body.seconds}};
      }
    });
    return sendOutcome({reply,value:result});
  });

  api.put(root + '/inventory-settings', async (request, reply) => {
    const { account } = await runtime.admin({ request, mutate: true });
    const { operationId: id, intervalSeconds } = input({
      schema: object({ operationId, intervalSeconds: z.number().int().min(minInventoryIntervalSeconds).max(maxInventoryIntervalSeconds) }),
      value: request.body
    });
    const result = await runtime.ops.run({
      id, actor: account.id, action: 'inventory.interval', resource: 'inventory', correlation: request.id,
      input: intervalSeconds, execute: async () => {
        await runtime.setInventoryInterval({ seconds: intervalSeconds });
        return { outcome: 'confirmed', data: { intervalSeconds } };
      }
    });
    return sendOutcome({ reply, value: result });
  });

  api.put(root + '/event-history', { bodyLimit: 131072 }, async (request, reply) => {
    const admin = await runtime.admin({ request, mutate: true });
    const { operationId: id, limit, storage } = input({
      schema: object({ operationId, limit: z.number().int().min(0).max(maxEventRetention), storage: historyStorageInput.optional() }), value: request.body
    });
    const value = await runtime.ops.run({
      id, actor: admin.account.id, action: storage ? 'event-history.configure' : 'event-history.resize', resource: 'event-history',
      input: storage ? { limit, storage } : limit, correlation: request.id, execute: async () => {
        await runtime.history.setOptions({ limit, storage });
        return { outcome: 'confirmed', data: await runtime.history.settings() };
      }
    });
    return sendOutcome({ reply, value });
  });

  api.post(root + '/accounts', async (request, reply) => {
    const admin = await runtime.admin({ request, mutate: true });
    const data = input({
      schema: object({ operationId, label: shortLabel, local: object({ username, password }).optional(), identity: external.optional() })
        .refine(data => data.local || data.identity),
      value: request.body
    });
    if (data.local && !isLocal({ config: runtime.config })) throw new Failure('UNSUPPORTED', 422);
    const value = await runtime.ops.run({
      id: data.operationId, actor: admin.account.id, action: 'account.create', resource: 'accounts',
      correlation: request.id, input: { label: data.label, username: data.local?.username, identity: data.identity },
      execute: async () => {
        const encoded = data.local ? await passwordHash({ password: data.local.password }) : null;
        const id = randomUUID();
        await runtime.sql.transaction(async query => {
          const inserted = await query('INSERT INTO accounts(id,label,username,password_hash,admin,enabled) VALUES ($1,$2,$3,$4,0,1) ON CONFLICT DO NOTHING RETURNING id',
            id, data.label, data.local?.username ?? null, encoded);
          if (!inserted.length) throw new Failure('OPERATION_CONFLICT', 409);
          if (data.identity) {
            await linkIdentity(query, { ...identityProvider(runtime.config, data.identity.type), subject: data.identity.subject }, id);
          }
        });
        return { outcome: 'confirmed', data: { id } };
      }
    });
    return sendOutcome({ reply, value });
  });

  api.post<{ Params: { id: string } }>(root + '/accounts/:id/identities', async (request, reply) => {
    const admin = await runtime.admin({ request, mutate: true });
    const id = input({ schema: uuid, value: request.params.id });
    const data = input({ schema: object({ operationId, identity: external }), value: request.body });
    const identity = { ...identityProvider(runtime.config, data.identity.type), subject: data.identity.subject };
    const value = await runtime.ops.run({
      id: data.operationId, actor: admin.account.id, action: 'identity.link', resource: id,
      input: identity, correlation: request.id,
      execute: async () => {
        await runtime.sql.transaction(async query => {
          if (!(await query('SELECT id FROM accounts WHERE id=$1', id)).length) throw new Failure('ACCESS_DENIED', 403);
          await linkIdentity(query, identity, id);
        });
        return { outcome: 'confirmed' };
      }
    });
    return sendOutcome({ reply, value });
  });

  api.put<{ Params: { id: string } }>(root + '/accounts/:id/local', async (request, reply) => {
    const { account } = await runtime.admin({ request, mutate: true });
    if (!isLocal({ config: runtime.config })) throw new Failure('UNSUPPORTED', 422);
    const id = input({ schema: uuid, value: request.params.id });
    const data = input({ schema: object({ operationId, username, password }), value: request.body });
    const value = await runtime.ops.run({
      id: data.operationId, actor: account.id, action: 'account.link-local', resource: id, input: data.username, correlation: request.id,
      execute: async () => {
        const encoded = await passwordHash({ password: data.password });
        await runtime.sql.transaction(async query => {
          if ((await query('SELECT id FROM accounts WHERE username=$1', data.username)).length) throw new Failure('OPERATION_CONFLICT', 409);
          const updated = await query('UPDATE accounts SET username=$1,password_hash=$2 WHERE id=$3 AND username IS NULL RETURNING id',
            data.username, encoded, id);
          if (!updated.length) throw new Failure('OPERATION_CONFLICT', 409);
        });
        return { outcome: 'confirmed' };
      }
    });
    return sendOutcome({ reply, value });
  });

  api.put<{ Params: { id: string } }>(root + '/accounts/:id/role', async (request, reply) => {
    const { account } = await runtime.admin({ request, mutate: true });
    const id = input({ schema: uuid, value: request.params.id });
    if (id === account.id) throw new Failure('ACCESS_DENIED', 403);
    const data = input({ schema: object({ operationId, role: z.enum(accountRoles), confirmation: z.literal(true) }), value: request.body });
    const value = await runtime.ops.run({
      id: data.operationId, actor: account.id, action: 'account.role', resource: id, input: data.role, correlation: request.id,
      execute: async () => {
        await runtime.sql.transaction(async query => {
          const updated = await query(
            `UPDATE accounts SET admin=$1,viewer=$2 WHERE id=$3 AND enabled=1 AND EXISTS
              (SELECT 1 FROM accounts actor WHERE actor.id=$4 AND actor.admin=1 AND actor.enabled=1) RETURNING id`,
            Number(data.role === 'admin'), Number(data.role === 'viewer'), id, account.id
          );
          if (!updated.length) throw new Failure('OPERATION_CONFLICT', 409);
          await query('DELETE FROM sessions WHERE account_id=$1', id);
        });
        return { outcome: 'confirmed' };
      }
    });
    return sendOutcome({ reply, value });
  });

  api.delete<{ Params: { id: string } }>(root + '/accounts/:id', async (request, reply) => {
    const { account } = await runtime.admin({ request, mutate: true });
    const id = input({ schema: uuid, value: request.params.id });
    const data = input({ schema: object({ operationId, confirmation: z.literal(true) }), value: request.body });
    if (id === account.id) throw new Failure('ACCESS_DENIED', 403);
    const value = await runtime.ops.run({
      id: data.operationId, actor: account.id, action: 'account.delete', resource: id, input: id, correlation: request.id,
      execute: async () => {
        await runtime.sql.transaction(async query => {
          // Two administrators deleting one another must not remove the last administrator.
          const removed = await query(`DELETE FROM accounts WHERE id=$1 AND EXISTS
            (SELECT 1 FROM accounts active WHERE active.id=$2 AND active.admin=1 AND active.enabled=1) RETURNING id`, id, account.id);
          if (!removed.length) throw new Failure('OPERATION_CONFLICT', 409);
        });
        return { outcome: 'confirmed' };
      }
    });
    return sendOutcome({ reply, value });
  });

  api.put(root + '/oidc-groups', async (request, reply) => {
    const { account } = await runtime.admin({ request, mutate: true });
    if (!('oidc' in runtime.config.auth) || runtime.config.auth.oidc.requiredGroups !== undefined) throw new Failure('UNSUPPORTED', 422);
    const { operationId: id, ...policy } = input({ schema: object({ operationId, requiredGroups: groupList, requiredGroupsMode: groupMode }), value: request.body });
    const value = await runtime.ops.run({
      id, actor: account.id, action: 'oidc.groups', resource: 'accounts', input: policy, correlation: request.id,
      execute: async () => {
        await runtime.sql.transaction(async query => {
          const previous = await readPolicy(runtime.config, query);
          await query('UPDATE instance_settings SET oidc_group_policy=$1 WHERE id=1', JSON.stringify(policy));
          if (policyKey(previous) === policyKey(policy)) return;
          await query("DELETE FROM sessions WHERE method='oidc'");
        });
        return { outcome: 'confirmed' };
      }
    });
    return sendOutcome({ reply, value });
  });

  api.patch<{ Params: { id: string } }>(root + '/accounts/:id', async (request, reply) => {
    const admin = await runtime.admin({ request, mutate: true });
    const id = input({ schema: uuid, value: request.params.id });
    if (id === admin.account.id) throw new Failure('ACCESS_DENIED', 403);
    const data = input({ schema: object({ operationId, enabled: z.boolean(), confirmation: z.literal(true) }), value: request.body });
    const value = await runtime.ops.run({
      id: data.operationId, actor: admin.account.id, action: 'account.access', resource: id, input: data.enabled, correlation: request.id,
      execute: async () => {
        await runtime.sql.transaction(async query => {
          const account = await query('UPDATE accounts SET enabled=$1 WHERE id=$2 AND admin=0 RETURNING id', Number(data.enabled), id);
          if (!account.length) throw new Failure('ACCESS_DENIED', 403);
          if (!data.enabled) await query('DELETE FROM sessions WHERE account_id=$1', id);
        });
        return { outcome: 'confirmed' };
      }
    });
    return sendOutcome({ reply, value });
  });

  api.put<{ Params: { id: string; camera: string } }>(root + '/accounts/:id/grants/:camera', async (request, reply) => {
    const admin = await runtime.admin({ request, mutate: true });
    const id = input({ schema: uuid, value: request.params.id });
    const camera = input({ schema: uuid, value: request.params.camera });
    const data = input({
      schema: object({
        operationId, preset: z.enum(['none', 'viewer', 'operator', 'camera-admin']), allow: z.array(z.enum(permissions)).max(permissions.length),
        deny: z.array(z.enum(permissions)).max(permissions.length)
      }).refine(data => !data.allow.some(item => data.deny.includes(item))),
      value: request.body
    });
    const newGrants = new Set<Permission>(data.preset === 'none' ? [] : presets[data.preset]);
    data.allow.forEach(item => newGrants.add(item));
    data.deny.forEach(item => newGrants.delete(item));
    const granted = [...newGrants].sort();
    const value = await runtime.ops.run({
      id: data.operationId, actor: admin.account.id, action: 'grant.update', resource: camera, input: [id, granted], correlation: request.id,
      execute: async () => {
        await runtime.sql.transaction(async query => {
          const [account] = await query<{ admin: number }>('SELECT admin FROM accounts WHERE id=$1', id);
          if (account?.admin === 1) throw new Failure('ACCESS_DENIED', 403);
          const [row] = await query<CameraRef>('SELECT * FROM cameras WHERE id=$1', camera);
          if (!account || !row || !runtime.bridges.get(row.bridge_id)?.remoteId(row.remote_id)) throw new Failure('BAD_INPUT', 404);
          if (!granted.length) {
            await query('DELETE FROM grants WHERE account_id=$1 AND camera_id=$2', id, camera);
          } else {
            await query(
              'INSERT INTO grants(account_id,camera_id,permissions) VALUES ($1,$2,$3) ON CONFLICT (account_id,camera_id) DO UPDATE SET permissions=excluded.permissions',
              id, camera, JSON.stringify(granted)
            );
          }
        });
        return { outcome: 'confirmed', data: { permissions: granted } };
      }
    });
    return sendOutcome({ reply, value });
  });

  api.post<{ Params: { bridge: string } }>(root + '/bridges/:bridge/sync', async (request, reply) => {
    const admin = await runtime.admin({ request, mutate: true });
    const bridge = getBridge({ id: request.params.bridge });
    const { operationId: id } = input({ schema: object({ operationId }), value: request.body });
    const value = await runtime.ops.run({
      id, actor: admin.account.id, action: 'bridge.sync', resource: 'bridge:' + bridge.config.id,
      input: null, correlation: request.id,
      execute: async () => {
        await bridge.refreshInventory();
        await runtime.sync();
        const refreshedAt = new Date().toISOString();
        await runtime.sql.query('UPDATE bridges SET refreshed_at=$1 WHERE id=$2', refreshedAt, bridge.config.id);
        return { outcome: 'confirmed', data: { refreshedAt } };
      }
    });
    return sendOutcome({ reply, value });
  });

  api.post<{ Params:{bridge:string} }>(root + '/bridges/:bridge/restart', async (request,reply) => {
    const {account} = await runtime.admin({request,mutate:true});
    const bridge = getBridge({id:request.params.bridge});
    const {operationId:id,confirmBridge,exitCode,reason} = input({schema:object({
      operationId, confirmBridge:key, exitCode:z.int().min(0).max(255).default(0), reason:z.string().max(512).optional()
    }),value:request.body});
    if (confirmBridge !== bridge.config.id) throw new Failure('BAD_INPUT',400);
    const payload = {exitCode,...(reason === undefined ? {} : {reason})};
    const value = await runtime.ops.run({
      id, actor:account.id, resource:'bridge:'+bridge.config.id, action:'bridge.restart', input:payload, correlation:request.id,
      execute:async () => {
        if (!bridge.has('terminate')) throw new Failure('UNSUPPORTED',422);
        const response = await bridge.api({path:'/terminate',method:'POST',data:payload,correlation:request.id});
        const body = record(await jsonResponse({response}).catch(() => undefined));
        if (response.status === 202 && body.ok === true && body.status === 'terminating' && body.exitCode === exitCode && body.correlation_id === request.id) {
          return {outcome:'confirmed',bridgeCorrelationId:request.id};
        }
        if (response.status >= 400 && response.status < 500) {
          return {outcome:'rejected',reason:response.status === 404 ? 'UNSUPPORTED' : 'COMMAND_REJECTED'};
        }
        return {outcome:'unknown',reason:'OUTCOME_UNKNOWN'};
      }
    });
    return sendOutcome({reply,value});
  });

  const callbackData = (callbacks: unknown, mapping: Map<string,string>) => (
    Array.isArray(callbacks) ? callbacks.slice(0, 64).map(value => {
      const item = record(value);
      let url = 'Stored privately';
      try {
        const parsed = new URL(String(item.url));
        if (['http:', 'https:'].includes(parsed.protocol)) url = parsed.origin;
      } catch { /* A reference supplied by the bridge is kept private. */ }
      return {
        id: typeof item.id === 'string' && segment.test(item.id) ? item.id : '',
        destination: url,
        cameras: Array.isArray(item.cameras) ? item.cameras.map(value => mapping.get(String(value))).filter(Boolean) : [],
        events: Array.isArray(item.events) ? item.events.filter(value => typeof value === 'string' && /^[\w:/-]{1,128}$/.test(value)).slice(0, 32) : []
      };
    }).filter(item => item.id) : []
  );

  const cameraMapping = async (bridge: Bridge) => new Map((await runtime.sql.query<CameraRef>('SELECT * FROM cameras WHERE bridge_id=$1', bridge.config.id)).flatMap(row => {
    const remote = bridge.remoteId(row.remote_id);
    return remote ? [[remote, row.id] as const] : [];
  }));

  api.get<{ Params: { bridge: string } }>(root + '/bridges/:bridge/callbacks', async request => {
    await runtime.admin({ request });
    const bridge = getBridge({ id: request.params.bridge });
    const before = Date.now();
    const response = await bridge.callbacks({ action: 'list', correlation: request.id });
    if (!response.ok) throw new Failure('COMMAND_REJECTED', 422);
    await runtime.ops.reconcile({ camera: 'bridge:' + bridge.config.id, group: 'callbacks', before });
    return { callbacks: callbackData(response.callbacks, await cameraMapping(bridge)), destinations: Object.keys(bridge.config.callbacks ?? {}) };
  });
  api.post<{ Params: { bridge: string } }>(root + '/bridges/:bridge/callbacks', async (request, reply) => {
    const admin = await runtime.admin({ request, mutate: true });
    const bridge = getBridge({ id: request.params.bridge });
    const body = input({
      schema: z.discriminatedUnion('action', [
        object({ operationId, action: z.literal('remove'), id: key, confirmation: z.literal(true) }),
        object({ operationId, action: z.enum(['add', 'update']), id: key, destination: key,
          cameras: z.array(uuid).max(64), events: z.array(z.string().regex(/^[\w:/-]{1,128}$/)).max(32) })
      ]), value: request.body
    });
    const value = await runtime.ops.run({
      id: body.operationId, actor: admin.account.id, action: 'callback.' + body.action, resource: 'bridge:' + bridge.config.id,
      input: body, correlation: request.id, serialized: true, reconcileGroup: 'callbacks', execute: async () => {
        let command: Parameters<typeof bridge.callbacks>[0];
        if (body.action === 'remove') {
          command = { action: 'remove', id: body.id, correlation: request.id };
        } else {
          const destination = bridge.config.callbacks?.[body.destination];
          if (!(destination instanceof URL)) throw new Failure('CALLBACK_INVALID', 422);
          const cameras: string[] = [];
          for (const id of new Set(body.cameras)) {
            const [row] = await runtime.sql.query<CameraRef>('SELECT * FROM cameras WHERE id=$1 AND bridge_id=$2', id, bridge.config.id);
            const remote = row && bridge.remoteId(row.remote_id);
            if (!remote) throw new Failure('CALLBACK_INVALID', 422);
            cameras.push(remote);
          }
          command = {
            action: body.action, correlation: request.id,
            callback: { id: body.id, url: destination.href, cameras, events: [...new Set(body.events)] }
          };
        }
        const response = await bridge.callbacks(command);
        return { ...result({ reply: response, write: true }), data: response.ok ? callbackData(response.callbacks, await cameraMapping(bridge)) : undefined };
      }
    });
    return sendOutcome({ reply, value });
  });

  api.get(root + '/audit', async (request: FastifyRequest) => {
    await runtime.admin({ request });
    return { entries: await runtime.sql.query(
      'SELECT actor,resource,action,outcome,operation,correlation,bridge_correlation,created FROM audit ORDER BY created DESC LIMIT 100'
    ) };
  });
};
