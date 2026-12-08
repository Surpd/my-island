const SCHOOL = 'antischool.island@gmail.com';
const ROOT = 'https://classroom.googleapis.com/v1/';

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Classroom').addItem('Приглашения преподавателей', 'openInvitations').addToUi();
}

function openInvitations() {
  SpreadsheetApp.getUi().showModalDialog(HtmlService.createHtmlOutputFromFile('Panel')
    .setWidth(680).setHeight(540), 'Приглашения преподавателей');
}

function api_(path, params, body) {
  const query = Object.entries(params || {}).map(([k,v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  const options = {headers: {Authorization: 'Bearer ' + ScriptApp.getOAuthToken()}, muteHttpExceptions: true};
  if (body !== undefined) Object.assign(options, {method:'post', contentType:'application/json', payload:JSON.stringify(body)});
  const reply = UrlFetchApp.fetch(ROOT + path + (query ? '?' + query : ''), options);
  const status = reply.getResponseCode();
  if (status >= 400) {
    const error = new Error('Google Classroom: HTTP ' + status);
    error.status = status;
    throw error;
  }
  return JSON.parse(reply.getContentText() || '{}');
}

function all_(path, params, field) {
  const result = [];
  let pageToken;
  do {
    const page = api_(path, pageToken ? {...params, pageToken} : params);
    result.push(...(page[field] || []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return result;
}

function account_() {
  const account = Session.getEffectiveUser().getEmail().toLowerCase();
  if (!account) throw new Error('Google не подтвердил адрес текущего аккаунта.');
  return account;
}

function listCandidates() {
  const accepting = account_() === SCHOOL;
  const rows = accepting
    ? all_('invitations', {userId:'me'}, 'invitations').filter(i => i.role === 'TEACHER')
        .map(i => ({id:i.courseId, title:'Курс ' + i.courseId}))
    : all_('courses', {teacherId:'me', courseStates:'ACTIVE', fields:'nextPageToken,courses(id,name,section)'}, 'courses')
        .map(c => ({id:c.id, title:[c.name, c.section].filter(Boolean).join(' · ')}));
  if (accepting) {
    const active = [];
    rows.forEach(row => {
      try {
        const course = api_('courses/' + row.id, {fields:'id,name,section,courseState'});
        if (course.courseState === 'ACTIVE') active.push({...row, title:[course.name, course.section].filter(Boolean).join(' · ')});
      } catch (e) {
        // Keep invitations whose course metadata is unavailable; preview still
        // requires a fresh invitation check before the accept action.
        active.push(row);
      }
    });
    rows.splice(0, rows.length, ...active);
  } else {
    const eligible = [], excluded = [];
    rows.forEach(row => {
      try {
        const checked = inspect_(row.id, false);
        if (checked.reason) excluded.push(checked);
        else eligible.push(checked);
      } catch (e) { excluded.push({...row, reason:e.message}); }
    });
    rows.splice(0, rows.length, ...eligible);
    return {accepting, rows, excluded_count:excluded.length};
  }
  return {accepting, rows, excluded_count:0};
}

function inspect_(id, accepting) {
  if (!/^\d+$/.test(id)) throw new Error('Некорректный курс');
  const course = api_('courses/' + id, {fields:'id,name,section,courseState'});
  const row = {id, title:[course.name, course.section].filter(Boolean).join(' · ')};
  if (course.courseState !== 'ACTIVE') return {...row, reason:'Курс неактивен'};
  const pending = all_('invitations', {courseId:id, userId: accepting ? 'me' : SCHOOL}, 'invitations');
  if (accepting) {
    const invite = pending.find(i => i.role === 'TEACHER');
    return invite ? {...row, invitation:invite.id} : {...row, reason:'Нет приглашения преподавателя'};
  }
  if (pending.length) return {...row, reason:'Приглашение уже существует'};
  try {
    api_('courses/' + id + '/teachers/' + encodeURIComponent(SCHOOL), {fields:'userId'});
    return {...row, reason:'Уже преподаватель'};
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  return row;
}

function previewCourses(ids) {
  if (!Array.isArray(ids) || ids.length > 10) throw new Error('За запрос можно проверить до 10 курсов.');
  const accepting = account_() === SCHOOL;
  const cache = CacheService.getUserCache();
  return [...new Set(ids)].map(id => {
    try {
      const row = inspect_(id, accepting);
      if (row.reason) return row;
      const ticket = Utilities.getUuid();
      cache.put(ticket, JSON.stringify({id, accepting, invitation:row.invitation || null}), 1200);
      return {...row, ticket};
    } catch (e) {
      return {id, reason:e.message};
    }
  });
}

// Re-runnable read-only check. It deliberately does not mint action tickets.
function dryRunCourses(ids) {
  if (!Array.isArray(ids) || ids.length > 10) throw new Error('За запрос можно проверить до 10 курсов.');
  const accepting = account_() === SCHOOL;
  return [...new Set(ids)].map(id => {
    try {
      const row = inspect_(id, accepting);
      return {...row, ready:!row.reason};
    } catch (e) { return {id, ready:false, reason:e.message}; }
  });
}

function applyCourses(tickets) {
  if (!Array.isArray(tickets) || tickets.length > 10) throw new Error('Слишком много курсов.');
  const accepting = account_() === SCHOOL;
  const lock = LockService.getUserLock();
  lock.waitLock(5000);
  try {
    const cache = CacheService.getUserCache();
    return tickets.map(ticket => {
      try {
        const saved = JSON.parse(cache.get(ticket) || 'null');
        if (!saved || saved.accepting !== accepting) throw new Error('Обновите предварительный просмотр');
        cache.remove(ticket);
        const row = inspect_(saved.id, accepting);
        if (row.reason) return row.reason;
        if (accepting) {
          if (row.invitation !== saved.invitation) return 'Приглашение изменилось. Нужна повторная проверка.';
          api_('invitations/' + encodeURIComponent(row.invitation) + ':accept', {}, {});
          return 'Принято';
        }
        api_('invitations', {}, {courseId:row.id, userId:SCHOOL, role:'TEACHER'});
        return 'Приглашение отправлено';
      } catch (e) { return e.message; }
    });
  } finally { lock.releaseLock(); }
}
