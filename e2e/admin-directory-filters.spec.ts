import { expect, test, type Locator } from '@playwright/test';

async function checkSearch(field: Locator, minHeight: number) {
  await expect(field.getByRole('textbox')).toBeVisible();
  const bounds = await field.evaluate(element => {
    const box = element.getBoundingClientRect();
    const icon = element.querySelector('svg')!.getBoundingClientRect();
    const input = element.querySelector('input')!.getBoundingClientRect();
    return {
      height: box.height,
      gap: input.left - icon.right,
      centerOffset: Math.abs(icon.top + icon.height / 2 - input.top - input.height / 2),
      contained: input.right <= box.right && input.top >= box.top && input.bottom <= box.bottom,
    };
  });
  expect(bounds.height).toBeGreaterThanOrEqual(minHeight);
  expect(bounds.gap).toBeGreaterThan(0);
  expect(bounds.centerOffset).toBeLessThan(2);
  expect(bounds.contained).toBe(true);
}

for (const width of [390, 1440]) {
  test(`directory search and labelled filters stay aligned at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const minHeight = width === 390 ? 44 : 40;
    await page.goto('/admin/people?role=admin');
    const schoolSearch = page.locator('.school-editor-toolbar .admin-search');
    await checkSearch(schoolSearch, minHeight);
    await page.getByRole('tab', { name: 'Ученики', exact: true }).click();
    await checkSearch(schoolSearch, minHeight);

    await page.goto('/admin/teachers?role=admin');
    const filters = page.locator('.teacher-filters');
    const teacherSearch = filters.locator('.admin-search');
    await checkSearch(teacherSearch, minHeight);
    const inputBox = (await teacherSearch.boundingBox())!;
    const labelBox = (await filters.getByText('Поиск', { exact: true }).boundingBox())!;
    expect(labelBox.y + labelBox.height).toBeLessThanOrEqual(inputBox.y);
    for (const select of await filters.getByRole('combobox').all()) {
      const box = (await select.boundingBox())!;
      expect(box.height).toBe(inputBox.height);
      expect(await select.evaluate(el => parseFloat(getComputedStyle(el).paddingLeft))).toBeGreaterThanOrEqual(8);
      if (width === 1440) expect(Math.abs(box.y - inputBox.y)).toBeLessThan(2);
    }
    const teacher = page.locator('.teacher-table tbody tr').first().locator('td strong').first();
    const name = await teacher.innerText();
    await teacherSearch.getByRole('textbox').fill(name);
    await expect(teacher).toHaveText(name);
  });
}
