import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

const baseURL = process.env.JOURNAL_CYCLE_REVIEW_URL || 'http://127.0.0.1:3092';
if (!['http://127.0.0.1:3092', 'http://localhost:3094'].includes(baseURL))
  throw new Error(
    'Review capture requires an isolated local frontend on port 3092 or 3094.',
  );
const output = path.resolve('docs/reports/journal-cycles');
await mkdir(output, { recursive: true });
const source = (id, grade, subject, status, mode, lastError = null) => ({
  id,
  spreadsheet_id: `synthetic-sheet-${id}`,
  spreadsheet_title: `Журнал ${grade} класса · обезличенная таблица`,
  grade,
  subject,
  sheet_title: `II · ${subject}`,
  sheet_id: id,
  status,
  sync_mode: mode,
  auto_sync_enabled: mode === 'auto',
  excluded_from_journals: mode === 'excluded',
  deferred_reason: mode === 'deferred' ? 'Проверяется структура вкладки' : null,
  deferred_at: mode === 'deferred' ? '2026-12-06T09:30:00Z' : null,
  deferred_by: mode === 'deferred' ? 'Администратор' : null,
  last_synced_at: '2026-12-06T16:42:00Z',
  last_error: lastError,
  last_error_code: lastError ? 'sheet_schema_changed' : null,
  last_error_details: lastError
    ? 'Обнаружены новые столбцы. Существующие записи сохранены.'
    : null,
  term_number: 2,
  period_status: 'current',
  assessment_count: 16,
  result_count: 320,
  roster_student_count: 28,
});
const sources = [
  source('s-101', 8, 'Математика', 'ready', 'auto'),
  source('s-102', 8, 'Русский язык', 'ready', 'manual'),
  source('s-103', 9, 'История искусства', 'paused', 'deferred'),
  source(
    's-104',
    9,
    'Физика',
    'error',
    'auto',
    'Изменились заголовки столбцов.',
  ),
  source('s-105', 10, 'Проектная деятельность', 'paused', 'deferred'),
  source('s-106', 10, 'Биология', 'ready', 'auto'),
  source('s-107', 11, 'Литература', 'ready', 'excluded'),
  source('s-108', 11, 'Алгебра', 'ready', 'auto'),
];
const cycle = {
  id: 'cycle-synthetic-001',
  trigger_kind: 'scheduled',
  status: 'partial',
  started_at: '2026-12-07T04:00:00Z',
  finished_at: '2026-12-07T04:00:42Z',
  duration_ms: 42000,
  summary: {
    checked: 4,
    updated: 3,
    errors: 1,
    skipped: 1,
    deferred: 2,
    excluded: 1,
    results_added: 4,
    results_changed: 2,
    by_grade: [
      {
        grade: 8,
        checked: 1,
        updated: 1,
        errors: 0,
        skipped: 1,
        deferred: 0,
        excluded: 0,
      },
      {
        grade: 9,
        checked: 1,
        updated: 0,
        errors: 1,
        skipped: 0,
        deferred: 1,
        excluded: 0,
      },
      {
        grade: 10,
        checked: 1,
        updated: 1,
        errors: 0,
        skipped: 0,
        deferred: 1,
        excluded: 0,
      },
      {
        grade: 11,
        checked: 1,
        updated: 1,
        errors: 0,
        skipped: 0,
        deferred: 0,
        excluded: 1,
      },
    ],
  },
  items: sources.map((item) => ({
    source_id: item.id,
    grade: item.grade,
    subject: item.subject,
    sheet_title: item.sheet_title,
    term_number: 2,
    status:
      item.sync_mode === 'auto'
        ? item.last_error
          ? 'error'
          : 'success'
        : item.sync_mode === 'manual'
          ? 'skipped'
          : item.sync_mode,
    code: item.last_error_code,
    diagnostics: item.last_error_details,
    last_synced_at: item.last_synced_at,
    previous_data_preserved:
      Boolean(item.last_error) || item.sync_mode === 'deferred',
  })),
};

