import { expect, test, type Locator, type Page } from '@playwright/test';

// The simulated phone's clock drives lighting independently of the CI host.
test.use({ timezoneId: 'Europe/Moscow' });

const day = '2026-11-24';
const nextDay = '2026-11-25';
const longSubject = 'Математика и исследовательская практика';
const moscowStart = new Date('2026-11-24T06:00:00Z');

type Fixture = {
  account?: string;
  role?: 'student' | 'teacher' | 'admin';
  roles?: string[];
  state?: string;
  className?: string | null;
  homeroom?: boolean;
  scheduleState?: string;
  failSchedule?: boolean;
  subject?: string;
  lessons?: Array<Record<string, unknown>>;
  homeworkCount?: number;
};

async function installCampus(page: Page, fixture: Fixture) {
  await page.clock.setFixedTime(moscowStart);
  await page.route('https://telegram.org/**', route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const role = fixture.role || 'student';
    const groups = fixture.homeroom ? [{ id: 'synthetic-class', name: '7А', is_homeroom: true }] : [];
    const lesson = { lesson_date: day, start_time: '09:30:00', end_time: '10:15:00', subject: fixture.subject || longSubject, room: '305', teacher: 'Педагог E2E' };
    let json: object;
    switch (url.pathname) {
      case '/api/auth/session':
        json = { state: fixture.state || 'approved', user: { id: fixture.account || 'synthetic', role, roles: fixture.roles || [role] } };
        break;
      case '/api/student/profile':
      case '/api/teacher/profile':
        json = { state: 'approved', user: { display_name: 'Аккаунт E2E', class_name: fixture.className }, groups };
        break;
      case '/api/student/schedule':
      case '/api/teacher/schedule': {
        if (fixture.failSchedule) return route.fulfill({ status: 503, json: { detail: 'independent synthetic outage' } });
        const matches = url.searchParams.get('start_day') === '2026-11-23' && !['not_published', 'broken_publication'].includes(fixture.scheduleState || '');
        json = { state: fixture.scheduleState || 'published', items: matches ? fixture.lessons || [lesson] : [], day_modes: role === 'teacher' && matches ? [
          { date: day, mode: 'online', class_name: '7А' }, { date: nextDay, mode: 'sdep', class_name: '7А' },
        ] : [] };
        break;
      }
      case '/api/teacher/home':
        json = { groups: [...groups, { id: 'math-a', name: '7А · Алгебра', subject: 'Математика', student_count: 14 }, { id: 'math-b', name: '7Б · Алгебра', subject: 'Математика', student_count: 12 }], information: [] };
        break;
      case '/api/teacher/classroom/items':
        json = { classroom_state: 'ready', items: [{
          external_course_id: 'classroom-7a', external_coursework_id: 'math-practice', title: 'Практика по алгебре',
          course_title: 'Математика Classroom', subject: 'Математика', audience: '7А', kind: 'assignment',
          description: 'Решите задачи курса.', materials: [{ title: 'Материалы курса', url: 'https://example.test/math-practice' }],
        }] };
        break;
      case '/api/student/today':
        json = { announcements: [{ id: 'notice', title: 'Библиотека', body: 'В среду библиотека откроется позже.' }] };
        break;
      case '/api/student/homework':
        json = { classroom_state: 'ready', items: fixture.homeworkCount ? Array.from({length: fixture.homeworkCount}, (_, index) => ({
          external_course_id: 'math', external_coursework_id: String(index + 1), title: 'Домашнее задание ' + (index + 1),
          course_title: 'Математика', due_at: '2026-11-30T09:00:00Z', state: 'PUBLISHED', description: 'Решите задачу и опишите ход решения.',
        })) : [{
          external_course_id: 'math', external_coursework_id: 'angles', title: 'Углы треугольника',
          subject: 'Геометрия', course_title: 'Школьная геометрия', audience: '8Б', kind: 'assignment',
          due_at: '2026-11-30T09:00:00Z', description: 'Докажите равенство углов.',
        }],
          // A legacy submission for the same coursework must never expose another student's score.
          submissions: [{ external_course_id: 'math', external_coursework_id: 'angles',
            external_student_id: 'foreign-student', assigned_grade: 97, state: 'RETURNED' }] };
        break;
      case '/api/teacher/journals': {
        const base = { spreadsheet_title: 'Математика', grade: 7, subject: 'Математика', sheet_title: 'Работы', academic_year: '2026/27', term_number: 1 };
        json = { items: [
          {...base, source_id: 'current', group_marker: 'all', period_status: 'current'},
          {...base, source_id: 'archive', group_marker: 'A', period_status: 'archived'},
          {...base, source_id: 'archive', group_marker: 'B', period_status: 'archived'},
        ] };
        break;
      }
      default: {
        const journal = url.pathname.match(/^\/api\/teacher\/journals\/([^/]+)\/([^/]+)$/);
        json = journal ? {
          source_id: journal[1], group_marker: journal[2],
          source: {grade: 7, subject: 'Математика', sheet_title: 'Работы', academic_year: '2026/27', term_number: 1, period_status: 'archived'},
          students: [],
          assessments: Array.from({length: 22}, (_, index) => ({
            id: 'work-' + index, title: 'Контрольная ' + (index + 1), date: '2026-11-18', weight: 1, max_score: 10,
            results: [{student_name: 'Ученик E2E', score: index % 10}],
          })),
        } : { items: [] };
      }
    }
    await route.fulfill({ json });
  });
}

