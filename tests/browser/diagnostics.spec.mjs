import { test, expect } from '@playwright/test';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { api } from '../../dist/server/api.js';
import { configSchema } from '../../dist/server/config.js';
import { passwordHash } from '../../dist/server/auth.js';
import { eventually, fixtureBridge, localPassword, hop, uuid } from '../support.mjs';

const reserve = async () => {
  const listener = createServer().listen(0,'127.0.0.1');
  await once(listener,'listening');
  const port = listener.address().port;
  await new Promise(resolve=>listener.close(resolve));
  return port;
};

for (const mode of ['browser','proxy']) {
  test('admin diagnostics, archives and a disabled camera in '+mode+' mode', async ({page})=>{
    const directory = await mkdtemp(join(tmpdir(),'wui-diagnostics-'));
    const fixture = await fixtureBridge({firmwareCameras:mode==='browser'?['alpha']:[]});
    await fixture.reportInventory(['alpha','beta'],{alpha:'952700TEST000001',beta:'952700TEST000002'},
      {alpha:{identitySource:'uid',displayName:'Kitchen'},beta:{identitySource:'uid',displayName:'Garden'}});
    const uiPort = await reserve(), apiPort = await reserve();
    const ingressPort = mode === 'browser' ? await reserve() : uiPort;
    const publicOrigin = 'http://127.0.0.1:'+ingressPort, upstream = 'http://127.0.0.1:'+apiPort;
    const config = {
      publicOrigin, auth:{mode:'local'}, database:{driver:'sqlite',path:join(directory,'app.sqlite')},
      bridges:[fixture.config],httpApi:{mode,browserBasePath:'/front',proxy:{basePath:'/front',upstreamBasePath:'/node',upstreamBaseUrl:upstream}},
      ...(mode==='proxy'?{forward:{secret:hop,peers:['127.0.0.1']}}:{})
    };
    const file = join(directory,'wui.json5');
    await writeFile(file,JSON.stringify(config));
    const {app,runtime}=await api({config:configSchema.parse(config)});
    const edge = mode === 'browser' ? createServer((incoming,outgoing)=>{
      const target = incoming.url.startsWith('/front/') ? upstream : 'http://127.0.0.1:'+uiPort;
      const proxy = request(new URL(incoming.url,target),{method:incoming.method,headers:incoming.headers},from=>{
        outgoing.writeHead(from.statusCode,from.headers);from.pipe(outgoing);
      });
      proxy.on('error',()=>outgoing.end());
      outgoing.on('close',()=>proxy.destroy());
      incoming.pipe(proxy);
    }).listen(ingressPort,'127.0.0.1') : undefined;
    const ui = spawn(process.execPath,['build/index.js'],{
      env:{...process.env,WUI_CONFIG:file,ORIGIN:publicOrigin,HOST:'127.0.0.1',PORT:String(uiPort)},stdio:'ignore'
    });
    try {
      await app.listen({host:'127.0.0.1',port:apiPort});
      await runtime.bridges.get('lab').refreshInventory();
      await runtime.sync();
      await runtime.sql.query('INSERT INTO accounts(id,label,username,password_hash,admin,enabled) VALUES ($1,$2,$3,$4,1,1)',
        uuid(),'Fixture','fixture-admin',await passwordHash({password:localPassword}));
      const [{id}] = await runtime.sql.query('SELECT id FROM cameras WHERE remote_id=$1','952700TEST000001');
      const settings = publicOrigin+'/settings/cameras?camera='+id;
      await eventually(()=>fetch(publicOrigin+'/livez').then(response=>response.ok,()=>false));
      const errors=[];
      page.on('pageerror',error=>errors.push(error.message));
      const button = name=>page.getByRole('button',{name,exact:true});
      await page.goto(publicOrigin);
      await page.getByLabel('Username').fill('fixture-admin');
      await page.getByLabel('Password',{exact:true}).fill(localPassword);
      await button('Sign in with password').click();
      await expect(page).toHaveURL(publicOrigin+'/monitor');
      await page.goto(settings);
      await expect(page.locator('.settings-nav .administration-heading ~ a')).toHaveText([
        'Accounts','Camera enrollment','Camera grants','Camera diagnostics','UI','Network','Event history','Private bridges','Bridge callback'
      ]);
      const headings = page.locator('details.settings-disclosure > summary h2');
      const communication = page.locator('details.settings-disclosure').filter({has:page.locator('summary h2',{hasText:'Bridge communication'})});
      const summary = communication.locator('summary');
      const tip = button('Information about Bridge communication');
      const explanation = page.getByRole('tooltip').filter({hasText:'Disabling stops bridge polling'});
      await expect(headings.last()).toHaveText('Bridge communication');
      if (mode==='browser') await expect(headings.nth(-2)).toHaveText('Camera firmware');
      await expect(communication).toHaveJSProperty('open',false);
      await expect(page.getByText('Disabling stops bridge polling',{exact:false})).toBeHidden();
      await tip.click();
      await expect(explanation).toBeVisible();
      await expect(communication).toHaveJSProperty('open',false);
      await page.keyboard.press('Escape');
      await expect(explanation).toBeHidden();
      await summary.click();
      await page.locator('a[href="/settings/diagnostics?camera='+id+'"]').click();
      await expect(page).toHaveURL(publicOrigin+'/settings/diagnostics?camera='+id);
      const polling = page.getByRole('checkbox',{name:'Enable active log pulling'});
      const interval = page.getByLabel('Poll every (minutes)');
      const modeChoice = page.getByLabel('Save new downloads',{exact:true});
      const defaults = page.getByLabel('Default files',{exact:true});
      await expect(polling).toBeVisible();
      await expect(polling).not.toBeChecked();
      await expect(polling).toBeDisabled();
      await expect(interval).toHaveValue('10');
      await expect(defaults.locator('option:checked')).toHaveText('Reports and raw files');
      await expect(modeChoice.locator('option:checked')).toHaveText('Reports and raw files (default)');
      await expect(page.getByText(/Each download runs a camera network test/)).toBeHidden();
      await button('Information about Camera diagnostics').click();
      await expect(page.getByRole('tooltip')).toContainText('20 seconds');
      await page.keyboard.press('Escape');
      await page.getByRole('link',{name:'Set storage directory'}).click();
      await page.getByLabel('Directory on the WUI API host',{exact:true}).fill(directory);
      page.once('dialog',dialog=>dialog.dismiss());
      await button('Save storage settings').click();
      await expect(polling).toBeDisabled();
      page.once('dialog',dialog=>dialog.accept());
      await button('Save storage settings').click();
      await expect(page.getByText('Storage settings saved.')).toBeVisible();
      await expect(polling).toBeEnabled();
      await expect(polling).not.toBeChecked();
      const days = page.getByLabel('Keep for (days)',{exact:true});
      const cap = page.getByLabel('Maximum captures',{exact:true});
      const cameraSave = button('Save camera storage');
      const selectCamera = async name => {
        await page.locator('button.search-trigger').click();
        await page.getByRole('option',{name}).click();
      };
      await expect(days).toHaveAttribute('placeholder','Default · 7');
      await expect(cap).toHaveAttribute('placeholder','Default · 100');
      await days.fill('30');
      await modeChoice.selectOption('reports');
      await cameraSave.click();
      await expect(page.getByText('Camera storage settings saved.')).toBeVisible();
      await selectCamera(/Garden/);
      await expect(days).toHaveValue('');
      await expect(modeChoice).toHaveValue('');
      await modeChoice.selectOption('off');
      await cameraSave.click();
      await expect(polling).toBeDisabled();
      await expect(page.getByRole('link',{name:'Enable storage'})).toBeVisible();
      await selectCamera(/Kitchen/);
      await expect(days).toHaveValue('30');
      await expect(modeChoice).toHaveValue('reports');
      await page.getByLabel('Default maximum captures').fill('150');
      await defaults.selectOption({label:'Support reports only'});
      await button('Save storage settings').click();
      await expect(cap).toHaveAttribute('placeholder','Default · 150');
      await expect(days).toHaveValue('30');
      await days.fill('');
      page.once('dialog',dialog=>dialog.accept());
      await cameraSave.click();
      await expect(cameraSave).toBeDisabled();
      await page.reload();
      await expect(days).toHaveValue('');
      await expect(modeChoice).toHaveValue('reports');
      await expect(defaults.locator('option:checked')).toHaveText('Support reports only');
      await polling.check();
      await expect(interval).toHaveValue('10');
      await button('Save polling schedule').click();
      await expect(page.getByText('Polling schedule saved.')).toBeVisible();
      await page.reload();
      await expect(polling).toBeChecked();
      await expect(interval).toHaveValue('10');
      await expect(page.getByText(/^Next scheduled test/)).toBeVisible();
      await polling.uncheck();
      await button('Save polling schedule').click();
      await expect(page.getByText('Polling schedule saved.')).toBeVisible();
      await expect(page.getByText(/^Next scheduled test/)).toHaveCount(0);
      page.once('dialog',dialog=>dialog.dismiss());
      await button('Download raw diagnostics').click();
      expect(fixture.diagnosticCalls).toHaveLength(0);
      const ready = page.waitForEvent('download');
      await button('Download support report').click();
      const file = await ready;
      expect(file.suggestedFilename()).toBe('support-report.txt');
      expect((await readFile(await file.path(),'utf8'))).not.toContain('private-fixture');
      await page.getByLabel('Search text').fill('packet loss');
      await page.getByLabel(/lab\/alpha/).check();
      await button('Search archive').click();
      await expect(page.locator('.match')).toHaveCount(1);
      expect(fixture.diagnosticCalls).toHaveLength(1);
      await page.setViewportSize({width:375,height:812});
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
      await page.goto(settings);
      await expect(communication).toHaveJSProperty('open',false);
      await tip.focus();
      await expect(explanation).toBeVisible();
      await page.keyboard.press('Escape');
      await summary.press('Enter');
      await page.getByLabel('Disable for').selectOption('untilRestart');
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
      await button('Disable camera communication').click();
      await expect(button('Enable camera communication')).toBeVisible();
      for (const dest of ['/monitor?camera='+id,'/dashboard','/status']) {
        await page.goto(publicOrigin+dest);
        await expect(page.locator('[data-status="disabled"]').first()).toHaveText('Disabled');
      }
      await page.goto(settings);
      await expect(page.locator('[data-status="disabled"]').first()).toHaveText('Disabled');
      await summary.click();
      await button('Enable camera communication').click();
      await expect(button('Disable camera communication')).toBeVisible();
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      edge?.closeAllConnections();
      edge?.close();
      ui.kill();
      await app.close();
      await fixture.close();
      await rm(directory,{recursive:true,force:true});
    }
  });
}
