import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, webkit, expect } from '@playwright/test';

// Capture the actual application against the same marked fixture as the
// protected constructor comparison. Only loopback traffic is allowed.
const origin = 'http://localhost:3041';
const api = 'http://127.0.0.1:8041';
const fixtureRoot = path.resolve('.local-test/consolidation');
const output = path.resolve('docs/reports/harbor-workspace/images');
const fixture = JSON.parse(await readFile(path.join(fixtureRoot, 'fixture.json'), 'utf8'));
const auth = JSON.parse(await readFile(path.join(fixtureRoot, 'auth.json'), 'utf8'));
assert.ok(fixture.synthetic && auth.synthetic && auth.base_url === api);
assert.equal(path.resolve(auth.database), path.join(fixtureRoot, 'my-island-test.sqlite3'));
await mkdir(output, { recursive: true });
const report = [];
const errors = [];

async function capture(page, name, engine, save) {
  await page.evaluate(() => document.fonts.ready);
  const geometry = await page.evaluate(() => ({
    viewport: innerWidth,
    document: document.documentElement.scrollWidth,
    height: innerHeight,
  }));
  assert.ok(geometry.document <= geometry.viewport + 1, name + ' overflows horizontally');
  await page.screenshot(save ? { path: path.join(output, name + '.png'), animations: 'disabled' } : { animations: 'disabled' });
  report.push({ screen: name, engine, ...geometry });
}

for (const [engine, type] of Object.entries({ chromium, webkit })) {
  const browser = await type.launch();
  try {
    for (const role of ['student', 'teacher', 'admin']) {
      const context = await browser.newContext({ locale: 'ru-RU', timezoneId: 'Europe/Moscow', deviceScaleFactor: 2 });
      try {
        await context.route('**/*', route => {
          const url = new URL(route.request().url());
          return [origin, api].includes(url.origin) || ['data:', 'blob:'].includes(url.protocol)
            ? route.continue() : route.abort();
        });
        const page = await context.newPage();
        page.on('pageerror', error => errors.push({ engine, role, error: error.message }));
        page.on('console', message => {
          if (message.type() === 'error' && /same key|duplicate key/i.test(message.text())) {
            errors.push({ engine, role, path: new URL(page.url()).pathname, error: message.text() });
          }
        });
        const save = engine === 'chromium';
        if (role === 'admin') {
          await page.goto(origin + '/favicon.svg');
          await page.evaluate(token => {
            sessionStorage.setItem('my_island_admin_session', token);
            sessionStorage.setItem('my_island_school_admin_session', token);
          }, auth.admin_browser_session);
          await page.goto(origin + '/admin');
          const date = page.getByLabel('Выбрать день');
          await date.fill(fixture.week_start);
          await expect(date).toHaveValue(fixture.week_start);
          await expect(page.getByRole('heading', { name: 'Требует внимания', exact: true })).toBeVisible();
          for (const width of [360, 390, 430, 1366, 1440]) {
            await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
            await capture(page, 'today-' + width, engine, save && [390, 1440].includes(width));
          }
          await page.goto(origin + '/admin?workspace=edit');
          await page.getByRole('button', { name: 'Каталог виджетов' }).click();
          await expect(page.getByRole('button', { name: 'Добавить журналы' })).toBeVisible();
          await capture(page, 'widgets-1440', engine, save);
          await page.goto(origin + '/admin/analytics?start_day=' + fixture.week_start + '&end_day=' + fixture.week_start);
          await expect(page.getByRole('heading', { name: 'Нагрузка преподавателей', exact: true })).toBeVisible();
          await expect(page.getByRole('table').last().locator('tbody tr').first()).toBeVisible();
          await capture(page, 'analytics-1440', engine, save);
        } else {
          await page.clock.setFixedTime(new Date(fixture.week_start + 'T08:00:00+03:00'));
          await page.goto(origin + '/?role=' + role);
          await expect(page.locator('.harbor')).toHaveAttribute('data-world', role === 'student' ? 'middle' : 'faculty');
          await page.locator('.harbor-stage img').first().waitFor();
          for (const [width, height] of [[320, 568], [360, 800], [390, 844], [390, 490], [430, 932]]) {
            await page.setViewportSize({ width, height });
            await expect(page.getByRole('button', { name: 'Все места' })).toBeVisible();
            await capture(page, role + '-' + width + 'x' + height, engine, save && width === 390);
          }
          if (role === 'student') {
            await page.setViewportSize({ width: 390, height: 844 });
            await page.locator('.harbor-marker[data-location="schedule"] span').click();
            await page.getByRole('button', { name: 'Развернуть раздел' }).click();
            await expect(page.locator('.sheet-full')).toBeVisible();
            await capture(page, 'student-schedule-390', engine, save);
            await page.getByRole('button', { name: 'Вернуться на остров' }).click();
            await page.locator('.harbor-marker[data-location="profile"] span').click();
            await page.getByRole('button', { name: 'Настройки', exact: true }).click();
            await page.getByRole('radio', { name: 'Ночь', exact: true }).check();
            await page.getByRole('button', { name: 'Вернуться на остров' }).click();
            await expect(page.locator('.harbor')).toHaveAttribute('data-theme', 'night');
            await capture(page, 'student-night-390', engine, save);
          }
        }
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
}
assert.deepEqual(errors, []);
await writeFile(path.join(output, 'viewports.json'), JSON.stringify(report, null, 2) + '\n');
console.log('Verified ' + report.length + ' viewport and engine combinations.');