test('night teacher cards distinguish three practice roles, one online lesson and a class day mode', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const lesson = { lesson_date: day, room: 'каб. 6', grade_scope: '7', my_role: { conducts: true, responsible: false } };
  const practice = { ...lesson, activity_format: 'independent_practice' };
  await installCampus(page, { role: 'teacher', lessons: [
    { ...lesson, lesson_id: 'normal', start_time: '08:30', end_time: '09:15', subject: 'Биология', grade_scope: '8' },
    { ...practice, lesson_id: 'task', start_time: '09:30', end_time: '10:15', subject: longSubject,
      audiences: ['Исследовательская группа по прикладной математике, подгруппа 2'], independent_work: true,
      my_role: { conducts: false, responsible: true }, description: 'Разберите результаты исследования по плану.' },
    { ...practice, lesson_id: 'lead', start_time: '10:30', end_time: '11:15', subject: 'Физика',
      delivery_mode: 'online', connection_info: 'https://example.test/meeting', other_responsible_teachers: ['Коллега E2E'] },
    { ...practice, lesson_id: 'both', start_time: '11:30', end_time: '12:15', subject: 'География',
      my_role: { conducts: true, responsible: true } },
  ] });
  await page.clock.setFixedTime(new Date('2026-11-24T19:00:00Z'));
  await page.goto('/?role=teacher&date=' + day);
  await expect(page.locator('.harbor')).toHaveAttribute('data-theme', 'night');
  await marker(page, 'schedule').click();
  const cards = page.locator('.campus-lesson-card');
  await expect(cards).toHaveCount(4);
  await expect(cards.nth(0)).toContainText('каб. 6');
  await expect(cards.nth(0)).not.toContainText('Онлайн');
  await expect(cards.nth(1)).toContainText('Вы отвечаете за задание');
  await expect(cards.nth(1)).toContainText('Самостоятельная работа учеников');
  await expect(cards.nth(2)).toContainText('Вы ведёте занятие');
  await expect(cards.nth(2)).toContainText('Онлайн');
  await expect(cards.nth(2)).not.toContainText('каб. 6');
  await expect(cards.nth(3)).toContainText('Вы ведёте занятие и отвечаете за задание');
  await expect(page.locator('.campus-day-mode')).toContainText('7А');

  const styles = await cards.nth(1).evaluate(card => {
    const rgb = (color: string) => (color.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
    const luminance = (color: string) => rgb(color).reduce((sum, channel, index) => {
      const value = channel / 255;
      return sum + [0.2126, 0.7152, 0.0722][index] * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    }, 0);
    const background = luminance(getComputedStyle(card).backgroundColor);
    return ['time', '.campus-lesson-card__meta', '.campus-lesson-card__role'].map(selector => {
      const style = getComputedStyle(card.querySelector(selector)!);
      const foreground = luminance(style.color);
      return { size: parseFloat(style.fontSize), contrast: (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05) };
    });
  });
  for (const style of styles) {
    expect(style.size).toBeGreaterThanOrEqual(13);
    expect(style.contrast).toBeGreaterThanOrEqual(4.5);
  }
  await page.screenshot({ path: testInfo.outputPath('night-teacher-schedule.png'), animations: 'disabled' });
  await page.getByRole('button', { name: 'Развернуть раздел' }).click();
  await expect(cards).toHaveCount(4);
  await page.screenshot({ path: testInfo.outputPath('full-schedule.png'), animations: 'disabled' });
  await cards.nth(1).click();
  const detail = page.locator('.campus-lesson-detail');
  await expect(detail).toContainText('Вы отвечаете за задание');
  await expect(detail).toContainText('Разберите результаты исследования по плану.');
  await page.screenshot({ path: testInfo.outputPath('practicum-detail.png'), animations: 'disabled' });
  await page.getByRole('button', { name: 'Назад', exact: true }).click();
  await cards.nth(2).click();
  await expect(detail.getByRole('link', { name: 'Подключиться к занятию' })).toHaveAttribute('href', 'https://example.test/meeting');
  await expect(detail).toContainText('Коллега E2E');
});

