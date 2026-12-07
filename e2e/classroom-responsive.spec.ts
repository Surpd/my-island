import { expect, test } from '@playwright/test';

const widths = [360, 390, 768, 1024, 1280, 1440, 1920];
const groups = [
  {
    id: 'group-8a',
    name: '8А',
    display_name: '8А · весь класс',
    group_type: 'base_class',
    base_class_name: '8А',
    student_count: 21,
  },
  {
    id: 'math-9a',
    name: 'grade9-math-a',
    display_name: '9А · Математика · группа A',
    group_type: 'subject',
    base_class_name: '9А',
    subject: 'Математика',
    subject_subgroup: 'A',
    student_count: 12,
  },
  {
    id: 'math-9b',
    name: 'grade9-math-b',
    display_name: '9Б · Математика · группа Б',
    group_type: 'subject',
    base_class_name: '9Б',
    subject: 'Математика',
    subject_subgroup: 'Б',
    student_count: 11,
  },
  {
    id: 'exam-social',
    name: 'exam-social',
    display_name: 'ЕГЭ · Обществознание',
    group_type: 'exam',
    base_class_name: '10–11',
    subject: 'Обществознание',
    exam_track: 'ЕГЭ',
    student_count: 16,
  },
];

const courses = Array.from({ length: 28 }, (_, index) => {
  const statuses = [
    'new',
    'suggested',
    'unmapped',
    'connected',
    'disabled',
    'archived',
    'inaccessible',
    'error',
  ];
  const status = statuses[index % statuses.length];
  return {
    id: `local-course-${index + 1}`,
    external_course_id: `synthetic-${index + 1}`,
    title:
      index === 0
        ? 'История России · 8 класс · Древняя Русь и становление государства: расширенный учебный курс'
        : `Курс ${index + 1} · ${['Алгебра', 'Математика', 'История', 'ЕГЭ. Обществознание'][index % 4]} · ${['8А', '9А', '9Б', '10–11'][index % 4]}`,
    section: index % 2 ? '2026/27 · осенний триместр' : 'Основная группа',
    state: status === 'archived' ? 'ARCHIVED' : 'ACTIVE',
    link: 'https://classroom.google.com/c/synthetic-course',
    teacher_names: ['Анна Иванова'],
    student_count: 18,
    connection_status: status,
    audience:
      status === 'connected'
        ? {
            kind: 'groups',
            group_ids: ['group-8a'],
            grade_levels: [],
            exclude_group_ids: [],
          }
        : null,
    subject: index % 4 === 1 ? 'Математика' : '',
    suggestion:
      status === 'suggested'
        ? {
            audience: {
              kind: 'base_class',
              group_ids: [],
              grade_levels: ['8'],
              exclude_group_ids: [],
            },
            subject: 'История',
            confidence: 'high',
            reason:
              'Название курса указывает на весь 8 класс и предмет История',
            needs_review: false,
          }
        : null,
    sync_status: status === 'error' ? 'error' : 'ready',
    last_synced_at: '2026-12-07T08:30:00Z',
    error:
      status === 'error'
        ? 'Синтетическая ошибка доступа для визуального теста.'
        : null,
    mapping_revision: 1,
    roster_discrepancy:
      index % 3 === 0
        ? {
            classroom_students: 18,
            school_audience_students: 20,
            unmatched_classroom_students: 2,
            only_school: 4,
            only_classroom: 2,
          }
        : null,
  };
});

