import { test, expect } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { api } from '../../dist/server/api.js';
import { configSchema } from '../../dist/server/config.js';
import { passwordHash } from '../../dist/server/auth.js';
import { fixtureBridge, eventually, hop, uuid, localPassword } from '../support.mjs';

test('hotspots scan the whole period, compare stills and toggle the overlay independently', async ({ page }) => {
  const bridge = await fixtureBridge({ recordings: true, apiEvents: true });
  const dir = await mkdtemp(join(tmpdir(), 'wui-hotspots-'));
  const ports = await Promise.all([0, 1].map(async () => {
    const listener = createServer().listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const { port } = listener.address();
    await new Promise(resolve => listener.close(resolve));
    return port;
  }));
  const [uiPort, apiPort] = ports, origin = 'http://127.0.0.1:' + uiPort;
  const config = { publicOrigin: origin, auth: { mode: 'local' }, database: { driver: 'sqlite', path: ':memory:' },
    bridges: [bridge.config], forward: { secret: hop, peers: ['127.0.0.1'] },
    httpApi: { mode: 'proxy', proxy: { basePath: '/front', upstreamBasePath: '/api', upstreamBaseUrl: 'http://127.0.0.1:' + apiPort } } };
  const file = join(dir, 'config.json');
  await writeFile(file, JSON.stringify(config));
  const { app, runtime } = await api({ config: configSchema.parse(config) });
  let ui;
  try {
    await app.listen({ host: '127.0.0.1', port: apiPort });
    ui = spawn(process.execPath, ['build/index.js'], {
      env: { ...process.env, WUI_CONFIG: file, ORIGIN: origin, HOST: '127.0.0.1', PORT: String(uiPort) }, stdio: 'ignore'
    });
    await runtime.sql.query('INSERT INTO accounts(id,label,username,password_hash,admin,enabled) VALUES ($1,$2,$3,$4,1,1)',
      uuid(), 'Operator', 'operator', await passwordHash({ password: localPassword }));
    const camera = await eventually(async () => (await runtime.sql.query('SELECT id FROM cameras WHERE remote_id=$1', 'alpha'))[0]);
    await eventually(() => fetch(origin + '/livez').then(r => r.ok, () => false));
    await page.goto(origin);
    await page.getByLabel('Username').fill('operator');
    await page.getByLabel('Password', { exact: true }).fill(localPassword);
    await page.getByRole('button', { name: 'Sign in with password' }).click();
    await expect(page).toHaveURL(origin + '/monitor');

    const videoFile = join(dir, 'middle.mp4');
    execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','color=black:s=160x90:r=5:d=2',
      '-vf',"drawbox=x=0:y=0:w=80:h=90:color=white:t=fill:enable='between(t,0.6,1.2)'",
      '-c:v','libx264','-threads','1','-movflags','+faststart',videoFile]);
    const video = await readFile(videoFile);
    let videoReads = 0, maskReads = 0;
    await page.route('**/recordings/*/video', async route => {
      videoReads++;
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
      const start = Number(range?.[1] ?? 0), end = Math.min(Number(range?.[2] || video.length - 1), video.length - 1);
      await route.fulfill({ status: range ? 206 : 200, contentType: 'video/mp4', body: video.subarray(start, end + 1),
        headers: { 'accept-ranges': 'bytes', ...(range ? { 'content-range': 'bytes ' + start + '-' + end + '/' + video.length } : {}) } });
    });
    await page.route('**/options/motionZone', async route => {
      maskReads++;
      await route.fulfill({ json: { zone: { width: 2, height: 1, cells: '01', revision: 'a'.repeat(64) } } });
    });

    let releaseListing;
    const holdListing = new Promise(resolve => { releaseListing = resolve; });
    await page.route(/\/cameras\/[^/]+\/(recordings|time-lapse\/photos)\?date=/, async route => {
      await holdListing;
      await route.continue();
    });
    await page.goto(origin + '/recordings?camera=' + camera.id + '&date=2026-11-17');
    const search = page.getByRole('button', { name: 'Search recordings' });
    const downloads = page.getByRole('button', { name: 'Bulk downloads', exact: true });
    const hotspots = page.getByRole('button', { name: 'Motion hotspots', exact: true });
    const panel = page.locator('#recording-hotspots'), exports = page.locator('#recording-downloads');
    await expect(hotspots).toBeVisible();
    await expect(downloads).toBeVisible();
    await expect(panel).toBeHidden();
    await expect(exports).toBeHidden();
    expect(maskReads).toBe(0);
    const [searchBox, downloadBox, hotspotBox] = await Promise.all([search, downloads, hotspots].map(el => el.boundingBox()));
    expect(downloadBox.x).toBeGreaterThan(searchBox.x + searchBox.width);
    expect(hotspotBox.x).toBeGreaterThan(downloadBox.x + downloadBox.width);
    expect(Math.abs(searchBox.y - hotspotBox.y)).toBeLessThan(2);
    const toolbar = await page.locator('.recording-search').boundingBox();
    expect(Math.abs(hotspotBox.x + hotspotBox.width - toolbar.x - toolbar.width)).toBeLessThan(2);
    await downloads.click();
    await expect(exports).toBeVisible();
    await expect(panel).toBeHidden();
    await hotspots.click();
    await expect(panel).toBeVisible();
    await expect(exports).toBeVisible();
    await downloads.click();
    await expect(exports).toBeHidden();
    await expect(hotspots).toHaveAttribute('aria-expanded', 'true');
    await expect(downloads).toHaveAttribute('aria-expanded', 'false');
    releaseListing();
    await expect(page.locator('.timeline-rail')).toBeVisible();
    expect(await panel.evaluate(el => Boolean(el.compareDocumentPosition(document.querySelector('.timeline-rail')) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    const bounds = panel.locator('.bounds');
    await expect(bounds).toHaveCount(1);
    const tooltip = panel.getByRole('button', { name: /about Motion hotspots/i });
    await tooltip.click();
    await expect(panel.getByRole('tooltip')).toBeVisible();
    await expect(bounds).toBeVisible();
    await page.keyboard.press('Escape');
    for (const width of [1440, 375, 320]) {
      await page.setViewportSize({ width, height: 820 });
      const gap = await panel.evaluate(el => el.querySelector('.bounds').getBoundingClientRect().top - el.querySelector('.row').getBoundingClientRect().bottom);
      expect(gap).toBeGreaterThan(3);
      expect(gap).toBeLessThan(25);
      expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const toolbar = page.locator('form.recording-search');
      expect(await toolbar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      for (const input of await bounds.locator('input[type=time]').all()) {
        expect((await input.boundingBox()).width).toBeGreaterThanOrEqual(155);
      }
    }
    await page.setViewportSize({ width: 1440, height: 820 });
    await bounds.getByLabel('Start time').fill('12:00:00');
    await bounds.getByLabel('End time').fill('12:00:02');
    await panel.getByRole('button', { name: 'Show hotspots' }).click();
    await expect(panel.locator('figcaption')).toHaveText(/Video frames · 10 .* Time-lapse photos · 0 .* Comparisons · 9/);
    const sample = () => panel.locator('canvas').first().evaluate(c => [30, 290].map(x => c.getContext('2d').getImageData(x, 90, 1, 1).data[0]));
    const colors = await sample();
    expect(colors[0]).toBeGreaterThan(180);
    expect(colors[1]).toBeLessThan(15);
    const reads = videoReads;
    const method = panel.getByRole('combobox', { name: 'Comparison method' });
    await method.selectOption('contours');
    // This clip changes the whole left half. Only its right-hand boundary is an outline.
    await expect.poll(async () => (await sample())[0]).toBeLessThan(15);
    const edge = await panel.locator('canvas').evaluate(c => c.getContext('2d').getImageData(159, 90, 1, 1).data[0]);
    expect(edge).toBeGreaterThan(160);
    await hotspots.click();
    await expect(panel).toBeHidden();
    await hotspots.click();
    await expect(method).toHaveValue('contours');
    await expect(panel.locator('canvas')).toBeVisible();
    await method.selectOption('compensated');
    await method.selectOption('brightness');
    await expect.poll(sample).toEqual(colors);
    expect(videoReads).toBe(reads);
    const fullHeat = panel.getByRole('slider', {name:/Full heat at/});
    await fullHeat.focus();
    await fullHeat.press('End');
    await expect.poll(async () => (await sample())[0]).toBeLessThan(colors[0] - 50);
    const tuned = await sample();
    await bounds.getByLabel('End time').fill('12:00:03');
    await expect(panel.getByText(/Time range changed.*12:00:02/)).toBeVisible();
    expect(await sample()).toEqual(tuned);
    await bounds.getByLabel('End time').fill('12:00:02');
    await expect(panel.getByText(/Time range changed/)).toHaveCount(0);
    await panel.getByRole('checkbox').check();
    await expect(panel.locator('figure svg')).toBeVisible();
    await panel.getByRole('checkbox').uncheck();
    await expect(panel.locator('figure svg')).toHaveCount(0);
    expect(await sample()).toEqual(tuned);
    expect(videoReads).toBe(reads);
    expect(maskReads).toBe(1);

    bridge.setRecordingCount(0);
    await panel.getByRole('button', { name: 'Add period' }).click();
    const second = bounds.nth(1);
    await second.getByLabel('Start time').fill('09:15:00');
    await second.getByLabel('End time').fill('12:45:00');
    await panel.getByRole('button', { name: 'Show hotspots' }).click();
    await expect(panel.locator('figcaption').nth(1)).toHaveText(/Video frames · 0 .* Time-lapse photos · 2 .* Comparisons · 1/);
    expect(videoReads).toBe(reads);
    await second.getByLabel('End time').fill('09:16:00');
    await panel.getByRole('button', { name: 'Show hotspots' }).click();
    await expect(panel.getByText(/Only one image was available/)).toBeVisible();
    await second.getByLabel('Start time').fill('09:15:01');
    await panel.getByRole('button', { name: 'Show hotspots' }).click();
    await expect(panel.getByText('No recorded images were found in this period.')).toBeVisible();
    await panel.getByRole('button', { name: 'Remove period' }).last().click();
    await expect(bounds).toHaveCount(1);
    await expect(panel.locator('canvas')).toHaveCount(1);
    await page.locator('form.recording-search input[type=date]').fill('2026-11-18');
    await expect(panel.getByText(/Time range changed.*2026-11-17/)).toBeVisible();
    expect(await sample()).toEqual(tuned);
  } finally {
    ui?.kill();
    await app.close();
    await bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});