const marker = (page: Page, id: string) => page.locator('.harbor-marker[data-location="' + id + '"]');
const room = (page: Page) => page.getByRole('dialog');
const expand = (page: Page) => page.getByRole('button', { name: 'Развернуть раздел' }).click();
const closeRoom = (page: Page) => page.getByRole('button', { name: 'Вернуться на остров' }).click();

for (const [className, world, width, height] of [
  ['5А', 'junior', 320, 640], ['8Б', 'middle', 390, 490], ['10 класс', 'senior', 360, 800], ['11А', 'graduate', 430, 932],
] as const) {
  test('confirmed class ' + className + ' has its own readable island at ' + width + '×' + height, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await installCampus(page, { className });
    await page.goto('/?role=student&date=' + day);
    const island = page.locator('.harbor[data-world="' + world + '"]');
    await expect(island.locator('.harbor-image')).toBeVisible();
    await expect(marker(page, 'schedule')).toHaveText('Расписание');
    await expect(page.locator('.harbor-lead')).toContainText(longSubject);
    await expect(page.locator('.harbor-lead')).toContainText('09:30–10:15');
    await expect(page.locator('.harbor-lead')).toContainText('305');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.evaluate(() => document.fonts.ready);
    const subject = await page.locator('.harbor-lead strong').boundingBox();
    const meta = await page.locator('.harbor-lesson-context').boundingBox();
    expect(subject && subject.y + subject.height).toBeLessThan(height);
    expect(meta && meta.y + meta.height).toBeLessThan(height);
    await marker(page, 'schedule').click();
    await expect(room(page)).toBeVisible();
    await expect(page.locator('.harbor-daybook')).toHaveCount(0);
    await page.getByRole('button', { name: new RegExp('Подробности занятия: ' + longSubject) }).click();
    await expect(room(page)).toContainText('Педагог E2E');
    await closeRoom(page);
    await expect(room(page)).toHaveCount(0);
  });
}

for (const [className, width, height, reduced] of [
  ['5А', 360, 610, true], ['8Б', 390, 490, false],
  ['10 класс', 430, 900, true], ['11А', 390, 780, false],
] as const) {
  test('visiting each building enlarges the overview in ' + className, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
    await installCampus(page, { className });
    await page.goto('/?role=student&date=' + day);
    const image = page.locator('.harbor-image');
    await expect(image).toBeVisible();
    const extent = () => image.evaluate(node => node.getBoundingClientRect().width);
    const overview = await extent();
    for (const id of ['schedule', 'work', 'results', 'news', 'profile']) {
      await marker(page, id).click();
      await expect(room(page)).toBeVisible();
      await expect.poll(extent).toBeGreaterThan(overview * 1.9);
      await expect(page.locator('.harbor-marker:visible')).toHaveCount(1);
      await closeRoom(page);
      await expect.poll(extent).toBeCloseTo(overview, 0);
    }
  });
}

test('building roofs and facades open the schedule, and Telegram back can interrupt travel', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installCampus(page, { className: '8Б' });
  await page.addInitScript(() => {
    const state = { back: () => {}, app: {
      initData: 'synthetic', viewportStableHeight: 490, viewportHeight: 490,
      safeAreaInset: { top: 12, bottom: 15, left: 0, right: 0 },
      isVersionAtLeast: () => true,
      BackButton: { show: () => {}, hide: () => {}, onClick: (callback: () => void) => { state.back = callback; }, offClick: () => {} },
    } };
    Object.assign(window, { Telegram: { WebApp: state.app }, pressMockBack: () => state.back() });
  });
  await page.goto('/?role=student&date=' + day);
  const image = page.locator('.harbor-image');
  await expect(image).toBeVisible();
  const box = await image.boundingBox();
  if (!box) throw new Error('Missing map geometry');
  await page.mouse.click(box.x + box.width * .53, box.y + box.height * .115);
  await expect(page.getByRole('button', { name: 'К острову' })).toBeVisible();
  await page.evaluate(() => (window as typeof window & { pressMockBack: () => void }).pressMockBack());
  await expect(page.getByRole('button', { name: 'К острову' })).toHaveCount(0);
  await expect(room(page)).toHaveCount(0);
  await expect(marker(page, 'schedule')).toBeVisible();
  await expect.poll(() => image.evaluate(node => node.getBoundingClientRect().width)).toBeCloseTo(box.width, 0);
  await page.mouse.click(box.x + box.width * .62, box.y + box.height * .265);
  await expect(room(page)).toHaveAccessibleName('Расписание');
  await expand(page);
  await expect.poll(async () => (await room(page).boundingBox())?.height || 0).toBeLessThanOrEqual(490);
});

