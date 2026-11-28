import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { chmod } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';
import { api } from './api.js';
import { readConfig, type Config } from './config.js';
import { boot, buildInfo, logs } from './errors.js';
import { DatabaseSchemaError } from './db.js';

const tlsOptions = ({ config }: { config: Config }) => {
  const tls = config.listen.tls;
  if (!tls) return undefined;
  if (tls.cert && tls.key) {
    createSecureContext({ cert: tls.cert, key: tls.key });
    return { cert: tls.cert, key: tls.key };
  }
  const folder = mkdtempSync(join(tmpdir(), 'wui-tls-'));
  const cert = join(folder, 'certificate.pem');
  const key = join(folder, 'private-key.pem');
  try {
    const names = [config.publicOrigin.hostname.replace(/^\[|\]$/g, ''), ...tls.serverNames]
      .map(name => (isIP(name) ? 'IP:' : 'DNS:') + name).join(',');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-keyout', key, '-out', cert, '-days', '30',
      '-subj', '/CN=Reolink WUI', '-addext', 'subjectAltName=' + names
    ], { stdio: 'ignore', timeout: 15_000 });
    return { cert: readFileSync(cert), key: readFileSync(key) };
  } finally {
    for (const file of [cert, key]) { try { unlinkSync(file); } catch { /* File was never generated. */ } }
    rmdirSync(folder);
  }
};

let startupStage = 'configuration';

const start = async () => {
  process.umask(0o077);
  const config = readConfig();
  startupStage = 'TLS setup';
  const tls = tlsOptions({ config });
  startupStage = 'API initialization';
  const { app } = await api({ config, tls });
  if (config.database.driver === 'sqlite' && config.database.path !== ':memory:') {
    startupStage = 'SQLite file permissions';
    await chmod(config.database.path, 0o600);
  }
  startupStage = 'HTTP listener setup';
  await app.listen({ host: config.listen.host, port: config.listen.port });
  boot({ caller: 'api::start' });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      const force = setTimeout(() => process.exit(1), 4000).unref();
      app.server.closeAllConnections?.();
      void app.close().then(() => clearTimeout(force)).catch(() => process.exit(1));
    });
  }
};

void start().catch((error: unknown) => {
  const context = { buildHash: buildInfo.buildHash, stage: startupStage };
  if (error instanceof DatabaseSchemaError) {
    logs.generateError({
      caller: 'api::start', reason: error.message, errorKey: 'DATABASE_SCHEMA_UNSUPPORTED', includeStackTrace: false,
      context: { ...context, stage: 'database migration', databaseVersion: error.databaseVersion, supportedVersion: error.supportedVersion }
    });
  } else {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    const systemCode = typeof code === 'string' && /^[A-Z0-9_]{2,48}$/.test(code) ? code : undefined;
    logs.generateError({
      caller: 'api::start', reason: `API startup failed during ${startupStage}.`,
      errorKey: startupStage === 'configuration' ? 'CONFIG_INVALID' : 'API_START_FAILED', includeStackTrace: false,
      context: { ...context, systemCode }
    });
  }
  process.exit(1);
});
