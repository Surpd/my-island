import { expect, test } from '@playwright/test';
import { source } from './fixtures/admin-journal';

const snapshot = {
  ...source, snapshot_state: 'last_success', last_synced_at: '2026-11-24T09:30:00Z',
  last_error_code: 'network', status: 'error', term_number: 2, debt_state: 'confirmed_positive', confirmed_debt_rows: 1,
};
const totals = {eligible_cells: 3, numeric_results: 1, status_only: 1, empty_cells: 1, numeric_coverage: 1 / 3};
const work = {id: 3401, title: 'Доли и дроби', assessed_on: '2026-11-19', weight: 1, max_score: 5, group_marker: 'A'};
const student = {id: 3901, display_name: 'Синтетический Ученик', entry_kind: 'individual', group_marker: 'A', match_status: 'linked'};
const debt = {label: 'Долги по работам', summary_type: 'assessment_debt', numeric_value: 2, text_value: null};
const matrix = [
  {...student, summaries: [debt], results: {[work.id]: {numeric_score: 0, status: null}}},
  {...student, id: 3902, display_name: 'Синтетическая Команда', entry_kind: 'team', summaries: [], results: {[work.id]: {numeric_score: null, status: 'Выполнено'}}},
  {...student, id: 3903, display_name: 'Несопоставленная строка', match_status: 'unmatched', summaries: [], results: {}},
];

test('journal snapshots, work and debt links keep report filters', async ({page}, testInfo) => {
  await page.route('**/api/admin/analytics/journals**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/filters')) return route.fulfill({json: {items: [{...snapshot, source_id: source.id, group_marker: 'A'}]}});
    if (path.endsWith('/debts')) {
      return route.fulfill({json: {total_count: 1, coverage: {last_success: 1}, items: [{
        ...snapshot, ...debt, ...student, source_id: source.id, row_id: student.id, sheet_id: 1701, source_coordinate: 'F6',
      }]}});
    }
    await route.fulfill({json: {items: [{
      ...snapshot, ...totals, group_markers: ['A'], team_rows: 1, unlinked_individual_rows: 1, confirmed_debt_rows: 1,
    }]}});
  });
  await page.route('**/api/admin/journals**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/analytics')) return route.fulfill({json: {
      source: snapshot, totals, roster: {total_rows: 3, team_rows: 1, unlinked_individual_rows: 1},
      works: [{...work, ...totals, assessment_id: work.id, category: 'О'}],
    }});
    if (path.endsWith('/detail')) return route.fulfill({json: {source: snapshot, assessments: [work], students: matrix, groups: ['A']}});
    return route.fulfill({json: {items: path.endsWith('/journals') ? [snapshot] : []}});
  });

  await page.goto('/admin/analytics?role=admin&report=journals&grade=7&group_marker=A');
  const analytics = page.locator('.admin-analytics');
  await expect(analytics).toBeVisible({timeout: 30_000});
  await expect(analytics.getByText('Последний успешный снимок')).toBeVisible();
  await expect(analytics.getByText('Ошибка синхронизации')).toBeVisible();
  for (const width of [360, 390, 430, 1366, 1440]) {
    await page.setViewportSize({width, height: width < 500 ? 490 : 900});
    await expect(analytics.getByRole('table', {name: 'Заполненность журналов'})).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (width === 390 || width === 1440) await page.screenshot({path: testInfo.outputPath('analytics-journals-' + width + '.png')});
    if (width === 390) {
      await analytics.getByRole('button', {name: 'Настроить фильтры'}).click();
      await expect(analytics.getByLabel('Группа журнала')).toBeVisible();
      await analytics.getByRole('button', {name: 'Свернуть фильтры'}).click();
      await expect(analytics.getByText('7 класс · Группа A')).toBeVisible();
      const subject = analytics.getByRole('combobox', {name: 'Предмет', exact: true});
      await expect(subject).toBeVisible();
      await subject.selectOption(source.subject);
      await expect(analytics.getByText(`7 класс · ${source.subject} · Группа A`)).toBeVisible();
    }
  }

  await analytics.getByRole('button', {name: source.subject}).click();
  await analytics.getByRole('button', {name: work.title}).click();
  const record = page.getByRole('region', {name: 'Исходная запись из отчёта'});
  await expect(record.getByText('0', {exact: true})).toBeVisible();
  await expect(record.getByText('Выполнено', {exact: true})).toBeVisible();
  await expect(record.getByText('Пусто', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'К аналитике'}).click();
  await expect(analytics.getByLabel('Группа журнала')).toHaveValue('A');

  await analytics.getByRole('button', {name: 'Подтверждённые долги'}).click();
  await expect(analytics.getByRole('link', {name: /Ячейка F6/})).toHaveAttribute('href', /#gid=1701&range=F6$/);
  await analytics.getByRole('button', {name: 'Строка журнала'}).click();
  await expect(record.getByText('Долги по работам', {exact: true})).toBeVisible();
  await expect(record.getByText('2', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'К аналитике'}).click();
  await expect(analytics.getByRole('button', {name: 'Подтверждённые долги'})).toHaveAttribute('aria-pressed', 'true');
  await expect(analytics.getByLabel('Группа журнала')).toHaveValue('A');
});

