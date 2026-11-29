import { expect, test, type Page } from '@playwright/test';
import { assessments, source, students } from './fixtures/admin-journal';

const mobileSource = { ...source, id: 99008, grade: 8, term_number: 2, period_status: 'current' };

async function installJournalFixture(page: Page) {
  await page.route('**/api/admin/journals**', async route => {
    if (route.request().method() !== 'GET') return route.fulfill({ json: {} });
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/detail')) {
      return route.fulfill({ json: { source: mobileSource, assessments, students, groups: ['A', 'B'] } });
    }
    if (url.pathname === '/api/admin/journals/matching') {
      return route.fulfill({ json: { individuals: [], teams: [] } });
    }
    if (url.pathname === '/api/admin/journals') {
      return route.fulfill({ json: {
        items: [mobileSource],
        known_sources: [{ grade: 8, connected: true }],
        scheduler_configured: true,
      } });
    }
    return route.fulfill({ json: { items: [] } });
  });
}

for (const width of [360, 390, 430]) {
  test(`modern journal exposes the first result and keeps names pinned at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await installJournalFixture(page);
    await page.goto('/admin/journals?role=admin');
    await page.getByRole('tab', { name: /8 класс/ }).click();
    await page.getByRole('button', { name: 'Математика', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);

    const table = page.locator('.modern-journal__table');
    const scroller = page.getByRole('region', { name: 'Таблица оценок с прокруткой' });
    const firstRow = table.locator('tbody tr').first();
    const name = firstRow.getByRole('rowheader');
    const nameText = name.locator('span');
    const firstResult = firstRow.locator('td').first();
    const header = table.locator('thead');
    await expect(table).toBeVisible();
    await expect(name).toContainText('Длиннаяфамилия-Двойная');
    await expect(table.getByRole('columnheader', { name: assessments[0].title })).toBeVisible();

    const viewport = page.viewportSize()!;
    const scrollerBox = (await scroller.boundingBox())!;
    const nameBox = (await name.boundingBox())!;
    const resultBox = (await firstResult.boundingBox())!;
    expect(resultBox.x).toBeGreaterThanOrEqual(nameBox.x + nameBox.width - 1);
    expect(resultBox.x + resultBox.width).toBeLessThanOrEqual(scrollerBox.x + scrollerBox.width + 1);
    expect(resultBox.y).toBeGreaterThanOrEqual(0);
    expect(resultBox.y + resultBox.height).toBeLessThanOrEqual(viewport.height + 1);
    await expect(nameText).toHaveText(students[0].display_name);
    expect(await nameText.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expect(await nameText.evaluate(element => element.scrollHeight <= element.clientHeight + 1)).toBe(true);

    const nameBefore = nameBox;
    await scroller.evaluate(element => { element.scrollLeft = 420; element.scrollTop = 160; });
    await expect.poll(() => scroller.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
    await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    const nameAfter = (await name.boundingBox())!;
    expect(Math.abs(nameAfter.x - nameBefore.x)).toBeLessThan(2);
    expect(Math.abs((await header.boundingBox())!.y - scrollerBox.y)).toBeLessThan(2);
  });
}
