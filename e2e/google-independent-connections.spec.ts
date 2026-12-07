import { expect, test } from '@playwright/test';

const headers = {
  'access-control-allow-origin': 'http://localhost:3011',
  'access-control-allow-credentials': 'true',
  'access-control-allow-headers': 'content-type,x-dev-auth,x-admin-browser-session',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};

for (const width of [390, 1440]) {
  test('Sheets stays usable while Classroom requires login at ' + width, async ({ page }) => {
    await page.setViewportSize({width, height:900});
    await page.route('https://telegram.org/**', route => route.abort());
    await page.route('**/api/admin/google/sheets/status', route => route.fulfill({headers, json:{
      status:'source_error', auth_mode:'service_account', account_email:'my-island-sheets@my-island-507717.iam.gserviceaccount.com',
      message:'Один источник недоступен. Предыдущие данные сохранены.', last_success_at:'2026-12-07T08:00:00Z',
      sources:[
        {spreadsheet_id:'synthetic-6',title:'Журнал 6 класса',url:'https://docs.google.com/spreadsheets/d/synthetic-6/edit',status:'available'},
        {spreadsheet_id:'synthetic-8',title:'Журнал 8 класса',url:'https://docs.google.com/spreadsheets/d/synthetic-8/edit',status:'access_denied'},
      ],
    }}));
    await page.route('**/api/admin/google/classroom/status', route => route.fulfill({headers,json:{
      status:'reauthorization_required', reconnect_available:true, account_email:null,message:'Подключите Google Classroom.',
    }}));
    let refreshes = 0;
    await page.route('**/api/admin/journals/refresh-all', route => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({headers,status:204});
      refreshes += 1;
      return route.fulfill({headers,json:{items:[],busy:[],skipped:[]}});
    });
    await page.goto('/admin/settings?role=admin', {waitUntil:'domcontentloaded'});
    const sheets = page.getByRole('region',{name:'Google Sheets',exact:true});
    expect((await sheets.locator('.google-connection-body').boundingBox())!.width).toBeGreaterThan(220);
    await expect(sheets.getByText('Service Account',{exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'Переподключить Classroom'})).toBeVisible();
    await sheets.getByText('Доступность источников').click();
    await expect(sheets.getByRole('link',{name:'Журнал 8 класса'})).toBeVisible();
    await sheets.getByRole('button',{name:'Обновить журналы',exact:true}).click();
    await expect(sheets.locator('output')).toContainText('Обновление журналов запущено');
    expect(refreshes).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({path:'/tmp/sheets-connections-' + width + '.png',fullPage:true});
  });
}