const browser = await chromium.launch({ headless: true });
try {
  for (const [label, width, height] of [
    ['desktop', 1440, 1000],
    ['mobile', 390, 844],
  ]) {
    const context = await browser.newContext({
      viewport: { width, height },
      locale: 'ru-RU',
    });
    const page = await context.newPage();
    await page.addInitScript(() => {
      sessionStorage.setItem(
        'my_island_admin_session',
        'synthetic-review-session',
      );
    });
    await page.route('**/api/admin/**', async (route) => {
      const { pathname } = new URL(route.request().url());
      let data = {};
      if (pathname === '/api/admin/auth/session')
        data = {
          user: {
            id: 'synthetic-review-admin',
            role: 'admin',
            roles: ['admin'],
          },
        };
      else if (pathname === '/api/admin/journals')
        data = {
          items: sources,
          known_sources: [8, 9, 10, 11].map((grade) => ({
            grade,
            connected: true,
          })),
          scheduler_configured: true,
        };
      else if (pathname === '/api/admin/journals/cycles/latest') data = cycle;
      else if (pathname.startsWith('/api/admin/journals/cycles/')) data = cycle;
      else if (pathname === '/api/admin/journals/notifications')
        data = {
          daily_summary_enabled: true,
          daily_summary_hour: 19,
          last_delivery: {
            cycle_id: cycle.id,
            status: 'sent',
            created_at: cycle.finished_at,
          },
        };
      else if (pathname === '/api/admin/google/sheets/status')
        data = {
          status: 'connected',
          auth_mode: 'service_account',
          message: 'Подключение работает',
          last_success_at: cycle.finished_at,
          sources: [
            {
              spreadsheet_id: 'synthetic',
              title: 'Обезличенные журналы',
              url: 'https://docs.google.com',
              status: 'available',
            },
          ],
        };
      else if (pathname === '/api/admin/groups') data = { items: [] };
      else if (pathname.endsWith('/sync-history'))
        data = {
          items: [
            {
              id: 'run-01',
              trigger_kind: 'scheduled',
              status: 'partial',
              started_at: cycle.started_at,
              finished_at: cycle.finished_at,
              error: 'Изменились заголовки столбцов.',
              error_details: JSON.stringify({
                kind: 'schema',
                reason: 'Не хватает колонки с работой.',
                missing_headers: ['Название работы'],
                rows: [1],
              }),
              counts: { checked: 24, updated: 22, errors: 2 },
            },
          ],
        };
      else if (pathname.includes('/detail'))
        data = {
          source: sources[0],
          groups: [],
          assessments: [],
          students: [],
        };
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(data),
      });
    });
    await page.goto(`${baseURL}/admin/journals?role=admin`, {
      waitUntil: 'domcontentloaded',
    });
    await page
      .getByText('Обновления и источники', { exact: false })
      .waitFor({ timeout: 30000 });
    await page.getByRole('button', { name: /Обновления и источники/ }).click();
    await page
      .getByRole('heading', { name: 'Источники и циклы синхронизации' })
      .waitFor({ timeout: 30000 });
    await page
      .getByText('История искусств', { exact: false })
      .first()
      .waitFor();
    if (width <= 600) {
      await page.getByRole('button', { name: 'Все разделы' }).click();
      const menu = page.getByRole('dialog', { name: 'Разделы школы' });
      await menu.waitFor({ state: 'visible' });
      await menu.getByRole('button', { name: 'Закрыть меню' }).click();
      await menu.waitFor({ state: 'hidden' });
    }
    await page
      .locator(width <= 600 ? '.jcm-table-wrap' : '.journal-cycle-management')
      .evaluate((element) => element.scrollIntoView({ block: 'start' }));
    const geometry = await page.evaluate(() => ({
      viewportWidth: innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      mainWidth: document.querySelector('.admin-console-main')?.clientWidth,
      mainScrollWidth: document.querySelector('.admin-console-main')
        ?.scrollWidth,
      sourcePanelWidth: document.querySelector('.journal-cycle-management')
        ?.clientWidth,
      sourcePanelScrollWidth: document.querySelector(
        '.journal-cycle-management',
      )?.scrollWidth,
      sourceTablePosition: document.querySelector('.jcm-table-wrap')
        ? getComputedStyle(document.querySelector('.jcm-table-wrap')).position
        : null,
    }));
    assert.ok(
      geometry.documentWidth <= width + 1,
      `Document overflows ${width}px viewport: ${JSON.stringify(geometry)}`,
    );
    assert.ok(
      (geometry.mainScrollWidth ?? 0) <= (geometry.mainWidth ?? width) + 1,
      `Admin content overflows: ${JSON.stringify(geometry)}`,
    );
    console.log(`${label}: ${JSON.stringify(geometry)}`);
    await page.screenshot({
      path: path.join(output, `journal-cycles-${label}.png`),
      fullPage: false,
    });
    await context.close();
  }
} finally {
  await browser.close();
}
console.log(`Saved safe synthetic review captures to ${output}`);