test('profile settings keep the day picture until night has decoded and are isolated per account', async ({ page }) => {
  const fixture = { account: 'first', className: '8Б' };
  await installCampus(page, fixture);
  let releaseNight!: () => void;
  const blocked = new Promise<void>(resolve => { releaseNight = resolve; });
  await page.route('**/harbor/*middle-night.webp', async route => { await blocked; await route.continue(); });
  await page.goto('/?role=student&date=' + day);
  await expect(page.locator('.harbor-image')).toHaveAttribute('data-image-theme', 'day');
  await marker(page, 'profile').click();
  await page.getByRole('button', { name: 'Настройки' }).click();
  await page.getByRole('radio', { name: 'Ночь', exact: true }).check();
  await expect(page.locator('.harbor')).toHaveAttribute('data-theme', 'day');
  await expect(page.getByText('Загружаем освещение…')).toBeVisible();
  releaseNight();
  await expect(page.locator('.harbor')).toHaveAttribute('data-theme', 'night');
  await expect(page.locator('.harbor-image')).toHaveAttribute('data-image-theme', 'night');
  await page.getByRole('checkbox', { name: 'Крупный текст' }).check();
  await page.getByRole('checkbox', { name: 'Уменьшить движение' }).check();
  await expect(page.locator('.harbor')).toHaveAttribute('data-motion', 'reduce');
  await expect(page.locator('.harbor')).toHaveAttribute('data-text', 'large');
  await page.getByRole('button', { name: 'Назад', exact: true }).click();
  await expect(room(page)).toHaveAccessibleName('Профиль');
  await closeRoom(page);
  await page.reload();
  await expect(page.locator('.harbor')).toHaveAttribute('data-theme', 'night');
  fixture.account = 'second';
  await page.reload();
  await expect(page.locator('.harbor')).toHaveAttribute('data-theme', 'day');
  await expect(page.locator('.harbor')).not.toHaveAttribute('data-text', 'large');
});