test('teacher detail distinguishes measured totals from incomplete coverage', async ({page}) => {
  const identityWarnings: string[] = [];
  page.on('console', message => {
    if (/two children.*same key/i.test(message.text())) identityWarnings.push(message.text());
  });
  const monday = '2026-11-23';
  const day = '2026-11-25';
  const item = {
    id: 'occurrence', date: day, activity: 'Синтетический урок', activity_type: 'lesson',
    start_time: '10:00', end_time: '10:40', duration_minutes: 40, delivery_mode: 'normal', room: '100',
    provenance: {effective_week_id: 'published-A', sources: [{block_key: 'block-A', assignment_id: 'assignment-A'}]},
  };
  await page.route('**/api/admin/analytics/teachers?**', async route => {
    const params = new URL(route.request().url()).searchParams;
    const compact = params.get('compact') === 'true';
    await route.fulfill({json: {
      coverage_status: 'partial', coverage: {weeks: [
        {week_start: monday, origin: 'manual_week', published: true, coverage: 'partial', unresolved_items: 2, unresolved_days: [day]},
        {week_start: '2026-11-30', origin: 'missing', published: false, coverage: 'unknown'},
      ]}, teachers: [{
        teacher_id: '77', teacher_name: 'Синтетический Преподаватель', coverage_status: 'partial', duration_coverage: 'complete',
        lesson_count: null, observed_lesson_count: 2, scheduled_minutes: null, observed_scheduled_minutes: 40,
        unresolved_items: 1, observed_activity_counts: {lesson: 1, consultation: 1}, observed_responsible_count: 0,
        observed_daily_counts: {[day]: {lessons: 1, activities: 1}}, observed_conflict_count: 0,
        occupied_minutes: null, observed_occupied_minutes: 40, gap_minutes: null, observed_gap_minutes: 0,
        conflict_minutes: null, observed_conflict_minutes: 0, ...(compact ? {} : {items: [item], comparison: {
          weeks: [{week_start: monday, base_version_id: 'plan-A', baseline_known: true}],
          baseline_coverage: 'partial', baseline_scheduled_minutes: null, observed_baseline_scheduled_minutes: 30,
          scheduled_minutes_delta: null, changes: [{kinds: ['duration_changed'], before: {...item, duration_minutes: 30}, after: item}],
        }}),
      }],
    }});
  });
  await page.route('**/api/admin/schedule/overview?**', route => route.fulfill({json: {status: 'published', effective_week: {effective_week_id: 'published-A'}}}));
  await page.route('**/api/admin/schedule/published-view?**', route => route.fulfill({json: {status: 'published', published: true,
    effective_week_id: 'published-A', items: [{block_key: 'block-A', weekday: 2, start_time: '10:00', end_time: '10:40', assignments: [{activity: item.activity}]}]}}));
  await page.goto('/admin/analytics?role=admin&report=teachers&start_day=2026-11-23&end_day=2026-12-03');
  const analytics = page.locator('.admin-analytics');
  await expect(analytics.getByText('Неполное покрытие').first()).toBeVisible();
  await expect(analytics.getByText('Часть выбранного периода ещё не опубликована.')).toBeVisible();
  await expect(analytics.getByText('Записи, отложенные до уточнения в выбранном периоде · 2.')).toBeVisible();
  const workload = analytics.getByRole('table', {name: 'Преподаватель'});
  await expect(workload.getByRole('columnheader', {name: 'Уроки', exact: true})).toBeVisible();
  await expect(workload.getByText('Консультация · 1')).toBeVisible();
  await expect(workload.getByText(/частично/i)).toHaveCount(0);
  await analytics.getByRole('button', {name: 'Синтетический Преподаватель'}).click();
  await expect(analytics.getByRole('heading', {name: 'Сравнение с базовым планом'})).toBeVisible();
  await expect(analytics.getByText('Изменена длительность')).toBeVisible();
  await analytics.getByText('Длительность и интервалы', {exact: true}).click();
  await expect(analytics.getByText('40 мин', {exact: true}).first()).toBeVisible();
  await expect(analytics.getByText('Идентификаторы источника')).toBeVisible();
  await analytics.getByRole('button', {name: 'Открыть в расписании'}).click();
  await expect(page.locator('.mobile-published-schedule__block.is-report-source')).toContainText(item.activity);
  await page.getByRole('button', {name: 'К отчёту'}).click();
  await analytics.getByRole('button', {name: 'К списку преподавателей'}).click();
  await expect(analytics.getByLabel('По дату')).toHaveValue('2026-12-03');
  expect(identityWarnings).toEqual([]);
});

