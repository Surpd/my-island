import { expect, test } from '@playwright/test';

test('a failed export refresh keeps the last successful sheet and timestamp', async ({ page }) => {
  const sheetUrl = 'https://docs.google.com/spreadsheets/d/saved-school-structure/edit';
  const calls: string[] = [];
  await page.route('**/api/admin/school-structure/export', async route => {
    calls.push(route.request().method());
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: { spreadsheet_url: sheetUrl, exported_at: '2026-12-11T06:00:00Z' } });
      return;
    }
    await route.fulfill({ status: 503, json: { detail: 'Sheets temporarily unavailable' } });
  });

  await page.goto('/admin/people?role=admin');
  const action = page.getByRole('button', { name: 'Обновить выгрузку' });
  const link = page.getByRole('link', { name: 'Открыть таблицу выгрузки' });
  const timestamp = page.getByText(/^Последняя успешная выгрузка:/);
  await expect(action).toBeVisible();
  await expect(link).toHaveAttribute('href', sheetUrl);
  await expect(timestamp).toBeVisible();
  const savedTimestamp = await timestamp.textContent();

  await action.click();
  await expect(page.getByRole('alert')).toContainText('Sheets temporarily unavailable');
  await expect(link).toHaveAttribute('href', sheetUrl);
  await expect(timestamp).toHaveText(savedTimestamp!);
  expect(calls).toContain('GET');
  expect(calls).toContain('POST');
});

test('a late initial status response cannot replace a newer export result', async ({ page }) => {
  const savedUrl = 'https://docs.google.com/spreadsheets/d/saved-school-structure/edit';
  const refreshedUrl = 'https://docs.google.com/spreadsheets/d/refreshed-school-structure/edit';
  let releaseStatus!: () => void;
  let markStatusStarted!: () => void;
  let markStatusFinished!: () => void;
  const statusGate = new Promise<void>(resolve => { releaseStatus = resolve; });
  const statusStarted = new Promise<void>(resolve => { markStatusStarted = resolve; });
  const statusFinished = new Promise<void>(resolve => { markStatusFinished = resolve; });
  await page.route('**/api/admin/school-structure/export', async route => {
    if (route.request().method() === 'GET') {
      markStatusStarted();
      await statusGate;
      await route.fulfill({ json: { spreadsheet_url: savedUrl, exported_at: '2026-12-10T06:00:00Z' } });
      markStatusFinished();
      return;
    }
    await route.fulfill({ json: { spreadsheet_url: refreshedUrl, exported_at: '2026-12-11T06:00:00Z' } });
  });

  await page.goto('/admin/people?role=admin');
  await statusStarted;
  const action = page.getByRole('button', { name: 'Обновить выгрузку' });
  const link = page.getByRole('link', { name: 'Открыть таблицу выгрузки' });
  const timestamp = page.getByText(/^Последняя успешная выгрузка:/);
  await action.click();
  await expect(link).toHaveAttribute('href', refreshedUrl);
  const refreshedTimestamp = await timestamp.textContent();

  releaseStatus();
  await statusFinished;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(link).toHaveAttribute('href', refreshedUrl);
  await expect(timestamp).toHaveText(refreshedTimestamp!);
  await expect(page.getByRole('alert')).toHaveCount(0);
});
