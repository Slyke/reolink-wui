import { test, expect } from '@playwright/test';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { api } from '../../dist/server/api.js';
import { configSchema } from '../../dist/server/config.js';
import { passwordHash } from '../../dist/server/auth.js';
import { eventually, localPassword, hop, uuid } from '../support.mjs';

const reserve = async () => {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
};

test('account roles save after confirmation and OAuth groups accept mixed whitespace', async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), 'wui-accounts-'));
  const uiPort = await reserve();
  const apiPort = await reserve();
  const publicOrigin = 'http://127.0.0.1:' + uiPort;
  const issuer = 'http://127.0.0.1:9';
  const config = {
    publicOrigin,
    auth: { mode: 'oidc+local', oidc: { issuer, clientId: 'fixture', clientSecret: 'fixture-account-client-secret' } },
    database: { driver: 'sqlite', path: join(directory, 'app.sqlite') },
    bridges: [],
    httpApi: {
      mode: 'proxy', browserBasePath: '/api',
      proxy: { basePath: '/api-proxy', upstreamBasePath: '/api', upstreamBaseUrl: 'http://127.0.0.1:' + apiPort }
    },
    forward: { secret: hop, peers: ['127.0.0.1'] }
  };
  const file = join(directory, 'wui.json5');
  await writeFile(file, JSON.stringify(config));
  const { app, runtime } = await api({ config: configSchema.parse(config) });
  let ui;
  try {
    await app.listen({ host: '127.0.0.1', port: apiPort });
    const admin = uuid();
    const oauth = uuid();
    await runtime.sql.query(
      'INSERT INTO accounts(id,label,username,password_hash,admin,enabled) VALUES ($1,$2,$3,$4,1,1)',
      admin, 'Fixture administrator', 'fixture-admin', await passwordHash({ password: localPassword })
    );
    await runtime.sql.query('INSERT INTO accounts(id,label,admin,enabled) VALUES ($1,$2,0,1)', oauth, 'Fixture OAuth');
    await runtime.sql.query('INSERT INTO identities(kind,issuer,subject,account_id) VALUES ($1,$2,$3,$4)',
      'oauth', issuer + '/', 'fixture-subject', oauth);
    ui = spawn(process.execPath, ['build/index.js'], {
      env: { ...process.env, WUI_CONFIG: file, ORIGIN: publicOrigin, HOST: '127.0.0.1', PORT: String(uiPort) },
      stdio: 'ignore'
    });
    await eventually(() => fetch(publicOrigin + '/livez').then(response => response.ok, () => false));
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(publicOrigin);
    await page.getByLabel('Username').fill('fixture-admin');
    await page.getByLabel('Password', { exact: true }).fill(localPassword);
    await page.getByRole('button', { name: 'Sign in with password' }).click();
    await expect(page).toHaveURL(publicOrigin + '/monitor');
    await page.goto(publicOrigin + '/settings/accounts');

    const groups = page.getByRole('textbox', { name: 'Required OAuth groups' });
    await groups.fill('  cameras\toperators\n\nreviewers  ');
    const groupReply = page.waitForResponse(response =>
      response.request().method() === 'PUT' && new URL(response.url()).pathname.endsWith('/admin/oidc-groups'));
    await page.getByRole('button', { name: 'Save group requirement' }).click();
    const savedGroups = await groupReply;
    expect(savedGroups.request().postDataJSON().requiredGroups).toEqual(['cameras', 'operators', 'reviewers']);
    expect((await savedGroups.json()).outcome).toBe('confirmed');
    await expect(page.getByRole('button', { name: 'Save group requirement' })).toBeDisabled();
    await page.reload();
    await expect(groups).toHaveValue('cameras\noperators\nreviewers');
    await expect(page.getByText(/Separate group names with spaces or newlines/)).toBeVisible();

    const row = page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: /^Fixture OAuth/ }) });
    const role = page.getByRole('combobox', { name: 'Role for Fixture OAuth' });
    await expect(role).toHaveValue('user');
    await expect(role.locator('option')).toHaveText(['Viewer', 'User', 'Admin']);
    await expect(page.getByRole('combobox', { name: 'Role for Fixture administrator' })).toBeDisabled();
    await role.selectOption('admin');
    expect((await runtime.sql.query('SELECT admin FROM accounts WHERE id=$1', oauth))[0].admin).toBe(0);
    page.once('dialog', dialog => dialog.dismiss());
    await row.getByRole('button', { name: 'Save role' }).click();
    expect((await runtime.sql.query('SELECT admin FROM accounts WHERE id=$1', oauth))[0].admin).toBe(0);
    await expect(role).toHaveValue('admin');

    let confirmation;
    page.once('dialog', dialog => { confirmation = dialog.message(); return dialog.accept(); });
    const roleReply = page.waitForResponse(response =>
      response.request().method() === 'PUT' && new URL(response.url()).pathname.endsWith('/accounts/' + oauth + '/role'));
    await row.getByRole('button', { name: 'Save role' }).click();
    const savedRole = await roleReply;
    expect(confirmation).toContain('Change Fixture OAuth to Admin?');
    expect(savedRole.request().postDataJSON()).toMatchObject({ role: 'admin', confirmation: true });
    expect((await savedRole.json()).outcome).toBe('confirmed');
    await expect(row.getByText('Instance administrator', { exact: true })).toBeVisible();
    await expect(row.getByRole('button', { name: 'Save role' })).toBeDisabled();
    await page.reload();
    await expect(role).toHaveValue('admin');
    expect(errors).toEqual([]);
  } finally {
    if (ui && ui.exitCode === null && ui.signalCode === null) {
      const stopped = once(ui, 'exit');
      ui.kill();
      await stopped;
    }
    app.server.closeAllConnections();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
