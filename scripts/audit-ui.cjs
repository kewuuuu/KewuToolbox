// Run against the renderer only; all browser data lives in a disposable context.
const { chromium, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

async function main() {
  const baseUrl = process.argv[2] || 'http://127.0.0.1:8085';
  const outputPath = path.resolve('output/playwright');
  fs.mkdirSync(outputPath, { recursive: true });
  const browser = await chromium.launch({ headless: true,
    channel: process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe') ? 'msedge' : undefined });
  const errors = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.goto(`${baseUrl}/#/clock`);
    await page.waitForLoadState('networkidle');

    // Inspect the rendered controls before exercising them.
    console.log('Initial controls:', await page.getByRole('button').allTextContents());
    await page.getByRole('tab', { name: '倒计时', exact: true }).click();
    await page.getByPlaceholder('任务名称（可选）').fill('离开页面仍提醒');
    await page.getByPlaceholder('时长（秒）').fill('2');
    await page.getByRole('button', { name: '添加', exact: true }).click();
    await page.getByRole('button', { name: '开始', exact: true }).click();
    await page.getByRole('link', { name: '计算器', exact: true }).click();
    const expression = page.getByPlaceholder('请输入，如：2*(3+4)^2 或 x^2-5x+6=0');
    await expression.fill('x^2-5x+6=0');
    await expect(page.getByText('方程解：x1=2，x2=3', { exact: true })).toBeVisible();
    await expect(page.getByText('倒计时已完成', { exact: true })).toBeVisible({ timeout: 6000 });
    // Wait for the ordinary persistence tick, then verify a fresh page load.
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('kewu-toolbox-state') || '{}')
      .countdownTasks?.some(task => task.title === '离开页面仍提醒' && task.completed))).toBe(true);
    await page.reload();
    await expect(expression).toHaveValue('x^2-5x+6=0');

    const routes = [
      ['专注', '/pomodoro'], ['时钟', '/clock'], ['进程管理', '/monitoring'],
      ['数据统计', '/analytics'], ['待办列表', '/todos'], ['归档列表', '/archives'],
      ['计算器', '/calculator'], ['剪贴板', '/clipboard'], ['设置', '/settings'],
    ];
    for (const [label, route] of routes) {
      await page.getByRole('link', { name: label, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`#${route}$`));
      await expect(page.locator('header h1')).toBeVisible();
    }
    await page.screenshot({ path: path.join(outputPath, 'settings.png'), fullPage: true });
    if (errors.length) throw new Error(`Browser errors: ${errors.join('\n')}`);
    console.log('PASS: route smoke checks, calculator, countdown across navigation, persistence; no browser errors.');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
