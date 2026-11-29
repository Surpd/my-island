import { expect, test, type Page } from '@playwright/test';

const api = 'http://127.0.0.1:8011';
const layoutUrl = api + '/api/admin/workspace/layout';
const headers = { 'X-Dev-Auth': 'admin:1' };
const editor = '/admin?role=admin#/admin?workspace=edit';

async function save(page: Page, name = 'Сохранить раскладку') {
  const pending = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/admin/workspace/layout' && response.request().method() === 'PUT');
  await page.getByRole('button', { name, exact: true }).click();
  return pending;
}

test('an empty desktop, duplicate filtered instances and concurrent edits persist through the actual API', async ({ page, browser, request, baseURL }) => {
  expect(baseURL).toBe('http://localhost:3011');
  const read = async () => {
    const response = await request.get(layoutUrl, { headers });
    expect(response.ok()).toBe(true);
    return response.json();
  };
  const original = await read();
  const secondContext = await browser.newContext({ baseURL });
  try {
    await page.goto(editor);
    const rows = page.locator('.today-edit-list > li');
    await expect(rows.first()).toBeVisible();
    while (await rows.count()) await rows.first().getByRole('button', { name: 'Скрыть' }).click();
    expect((await save(page)).ok()).toBe(true);
    expect((await read()).widgets).toEqual([]);

    const second = await secondContext.newPage();
    await second.goto(editor);
    await expect(second.getByText(/Рабочий стол пуст/).first()).toBeVisible();
    await page.goto(editor);
    await page.getByRole('button', { name: 'Каталог виджетов' }).click();
    for (const day of ['2026-09-21', '2026-09-27']) {
      await page.getByRole('button', { name: 'Добавить сегодня в школе', exact: true }).click();
      await rows.last().locator('input[type=date]').fill(day);
    }
    await rows.last().getByLabel('Размер').selectOption('wide');
    await rows.last().getByRole('button', { name: 'Выше' }).click();
    expect((await save(page)).ok()).toBe(true);
    const saved = await read();
    expect(saved.widgets).toEqual([
      expect.objectContaining({ type: 'operational_day', size: 'wide', filters: { day: '2026-09-27' } }),
      expect.objectContaining({ type: 'operational_day', size: 'compact', filters: { day: '2026-09-21' } }),
    ]);

    // The older editor has an independent session and still holds the empty
    // document's revision. Its attempted edit must leave the winner intact.
    await second.getByRole('button', { name: 'Каталог виджетов' }).click();
    await second.getByRole('button', { name: 'Добавить журналы', exact: true }).click();
    expect((await save(second)).status()).toBe(409);
    await expect(second.getByText('Раскладка изменилась на другом устройстве.')).toBeVisible();
    expect((await read()).widgets).toEqual(saved.widgets);
    await second.getByRole('button', { name: 'Загрузить текущую раскладку' }).click();
    await second.goto(editor);
    await expect(second.locator('.today-edit-list > li')).toHaveCount(2);
    expect((await save(second, 'Вернуть стандартную раскладку')).ok()).toBe(true);
    expect((await read()).widgets.length).toBeGreaterThan(2);
  } finally {
    await secondContext.close();
    const current = await read();
    const restored = await request.put(layoutUrl, { headers, data: {
      schema_version: 1, expected_revision: current.revision, widgets: original.revision === 0 ? null : original.widgets,
    } });
    expect(restored.ok()).toBe(true);
  }
});
