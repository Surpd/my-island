import { chromium } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const baseURL = process.env.ADMIN_CAPTURE_URL || 'http://127.0.0.1:3031';
if (!['http://127.0.0.1:3031', 'http://127.0.0.1:3032'].includes(baseURL)) {
  throw new Error('Use the loopback review frontend on port 3031 or 3032.');
}
const label = process.env.ADMIN_CAPTURE_LABEL || 'after';
if (!['before', 'after'].includes(label)) throw new Error('Choose before or after as the capture label.');
const mode = process.env.ADMIN_CAPTURE_MODE || 'full';
if (!['full', 'journal-matrix'].includes(mode)) throw new Error('Choose full or journal-matrix as the capture mode.');
const outputRoot = path.resolve(process.env.ADMIN_CAPTURE_DIR || 'docs/reports/admin-ui-unification/images', label);
const routes = [
  ['today', '/admin?role=admin'],
  ['journal', '/admin/journals?role=admin'],
  ['people', '/admin/people?role=admin'],
  ['teachers', '/admin/teachers?role=admin'],
  ['access', '/admin/settings/access?role=admin'],
  ['constructor', '/admin/schedule/constructor?role=admin'],
];
const viewports = [
  ['mobile-360', 360, 800],
  ['mobile-390', 390, 844],
  ['mobile-430', 430, 932],
  ['tablet-768', 768, 1024],
  ['desktop-1366', 1366, 768],
  ['desktop-1440', 1440, 900],
  ['wide-1920', 1920, 1080],
];

await mkdir(outputRoot, { recursive: true });
const browser = await chromium.launch({ headless: true });
const report = { label, baseURL, capturedAt: new Date().toISOString(), captures: [], errors: [] };

async function settle(page) {
  await page.locator('.admin-console, .admin-login-card').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(900);
}

async function geometry(page) {
  return page.evaluate(() => {
    const read = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return { x:r.x, y:r.y, width:r.width, height:r.height, background:s.backgroundColor, color:s.color, border:s.borderColor, radius:s.borderRadius, padding:s.padding }; };
    const box = (selector) => { const el = document.querySelector(selector); return el ? read(el) : null; };
    return {
      title: document.querySelector('h1')?.textContent?.trim() || document.title,
      viewport: { width: innerWidth, height: innerHeight },
      document: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight },
      horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1,
      shell: box('.admin-console'), main: box('.admin-console-main'), sidebar: box('.admin-console-sidebar'),
      panels: [...document.querySelectorAll('.admin-panel')].slice(0, 8).map((el) => read(el)),
    };
  });
}

async function reviewContext(width, height) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, locale: 'ru-RU' });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    const api = 'http://127.0.0.1:8031';
    if (baseURL.endsWith(':3032') && url.origin === api) {
      const response = await route.fetch({ maxRedirects: 0 });
      return route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': baseURL, 'access-control-allow-credentials': 'true' } });
    }
    if ([baseURL, api].includes(url.origin) || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    return route.abort();
  });
  return context;
}

function journalFixture() {
  const source = {
    id: 99008, spreadsheet_id: 'synthetic-review-journal', spreadsheet_title: 'Обезличенный журнал для ревью',
    grade: 8, subject: 'Математика', sheet_title: 'II · Математика', status: 'ready',
    academic_year: '2026/27', term_number: 2, period_status: 'current', assessment_count: 18, result_count: 540,
  };
  const assessments = Array.from({ length: 18 }, (_, index) => ({
    id: index + 1,
    title: index === 0 ? 'Дроби' : `Работа ${index + 1}: исследование закономерностей и решение задач`,
    assessed_on: '2026-11-10', weight: 1, max_score: index % 3 === 0 ? 20 : null,
    category: index % 3 === 0 ? 'У' : index % 3 === 1 ? 'О' : 'П', group_marker: 'all',
  }));
  const students = Array.from({ length: 30 }, (_, index) => ({
    id: index + 1, display_name: `Ученик ${String(index + 1).padStart(2, '0')} · обезличенные данные`,
    group_marker: 'all', match_status: index % 4 ? 'linked' : 'unmatched',
    summaries: [
      { label: 'Итоговая', summary_type: 'term_grade', numeric_value: index % 5 + 1, text_value: null },
      { label: 'Учебные', summary_type: 'learning_grade', numeric_value: index === 0 ? 0 : 4.5, text_value: null },
      { label: 'Обязательные', summary_type: 'required_grade', numeric_value: 4, text_value: null },
      { label: 'Долг по аттестации', summary_type: 'assessment_debt', numeric_value: index === 0 ? 1 : 0, text_value: null },
    ],
    results: Object.fromEntries(assessments.map((assessment, work) => [assessment.id, {
      numeric_score: work === 5 ? 0 : (index + work) % 5 + 1,
      status: work === 6 ? 'н' : 'graded',
    }])),
  }));
  return { source, assessments, students };
}

