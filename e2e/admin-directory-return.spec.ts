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

test('student board restores filters, expansions, searches and scroll after account access', async ({ page }) => {
  await page.goto('/admin/people?role=admin');

  const initialGroup = await page.locator('.school-group-card').first().getAttribute('data-group-id');
  expect(initialGroup).toBeTruthy();
  await page.goto(`/admin/people?role=admin&group_id=${encodeURIComponent(initialGroup!)}`);
  await page.getByRole('dialog').getByRole('button', { name: 'Отмена' }).click();

  const subject = page.getByLabel('Предмет или направление');
  await expect.poll(() => subject.locator('option').count()).toBeGreaterThan(1);
  const subjectValues = await subject.locator('option').evaluateAll(options =>
    options.map(option => (option as HTMLOptionElement).value).filter(Boolean),
  );
  expect(subjectValues.length).toBeGreaterThan(0);

  const parallel = page.getByLabel('Класс или параллель');
  const parallelValues = await parallel.locator('option').evaluateAll(options =>
    options.map(option => (option as HTMLOptionElement).value).filter(value => value.startsWith('parallel:')),
  );
  let subjectValue = '';
  let selectedParallel = '';
  for (const candidateSubject of subjectValues) {
    await subject.selectOption(candidateSubject);
    for (const candidateParallel of parallelValues) {
      await parallel.selectOption(candidateParallel);
      const populatedGroup = page.locator('.school-group-card').filter({ has: page.locator('.school-group-card-meta').filter({ hasText: /^[1-9]\d* ученик/u }) }).first();
      if (await populatedGroup.count()) {
        subjectValue = candidateSubject;
        selectedParallel = candidateParallel;
        break;
      }
    }
    if (selectedParallel) break;
  }
  expect(subjectValue).toBeTruthy();
  expect(selectedParallel).toBeTruthy();

  const group = page.locator('.school-group-card').filter({ has: page.locator('.school-group-card-meta').filter({ hasText: /^[1-9]\d* ученик/u }) }).first();
  const groupName = await group.locator('.school-group-card-title').innerText();
  const boardSearch = page.getByRole('textbox', { name: 'Поиск групп и учеников' });
  await boardSearch.fill(groupName);
  await group.locator('.school-group-card-main').click();
  await expect(group).toHaveClass(/is-expanded/);

  const rosterSearch = group.getByRole('textbox', { name: new RegExp('Поиск в группе') });
  const firstStudent = group.locator('.school-group-roster-row').first();
  const groupStudentName = await firstStudent.locator('strong').innerText();
  await rosterSearch.fill(groupStudentName);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const boardScrollY = await page.evaluate(() => window.scrollY);
  expect(boardScrollY).toBeGreaterThan(0);

  await firstStudent.locator('.school-group-student-open').click();
  await page.getByRole('button', { name: 'Управлять подключением' }).click();
  await page.getByRole('button', { name: 'Вернуться в карточку' }).click();
  await expect(page.getByRole('dialog', { name: `Карточка ученика ${groupStudentName}` })).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть карточку' }).click();

  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(subject).toHaveValue(subjectValue);
  await expect(parallel).toHaveValue(selectedParallel);
  await expect(boardSearch).toHaveValue(groupName);
  await expect(group).toHaveClass(/is-expanded/);
  await expect(rosterSearch).toHaveValue(groupStudentName);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(boardScrollY);
});

test('student exact class drawer restores its search and nested scroll after account access', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 500 });
  await page.goto('/admin/people?role=admin');
  const exactClass = page.getByLabel('Класс или параллель');
  await expect.poll(() => exactClass.locator('option').count()).toBeGreaterThan(1);
  await exactClass.selectOption('5');

  const shelf = page.locator('.school-class-shelf');
  const classCard = shelf.locator('.school-class-compact').filter({ hasText: '5 класс' }).first();
  await expect(classCard).toBeVisible();
  await classCard.click();

  const classDialog = page.getByRole('dialog', { name: /Состав класса 5 класс/u });
  const classSearch = classDialog.locator('.admin-search input');
  await classSearch.fill('E2E');
  const roster = classDialog.locator('.school-class-roster');
  await roster.evaluate(element => { element.scrollTop = element.scrollHeight; element.dispatchEvent(new Event('scroll')); });
  const classScrollTop = await roster.evaluate(element => element.scrollTop);
  expect(classScrollTop).toBeGreaterThan(0);

  const student = classDialog.locator('.school-class-roster-row').last();
  const studentName = await student.locator('strong').innerText();
  await student.click();
  await page.getByRole('button', { name: 'Управлять подключением' }).click();
  await page.getByRole('button', { name: 'Вернуться в карточку' }).click();
  await expect(page.getByRole('dialog', { name: `Карточка ученика ${studentName}` })).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть карточку' }).click();

  await expect(classDialog).toBeVisible();
  await expect(exactClass).toHaveValue('5');
  await expect(classSearch).toHaveValue('E2E');
  await expect.poll(() => roster.evaluate(element => element.scrollTop)).toBe(classScrollTop);
});

test('teacher schedule restores the selected dated week after account access', async ({ page }) => {
  const week = '2026-11-23';
  await page.route('**/api/admin/schedule/observability?editor=true*', route =>
    route.fulfill({
      json: {
        status: 'ok',
        week_start: week,
        weeks: [{ week_start: week }],
        blocks: [],
        issues: [],
      },
    }),
  );
  await page.goto('/admin/teachers?role=admin');
  await page.locator('.teacher-table tbody tr').first().click();
  const scheduleTab = page.locator('.teacher-tabs').getByRole('button', { name: 'Расписание', exact: true });
  await scheduleTab.click();
  const weekSelect = page.getByLabel('Шаблон или неделя');
  await expect(weekSelect.locator(`option[value="${week}"]`)).toHaveCount(1);
  await weekSelect.selectOption(week);
  await page.getByRole('button', { name: 'Управлять подключением' }).click();
  await page.getByRole('button', { name: 'Вернуться в карточку' }).click();
  await expect(scheduleTab).toHaveClass(/is-active/);
  await expect(weekSelect).toHaveValue(week);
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
