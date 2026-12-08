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

const directoryGroups = [{
  id: 'group-8a', name: '8А', display_name: '8А · весь класс', group_type: 'class',
  base_class_name: '8А', canonical: true,
}];
const directoryStudents = [{
  id: 'synthetic-student', kind: 'student', display_name: 'Алексей Иванов',
  class_name: '8А', status: 'active', memberships: [],
}];
const directoryTeachers = [{
  id: 'synthetic-teacher', kind: 'teacher', display_name: 'Тестовый преподаватель',
  status: 'active', subjects: ['Математика'], revision: 1,
  teacher_assignments: [{ id: 'synthetic-assignment', group_id: 'group-8a', group_name: '8А', subject: 'Математика', active: true }],
}];
const studentAccounts = [
  {
    google_user_id: 'demo-classroom-student-alexey-8', display_name: 'Alexey Ivanov',
    roles: ['student'], status: 'probable', revision: 3, linked_identity_id: null,
    courses: [{ id: 'local-course-1', title: 'История России · 8 класс' }],
    candidates: [{ identity_id: 'synthetic-student', display_name: 'Алексей Иванов', reasons: ['Имя и подтверждённая аудитория совпадают'] }],
  },
  {
    google_user_id: 'demo-classroom-student-nick-10', display_name: 'm1shka',
    roles: ['student'], status: 'unknown', revision: 1,
    courses: [{ id: 'local-course-2', title: 'Математика · 9А' }], candidates: [],
  },
  {
    google_user_id: 'demo-classroom-reliable-9c', display_name: 'Точное совпадение 9C',
    roles: ['student'], status: 'reliable', revision: 1,
    courses: [{ id: 'local-course-2', title: 'Математика · 9C' }],
    candidates: [{ identity_id: 'synthetic-reliable', display_name: 'Точный школьный профиль' }],
  },
  {
    google_user_id: 'demo-classroom-ambiguous-9c', display_name: 'Тестовый аккаунт 9C',
    roles: ['student'], status: 'ambiguous', revision: 1,
    courses: [{ id: 'local-course-2', title: 'Математика · 9C' }],
    candidates: [
      { identity_id: 'synthetic-choice-1', display_name: 'Первый тестовый профиль', reasons: ['Совпало имя'] },
      { identity_id: 'synthetic-choice-2', display_name: 'Второй тестовый профиль', reasons: ['Совпала аудитория'] },
    ],
  },
];
const linkedProfileAccount = {
  google_user_id: 'demo-classroom-student-alexey-8', display_name: 'Alexey Ivanov',
  email: 'alexey.ivanov@example.test', roles: ['student'], status: 'linked', revision: 4,
  linked_identity_id: 'synthetic-student', linked_display_name: 'Алексей Иванов',
  courses: [{ id: 'local-course-1', title: 'История России · 8 класс', role: 'student' }], candidates: [],
};
const linkedTeacherProfileAccount = {
  google_user_id: 'demo-classroom-teacher-test', display_name: 'Тестовый преподаватель',
  email: 'teacher@example.test', roles: ['teacher'], status: 'linked', revision: 2,
  linked_identity_id: 'synthetic-teacher', linked_display_name: 'Тестовый преподаватель',
  courses: [{ id: 'local-course-1', title: 'История России · 8 класс', role: 'teacher' }], candidates: [],
};