test('automatic lighting follows the phone clock when the app resumes', async ({ page }) => {
  await installCampus(page, { className: '8Б' });
  await page.goto('/?role=student&date=' + day);
  await expect(page.locator('.harbor-image')).toHaveAttribute('data-image-theme', 'day');
  await page.clock.setFixedTime(new Date('2026-11-24T17:00:00Z'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.harbor-image')).toHaveAttribute('data-image-theme', 'night');
  await page.clock.setFixedTime(new Date('2026-11-25T04:00:00Z'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.harbor-image')).toHaveAttribute('data-image-theme', 'day');
});

test('teacher campus uses actual homeroom and display modes, including with an administrative role', async ({ page }) => {
  const fixture: Fixture = { role: 'teacher', roles: ['teacher', 'admin'], homeroom: true };
  await installCampus(page, fixture);
  await page.goto('/?role=teacher&date=' + day);
  await expect(page.locator('.harbor')).toHaveAttribute('data-world', 'faculty');
  await expect(page.getByRole('combobox', { name: 'Моя роль' })).toHaveValue('teacher');
  await expect(page.getByRole('option', { name: 'Администратор' })).toHaveCount(1);
  await expect(marker(page, 'homeroom')).toHaveText('Мой класс');
  await marker(page, 'schedule').click();
  await expand(page);
  await expect(room(page)).toContainText('Занятия проходят дистанционно');
  await page.getByRole('button', { name: /среда,? 25 ноября/i }).click();
  await expect(room(page)).toContainText('Самостоятельная работа по расписанию');
  await closeRoom(page);
  fixture.homeroom = false;
  await page.reload();
  await expect(marker(page, 'schedule')).toBeVisible();
  await expect(marker(page, 'homeroom')).toHaveCount(0);
  await marker(page, 'work').click();
  await expect(room(page)).toHaveAccessibleName('Группы и журналы');
  await room(page).getByRole('button', { name: 'Журналы', exact: true }).click();
  await expect(room(page)).toContainText('Журналы по назначениям');
  await closeRoom(page);
  await marker(page, 'results').click();
  await expand(page);
  await expect(room(page)).toHaveAccessibleName('Задания и материалы');
  await room(page).getByRole('button', { name: /Практика по алгебре/ }).click();
  await expect(room(page)).toContainText('Математика Classroom');
  await expect(room(page)).toContainText('Решите задачи курса.');
  await expect(room(page).getByRole('link', { name: 'Материалы курса' })).toHaveAttribute('href', 'https://example.test/math-practice');
});

test('unknown class, revoked access and unpublished weeks have separate states', async ({ page }) => {
  const fixture: Fixture = { className: 'не задан', scheduleState: 'not_published' };
  await installCampus(page, fixture);
  await page.goto('/?role=student&date=' + day);
  await expect(page.getByText('Школьный класс не указан')).toBeVisible();
  await expect(page.locator('.harbor-image')).toHaveCount(0);
  await expect(page.locator('.harbor-lead')).toContainText('Неделя не опубликована');
  fixture.state = 'revoked';
  await page.reload();
  await expect(page.getByText('Доступ приостановлен')).toBeVisible();
  await expect(page.locator('.harbor')).toHaveCount(0);
  fixture.state = 'needs_identity';
  await page.reload();
  await expect(page.getByText('Подключитесь к Острову')).toBeVisible();
});

test('refresh recovers a failed schedule without clearing the last successful snapshot', async ({ page }) => {
  const fixture: Fixture = { className: '8Б' };
  await installCampus(page, fixture);
  await page.goto('/?role=student&date=' + day);
  await marker(page, 'schedule').click();
  await expand(page);
  await expect(room(page)).toContainText(longSubject);
  fixture.failSchedule = true;
  await room(page).getByRole('button', { name: 'Обновить данные' }).click();
  await expect(room(page)).toContainText('Последний успешный снимок');
  await expect(room(page)).toContainText(longSubject);
  fixture.failSchedule = false;
  fixture.subject = 'Обновлённый урок';
  await room(page).getByRole('button', { name: 'Повторить', exact: true }).click();
  await expect(room(page)).toContainText(fixture.subject);
  await expect(room(page).getByText('Последний успешный снимок')).toHaveCount(0);
});

test('student homework shows confirmed audience details, ignores foreign grades and restores search', async ({ page }) => {
  await installCampus(page, { className: '8Б' });
  await page.goto('/?role=student&date=' + day);
  await marker(page, 'work').click();
  const search = room(page).getByRole('searchbox', { name: 'Поиск задания' });
  await search.fill('треугольника');
  const task = room(page).getByRole('button', { name: /Углы треугольника/ });
  await expect(task).not.toContainText('97');
  await task.click();
  await expect(room(page).getByRole('heading', { name: 'Углы треугольника' })).toBeVisible();
  await expect(room(page)).toContainText('Школьная геометрия · Геометрия · 8Б');
  await expect(room(page)).toContainText('12:00');
  await expect(room(page)).toContainText('Докажите равенство углов.');
  await expect(room(page)).not.toContainText('97');
  await room(page).getByRole('button', { name: 'Назад', exact: true }).click();
  await expect(search).toHaveValue('треугольника');
});


test('a published lesson on the following week is reachable directly from a quiet Sunday', async ({ page }) => {
  await installCampus(page, { className: '8Б' });
  await page.clock.setFixedTime(new Date('2026-11-29T07:00:00Z'));
  await page.route('**/api/student/schedule?*', route => {
    const start = new URL(route.request().url()).searchParams.get('start_day');
    const items = start === '2026-11-30' ? [{ lesson_date: start, start_time: '09:30:00', end_time: '10:15:00', subject: 'Занятие в понедельник', room: '305', teacher: 'Педагог E2E' }] : [];
    return route.fulfill({ json: { state: 'published', items } });
  });
  await page.goto('/?role=student');
  await expect(page.locator('.harbor-lead')).toContainText('Занятие в понедельник');
  await expect(page.locator('.harbor-lead')).toContainText('30 нояб.');
  await page.locator('.harbor-lead').click();
  await expect(room(page)).toContainText('Занятие в понедельник');
  await expect(page.locator('.campus-lesson-detail')).toContainText('09:30–10:15');
  await page.getByRole('button', { name: 'Назад', exact: true }).click();
  await expect(page.getByLabel('Дата расписания')).toHaveValue('2026-11-30');
});

for (const role of ['student', 'teacher'] as const) {
  test(role + ' sees a damaged publication as unavailable', async ({ page }) => {
    await installCampus(page, { className: '8Б', role, scheduleState: 'broken_publication' });
    await page.goto('/?role=' + role + '&date=' + day);
    await expect(page.locator('.harbor-lead')).toContainText('Расписание недоступно');
    await marker(page, 'schedule').click();
    await expect(room(page)).toContainText('Опубликованная версия не загрузилась');
    await expand(page);
    await expect(room(page).locator('.empty-state')).toContainText('Расписание недоступно');
  });
}
test('compact teacher opens the group list under the island and retains the selected tab', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 490 });
  await installCampus(page, { role: 'teacher', homeroom: true });
  await page.goto('/?role=teacher&date=' + day);
  await marker(page, 'work').click();
  await expect(page.locator('.harbor-daybook')).toHaveCount(0);
  await expect(room(page).getByRole('button', { name: 'Мои группы' })).toBeInViewport();
  await expect(room(page).getByText('7А · Алгебра', { exact: true }).first()).toBeInViewport();
  expect(await room(page).evaluate(panel => panel.matches(':modal'))).toBe(false);
  await room(page).getByRole('searchbox', { name: 'Поиск группы' }).fill('7А');
  await page.setViewportSize({ width: 390, height: 360 });
  await expect(room(page).getByRole('searchbox')).toBeInViewport();
  await page.setViewportSize({ width: 390, height: 490 });
  await room(page).getByRole('searchbox').fill('');

  if (process.env.HARBOR_SHOTS) await page.screenshot({ path: process.env.HARBOR_SHOTS + '/inline-groups.png' });
  await room(page).getByRole('button', { name: 'Журналы', exact: true }).click();
  await expand(page);
  await expect(room(page)).toContainText('Журналы по назначениям');
  await page.getByRole('button', { name: 'Свернуть раздел' }).click();
  await expect(room(page).getByRole('button', { name: 'Журналы', exact: true })).toHaveAttribute('aria-pressed', 'true');
});


async function clickVisibleHarborControl(page: Page, control: Locator) {
  const hit = await control.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const area = element.closest('.harbor-room-content')?.getBoundingClientRect();
    const top = Math.max(rect.top, area?.top ?? 0);
    const bottom = Math.min(rect.bottom, area?.bottom ?? innerHeight);
    const x = rect.left + rect.width / 2, y = (top + bottom) / 2;
    return { x, y, visible: bottom > top && element.contains(document.elementFromPoint(x, y)) };
  });
  expect(hit.visible).toBe(true);
  await page.mouse.click(hit.x, hit.y);
}

