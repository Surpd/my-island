import { expect, test } from '@playwright/test';

const day = '2026-11-30';
const dayEndpoint = '/api/admin/operations/day?day=' + day;
const journalsEndpoint = '/api/admin/analytics/journals?period_scope=current';
const draftsEndpoint = '/api/admin/operations/next-week-drafts?day=' + day;
const teachersEndpoint = '/api/admin/analytics/teachers?compact=true';
const classesEndpoint = '/api/admin/analytics/classes?compact=true';
const publication = {week_start: day, published: true, origin: 'manual_week', coverage: 'complete', effective_week_id: 'fixture', revision: 9};
const entries = Array.from({length: 105}, (_, index) => ({
  id: `fixture-${index}`, activity: `Тестовый урок ${index + 1}`, start:'09:00', end:'09:45',
  teacher_ids:['teacher'], responsible_teacher_ids:[], block_keys:[`block-${index}`], group_ids:[`group-${index % 2}`],
  teachers:[{id:'teacher',name:'Учитель по расписанию'}], grade_scope:'7',
  groups:[{id:`group-${index % 2}`,name:index % 2 ? '7Б · подгруппа' : '7А · подгруппа',base_class_name:index % 2 ? '7Б' : '7А'}],
  delivery_mode:'normal', change:index % 7 === 0 ? 'cancelled' : 'moved',
  changes:index % 7 === 0 ? ['cancelled'] : ['moved','teacher_replaced','changed'],
  href:dayEndpoint + '&edition=fixture&record=fixture-' + index,
}));
const definitions = [
  ['operational_day','Сегодня в школе',dayEndpoint,'wide'], ['attention','Требует внимания',dayEndpoint,'compact'],
  ['day_changes','Отличия в расписании',dayEndpoint,'compact'], ['next_week_drafts','Следующая неделя',draftsEndpoint,'wide'],
  ['teacher_load','Нагрузка преподавателей',teachersEndpoint,'compact'], ['class_load','Нагрузка классов',classesEndpoint,'compact'],
  ['journals','Журналы',journalsEndpoint,'compact'],
] as const;