async function installApi(page: import('@playwright/test').Page) {
  let decision = 'probable';
  let reliableLinked = false;
  const ignored = new Map<string, number>();
  const reopened = new Map<string, number>();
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
    if (path === '/api/admin/classroom/accounts/people')
      return json({ items: [{ identity_id: 'synthetic-student', display_name: 'Алексей Иванов', grade: '8А', roles: ['student'] }] });
    if (/^\/api\/admin\/classroom\/accounts\/[^/]+\/history$/.test(path))
      return json({ items: [{ id: 'history-1', action: 'classroom_account.link', created_at: '2026-12-07T08:30:00Z' }] });
    if (path === '/api/admin/classroom/accounts') {
      if (url.searchParams.has('identity_id')) {
        const linked = url.searchParams.get('identity_id') === 'synthetic-teacher' ? linkedTeacherProfileAccount : linkedProfileAccount;
        return json({ items: [linked], total: 1, counts: { linked: 1 }, courses: linked.courses });
      }
      const accounts = [
        decision === 'linked' ? linkedProfileAccount : { ...studentAccounts[0], status: decision, revision: decision === 'probable' ? 3 : 5 },
        { ...studentAccounts[1], revision: reopened.get(studentAccounts[1].google_user_id) ?? 1 },
        reliableLinked ? { ...studentAccounts[2], status: 'linked', revision: 2, linked_display_name: 'Точный школьный профиль', candidates: [] } : studentAccounts[2],
        studentAccounts[3],
      ].map((account) => ignored.has(account.google_user_id)
        ? { ...account, status: 'ignored', revision: ignored.get(account.google_user_id)!, candidates: [] }
        : { ...account, revision: reopened.get(account.google_user_id) ?? account.revision });
      const status = url.searchParams.get('status');
      const items = accounts.filter((account) => !status || (status === 'attention' ? ['reliable', 'probable', 'unknown', 'ambiguous'].includes(account.status) : account.status === status));
      const counts: Record<string, number> = {};
      for (const account of accounts) counts[account.status] = (counts[account.status] || 0) + 1;
      return json({ items, total: items.length, counts, courses: courses.slice(0, 3).map((course) => ({ id: course.id, title: course.title })) });
    }
    if (path === '/api/admin/classroom/accounts/decisions') {
      const { items } = route.request().postDataJSON();
      for (const item of items) {
        if (item.action === 'ignore') {
          expect([studentAccounts[1].google_user_id, studentAccounts[3].google_user_id]).toContain(item.google_user_id);
          expect(item.expected_revision).toBe(1);
          ignored.set(item.google_user_id, 2);
        } else if (item.action === 'reopen') {
          expect(item.expected_revision).toBe(ignored.get(item.google_user_id));
          ignored.delete(item.google_user_id);
          reopened.set(item.google_user_id, 3);
        } else if (item.google_user_id === studentAccounts[2].google_user_id) {
          expect(item).toMatchObject({ action: 'link', identity_id: 'synthetic-reliable', expected_revision: 1 });
          reliableLinked = true;
        } else {
          expect(item.google_user_id).toBe(studentAccounts[0].google_user_id);
          expect(item.expected_revision).toBe(decision === 'linked' ? 4 : 3);
          if (item.action === 'link') {
            expect(item.identity_id).toBe('synthetic-student');
            decision = 'linked';
          } else {
            expect(item.action).toBe('unlink');
            decision = 'revoked';
          }
        }
      }
      return json({ updated: items.length });
    }
    if (path === '/api/admin/classroom/accounts/confirm-reliable') return json({ updated: 1 });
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
    if (path === '/api/admin/groups') return json({ items: url.searchParams.has('include_archived') ? directoryGroups : groups });
    if (path === '/api/admin/people' && url.searchParams.get('kind') === 'student') return json({ items: directoryStudents });
    if (path === '/api/admin/people' && url.searchParams.get('kind') === 'teacher') return json({ items: directoryTeachers });
    if (path === '/api/admin/directory/version') return json({ actor: 'synthetic-admin', version: 'classroom-fixture-1' });
    if (path === '/api/admin/analytics/teachers') return json({ teachers: [] });
    if (path === '/api/admin/system') return json({ health: { environment: 'local_sqlite' }, settings: { database_configured: false } });
    if (path === '/api/admin/access') return json({ accounts: [] });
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
  test.setTimeout(180_000);
  await installApi(page);
  await page.goto('/admin/classroom?role=admin');
  await expect(page.locator('.classroom-admin')).toBeVisible({ timeout: 45_000 });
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
  await page.getByRole('button', { name: 'Обновить задания' }).click();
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

  await page.getByRole('tab', { name: 'Участники Classroom' }).click();
  await expect(page.getByRole('heading', { name: 'Сопоставление участников' })).toBeVisible();
  await expect(page.getByText('Alexey Ivanov')).toBeVisible();
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    const statuses = page.getByRole('region', { name: 'Состояния сопоставления' });
    expect(await statuses.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `.local-test/screenshots/admin-participants-${width}.png`, fullPage: true });
  }
  const alexey = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Alexey Ivanov' }) });
  await expect(alexey.getByRole('button', { name: 'Подтвердить', exact: true })).toBeVisible();
  await expect(page.getByLabel('Найти школьный профиль')).toHaveCount(0);
  const ambiguous = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Тестовый аккаунт 9C' }) });
  await expect(ambiguous.getByRole('checkbox')).toBeEnabled();
  await ambiguous.getByRole('button', { name: 'Выбрать профиль' }).click();
  await ambiguous.getByRole('button', { name: /Второй тестовый профиль/ }).click();
  await expect(ambiguous.getByRole('button', { name: 'Подтвердить', exact: true })).toBeVisible();
  await expect(page.getByLabel('Найти школьный профиль')).toHaveCount(0);
  await ambiguous.getByLabel('Действия для Тестовый аккаунт 9C').click();
  await expect(ambiguous.getByRole('button', { name: /Не учитывать/ })).toContainText('во всех курсах');
  await ambiguous.getByRole('button', { name: /Не учитывать/ }).press('Escape');
  await expect(ambiguous.getByRole('button', { name: /Не учитывать/ })).toBeHidden();
  await page.getByRole('button', { name: 'Выбрать надёжные на странице' }).click();
  await alexey.getByLabel('Выбрать Alexey Ivanov').check();
  await expect(page.getByText('Выбрано: 2')).toBeVisible();
  await page.getByRole('button', { name: 'Подтвердить выбранные (2)' }).click();
  const review = page.getByRole('dialog', { name: 'Проверьте выбранные соответствия' });
  await expect(review.getByText('Алексей Иванов')).toBeVisible();
  await expect(review.getByText('Точный школьный профиль')).toBeVisible();
  await expect(review.getByText(/Ошибочная связь/)).toBeVisible();
  await page.screenshot({ path: '.local-test/screenshots/classroom-match-review-mobile.png' });
  await review.getByRole('button', { name: 'Отмена' }).click();
  await expect(alexey).toBeVisible();
  await page.getByRole('button', { name: 'Подтвердить выбранные (2)' }).click();
  await review.getByRole('button', { name: 'Подтвердить связи (2)' }).click();
  await expect(page.getByText('Выбрано: 2')).toHaveCount(0);
  await expect(alexey).toHaveCount(0);
  await page.getByRole('button', { name: /^Привязан 2$/ }).click();
  await alexey.getByRole('button', { name: 'Отменить привязку' }).click();
  await expect(alexey).toHaveCount(0);
  await page.getByRole('button', { name: /^Требуют решения/ }).click();
  const unknown = page.locator('article').filter({ has: page.getByRole('heading', { name: studentAccounts[1].display_name }) });
  await unknown.getByRole('checkbox').check();
  await ambiguous.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Не учитывать (2)', exact: true }).click();
  await expect(unknown).toHaveCount(0);
  await expect(ambiguous).toHaveCount(0);
  await page.getByRole('button', { name: 'Не учитывается 2', exact: true }).click();
  await unknown.getByLabel(new RegExp('Действия для')).click();
  await unknown.getByRole('button', { name: /Вернуть к сопоставлению/ }).click();
  await expect(unknown).toHaveCount(0);
  await page.getByRole('button', { name: /^Требуют решения/ }).click();
  await page.getByRole('button', { name: 'Найти профиль' }).click();
  await page.getByLabel('Найти школьный профиль').fill('Алексей');
  await expect(page.getByRole('button', { name: /Алексей Иванов/ })).toBeVisible();

  await page.goto('/admin?role=admin#/admin/people?kind=student');
  await page.getByRole('button', { name: 'Открыть карточку ученика Алексей Иванов' }).click();
  await expect(page.getByRole('heading', { name: 'Google Classroom' })).toBeVisible();
  await expect(page.getByText('Alexey Ivanov')).toBeVisible();
  await expect(page.getByText('Подтверждён')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: '.local-test/screenshots/student-profile-classroom.png', fullPage: true });
  await page.getByRole('link', { name: 'Управление привязками' }).click();
  await expect(page.getByRole('heading', { name: 'Сопоставление участников' })).toBeVisible();
  await expect(page.getByText('Alexey Ivanov')).toBeVisible();

  await page.goto('/admin?role=admin#/admin/teachers');
  await page.getByRole('row', { name: /Тестовый преподаватель/ }).click();
  await expect(page.getByRole('heading', { name: 'Google Classroom' })).toBeVisible();
  await expect(page.getByText('teacher@example.test')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: '.local-test/screenshots/teacher-profile-classroom.png', fullPage: true });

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