test('journal analytics separates the archive and hides unsupported debt', async ({page}) => {
  const archived = {...snapshot, id: 204, subject: 'Архивная физика', effective_period: 'archive', confirmed_debt_rows: null, debt_state: 'unsupported'};
  const current = {...snapshot, subject: 'Текущая математика', effective_period: 'current', confirmed_debt_rows: null, debt_state: 'unsupported'};
  await page.route('**/api/admin/analytics/journals**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/debts')) {
      await route.fulfill({json: {items: [], total_count: 0, coverage: {last_success: 1}, debt_coverage: {unsupported: 1}}});
      return;
    }
    const row = url.searchParams.get('period_scope') === 'archive' ? archived : current;
    await route.fulfill({json: {current_academic_year: '2026/27', items: [{...row, ...totals, group_markers: ['A'], team_rows: 0, unlinked_individual_rows: 0}]}});
  });
  await page.goto('/admin/analytics?role=admin&report=journals');
  const analytics = page.locator('.admin-analytics');
  const periodNav = analytics.getByRole('navigation', {name: 'Периоды журналов'});
  await expect(analytics.getByRole('button', {name: current.subject, exact: true})).toBeVisible();
  await expect(analytics.getByRole('button', {name: 'Подтверждённые долги'})).toHaveCount(0);
  await periodNav.getByRole('button', {name: 'Архив', exact: true}).click();
  await expect(analytics.getByRole('button', {name: archived.subject, exact: true})).toBeVisible();
  await expect(analytics.getByRole('button', {name: current.subject, exact: true})).toHaveCount(0);
  await page.goto('/admin/analytics?role=admin&report=journals&period_scope=archive&view=debts');
  await expect(analytics.getByText('В выбранных журналах нет импортированного поля «Долги по работам».')).toBeVisible();
});