test('105 changes stay compact and daily widgets keep meaningful defaults across viewports', async ({page}, testInfo) => {
  await page.route('**/api/admin/operations/day?**', async route => {
    const params = new URL(route.request().url()).searchParams;
    const mode = params.get('compare') || 'template';
    const items = mode === 'calendar' ? entries.slice(0, 3) : mode === 'revision' ? [] : entries;
    const record = entries.find(item => item.id === params.get('record'));
    await route.fulfill({json: record ? {day, publication, record} : {
      day, publication, timezone:'Europe/Moscow', status:'published', scheduled_count:90, items:entries, change_items:items,
      comparison:{mode,status:mode === 'revision' ? 'unavailable' : 'available'},
      rooms:{catalog_coverage:'unknown',occupied:[]},
      alerts:Array.from({length:20}, (_, index) => ({id:`alert-${index}`,code:'deferred_lesson',activity:`Уточнить занятие ${index + 1}`,
        href:dayEndpoint + '&edition=fixture&record=alert-' + index})),
    }});
  });
  await page.route('**/api/admin/workspace/layout?**', route => route.fulfill({json:{
    schema_version:1, revision:1, school_day:day, selected_day:day,
    widgets:definitions.map(([type,,,size]) => ({type,instance_id:type,size,filters:{}})),
    catalog:Object.fromEntries(definitions.map(([type,title,endpoint]) => [type,{title,endpoint,description:'',filters:[]}])),
    requests:{
      [dayEndpoint]:['operational_day','attention','day_changes'], [journalsEndpoint]:['journals','attention'],
      [draftsEndpoint]:['next_week_drafts'],[teachersEndpoint]:['teacher_load'],[classesEndpoint]:['class_load'],
    },
  }}));
  await page.route('**/api/admin/operations/next-week-drafts?**', route => route.fulfill({json:{
    week_start:'2026-12-07',items:Array.from({length:9},(_, index) => ({id:String(index),name:'План ' + (index + 1),revision:1,
      readiness:index === 0 ? 'blocked' : 'requires_preview',href:'/admin/schedule/constructor?draft=' + index})),
  }}));
  await page.route('**/api/admin/analytics/journals?**', route => route.fulfill({json:{
    source_count:10, period_scope:'current',current_academic_year:'2026/27',
    summary:{successful_source_count:9,attention_source_count:2,last_success_source_count:1,
      unlinked_individual_rows:3,latest_success_at:'2026-11-29T09:00:00Z',latest_observed_change_at:'2026-11-29T08:15:00Z'},
    items:Array.from({length:10}, (_, index) => ({id:String(index),subject:'Математика',grade:index % 2 ? 7 : 8,
      academic_year:'2026/27',term_number:2,effective_period:'current',snapshot_state:index === 0 ? 'last_success' : 'current',
      last_synced_at:'2026-11-29T09:00:00Z',last_error_code:index === 0 ? 'source_error' : null,unlinked_individual_rows:index === 1 ? 3 : 0})),
  }}));
  const workload = {coverage_status:'complete',activity_counts:{lesson:12,consultation:3},responsible_count:1,scheduled_minutes:930,
    gap_minutes:60, comparison:{baseline_coverage:'complete',change_counts:{added:1,cancelled:2,changed:3}}};
  await page.route('**/api/admin/analytics/teachers?**', route => route.fulfill({json:{start_day:day,end_day:'2026-12-06',
    status:'published',coverage_status:'complete',coverage:{weeks:[]},teachers:Array.from({length:8},(_, index) =>
      ({...workload,teacher_id:String(index),teacher_name:'Преподаватель ' + (index + 1)}))}}));
  await page.route('**/api/admin/analytics/classes?**', route => route.fulfill({json:{start_day:day,end_day:'2026-12-06',
    status:'published',coverage:{weeks:[],published_weeks:1},groups:Array.from({length:8},(_, index) =>
      ({...workload,group_id:String(index),group_name:'Учебная группа ' + (index + 1),change_counts:workload.comparison.change_counts}))}}));
  await page.goto('/admin?role=admin#/admin?day=' + day);
  const desk = page.locator('.admin-today');
  const changes = desk.getByRole('region', {name:'Отличия в расписании'});
  const toggle = changes.getByRole('button', {name:/Развернуть изменения/});
  await expect(changes.getByText('Занятий с отличиями · 105')).toBeVisible();
  const schoolView = desk.getByRole('button', {name:'Все занятия школы',exact:true});
  if (await schoolView.isVisible()) await schoolView.click();
  await expect(desk.getByRole('region', {name:'Сегодня в школе'}).locator('.today-lesson-list > li:visible')).toHaveCount(3);
  await expect(desk.getByRole('region', {name:'Требует внимания'}).getByText('Отложенное занятие · 20')).toBeVisible();
  await expect(desk.getByRole('region', {name:'Следующая неделя'}).locator('.today-drafts > li:visible')).toHaveCount(2);
  await expect(desk.getByRole('region',{name:'Нагрузка преподавателей'}).locator('.today-list > li:visible')).toHaveCount(1);
  await expect(desk.getByRole('region',{name:'Нагрузка классов'}).locator('.today-list > li:visible')).toHaveCount(2);
  await expect(desk.getByRole('region',{name:'Журналы',exact:true}).locator('.today-list > li:visible')).toHaveCount(2);
  for (const [width,height] of [[360,780],[390,844],[430,932],[390,490],[1440,960]]) {
    await page.setViewportSize({width,height});
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (height === 490) await changes.getByRole('heading').evaluate(element => element.scrollIntoView({block:'start'}));
    if (width === 1440 || width === 390) await page.screenshot({path:testInfo.outputPath(`today-${width}x${height}.png`),fullPage:height !== 490});
  }
  await expect(changes.locator('.today-lesson-list > li:visible')).toHaveCount(2);
  await toggle.click();
  await expect(changes.getByText('Найдено · 105 · показано 18')).toBeVisible();
  await changes.getByLabel('Вид изменения').selectOption('cancelled');
  await changes.getByRole('combobox', {name:'Класс',exact:true}).selectOption('7А');
  await changes.getByRole('combobox', {name:'Группа',exact:true}).selectOption('group-0');
  await changes.getByLabel('Преподаватель').selectOption('teacher');
  await expect(changes.getByText('Найдено · 8')).toBeVisible();
  await changes.getByRole('button', {name:'Свернуть',exact:true}).click();
  await expect(changes.getByLabel('Вид изменения')).toBeHidden();
  await toggle.click();
  await expect(changes.getByLabel('Вид изменения')).toHaveValue('cancelled');
  await page.screenshot({path:testInfo.outputPath('today-expanded-1440.png'),fullPage:true});
  await changes.getByLabel('Основание сравнения').selectOption('revision');
  await expect(changes.getByText('Сопоставимая опубликованная редакция отсутствует.')).toBeVisible();
  await changes.getByLabel('Основание сравнения').selectOption('calendar');
  await expect(changes.getByText('Занятий с отличиями · 3')).toBeVisible();
  await changes.getByRole('link', {name:'Сравнение расписания'}).click();
  await expect(desk.getByRole('heading',{name:'Сравнение расписания'})).toBeVisible();
  await expect(desk.getByLabel('Основание сравнения')).toHaveValue('calendar');
});
