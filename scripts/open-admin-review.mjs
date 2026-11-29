// Open an interactive browser against the existing isolated consolidation fixture.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixtureDir = resolve(root, '.local-test/consolidation');
const frontend = 'http://localhost:3041';
const api = 'http://127.0.0.1:8041';
const auth = JSON.parse(await readFile(resolve(fixtureDir, 'auth.json'), 'utf8'));
assert.ok(auth.synthetic && auth.base_url === api &&
  resolve(auth.database) === resolve(fixtureDir, 'my-island-test.sqlite3') && auth.admin_browser_session,
  'Start the local synthetic consolidation fixture first');

const smoke = process.argv.includes('--check');
const browser = await chromium.launch({ headless: smoke });
try {
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width: 1366, height: 768 } });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    return [frontend, api].includes(url.origin) || ['data:', 'blob:'].includes(url.protocol)
      ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  await page.goto(frontend + '/favicon.svg');
  assert.equal(new URL(page.url()).origin, frontend);
  await page.evaluate(token => {
    sessionStorage.setItem('my_island_admin_session', token);
    sessionStorage.setItem('my_island_school_admin_session', token);
  }, auth.admin_browser_session);
  await page.goto(frontend + '/admin');
  await page.getByRole('heading', { name:'Расписание школы' }).waitFor();
  if (smoke) {
    await page.getByRole('button', { name:'Открыть расписание' }).click();
    await page.locator('.constructor').waitFor();
    console.log('Authenticated synthetic dashboard and constructor opened.');
  } else {
    console.log('Тестовая админка открыта. Закройте окно браузера, чтобы закончить просмотр.');
    await new Promise(resolve => browser.once('disconnected', resolve));
  }
} finally {
  await browser.close();
}