test('a fully covered cancellation-only class retains the exact cancelled assignment', async ({page}) => {
  const day = '2026-11-23';
  const cancelled = {occurrence_id: 'cancelled-1', date: day, activity: 'Синтетический отменённый урок',
    activity_type: 'lesson', start_time: '09:00', end_time: '09:45', duration_minutes: 45,
    provenance: {effective_week_id: 'effective-cancelled', sources: [{block_key: 'old-block', assignment_id: 'old-assignment'}]}};
  await page.route('**/api/admin/analytics/classes?**', route => route.fulfill({json: {
    coverage: {weeks: [{week_start: day, origin: 'manual_week', published: true, coverage: 'complete'}]},
    groups: [{group_id: '64', group_name: 'Синтетический класс', group_type: 'class', coverage_status: 'complete',
      duration_coverage: 'complete', activity_counts: {}, change_counts: {added: 0, changed: 0, cancelled: 1},
      daily_counts: {[day]: {lessons: 0, activities: 0, cancelled: 1}}, items: [], cancellations: [cancelled]}],
  }}));
  await page.goto('/admin/analytics?role=admin&report=classes&start_day=' + day + '&end_day=' + day);
  const section = page.locator('.admin-analytics');
  await section.getByRole('button', {name: 'Синтетический класс'}).click();
  const daily = section.getByRole('table', {name: 'Занятия по дням', exact: true});
  await expect(daily.getByRole('cell', {name: '0', exact: true})).toHaveCount(2);
  await expect(daily.getByRole('cell', {name: '1', exact: true})).toBeVisible();
  const evidence = section.getByRole('table', {name: 'Подтверждённые отмены', exact: true});
  await expect(evidence.getByRole('rowheader', {name: cancelled.activity})).toBeVisible();
  await expect(evidence.getByRole('button', {name: 'Открыть в расписании'})).toBeVisible();
});

test('Today journal widget shows verified signals and returns to the chosen day', async ({page}) => {
  const day = '2026-11-27';
  const endpoint = '/api/admin/analytics/journals?' + new URLSearchParams({
    grade: '7', subject: source.subject, term_number: '2',
  });
  await page.route('**/api/admin/workspace/layout?**', route => route.fulfill({json: {
    schema_version: 1, revision: 2, school_day: '2026-11-30', selected_day: day,
    widgets: [{instance_id: 'journals-test', type: 'journals', size: 'wide',
      filters: {grade: '7', subject: source.subject, term_number: '2'}}],
    catalog: {journals: {title: 'Журналы', endpoint, description: '', filters: ['grade', 'subject', 'term_number']}},
    requests: {[endpoint]: ['journals-test']},
  }}));
  await page.route('**/api/admin/analytics/journals**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/filters')) return route.fulfill({json: {items: [{...snapshot, source_id: source.id, group_marker: 'A'}]}});
    return route.fulfill({json: {source_count: 1, items: [{
      ...snapshot, ...totals, group_markers: ['A'], team_rows: 1, unlinked_individual_rows: 1, confirmed_debt_rows: 2,
      effective_period: 'current',
    }]}});
  });
  await page.goto('/admin?role=admin#/admin?day=' + day);
  const today = page.locator('.admin-today');
  await expect(today.getByText('Требуют внимания', {exact: true})).toBeVisible();
  await expect(today.getByText('Подтверждённые записи о долге', {exact: true})).toHaveCount(0);
  await expect(today.getByText('Строки без сопоставления · 1')).toBeVisible();
  await expect(today.getByText('Заполнены оценки и статусы')).toHaveCount(0);
  await expect(today.getByText(/Ошибка обновления · Успешная загрузка/)).toBeVisible();
  await today.getByRole('link', {name: 'Аналитика журналов'}).click();
  const analytics = page.locator('.admin-analytics');
  await expect(page).toHaveURL(new RegExp('subject=' + encodeURIComponent(source.subject)));
  await expect(analytics.getByRole('combobox', {name: 'Класс', exact: true})).toHaveValue('7');
  await analytics.getByRole('button', {name: 'К рабочему столу'}).click();
  await expect(today.getByText('Требуют внимания', {exact: true})).toBeVisible();
  await expect(page).toHaveURL(new RegExp('day=' + day));
});
