import { expect, test } from '@playwright/test';

test('teacher filters and profile tab survive a round trip to account access', async ({ page }) => {
  await page.goto('/admin/teachers?role=admin');
  const firstTeacher = page.locator('.teacher-table tbody tr').first();
  const name = await firstTeacher.locator('td strong').first().innerText();
  const search = page.getByRole('textbox', { name: 'Поиск преподавателя по ФИО' });
  await search.fill(name);
  await firstTeacher.click();
  const tab = page.getByRole('button', { name: 'Группы и назначения' });
  await tab.click();
  await page.getByRole('button', { name: 'Управлять подключением' }).click();
  await page.getByRole('button', { name: 'Вернуться в карточку' }).click();
  await expect(tab).toHaveClass(/is-active/);
  await page.getByRole('button', { name: 'К списку преподавателей' }).click();
  await expect(search).toHaveValue(name);
  await expect(firstTeacher).toContainText(name);
  await page.goto('/admin/settings/access?role=admin');
  await expect(page.getByRole('button', { name: 'Аккаунты', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Вернуться в карточку' })).toHaveCount(0);
});

test('teacher list restores its exact scroll after profile and access round trip', async ({ page }) => {
  await page.goto('/admin/teachers?role=admin');
  await expect(page.locator('.teacher-table tbody tr')).not.toHaveCount(0);
  await page.evaluate(() => window.scrollTo(0, 520));
  const listScrollY = await page.evaluate(() => window.scrollY);
  expect(listScrollY).toBeGreaterThan(0);
  await page.locator('.teacher-table tbody tr').evaluateAll((rows) => {
    const visible = rows.find((row) => {
      const box = row.getBoundingClientRect();
      return box.top >= 80 && box.bottom <= window.innerHeight;
    });
    (visible || rows.at(-1))?.dispatchEvent(
      new MouseEvent('click', { bubbles: true }),
    );
  });
  await expect(page.getByRole('button', { name: 'К списку преподавателей' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await page.getByRole('button', { name: 'Управлять подключением' }).click();
  await page.getByRole('button', { name: 'Вернуться в карточку' }).click();
  await expect(page.getByRole('button', { name: 'К списку преподавателей' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await page.getByRole('button', { name: 'К списку преподавателей' }).click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(listScrollY);
});

test('a failed teacher save keeps the entered name and comment for retry', async ({ page }) => {
  await page.goto('/admin/teachers?role=admin');
  await page.getByRole('button', { name: 'Создать преподавателя' }).click();
  const name = page.getByLabel('ФИО');
  const comment = page.getByLabel('Комментарий');
  await name.fill('Демонстрационный Преподаватель-Длиннофамильный');
  await comment.fill('Проверка сохранения ввода');
  await page.route('**/api/admin/identities', route =>
    route.fulfill({ status: 503, json: { detail: 'Тестовая ошибка сохранения' } }));
  await page.getByRole('button', { name: 'Создать преподавателя' }).click();
  await expect(page.getByText('Тестовая ошибка сохранения', { exact: true })).toBeVisible();
  await expect(name).toHaveValue('Демонстрационный Преподаватель-Длиннофамильный');
  await expect(comment).toHaveValue('Проверка сохранения ввода');
});
