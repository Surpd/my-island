import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const fixtureRoot = path.join(root, '.local-test', 'consolidation');
const auth = JSON.parse(await readFile(path.join(fixtureRoot, 'auth.json'), 'utf8'));
const fixture = JSON.parse(await readFile(path.join(fixtureRoot, 'fixture.json'), 'utf8'));
assert.ok(auth.synthetic && auth.base_url === 'http://127.0.0.1:8041'
  && path.resolve(auth.database) === path.join(fixtureRoot, 'my-island-test.sqlite3') && auth.admin_browser_session
  && fixture.synthetic && fixture.dense_template_draft_id, 'Use the marked local consolidation fixture.');
const draft = fixture.dense_template_draft_id;
const output = path.resolve(process.env.ADMIN_CAPTURE_DIR || 'docs/reports/admin-ui-unification/images', 'constructor-protected');
await mkdir(output, { recursive: true });

const targets = [
  { label: 'before', origin: process.env.CONSTRUCTOR_BASELINE_LOCALHOST === '1' ? 'http://localhost:3032' : 'http://127.0.0.1:3032', proxyApi: true },
  { label: 'after', origin: 'http://localhost:3041', proxyApi: false },
];
const viewports = [['mobile-390',390,844],['desktop-1366',1366,768],['desktop-1440',1440,900]];
const browser = await chromium.launch({ headless: true });
const report = { draft, syntheticFixture: true, captures: [] };

for (const target of targets) for (const [viewport,width,height] of viewports) {
  const context = await browser.newContext({ viewport:{width,height}, locale:'ru-RU' });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (target.proxyApi && url.origin === 'http://127.0.0.1:8031') {
      const mapped = `http://127.0.0.1:8041${url.pathname}${url.search}`;
      const response = await route.fetch({ url:mapped, maxRedirects: 0 });
      return route.fulfill({ response, headers:{...response.headers(),'access-control-allow-origin':target.origin,'access-control-allow-credentials':'true'} });
    }
    if ([target.origin,'http://127.0.0.1:8041'].includes(url.origin) || ['data:','blob:'].includes(url.protocol)) return route.continue();
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(`${target.origin}/favicon.svg`);
  await page.evaluate(token => { sessionStorage.setItem('my_island_admin_session',token); sessionStorage.setItem('my_island_school_admin_session',token); }, auth.admin_browser_session);
  await page.goto(`${target.origin}/admin/schedule/constructor?draft=${encodeURIComponent(draft)}`, { waitUntil:'domcontentloaded' });
  await page.locator('.constructor-grid').waitFor({ timeout:30_000 });
  await page.locator('.constructor-cell').first().waitFor();
  await page.waitForTimeout(1200);
  const metrics = await page.evaluate(() => {
    const read = el => { const r=el.getBoundingClientRect(),s=getComputedStyle(el); return {x:r.x,y:r.y,width:r.width,height:r.height,background:s.backgroundColor,color:s.color,border:s.borderColor,borderWidth:s.borderWidth,radius:s.borderRadius,fontSize:s.fontSize,lineHeight:s.lineHeight}; };
    const cells=[...document.querySelectorAll('.constructor-cell')];
    const lessons=[...document.querySelectorAll('.constructor-card')];
    return {
      viewport:{width:innerWidth,height:innerHeight}, document:{width:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight}, horizontalOverflow:document.documentElement.scrollWidth>innerWidth+1,
      grid:read(document.querySelector('.constructor-grid')), gridWrap:read(document.querySelector('.constructor-grid-wrap')),
      cells:{count:cells.length, first:read(cells[0]), widths:[...new Set(cells.slice(0,30).map(el=>Math.round(el.getBoundingClientRect().width*100)/100))], heights:[...new Set(cells.slice(0,30).map(el=>Math.round(el.getBoundingClientRect().height*100)/100))]},
      lessons:{count:lessons.length, samples:lessons.slice(0,12).map(el=>({...read(el),text:(el.textContent||'').trim().replace(/\s+/g,' ').slice(0,90)}))},
      colors:[...new Set(lessons.map(el=>getComputedStyle(el).backgroundColor))].sort(),
    };
  });
  const file=`${target.label}--${viewport}.png`;
  await page.screenshot({path:path.join(output,file),fullPage:true});
  report.captures.push({label:target.label,viewport,width,height,file,metrics});
  await context.close();
}
await browser.close();
await writeFile(path.join(output,'comparison.json'),JSON.stringify(report,null,2));
for (const [viewport] of viewports) {
  const before = report.captures.find(row => row.label === 'before' && row.viewport === viewport).metrics;
  const after = report.captures.find(row => row.label === 'after' && row.viewport === viewport).metrics;
  assert.ok(before.cells.count && before.lessons.count && before.colors.length > 1, 'Expected a populated color-coded grid');
  assert.equal(after.horizontalOverflow, false, viewport);
  for (const key of ['grid', 'gridWrap', 'cells', 'lessons', 'colors']) {
    assert.deepEqual(after[key], before[key], `Protected constructor changed at ${viewport}: ${key}`);
  }
}
console.log(JSON.stringify({output,captures:report.captures.length},null,2));
