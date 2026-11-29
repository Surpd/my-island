import test from 'node:test';
import assert from 'node:assert/strict';
import { campusLessons, campusStudentDays, lessonConnectionUrl } from './campus-schedule.ts';

test('published canonical API activities render as dated lessons with teacher and normalized room', () => {
  const raw = [{ date: '2026-09-21', state: 'ACTIVITY', activity: 'Математика', start_time: '09:00', end_time: '09:45', teacher_names: ['Тестовый педагог'], room: '17', audiences: ['Математика A · 7'] }];
  const [lesson] = campusLessons(raw);
  assert.equal(lesson.subject, 'Математика'); assert.equal(lesson.lesson_date, '2026-09-21');
  assert.equal(lesson.teacher, 'Тестовый педагог'); assert.equal(lesson.room, 'каб. 17'); assert.equal(lesson.audience, 'Математика A · 7');
  assert.equal(campusLessons([{ ...raw[0], room: 'Кабинет 17' }])[0].room, 'каб. 17');
  assert.equal(campusStudentDays(raw)[0].items[0].canonical_title, 'Математика');
});
test('canonical no-lesson and unresolved states are not silently converted to ordinary lessons', () => {
  const raw = [{ date: '2026-09-21', state: 'NO_LESSON', activity: 'Нет урока', start_time: '09:00' }, { date: '2026-09-21', state: 'UNRESOLVED', activity: null, start_time: '10:00' }];
  assert.equal(campusLessons(raw).length, 1);
  assert.equal(campusLessons(raw)[0].subject, 'Расписание уточняется');
  assert.deepEqual(campusStudentDays(raw)[0].items.map((item) => item.state), ['no_lesson', 'conflict']);
});
test('legacy normalized lessons keep their dates and events keep their source state', () => {
  const raw = [{ lesson_date: '2026-09-22', subject: 'Экскурсия', start_time: '11:00', lesson_type: 'special_event' }];
  assert.equal(campusLessons(raw)[0].subject, 'Экскурсия');
  assert.equal(campusStudentDays(raw)[0].items[0].special_event.title, 'Экскурсия');
  assert.deepEqual(campusLessons(null), []);
});

test('personal conflicts keep each assigned title and mark voluntary consultations', () => {
  const rows = [
    { date: '2026-10-19', start_time: '09:55', state: 'UNRESOLVED', activities: [{activity:'Английский'}, {activity:'Физика'}] },
    { date: '2026-10-19', start_time: '09:55', state: 'ACTIVITY', activity: 'Русский', activity_type: 'consultation', delivery_mode: 'online' },
  ];
  const [english, physics, consultation] = campusStudentDays(rows)[0].items;
  assert.equal(english.conflict.alternatives[0].title, 'Английский');
  assert.equal(physics.conflict.alternatives[0].title, 'Физика');
  assert.equal(consultation.room, '');
  assert.equal(consultation.delivery_mode, 'online');
  assert.equal(consultation.activity_type, 'consultation');
  assert.equal(consultation.optional_attendance, true);
});

test('personal practice retains independently confirmed roles and the names of other staff', () => {
  const row = { date: '2026-10-19', start_time: '09:55', state: 'ACTIVITY', activity: 'Физика',
    activity_format: 'independent_practice', lesson_id: 'published-1',
    teacher_names: ['Тёзка'], responsible_teachers: ['Тёзка', 'Тёзка'],
    other_teacher_names: [], other_responsible_teachers: ['Тёзка'],
    my_role: { conducts: true, responsible: true }, physical_presence: false };
  const [lesson] = campusLessons([row]);
  assert.deepEqual(lesson.my_role, { conducts: true, responsible: true });
  assert.equal(lesson.teacher, '');
  assert.equal(lesson.responsible_teacher, 'Тёзка');
  assert.equal(lesson.lesson_id, 'published-1');
  assert.equal(campusLessons([{ ...row, my_role: undefined }])[0].my_role, undefined);
});

test('online links require an explicit lesson mode and an HTTP(S) URL', () => {
  const row = { date: '2026-10-19', start_time: '09:55', state: 'ACTIVITY', activity: 'Физика',
    connection_info: 'https://example.test/lesson', room: '17' };
  assert.equal(campusLessons([row])[0].connection_info, '');
  const [online] = campusLessons([{ ...row, delivery_mode: 'online' }]);
  assert.equal(online.room, '');
  assert.equal(lessonConnectionUrl(online.connection_info), row.connection_info);
  assert.equal(lessonConnectionUrl('javascript:alert(1)'), undefined);
  assert.equal(lessonConnectionUrl('https://student@example.test/lesson'), undefined);
  assert.equal(lessonConnectionUrl('Откройте звонок в Classroom'), undefined);
});
