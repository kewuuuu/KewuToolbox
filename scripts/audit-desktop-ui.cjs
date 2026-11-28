const { chromium, _electron, expect } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function main() {
  const baseUrl = process.argv[2] || 'http://127.0.0.1:8085';
  const rendererUrl = process.argv[3] === '--production' ? pathToFileURL(path.resolve('dist/index.html')).href : baseUrl;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kewu-renderer-audit-'));
  let desktop;
  const browser = await chromium.launch({ headless: true,
    channel: process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe') ? 'msedge' : undefined });
  try {
    const fixturePage = await browser.newPage();
    await fixturePage.goto(baseUrl);
    await fixturePage.waitForLoadState('networkidle');
    const seed = await fixturePage.evaluate(async () => (await import('/src/data/initialState.ts')).createInitialState());
    const seedPath = path.join(root, 'seed.json');
    fs.writeFileSync(seedPath, JSON.stringify(seed));
    console.log('Starting isolated Electron with 100001 archive fixtures...');
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    desktop = await _electron.launch({ executablePath: require('electron'),
      args: [path.join(__dirname, 'renderer-db-harness.cjs'), root, seedPath, rendererUrl], env, timeout: 45000 });
    const page = await desktop.firstWindow();
    console.log('Electron renderer attached.');
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await expect(page.getByText('共 100001 项', { exact: false })).toBeVisible({ timeout: 30000 });
    await expect(page.getByText('bulk archive 000000', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '下一页', exact: true }).click();
    await expect(page.getByText('bulk archive 000050', { exact: true })).toBeVisible();
    const state = await page.evaluate(() => window.desktopApi.getState());
    for (const key of ['todos', 'archives', 'stopwatchRecords', 'countdownTasks']) {
      if (state[key].length) throw new Error(`${key} leaked into the global snapshot`);
    }
    await page.getByRole('link', { name: '待办列表', exact: true }).click();
    console.log('Todo controls:', await page.getByRole('button').allTextContents());
    await page.getByRole('button', { name: /新建|添加待办/ }).click();
    const titleInput = page.getByPlaceholder(/任务标题|待办标题|任务名称/).first();
    await titleInput.fill('desktop SQL todo');
    console.log('Create controls:', await page.getByRole('button').allTextContents());
    await page.getByRole('button', { name: /确认创建|创建待办|^创建$/ }).click();
    await page.getByText('desktop SQL todo', { exact: true }).click();
    const insight = page.getByPlaceholder('记录你的心得和想法...');
    await insight.fill('a draft written through the row API');
    // Reload during a delayed IPC acknowledgement: the final row flush must preserve the last edit.
    await page.reload();
    await expect(insight).toHaveValue('a draft written through the row API');
    await page.getByRole('link', { name: '时钟', exact: true }).click();
    await page.getByRole('tab', { name: '倒计时', exact: true }).click();
    await page.getByPlaceholder('任务名称（可选）').fill('SQL countdown');
    await page.getByPlaceholder('时长（秒）').fill('2');
    await page.getByRole('button', { name: '添加', exact: true }).click();
    await page.getByRole('button', { name: '开始', exact: true }).click();
    await page.getByRole('link', { name: '计算器', exact: true }).click();
    await expect(page.getByText('倒计时已完成', { exact: true })).toBeVisible({ timeout: 6000 });
    if (errors.length) throw new Error(errors.join('\n'));
    console.log(`PASS (${process.argv[3] === '--production' ? 'production file' : 'dev'}): real Electron/preload + SQLite, 100001 archive groups paged, row detail persistence, global SQL countdown.`);
  } finally {
    if (desktop) await desktop.close();
    await browser.close();
    if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('kewu-renderer-audit-')) throw new Error('Unexpected audit directory');
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