async function placeHarborRow(page: Page, id: string) {
  const locator = page.locator('[data-harbor-record="' + id + '"]');
  await expect(locator).toBeVisible();
  await locator.evaluate(element => {
    const scroller = element.closest<HTMLElement>('.harbor-room-content');
    if (scroller) scroller.scrollTop += element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 58;
  });
}

async function harborRowOffset(page: Page, id: string) {
  return page.locator('[data-harbor-record="' + id + '"]').evaluate(element =>
    Math.round(element.getBoundingClientRect().top - (element.closest<HTMLElement>('.harbor-room-content')?.getBoundingClientRect().top || 0)));
}

for (const [width, height] of [[360, 760], [390, 490], [430, 850]]) {
  test('homework keeps its visible record through resize and details at ' + width + '×' + height, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await installCampus(page, { className: '8Б', homeworkCount: 23 });
    await page.goto('/?role=student&date=' + day);
    await marker(page, 'work').click();
    await expect(page.getByRole('complementary', { name: 'Учебный день' })).toHaveCount(0);
    await expand(page);
    const anchor = 'homework:math:12';
    await placeHarborRow(page, anchor);
    const offset = await harborRowOffset(page, anchor);
    await page.getByRole('button', { name: 'Свернуть раздел' }).click();
    await expect.poll(() => harborRowOffset(page, anchor)).toBe(offset);
    await clickVisibleHarborControl(page, page.getByRole('button', { name: /^Домашнее задание 12 / }));
    await expect(room(page)).toContainText('Решите задачу и опишите ход решения.');
    await room(page).getByRole('button', { name: 'Назад', exact: true }).click();
    await expect.poll(() => harborRowOffset(page, anchor)).toBe(offset);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.screenshot({path: testInfo.outputPath('campus-assignment-return-' + width + 'x' + height + '.png')});
  });
}

