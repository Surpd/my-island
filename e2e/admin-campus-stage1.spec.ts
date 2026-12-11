import { expect, test } from '@playwright/test';

// Run against the dedicated Stage 1 React checkout and its marked SQLite API.
let API = '';
const sections = ['Сегодня', 'Расписание', 'Ученики и группы', 'Журналы и оценки', 'Задания и материалы', 'Аналитика', 'Преподаватели', 'Предпросмотр', 'Пользователи и доступ', 'Настройки'];
test.beforeEach(async ({ page, baseURL }) => {
  expect(['http://localhost:3011', 'http://127.0.0.1:3027']).toContain(baseURL);
  const frontendPort = new URL(baseURL!).port;
  const apiPort = frontendPort === '3027' ? '8027' : '8011';
  API = `http://127.0.0.1:${apiPort}`;
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return ['data:', 'blob:'].includes(url.protocol) || (['localhost', '127.0.0.1'].includes(url.hostname) && [frontendPort, apiPort].includes(url.port)) ? route.continue() : route.abort();
  });
});

for (const width of [1440, 1366, 430, 390, 360]) {
  test(`Dashboard uses the local API and fits ${width}px`, async ({ page, request }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const response = await request.get(`${API}/api/admin/workspace/layout`, { headers: { 'X-Dev-Auth': 'admin:1' } });
    expect(response.ok()).toBeTruthy();
    const data = await response.json();
    await page.setViewportSize({ width, height: width === 1920 ? 1080 : width === 1366 ? 768 : 844 });
    await page.goto('/admin?role=admin');
    await expect(page.getByLabel('Выбрать день')).toHaveValue(data.school_day, { timeout: 30_000 });
    for (const title of ['Требует внимания', 'Отличия в расписании', 'Следующая неделя', 'Журналы']) {
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.fonts.check('16px "Campus Onest"'))).toBe(true);
    await page.screenshot({ path: `artifacts/harbor-release/today-${width}.png`, fullPage: true });
    expect(errors).toEqual([]);
  });
}

test('desktop navigation contains only the main sections', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/admin?role=admin');
  const nav = page.getByRole('navigation', { name: 'Основные разделы' });
  await expect(nav.locator('button')).toHaveText(sections);
  await expect(nav.locator('summary')).toHaveCount(0);
  await page.screenshot({ path: 'artifacts/campus-pop-stage1/navigation-1366.png' });
});

test('directory actions preserve route queries and the mobile menu lists the main sections', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin?role=admin');
  await page.getByRole('button', { name: 'Все разделы', exact: true }).click();
  await page.getByRole('dialog', { name: 'Разделы школы' }).getByRole('button', { name: 'Ученики и группы', exact: true }).click();
  await expect(page).toHaveURL(/#\/admin\/people/);
  await page.getByRole('tab', { name: 'Ученики', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Ученики', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.admin-console-sidebar')).toContainText('My Island');
  await page.getByRole('button', { name: 'Все разделы', exact: true }).click();
  const menu = page.getByRole('dialog', { name: 'Разделы школы' });
  await expect(menu).toBeVisible();
  await expect(menu.locator('nav button')).toHaveText(sections);
  await expect(menu.locator('nav summary')).toHaveCount(0);
  await page.screenshot({ path: 'artifacts/campus-pop-stage1/navigation-390.png' });
  await page.keyboard.press('Escape');
  await expect(menu).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Все разделы', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Все разделы', exact: true }).click();
  await menu.getByRole('button', { name: 'Настройки', exact: true }).click();
  await expect(page).toHaveURL(/#\/admin\/settings$/);
  await expect(menu).not.toBeVisible();
  await expect(page.getByRole('heading', { name: 'Backend и школьная база' })).toBeVisible();
});

test('one unavailable source preserves other widgets and all saved instances', async ({ page, request }) => {
  const url = API + '/api/admin/workspace/layout';
  const headers = { 'X-Dev-Auth': 'admin:1' };
  const before = await (await request.get(url, { headers })).json();
  await page.route(url => url.origin === API && url.pathname === '/api/admin/analytics/journals',
    route => route.fulfill({ status: 503, json: { detail: 'Source temporarily unavailable' } }));
  await page.goto('/admin?role=admin');
  await expect(page.getByRole('heading', { name: 'Журналы', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Следующая неделя', exact: true })).toBeVisible();
  await expect(page.getByText(/не удалось|недоступ/i).first()).toBeVisible();
  const after = await (await request.get(url, { headers })).json();
  expect(after.widgets).toEqual(before.widgets);
  expect(after.revision).toBe(before.revision);
});

test('constructor shell preserves pin/collapse and the existing working implementation', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/admin?role=admin');
  await page.getByRole('navigation', { name: 'Основные разделы' }).getByRole('button', { name: 'Расписание', exact: true }).click();
  await expect(page.locator('.constructor')).toBeVisible();
  await page.mouse.move(800, 100);
  await expect(page.locator('.constructor-sidebar')).toHaveClass(/is-collapsed/);
  await page.locator('.constructor-sidebar').hover();
  await page.getByRole('button', { name: 'Закрепить меню', exact: true }).click();
  await page.mouse.move(800, 100);
  await expect(page.locator('.constructor-sidebar')).toHaveClass(/is-pinned/);
  await page.getByRole('button', { name: 'Открепить меню', exact: true }).click();
  await page.mouse.move(800, 100);
  await expect(page.locator('.constructor-sidebar')).toHaveClass(/is-collapsed/);
  await page.screenshot({ path: 'artifacts/campus-pop-stage1/constructor-shell-regression.png', fullPage: true });
});

test('logout still returns to the unchanged login form', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin?role=admin');
  await page.getByRole('button', { name: 'Все разделы', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Выйти', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Вход в панель администратора' })).toBeVisible();
});

test('several widgets reuse the selected published day', async ({ page }) => {
  const dates: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === '/api/admin/operations/day') dates.push(url.searchParams.get('day') || '');
  });
  await page.goto('/admin?role=admin');
  const day = page.getByLabel('Выбрать день');
  await expect(day).toBeVisible();
  const response = page.waitForResponse(item => {
    const url = new URL(item.url());
    return url.pathname === '/api/admin/operations/day' && url.searchParams.get('day') === '2026-09-21';
  });
  await day.fill('2026-09-21');
  expect((await response).ok()).toBe(true);
  await expect(day).toHaveValue('2026-09-21');
  await expect(page.getByText(/Математика/).first()).toBeVisible();
  expect(dates.filter(date => date === '2026-09-21')).toHaveLength(1);
});

test('canceling the existing unsaved guard keeps the mobile menu and route', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin?role=admin#/admin/schedule/constructor');
  await expect(page.getByRole('button', { name: 'Просмотр опубликованного расписания' })).toBeVisible();
  await page.evaluate(() => { (window as Window & { __scheduleDraftDirty?: boolean }).__scheduleDraftDirty = true; });
  await page.getByRole('button', { name: 'Все разделы', exact: true }).click();
  const menu = page.getByRole('dialog', { name: 'Разделы школы' });
  page.once('dialog', (dialog) => dialog.dismiss());
  await menu.getByRole('button', { name: 'Сегодня', exact: true }).click();
  await expect(menu).toBeVisible();
  await expect(page).toHaveURL(/#\/admin\/schedule\/constructor$/);
  await page.evaluate(() => { (window as Window & { __scheduleDraftDirty?: boolean }).__scheduleDraftDirty = false; });
  await menu.getByRole('button', { name: 'Сегодня', exact: true }).click();
  await expect(menu).not.toBeVisible();
  await expect(page.getByLabel('Выбрать день')).toBeVisible();
});
