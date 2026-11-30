// An isolated renderer with a mock desktop bridge; no real browser or app data.
const { chromium, expect } = require('@playwright/test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function main() {
  const url = process.argv.slice(2).find(argument => /^https?:\/\//.test(argument)) || 'http://127.0.0.1:8087';
  const browser = await chromium.launch({ headless: true, channel: process.platform === 'win32' ? 'msedge' : undefined });
  const errors = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
    const seedPage = await context.newPage();
    await seedPage.goto(url);
    await seedPage.waitForLoadState('networkidle');
    const seed = await seedPage.evaluate(async () => (await import('/src/data/initialState.ts')).createInitialState());
    seed.dataDirectoryPath = 'fixture-database';
    seed.logFilePath = 'fixture-database/logs/app.log';
    await seedPage.close();
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(({ seed }) => {
      const storageKey = 'browser-plugin-manager-fixture';
      let records = JSON.parse(localStorage.getItem(storageKey) || 'null') || [{ pluginId: 'official-browser-bridge-edge-fixture',
        displayName: 'Edge 测试配置', pluginVersion: '1.1.1', browserId: 'edge', lastSeenAt: new Date().toISOString(),
        enabled: true, revision: 1, online: true }];
      const fixture = window.pluginFixture = { failNextToggle: false, failClear: true, failPrepare: false, failOpen: false, holdPoll: false, pendingPoll: null,
        copied: '', opened: [], expectedDirectories: [], records: () => records };
      const ok = async () => ({ ok: true });
      window.desktopApi = {
        isElectron: true, getState: async () => seed, onState: () => () => {}, saveUserState: ok,
        flushUserState: () => ({ ok: true }), getDataFilePath: async () => seed.dataDirectoryPath,
        getAppVersion: async () => '2.5.1', getStorageStatus: async () => null,
        onUpdateProgress: () => () => {},
        getBrowserPlugins: async payload => {
          fixture.expectedDirectories.push(payload.expectedDataDirectoryPath);
          const response = { ok: true, plugins: structuredClone(records) };
          if (fixture.holdPoll) return new Promise(resolve => { fixture.pendingPoll = () => resolve(response); });
          return response;
        },
        setBrowserPluginEnabled: async payload => {
          fixture.expectedDirectories.push(payload.expectedDataDirectoryPath);
          if (fixture.failNextToggle) { fixture.failNextToggle = false; return { ok: false, detail: '模拟磁盘不可写' }; }
          records = records.map(record => record.pluginId === payload.pluginId ? { ...record, enabled: payload.enabled, revision: record.revision + 1 } : record);
          localStorage.setItem(storageKey, JSON.stringify(records));
          return { ok: true, plugin: structuredClone(records[0]) };
        },
        prepareBrowserExtension: async () => fixture.failPrepare ? { ok: false, error: 'browser_extension_conflict' }
          : { ok: true, version: '1.1.1', path: "D:\\测试 & %TEMP%\\plugins\\browser-extension-1.1.1" },
        writeClipboardItem: async item => { fixture.copied = item.text; return { ok: true }; },
        openBrowserExtensionSettings: async payload => { if (fixture.failOpen) return { ok: false, error: 'browser_not_found' }; fixture.opened.push(payload.browserId); return { ok: true }; },
        clearDiagnosticLogs: async () => fixture.failClear ? { ok: false, detail: '模拟备份日志被占用' } : { ok: true },
      };
    }, { seed });
    await page.goto(`${url}/#/settings?tab=plugins`);
    await page.waitForLoadState('networkidle');
    console.log('Plugin controls:', await page.getByRole('button').allTextContents());
    const toggle = page.getByRole('switch', { name: 'Edge 测试配置 网页采集' });
    await expect(toggle).toBeChecked();

    await page.evaluate(() => { window.pluginFixture.failNextToggle = true; });
    await toggle.click();
    await expect(page.getByText('修改网页采集状态失败', { exact: true })).toBeVisible();
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await page.reload();
    await expect(toggle).not.toBeChecked();
    await expect(page.getByText(/网页采集已暂停/)).toBeVisible();

    // A late poll taken before a successful toggle must not flip the switch back.
    await page.evaluate(() => { window.pluginFixture.holdPoll = true; });
    await expect.poll(() => page.evaluate(() => typeof window.pluginFixture.pendingPoll)).toBe('function');
    await toggle.click();
    await expect(toggle).toBeChecked();
    await page.evaluate(() => { window.pluginFixture.holdPoll = false; window.pluginFixture.pendingPoll(); });
    await expect(toggle).toBeChecked();

    await page.evaluate(() => { window.pluginFixture.failPrepare = true; });
    await page.getByRole('button', { name: '准备插件文件', exact: true }).click();
    await expect(page.getByText('准备插件文件失败', { exact: true })).toBeVisible();
    await expect(page.getByText(/同版本插件目录已有修改或未知文件/)).toBeVisible();
    await page.evaluate(() => { window.pluginFixture.failPrepare = false; });
    await page.getByRole('button', { name: '准备插件文件', exact: true }).click();
    const directory = page.getByRole('textbox', { name: '浏览器插件加载目录' });
    await expect(directory).toHaveValue("D:\\测试 & %TEMP%\\plugins\\browser-extension-1.1.1");
    await page.getByRole('button', { name: '复制目录', exact: true }).click();
    assert.equal(await page.evaluate(() => window.pluginFixture.copied), await directory.inputValue());
    await page.evaluate(() => { window.pluginFixture.failOpen = true; });
    await page.getByRole('button', { name: '打开 Edge 扩展页', exact: true }).click();
    await expect(page.getByText(/未找到已安装的 Edge/)).toBeVisible();
    await page.evaluate(() => { window.pluginFixture.failOpen = false; });
    await page.getByRole('button', { name: '打开 Edge 扩展页', exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.pluginFixture.opened), ['edge']);
    assert.ok((await page.evaluate(() => window.pluginFixture.expectedDirectories)).every(item => item === 'fixture-database'));
    fs.mkdirSync('output/playwright', { recursive: true });
    await page.screenshot({ path: path.resolve('output/playwright/plugin-manager.png'), fullPage: true });

    await page.getByRole('tab', { name: '控制台', exact: true }).click();
    await page.getByRole('button', { name: '清空日志', exact: true }).click();
    await expect(page.getByText('清空日志失败', { exact: true })).toBeVisible();
    await expect(page.getByText('已清空日志', { exact: true })).not.toBeVisible();
    await page.evaluate(() => { window.pluginFixture.failClear = false; });
    await page.getByRole('button', { name: '清空日志', exact: true }).click();
    await expect(page.getByText('已清空日志', { exact: true })).toBeVisible();
    assert.deepEqual(errors, []);
    console.log('PASS: plugin pause/reload/resume, failed saves, stale polls, prepared paths, explicit browser action, log failure feedback.');
  } finally { await browser.close(); }
}
async function run() {
  let server;
  try {
    if (process.argv.includes('--with-server')) {
      const { createServer } = await import('vite');
      server = await createServer({ server: { host: '127.0.0.1', port: 8087, strictPort: true } });
      await server.listen();
    }
    await main();
  } finally { if (server) await server.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
