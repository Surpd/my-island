import { expect, test, type Page } from '@playwright/test';

const day = '2026-11-25';
const week = '2026-11-23';
const publication = { week_start: week, effective_week_id: 'publication-fixture', revision: 1, published: true, origin: 'manual_week', coverage: 'complete' };
const assigned = Array.from({ length: 31 }, (_, index) => ({
  id: 'item-' + index, date: day, activity: 'Синтетический урок ' + (index + 1), activity_type: 'lesson',
  start_time: '09:00', end_time: '09:45', duration_minutes: 45, delivery_mode: 'normal', room: '18',
  provenance: { effective_week_id: publication.effective_week_id, sources: [{ block_key: 'block-' + index, assignment_id: 'assignment-' + index, lesson_id: 'lesson-' + index }] },
}));
const record = {
  id: 'issue-fixture', code: 'deferred_lesson', lesson_id: 'lesson-25', activity: assigned[25].activity, start: '09:00', end: '09:45',
  href: '/api/admin/operations/day?day=' + day + '&edition=' + publication.effective_week_id + '&record=issue-fixture',
};
const returnToday = '/admin?day=' + day;

async function mockDailyNavigation(page: Page) {
  await page.route('https://telegram.org/**', route => route.abort());
  await page.route('**/api/admin/**', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const sourceDay = url.searchParams.get('day') || day;
    const drafts = [
      {id:'variant-a', name:'Первая версия', week_start:week},
      {id:'variant-b', name:'Вторая версия', week_start:week},
      {id:'another-week', name:'Черновик другой недели', week_start:'2026-11-30'},
    ].map(item => ({...item, revision:1, draft_kind:'school', lesson_count:31, group_count:1, day_count:1, event_count:0}));
    let json: object;
    switch (path) {
      case '/api/admin/auth/session':
        json = {user:{id:'context-admin', role:'admin', roles:['admin']}};
        break;
      case '/api/admin/workspace/layout':
        json = {revision:4, schema_version:1, school_day:'2026-11-30', selected_day:sourceDay,
          widgets:[], requests:{}, catalog:{}};
        break;
      case '/api/admin/analytics/teachers':
        json = {start_day:week, end_day:day, coverage_status:'complete', coverage:{weeks:[publication]}, teachers:[{
          teacher_id:'teacher-fixture', teacher_name:'Синтетический преподаватель', coverage_status:'complete', duration_coverage:'complete',
          lesson_count:assigned.length, activity_counts:{lesson:assigned.length}, items:assigned,
        }]};
        break;
      case '/api/admin/operations/day':
        json = {day:sourceDay, publication, record, related:[]};
        break;
      case '/api/admin/schedule/experiments/capabilities':
        json = {demo_available:false, school_available:true, consolidated_schedule:true};
        break;
      case '/api/admin/schedule/experiments/school':
        json = {items:drafts};
        break;
      case '/api/admin/schedule/experiments/school/directory':
        json = {groups:[{id:'class-fixture', name:'9А', display_name:'9А', group_type:'class', base_class_name:'9'}],
          teachers:[{id:'teacher-fixture', display_name:'Синтетический преподаватель'}], students:[], rooms:[]};
        break;
      case '/api/admin/schedule/observability':
        json = {blocks:[], weeks:[], effective_weeks:[{...publication, is_current_publication:true}], week_publications:[], canonical:{status:'authoritative'}};
        break;
      case '/api/admin/schedule/experiments/school/audience-preview':
        json = {lessons:{}};
        break;
      default: {
        const draft = drafts.find(item => path === '/api/admin/schedule/experiments/school/' + item.id);
        json = draft ? {...draft, payload:{
          days:[2], week_start:draft.week_start, slots:[{start:'09:00', end:'09:45'}], classes:['class-fixture'],
          lessons:[{id:'other-lesson', day:2, period:0, subject:'Другой урок', room:'19', classId:'class-fixture', teacherId:'teacher-fixture'},
            {id:'lesson-25', day:2, period:0, subject:assigned[25].activity, room:'18', classId:'class-fixture', teacherId:'teacher-fixture'}],
        }} : {items:[]};
      }
    }
    await route.fulfill({json});
  });
}

