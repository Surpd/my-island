import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('./Code.gs', import.meta.url), 'utf8');
const school = 'antischool.island@gmail.com';

function setup(email) {
  const cache = new Map(), writes = [], requests = [];
  let invitation = null, counter = 0;
  const context = vm.createContext({
    Session: {getEffectiveUser: () => ({getEmail: () => email})},
    Utilities: {getUuid: () => String(++counter)},
    CacheService: {getUserCache: () => ({
      put: (k,v) => cache.set(k,v), get: k => cache.get(k), remove: k => cache.delete(k),
    })},
    LockService: {getUserLock: () => ({waitLock() {}, releaseLock() {}})},
    ScriptApp: {getOAuthToken: () => 'synthetic'},
    UrlFetchApp: {fetch(url, options) {
      const parsed = new URL(url), path = parsed.pathname.slice(4);
      requests.push(path);
      let status = 200, body = {};
      if (options.method === 'post') {
        writes.push([path, JSON.parse(options.payload)]);
        invitation = path === 'invitations' ? {id:'21', role:'TEACHER', courseId:'1'} : null;
      } else if (path === 'courses') {
        body = parsed.searchParams.has('pageToken')
          ? {courses:[{id:'2', name:'История'}]}
          : {courses:[{id:'1', name:'Математика'}], nextPageToken:'next'};
      } else if (path === 'invitations') {
        body = {invitations:invitation ? [invitation] : []};
      } else if (path.includes('/teachers/')) {
        status = path.startsWith('courses/2/') ? 200 : 404;
      } else {
        body = {courseState:path === 'courses/3' ? 'ARCHIVED' : 'ACTIVE', name:'Учебный курс'};
      }
      return {getResponseCode: () => status, getContentText: () => JSON.stringify(body)};
    }},
  });
  vm.runInContext(code, context);
  return {context, writes, requests, setInvitation: value => { invitation = value; }};
}

test('discovery and preview are read-only; active teacher invites need fresh confirmation', () => {
  const {context, writes} = setup('teacher@example.test');
  assert.equal(context.listCandidates().rows.length, 1);
  const [ready, teacher, archived] = context.previewCourses(['1','2','3']);
  assert.ok(ready.ticket);
  assert.match(teacher.reason, /Уже преподаватель/);
  assert.match(archived.reason, /неактивен/);
  assert.equal(writes.length, 0);
  const [dry] = context.dryRunCourses(['1']);
  assert.equal(dry.ready, true);
  assert.equal(writes.length, 0);
  assert.equal(context.dryRunCourses(['1'])[0].ready, true);
  context.applyCourses([ready.ticket, ready.ticket]);
  assert.deepEqual(writes, [['invitations',{courseId:'1', userId:school, role:'TEACHER'}]]);
  assert.equal(context.listCandidates().rows.length, 0);
  assert.match(context.previewCourses(['1'])[0].reason, /уже существует/);
});

test('school account accepts only the specific previewed teacher invitation', () => {
  const {context, writes, setInvitation} = setup(school);
  setInvitation({id:'55', role:'STUDENT', courseId:'1'});
  assert.equal(context.listCandidates().rows.length, 0);
  assert.ok(context.previewCourses(['1'])[0].reason);
  setInvitation({id:'56', role:'TEACHER', courseId:'1'});
  const [old] = context.previewCourses(['1']);
  setInvitation({id:'57', role:'TEACHER', courseId:'1'});
  context.applyCourses([old.ticket]);
  assert.equal(writes.length, 0);
  context.applyCourses(context.previewCourses(['1']).map(r => r.ticket));
  assert.deepEqual(writes, [['invitations/57:accept', {}]]);
});

test('school-account candidate list omits archived courses and dry run never writes', () => {
  const {context, writes, requests, setInvitation} = setup(school);
  setInvitation({id:'73', role:'TEACHER', courseId:'1'});
  context.listCandidates();
  assert.ok(requests.some(path => path === 'courses/1'));
  assert.equal(writes.length, 0);
  context.dryRunCourses(['3']);
  assert.equal(writes.length, 0);
});