test('teacher journal period, source subgroup and visible work survive tabs and rooms only for the same account', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const fixture: Fixture = { account: 'teacher-first', role: 'teacher' };
  await installCampus(page, fixture);
  await page.goto('/?role=teacher&date=' + day);
  const openWork = () => marker(page, 'work').click();
  await openWork();
  const journalTab = room(page).getByRole('button', { name: 'Журналы', exact: true });
  await journalTab.click();
  await room(page).getByLabel('Период').selectOption('archived');
  await room(page).getByLabel('Источник и группа').selectOption('archive:B');
  await expand(page);
  const anchor = 'teacher-work:work-9';
  await placeHarborRow(page, anchor);
  const offset = await harborRowOffset(page, anchor);
  await clickVisibleHarborControl(page, room(page).getByRole('button', { name: 'Мои группы' }));
  await journalTab.click();
  await expect(room(page).getByLabel('Период')).toHaveValue('archived');
  await expect(room(page).getByLabel('Источник и группа')).toHaveValue('archive:B');
  await expect.poll(() => harborRowOffset(page, anchor)).toBe(offset);
  await closeRoom(page);
  await marker(page, 'schedule').click();
  await closeRoom(page);
  await marker(page, 'profile').click();
  await room(page).getByRole('button', { name: 'Настройки' }).click();
  await closeRoom(page);
  await openWork();
  await expect(room(page).getByLabel('Источник и группа')).toHaveValue('archive:B');
  await expect.poll(() => harborRowOffset(page, anchor)).toBe(offset);
  await page.screenshot({path: testInfo.outputPath('campus-teacher-journal-return-390.png')});
  await page.reload();
  await expect(room(page).getByLabel('Источник и группа')).toHaveValue('archive:B');
  await expect.poll(async () => Math.abs(await harborRowOffset(page, anchor) - offset)).toBeLessThanOrEqual(1);
  fixture.account = 'teacher-second';
  await page.reload();
  await openWork();
  await journalTab.click();
  await expect(room(page).getByLabel('Период')).toHaveValue('current');
  await expect(room(page).getByLabel('Источник и группа')).toHaveValue('current:all');
});

test('a stalled student profile ends in a retryable overview error', async ({ page }) => {
  await installCampus(page, { className: '8Б' });
  await page.clock.install({ time: moscowStart });
  let releaseStall: (() => void) | undefined;
  const wait = new Promise<void>(resolve => { releaseStall = resolve; });
  await page.route('**/api/student/profile', async route => {
    await wait;
    await route.abort().catch(() => undefined);
  });
  const requested = page.waitForRequest('**/api/student/profile');
  await page.goto('/?role=student&date=' + day);
  await requested;
  await page.clock.runFor(12050);
  await expect(page.getByRole('heading', {name: 'Сервер недоступен'})).toBeVisible();
  releaseStall?.();
  await page.unroute('**/api/student/profile');
  await page.getByRole('button', {name: 'Повторить'}).click();
  await expect(page.locator('.harbor[data-world="middle"]')).toBeVisible();
});


test('a withdrawn schedule never shows a former lesson even if the source sends it', async ({ page }) => {
  await installCampus(page, { className: '8Б', scheduleState: 'publication_withdrawn' });
  await page.goto('/?role=student&date=' + day);
  await expect(page.locator('.harbor-lead')).toContainText('Публикация отозвана');
  await marker(page, 'schedule').click();
  await expect(room(page)).toContainText('Публикация отозвана');
  await expect(room(page).getByText(longSubject)).toHaveCount(0);
});