const items = [
  {
    id: 'item-assignment-1',
    external_coursework_id: 'work-1',
    external_course_id: 'synthetic-1',
    course_id: 'local-course-1',
    course_title: 'История России · 8 класс',
    subject: 'История',
    audience: '8А · весь класс',
    teacher_name: 'Анна Иванова',
    title:
      'Подготовить развёрнутый анализ причин объединения русских земель и привести два исторических источника',
    description:
      'Опишите основные этапы процесса и добавьте ссылки на использованные материалы.',
    published_at: '2026-12-01T10:00:00Z',
    due_at: '2026-12-12T18:00:00Z',
    kind: 'assignment',
    link: 'https://classroom.google.com/c/synthetic-course/a/synthetic-work',
    materials: [
      {
        title: 'Карта русских княжеств',
        type: 'document',
        url: 'https://drive.google.com/file/d/synthetic-map',
      },
    ],
    state: 'PUBLISHED',
  },
  {
    id: 'item-material-2',
    external_coursework_id: 'material-2',
    external_course_id: 'synthetic-2',
    course_id: 'local-course-2',
    course_title: 'Математика · 9А',
    subject: 'Математика',
    audience: '9А · группа A',
    teacher_names: ['Пётр Смирнов'],
    title: 'Памятка: формулы сокращённого умножения',
    description: 'Учебный материал к разделу об алгебраических выражениях.',
    published_at: '2026-12-03T11:00:00Z',
    due_at: null,
    kind: 'material',
    link: 'https://classroom.google.com/c/synthetic-course/materials',
    materials: [
      {
        title: 'Таблица формул',
        type: 'document',
        url: 'https://drive.google.com/file/d/synthetic-formulas',
      },
    ],
    state: 'PUBLISHED',
  },
  {
    id: 'item-assignment-3',
    external_coursework_id: 'work-3',
    external_course_id: 'synthetic-3',
    course_id: 'local-course-3',
    course_title: 'ЕГЭ. Обществознание',
    subject: 'Обществознание',
    audience: 'ЕГЭ · обществознание',
    teacher_name: 'Мария Петрова',
    title: 'Решить вариант и отметить задания, по которым нужен разбор',
    published_at: '2026-12-05T09:00:00Z',
    due_at: '2026-12-10T18:00:00Z',
    kind: 'assignment',
    materials: [],
    state: 'PUBLISHED',
  },
];

async function installApi(page: import('@playwright/test').Page) {
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const json = (body: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        headers: {
          'access-control-allow-origin': 'http://localhost:3011',
          'access-control-allow-credentials': 'true',
        },
        body: JSON.stringify(body),
      });
    if (route.request().method() === 'OPTIONS')
      return route.fulfill({
        status: 204,
        headers: {
          'access-control-allow-origin': 'http://localhost:3011',
          'access-control-allow-credentials': 'true',
          'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS',
          'access-control-allow-headers':
            'Content-Type, X-Dev-Auth, X-School-Admin-Session, X-Telegram-Init-Data',
        },
      });
    if (path === '/api/admin/auth/session')
      return json({
        user: {
          id: 'synthetic-admin',
          role: 'admin',
          roles: ['admin'],
          identity_id: 'synthetic-admin',
        },
      });
    if (path === '/api/auth/session') {
      const request = route.request().postDataJSON() as { role?: string };
      const role = request.role === 'teacher' ? 'teacher' : 'student';
      return json({
        state: 'approved',
        mode: 'local_test',
        user: {
          id: `synthetic-${role}`,
          role,
          roles: [role],
          identity_id: `synthetic-${role}`,
        },
      });
    }
    if (path === '/api/admin/classroom/courses')
      return json({ items: courses });
    if (path === '/api/admin/classroom/items')
      return json({
        items,
        sync_state: {
          status: 'ready',
          last_synced_at: '2026-12-07T08:30:00Z',
          unmapped_courses: 9,
          error_count: 2,
        },
      });
    if (path === '/api/admin/groups') return json({ items: groups });
    if (path === '/api/admin/classroom/sync')
      return json({
        status: 'complete',
        synced: 26,
        failed: 2,
        items: [{ status: 'success' }, { status: 'error' }],
      });
    if (path === '/api/admin/classroom/courses/confirm-suggestions')
      return json({ confirmed: 1, items: [{ status: 'connected' }] });
    if (/\/api\/admin\/classroom\/courses\//.test(path))
      return json({ status: 'ok' });
    if (path === '/api/admin/classroom/courses/bulk')
      return json({ updated: 1 });
    if (path === '/api/student/profile')
      return json({
        user: {
          id: 'synthetic-student',
          identity_id: 'synthetic-student',
          display_name: 'Тестовый ученик',
          class_name: '8А',
        },
        groups: [],
      });
    if (path === '/api/teacher/profile')
      return json({
        user: {
          id: 'synthetic-teacher',
          identity_id: 'synthetic-teacher',
          display_name: 'Тестовый преподаватель',
        },
        groups: [],
      });
    if (path.endsWith('/schedule'))
      return json({
        state: 'ready',
        start_day: '2026-12-07',
        items: [],
        days: [],
        day_blocks: [],
      });
    if (path === '/api/student/homework')
      return json({
        items,
        submissions: [],
        classroom_state: 'ready',
        last_synced_at: '2026-12-07T08:30:00Z',
      });
    if (path === '/api/teacher/classroom/items')
      return json({
        items,
        submissions: [],
        classroom_state: 'ready',
        last_synced_at: '2026-12-07T08:30:00Z',
      });
    if (path === '/api/student/today')
      return json({ schedule: [], announcements: [] });
    if (path === '/api/teacher/home')
      return json({ schedule: [], groups: [], information: [] });
    return json({ items: [], state: 'empty' });
  });
}