test('returning from constructor restores expanded analytic assignments and visible position', async ({page}, testInfo) => {
  await page.setViewportSize({width:1366, height:768});
  await mockDailyNavigation(page);
  await page.goto('/admin?role=admin#/admin/analytics?report=teachers&teacher_id=teacher-fixture&start_day=' + week + '&end_day=' + day);
  const table = page.getByRole('table', {name:'Исходные назначения'});
  await expect(table.locator('tbody tr')).toHaveCount(20);
  await page.getByRole('button', {name:'Показать ещё назначения'}).click();
  await expect(table.locator('tbody tr')).toHaveCount(31);
  const target = table.getByRole('row', {name:/Синтетический урок 26/});
  await target.scrollIntoViewIfNeeded();
  const before = await page.evaluate(() => scrollY);
  expect(before).toBeGreaterThan(0);
  await target.getByRole('button', {name:'Открыть в конструкторе'}).click();
  const chooser = page.getByRole('region', {name:'Черновики для выбранного занятия'});
  await expect(chooser.getByRole('button', {name:'Открыть занятие'})).toHaveCount(2);
  await chooser.locator('article').filter({hasText:'Вторая версия'}).getByRole('button', {name:'Открыть занятие'}).click();
  await expect(page.locator('.constructor-card.active')).toContainText(assigned[25].activity);
  await page.getByRole('button', {name:'К отчёту', exact:true}).click();
  await expect(table.locator('tbody tr')).toHaveCount(31);
  await expect.poll(async () => Math.abs(await page.evaluate(() => scrollY) - before)).toBeLessThan(8);
  await expect(target).toBeInViewport();
  await page.screenshot({path:testInfo.outputPath('returned-expanded-assignments-1366.png')});
});

test('a deferred lesson link targets its week and specific lesson through the draft chooser', async ({page}) => {
  await page.setViewportSize({width:390, height:740});
  await mockDailyNavigation(page);
  const href = '/admin/operations/day?' + new URLSearchParams({
    day, edition:publication.effective_week_id, record:record.id, return_to:returnToday,
  });
  await page.goto('/admin?role=admin#' + href);
  const edit = page.getByRole('link', {name:'Открыть занятие в конструкторе'});
  await expect(edit).toHaveAttribute('href', /edit_date=2026-11-25&lesson=lesson-25/);
  await edit.click();
  const chooser = page.getByRole('region', {name:'Черновики для выбранного занятия'});
  await expect(chooser).toContainText('Первая версия');
  await expect(chooser).toContainText('Вторая версия');
  await expect(chooser).not.toContainText('Черновик другой недели');
  await chooser.locator('article').filter({hasText:'Первая версия'}).getByRole('button', {name:'Открыть занятие'}).click();
  await expect(page.locator('.constructor-card.active')).toContainText(assigned[25].activity);
  await page.getByRole('button', {name:'К записи расписания'}).click();
  await expect(page.getByRole('heading', {name:'Запись опубликованного дня'})).toBeVisible();
  await page.getByRole('link', {name:'К рабочему столу'}).click();
  await expect(page.getByLabel('Выбрать день')).toHaveValue(day);
});

test('using the Today sidebar after analytics keeps the selected calendar day', async ({page}) => {
  await page.setViewportSize({width:1366, height:768});
  await mockDailyNavigation(page);
  await page.goto('/admin?role=admin#' + returnToday);
  await expect(page.getByLabel('Выбрать день')).toHaveValue(day);
  await page.locator('.admin-console-sidebar').getByRole('button', {name:'Аналитика'}).click();
  await expect(page.getByRole('heading', {name:'Фильтры'})).toBeVisible();
  await page.locator('.admin-console-sidebar').getByRole('button', {name:'Сегодня'}).click();
  await expect(page.getByLabel('Выбрать день')).toHaveValue(day);
});