for (const height of [420, 890]) {
  test('selected buildings fill the Telegram frame at height ' + height, async ({ page }) => {
    await page.setViewportSize({ width: 390, height });
    await installCampus(page, { role: 'teacher', homeroom: true });
    await page.goto('/?role=teacher&date=' + day);
    const theme = height === 890 ? 'night' : 'day';
    if (theme === 'night') {
      await page.clock.setFixedTime(new Date('2026-11-24T20:00:00Z'));
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    }
    await expect(page.locator('.harbor-image')).toHaveAttribute('data-image-theme', theme);
    for (const id of ['schedule', 'work', 'results', 'news', 'profile', 'homeroom']) {
      await marker(page, id).click();
      await expect(room(page)).toBeVisible();
      await expect(page.locator('.harbor-travel-back')).toHaveCount(0);
      const stage = await page.locator('.harbor-stage').boundingBox();
      const art = await page.locator('.harbor-image').boundingBox();
      const chip = await marker(page, id).locator('span').boundingBox();
      if (!stage || !art || !chip) throw Error('Missing selected building or map');
      expect(art.x).toBeLessThanOrEqual(stage.x + 1);
      expect(art.y).toBeLessThanOrEqual(stage.y + 1);
      expect(art.x + art.width).toBeGreaterThanOrEqual(stage.x + stage.width - 1);
      expect(art.y + art.height).toBeGreaterThanOrEqual(stage.y + stage.height - 1);
      expect(chip.x).toBeGreaterThanOrEqual(stage.x);
      expect(chip.y).toBeGreaterThanOrEqual(stage.y);
      expect(chip.x + chip.width).toBeLessThanOrEqual(stage.x + stage.width);
      expect(chip.y + chip.height).toBeLessThanOrEqual(stage.y + stage.height);
      await expect(page.locator('#harbor-room-title')).toBeFocused();
      await expect(page.locator('#harbor-room-title')).toHaveCSS('outline-style', 'none');
      await page.keyboard.press('Tab');
      await expect(room(page).locator('button:focus-visible')).toHaveCount(1);
      await expand(page);
      await expect(room(page)).toHaveAttribute('data-expanded', 'true');
      await closeRoom(page);
    }
  });
}

test('Telegram chrome follows the published lighting and keeps fullscreen controls clear', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await installCampus(page, { className: '8Б' });
  await page.addInitScript(() => {
    Object.assign(window, { Telegram: { WebApp: {
      initData: 'synthetic', isFullscreen: true, isVersionAtLeast: () => true,
      safeAreaInset: { top: 47 }, contentSafeAreaInset: { top: 38 },
      setHeaderColor: (value: string) => { document.documentElement.dataset.testHeader = value; },
      setBackgroundColor: (value: string) => { document.documentElement.dataset.testBackground = value; },
      setBottomBarColor: (value: string) => { document.documentElement.dataset.testBottomBar = value; },
    } } });
  });
  await page.goto('/?role=student&date=' + day);
  await expect(page.locator('html')).toHaveAttribute('data-test-header', '#233750');
  await expect(page.locator('.harbor')).toHaveCSS('padding-top', '85px');
  await marker(page, 'profile').click();
  await page.getByRole('button', { name: 'Настройки' }).click();
  await page.getByRole('radio', { name: 'Ночь', exact: true }).check();
  await expect(page.locator('html')).toHaveAttribute('data-test-header', '#131c30');
  await expect(page.locator('html')).toHaveAttribute('data-test-bottom-bar', '#171c2c');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-test-background', '#171c2c');
  await expect(page.locator('.harbor-image')).toHaveAttribute('data-image-theme', 'night');
});

test('a second visible roof retargets a moving camera and survives viewport changes', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await installCampus(page, { role: 'teacher', homeroom: true });
  await page.goto('/?role=teacher&date=' + day);
  await expect(page.locator('.harbor-image')).toBeVisible();
  await marker(page, 'schedule').click();
  const next = await page.locator('.harbor-stage').evaluate(stage => {
    const rect = stage.getBoundingClientRect();
    for (let y = rect.top + 8; y < rect.bottom; y += 12) {
      for (let x = rect.left + 8; x < rect.right; x += 12) {
        const roof = document.elementFromPoint(x, y);
        const id = roof?.getAttribute('data-location');
        if (roof?.matches('polygon.harbor-hit') && id && id !== 'schedule') {
          roof.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
          return id;
        }
      }
    }
    throw Error('No other building could be hit during travel');
  });
  const stage = page.locator('.harbor-stage');
  await expect(stage).toHaveAttribute('data-selected', next);
  await page.setViewportSize({ width: 430, height: 520 });
  await expect.poll(() => stage.evaluate(el => {
    const frame = el.getBoundingClientRect();
    const art = el.querySelector('img')!.getBoundingClientRect();
    const pin = el.querySelector('.harbor-marker[data-selected] span')!.getBoundingClientRect();
    return art.left <= frame.left + 1 && art.right >= frame.right - 1 &&
      art.top <= frame.top + 1 && art.bottom >= frame.bottom - 1 &&
      pin.left >= frame.left && pin.right <= frame.right && pin.top >= frame.top && pin.bottom <= frame.bottom;
  })).toBe(true);
  await closeRoom(page);
  await expect(page.locator('.harbor-daybook')).toBeVisible();
});
