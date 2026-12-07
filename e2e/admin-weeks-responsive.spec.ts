import { expect, test } from '@playwright/test';

const headers = {
  'access-control-allow-origin': 'http://localhost:3011',
  'access-control-allow-credentials': 'true',
  'access-control-allow-headers': 'content-type,x-dev-auth,x-admin-browser-session,x-school-admin-session,x-telegram-init-data',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};
const widths = [360, 390, 768, 1024, 1280, 1440, 1920];
for (const width of widths) {
  test('weeks and admin containers fit at ' + width, async ({ page }) => {
    await page.route('https://telegram.org/**', route => route.abort());
    await page.setViewportSize({ width, height: 900 });
    await page.clock.setFixedTime(new Date('2026-12-09T10:00:00Z'));
    const weeks = ['2026-12-07', '2026-11-30', '2026-11-23', '2026-11-16', '2026-11-09'];
    await page.route('**/api/admin/schedule/experiments/school', route => route.fulfill({ headers, json: { items: [
      { id: 'template', name: 'Второй триместр 2026/27', revision: 3, is_primary_template: true, draft_kind: 'school', lesson_count: 48 },
      ...weeks.map((week, i) => ({ id: 'week-' + i, name: 'Учебная неделя', week_start: week, revision: 2, draft_kind: 'school', lesson_count: 48 })),
    ] } }));
    await page.route('**/api/admin/schedule/observability**', route => route.fulfill({ headers, json: {
      blocks: [], weeks: [], effective_weeks: weeks.map((week, i) => ({ effective_week_id: 'published-' + i, week_start: week, is_current_publication: true })),
      week_publications: [], canonical: { status: 'authoritative' },
    } }));
    await page.route('**/api/admin/schedule/experiments/capabilities', route => route.fulfill({ headers, json: { school_available: true, demo_available: false, consolidated_schedule: true } }));
    await page.route('**/api/admin/schedule/experiments/school/directory', route => route.fulfill({ headers, json: { groups: [{id:'7a', name:'7А', display_name:'7А', group_type:'class'}], teachers: [], students: [], rooms: [] } }));
    await page.route('**/api/admin/schedule/activities?**', route => route.fulfill({ headers, json: { items: [] } }));
    await page.route('**/api/admin/school/teacher-ui-colors', route => route.fulfill({ headers: { 'access-control-allow-origin': 'http://localhost:3011', 'access-control-allow-credentials':'true' }, json: {items:[]} }));
    await page.route('**/api/**', async route => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      await route.fallback();
    });
    await page.goto('/admin/schedule/constructor?role=admin&editor=1', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Недели', exact: true }).click();
    const rows = page.locator('.constructor-week-row');
    await expect(rows).toHaveCount(5);
    await page.screenshot({path:'/tmp/admin-weeks-' + width + '.png',fullPage:true});
    const check = async () => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      for (const row of await rows.all()) {
        const geometry = await row.evaluate(el => {
          const box = el.getBoundingClientRect();
          const title = el.querySelector('h3')!.getBoundingClientRect();
          const actions = el.querySelector('.schedule-start-actions')!.getBoundingClientRect();
          return { height: box.height, title: title.width, fits: actions.right <= box.right + 1,
            separate: title.bottom <= actions.top + 1 || title.right <= actions.left };
        });
        expect(geometry.title).toBeGreaterThan(180);
        expect(geometry.height).toBeLessThan(235);
        expect(geometry.fits).toBe(true);
        expect(geometry.separate).toBe(true);
      }
    };
    await check();
    const pin = page.getByRole('button', { name: 'Закрепить меню', exact: true });
    if (await pin.isVisible()) {
      await pin.click();
      await check();
    }

    const first = rows.first();
    await expect(first).toHaveAttribute('data-current','true');
    await first.getByText('Ещё',{exact:true}).click();
    await expect(first.getByRole('button',{name:'Изменить опубликованную неделю'})).toBeVisible();
    const menu = await first.locator('.schedule-start-menu > div').boundingBox();
    expect(menu!.x).toBeGreaterThanOrEqual(0);
    expect(menu!.x + menu!.width).toBeLessThanOrEqual(width);
    await page.keyboard.press('Escape');
    for (const route of ['/admin', '/admin/people', '/admin/teachers', '/admin/journals', '/admin/analytics', '/admin/settings/access', '/admin/settings']) {
      await page.goto(route + '?role=admin', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('.campus-shell')).toBeVisible();
      await expect(page.locator('.admin-console-sidebar')).toBeVisible();
      const mobileMenu = page.getByRole('button', { name: 'Все разделы', exact: true });
      if (await mobileMenu.isVisible()) {
        await mobileMenu.click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await page.getByRole('button', { name: 'Закрыть меню', exact: true }).click();
      } else {
        await page.locator('.admin-console-sidebar').hover();
      }
      await page.screenshot({path:'/tmp/admin-' + route.replaceAll('/', '-') + '-' + width + '.png',fullPage:true});
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  });
}