async function installJournalFixture(page) {
  const fixture = journalFixture();
  await page.route('**/api/admin/journals**', async route => {
    if (route.request().method() !== 'GET') return route.fulfill({ json: { status: 'success' } });
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/detail')) return route.fulfill({ json: { ...fixture, groups: ['all'] } });
    if (url.pathname.endsWith('/sync-history')) return route.fulfill({ json: { items: [] } });
    if (url.pathname === '/api/admin/journals') return route.fulfill({ json: {
      items: [fixture.source], known_sources: [{ grade: 8, connected: true }], scheduler_configured: true,
    } });
    return route.fulfill({ json: { items: [] } });
  });
}

async function openJournalMatrix(page) {
  await page.goto(`${baseURL}/admin/journals?role=admin`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await settle(page);
  const allJournals = page.getByRole('button', { name: 'Все журналы' });
  if (await allJournals.count()) await allJournals.click();
  await page.getByRole('tab', { name: /8 класс/ }).click();
  await page.getByRole('button', { name: 'Математика', exact: true }).click();
  await page.locator('.modern-journal__table').waitFor({ timeout: 15_000 });
  await page.waitForTimeout(400);
}

if (mode === 'journal-matrix') {
  const captures = label === 'before'
    ? [['desktop-1440', 1440, 900]]
    : [['desktop-1440', 1440, 900], ['mobile-390', 390, 844]];
  for (const [viewport, width, height] of captures) {
    const context = await reviewContext(width, height);
    const page = await context.newPage();
    try {
      await installJournalFixture(page);
      await openJournalMatrix(page);
      const file = `journal-matrix--${viewport}.png`;
      await page.screenshot({ path: path.join(outputRoot, file), fullPage: true });
      report.captures.push({ name: 'journal-matrix', route: '/admin/journals?role=admin', viewport, width, height, file,
        fixture: 'synthetic anonymized matrix derived from e2e/fixtures/admin-journal.ts', geometry: await geometry(page) });
    } catch (error) { report.errors.push({ name: 'journal-matrix', viewport, message: String(error?.message || error) }); }
    await context.close();
  }
  await browser.close();
  await writeFile(path.join(outputRoot, 'capture-journal-matrix-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ mode, outputRoot, captures: report.captures.length, errors: report.errors }, null, 2));
  process.exit(report.errors.length ? 1 : 0);
}

for (const [viewport, width, height] of viewports) {
  const context = await reviewContext(width, height);
  const page = await context.newPage();
  for (const [name, route] of routes) {
    try {
      await page.goto(`${baseURL}${route}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await settle(page);
      const file = `${name}--${viewport}.png`;
      await page.screenshot({ path: path.join(outputRoot, file), fullPage: true });
      report.captures.push({ name, route, viewport, width, height, file, geometry: await geometry(page) });
    } catch (error) { report.errors.push({ name, route, viewport, message: String(error?.message || error) }); }
  }

  // Same first student and same editor state at every breakpoint.
  try {
    await page.goto(`${baseURL}/admin/people?role=admin`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await settle(page);
    await page.getByRole('tab', { name: 'Ученики', exact: true }).click();
    await page.locator('.school-student-table-open').first().click();
    await page.locator('.school-editor-dialog').waitFor();
    const file = `form--${viewport}.png`;
    await page.screenshot({ path: path.join(outputRoot, file), fullPage: true });
    report.captures.push({ name: 'form', route: '/admin/people?role=admin', viewport, width, height, file, geometry: await geometry(page), state: 'first student editor' });
  } catch (error) { report.errors.push({ name: 'form', viewport, message: String(error?.message || error) }); }
  await context.close();
}

for (const stress of [
  { name: 'teachers-long-names', route: '/admin/teachers?role=admin', width: 1440, height: 900, longNames: true },
  { name: 'people-increased-type', route: '/admin/people?role=admin', width: 390, height: 844, zoom: 1.25 },
  { name: 'constructor-increased-type', route: '/admin/schedule/constructor?role=admin', width: 1366, height: 768, zoom: 1.25 },
  { name: 'form-increased-type', route: '/admin/people?role=admin', width: 1440, height: 900, zoom: 1.25, openForm: true },
]) {
  const context = await reviewContext(stress.width, stress.height);
  const page = await context.newPage();
  try {
    await page.goto(`${baseURL}${stress.route}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await settle(page);
    if (stress.openForm) {
      await page.getByRole('tab', { name: 'Ученики', exact: true }).click();
      await page.locator('.school-student-table-open').first().click();
      await page.locator('.school-editor-dialog').waitFor();
    }
    if (stress.longNames) await page.evaluate(() => {
      const long = 'Александра-Екатерина Константинопольская-Воскресенская';
      for (const el of document.querySelectorAll('.teacher-table tbody strong, .teacher-list-card strong')) el.textContent = long;
    });
    if (stress.zoom) await page.evaluate((zoom) => { document.documentElement.style.zoom = String(zoom); }, stress.zoom);
    const file = `${stress.name}--stress.png`;
    await page.screenshot({ path: path.join(outputRoot, file), fullPage: true });
    report.captures.push({ ...stress, viewport: 'stress', file, syntheticVisualStress: true });
  } catch (error) { report.errors.push({ ...stress, message: String(error?.message || error) }); }
  await context.close();
}

await browser.close();
await writeFile(path.join(outputRoot, 'capture-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ outputRoot, captures: report.captures.length, errors: report.errors }, null, 2));
if (report.errors.length) process.exitCode = 1;