test('Classroom admin and Campus stay usable at requested widths', async ({
  page,
}) => {
  await installApi(page);
  await page.goto('/admin/classroom?role=admin');
  await expect(page.locator('.classroom-admin')).toBeVisible();
  for (const width of widths) {
    await page.setViewportSize({ width, height: width < 500 ? 844 : 960 });
    await expect(
      page.getByRole('heading', {
        name: 'Подготовить развёрнутый анализ причин объединения русских земель и привести два исторических источника',
      }),
    ).toBeVisible();
    const dimensions = await page.evaluate(() => ({
      viewport: innerWidth,
      document: document.documentElement.scrollWidth,
    }));
    expect(
      dimensions.document,
      `admin items overflow at ${width}px`,
    ).toBeLessThanOrEqual(dimensions.viewport + 1);
    if (width <= 768) {
      await page.getByRole('button', { name: 'Все разделы' }).click();
      await expect(
        page.getByRole('dialog', { name: 'Разделы школы' }),
      ).toBeVisible();
      await page.getByRole('button', { name: 'Закрыть меню' }).click();
    }
    await page.screenshot({
      path: `.local-test/screenshots/admin-items-${width}.png`,
      fullPage: true,
    });
  }
  await page.getByRole('tab', { name: 'Курсы и аудитории' }).click();
  await expect(
    page.getByRole('heading', { name: /История России/ }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: /Подтвердить точные предложения/ })
    .click();
  await expect(page.getByRole('status')).toContainText(
    'Подтверждено предложений',
  );
  await page.getByRole('button', { name: 'Синхронизировать' }).click();
  await expect(page.getByRole('status')).toContainText(
    'Синхронизация завершена: обновлено 26, ошибок 2',
  );
  for (const width of widths) {
    await page.setViewportSize({ width, height: width < 500 ? 844 : 960 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(1);
    await page.screenshot({
      path: `.local-test/screenshots/admin-courses-${width}.png`,
      fullPage: true,
    });
  }

  for (const role of ['student', 'teacher'] as const) {
    for (const width of widths) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 960 });
      await page.goto(`/?role=${role}`);
      await expect(
        page.getByRole('button', { name: 'Задания' }).first(),
      ).toBeVisible({ timeout: 15_000 });
      await page
        .getByRole('button', { name: 'Задания', exact: true })
        .first()
        .click();
      await expect(
        page.getByText(
          'Подготовить развёрнутый анализ причин объединения русских земель и привести два исторических источника',
        ),
      ).toBeVisible({ timeout: 15_000 });
      if (role === 'student' && width === 390) {
        await page.getByLabel('Фильтр по предмету').selectOption('Математика');
        await expect(
          page.getByText('Памятка: формулы сокращённого умножения'),
        ).toBeVisible();
        await expect(
          page.getByText(
            'Подготовить развёрнутый анализ причин объединения русских земель и привести два исторических источника',
          ),
        ).toHaveCount(0);
        await page.getByLabel('Фильтр по сроку').selectOption('no_due');
        await expect(
          page.getByText('Памятка: формулы сокращённого умножения'),
        ).toBeVisible();
        await page.getByLabel('Фильтр по предмету').selectOption('all');
        await page.getByLabel('Фильтр по сроку').selectOption('all');
      }
      const dimensions = await page.evaluate(() => ({
        viewport: innerWidth,
        document: document.documentElement.scrollWidth,
      }));
      expect(
        dimensions.document,
        `${role} Campus overflow at ${width}px`,
      ).toBeLessThanOrEqual(dimensions.viewport + 1);
      await page.screenshot({
        path: `.local-test/screenshots/campus-${role}-${width}.png`,
        fullPage: true,
      });
    }
  }
});
