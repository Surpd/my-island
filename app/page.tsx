'use client';

import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  BarChart3, BookOpen, CalendarDays, Check, ChevronLeft, ChevronRight, CircleAlert, ExternalLink,
  FileText, LoaderCircle, LockKeyhole, LogOut, Megaphone, RefreshCw, Settings, ShieldCheck, UserRound, Users, X,
} from 'lucide-react';
import { campusLessons, campusStudentDays } from '../components/campus-schedule';
import { shortWeekdayForDate } from '../components/schedule-weekdays';
import { formatLessonTime, formatLessonTimeRange } from '../components/lesson-time';
import { normalizeRoomDisplay } from '../components/schedule-rooms';
import { CampusRoleSwitch, CampusPeriod, dateISO, periodFor, useTelegramBack, type CampusRole } from '../components/campus-controls';
import { campusNavigationForContext, campusNavigationFromHistory, campusNavigationReducer, initialCampusNavigation, type CampusBuilding, type CampusNavigationAction, type CampusNavigationState } from '../components/campus-navigation';
import { HarborShell, type HarborLesson } from '../components/harbor-shell';
import { harborWorldForClass, type HarborBuilding, type HarborLocation } from '../components/harbor-map';
import { StudentGradesPeek, StudentRoleJournals, TeacherRoleJournals } from '../components/role-journals';
import { useTelegramLayout } from './telegram-layout';

const ModernAdmin = dynamic(() => import('./admin/page'), { ssr: false });

type LoadState =
  | 'loading'
  | 'approved'
  | 'needs_identity'
  | 'unmapped_profile'
  | 'revoked'
  | 'reopen_telegram'
  | 'telegram_sdk_missing'
  | 'telegram_init_data_empty'
  | 'telegram_rejected'
  | 'network_error'
  | 'api_error';
type Lesson = {
  lesson_date: string;
  start_time: string;
  end_time?: string | null;
  subject: string;
  teacher?: string | null;
  room?: string | null;
  audience?: string | null;
  subject_subgroup?: string | null;
  exam_track?: string | null;
  lesson_type?: string | null;
  delivery_mode?: string | null;
  connection_info?: string;
  activity_format?: string | null;
  physical_presence?: boolean;
  responsible_teacher?: string | null;
  source_coordinate?: string | null;
};
type StudentDayBlock = {
  lesson_date: string;
  kind: 'sdep';
  label: string;
  title: string;
  description: string;
};
type StudentScheduleItem = {
  date: string;
  slot: { start: string; end?: string | null };
  state: 'lesson' | 'no_lesson' | 'conflict' | 'special_event';
  canonical_title?: string | null;
  room?: string | null;
  teacher?: string | null;
  group_context?: string[] | string | null;
  connection_info?: string;
  activity_format?: string | null;
  responsible_teacher?: string | null;
  no_lesson?: { reason?: 'before_first_lesson' | 'break' | 'end_of_day' };
  conflict?: { state: string; label: string; alternatives: Array<{ title: string; teacher?: string | null; room?: string | null }> };
  special_event?: { kind: string; title: string; metadata?: Record<string, unknown> };
};
type StudentScheduleDay = {
  date: string;
  state: 'scheduled' | 'special';
  items: StudentScheduleItem[];
  mode?: 'online' | 'sdep';
  special?: { kind: 'sdep'; title: string; description?: string };
};
type StudentScheduleProjection = {
  days: StudentScheduleDay[];
  items: Lesson[];
  day_blocks: StudentDayBlock[];
  day_modes?: Array<{ date: string; mode: 'online' | 'sdep' }>;
  identity_id?: string;
  start_day?: string;
};
type Homework = {
  external_coursework_id: string;
  external_course_id?: string;
  title: string;
  description?: string | null;
  due_at?: string | null;
  alternate_link?: string | null;
  state?: string | null;
  course_title?: string | null;
};
type Submission = { external_course_id: string; external_coursework_id: string; state?: string; assigned_grade?: number | null; late?: boolean };
type Coursework = { items: Homework[]; submissions?: Submission[] };

function homeworkKey(item: Homework | Submission) {
  return 'homework:' + (item.external_course_id || '') + ':' + item.external_coursework_id;
}

function courseworkStatus(item: Homework, submissions: Submission[]) {
  const matches = submissions.filter(submission => homeworkKey(submission) === homeworkKey(item));
  if (!item.external_course_id || matches.length !== 1) return '';
  const submission = matches[0];
  const state = ({ TURNED_IN: 'Сдано', RETURNED: 'Проверено', RECLAIMED_BY_STUDENT: 'Сдача отозвана', NEW: 'Не сдано', CREATED: 'Не сдано' } as Record<string, string>)[submission.state || ''];
  return [state, submission.late ? 'после срока' : '', submission.assigned_grade != null ? 'Баллы: ' + submission.assigned_grade : ''].filter(Boolean).join(' · ');
}

type Information = {
  id?: string;
  title: string;
  body?: string;
  content?: string;
  audience_kind?: string;
  expires_at?: string;
  pinned?: boolean;
  status?: string;
  author_name?: string;
};
type Group = {
  id?: string;
  name: string;
  display_name?: string;
  group_type?: string;
  relationship_kind?: string;
  base_class_name?: string | null;
  source?: string;
  subject?: string;
  subject_subgroup?: string;
  exam_track?: string | null;
  student_count?: number;
  member_count?: number;
  students?: Array<Record<string, unknown>>;
  teacher_assignments?: Array<Record<string, unknown>>;
  is_homeroom?: boolean;
  schedule_scopes?: Array<{
    audience: string;
    subject?: string;
    subject_subgroup?: string;
    exam_track?: string;
  }>;
};
type Profile = {
  user: { id?: string | number; identity_id?: string | number; display_name: string; class_name?: string | null };
  groups: Group[];
};
type Session = {
  bot_username?: string | null;
  mode: string;
  state: string;
  user: {
    id: string | number;
    role: string;
    roles?: string[];
    identity_id?: string | null;
  };
};
const runtimeEnv =
  (import.meta as ImportMeta & { env?: Record<string, string | boolean> })
    .env || {};
const isLocalBuild =
  runtimeEnv.DEV === true || runtimeEnv.MODE === 'development';
const API_BASE = String(
  runtimeEnv.VITE_API_BASE_URL ||
    (isLocalBuild ? 'http://127.0.0.1:8000' : ''),
).replace(/\/$/, '');
let activeTelegramInitData = '';
let activeRolePreviewId = '';
let previewLocalAdmin = false;
let previewInitData = '';

function devHeader(): string | undefined {
  if (!isLocalBuild || typeof window === 'undefined') return undefined;
  if (new URLSearchParams(window.location.search).has('embeddedPreview')) return previewLocalAdmin && runtimeEnv.VITE_SCHOOL_DIRECTORY_MODE !== 'school' ? 'admin:1' : undefined;
  const role = new URLSearchParams(window.location.search).get('role');
  return role === 'admin'
    ? 'admin:1'
    : role === 'teacher'
      ? 'teacher:1'
      : 'student:1';
}
async function telegramInitData(): Promise<
  | { kind: 'ready'; value: string }
  | { kind: 'telegram_sdk_missing' | 'telegram_init_data_empty' }
> {
  if (isLocalBuild && devHeader()) return { kind: 'ready', value: '' };
  if (typeof window !== 'undefined' && window.sessionStorage.getItem('my_island_admin_session')) return { kind: 'ready', value: '' };
  const saved = typeof window !== 'undefined' ? window.sessionStorage.getItem('my_island_telegram_init_data') : '';
  const live = window.Telegram?.WebApp?.initData;
  if (live) {
    window.sessionStorage.setItem('my_island_telegram_init_data', live);
    return { kind: 'ready', value: live };
  }
  if (saved) return { kind: 'ready', value: saved };
  const deadline = Date.now() + 3000;
  let found = false;
  while (Date.now() < deadline) {
    const app =
      typeof window !== 'undefined' ? window.Telegram?.WebApp : undefined;
    if (app) {
      found = true;
      if (app.initData) { window.sessionStorage.setItem('my_island_telegram_init_data', app.initData); return { kind: 'ready', value: app.initData }; }
    }
    await new Promise((resolve) => window.setTimeout(resolve, 50));
  }
  return { kind: found ? 'telegram_init_data_empty' : 'telegram_sdk_missing' };
}
class ApiError extends Error {
  constructor(
    public readonly kind: 'telegram_rejected' | 'network_error' | 'api_error',
    message: string,
    public readonly status?: number,
  ) {
    super(message);
  }
}
async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  if (!API_BASE) {
    throw new Error('Для production-сборки My Island не настроен адрес API.');
  }
  const headers = new Headers(options.headers);
  headers.set('Accept', 'application/json');
  if (options.body) headers.set('Content-Type', 'application/json');
  const local = devHeader();
  if (local) headers.set('X-Dev-Auth', local);
  const browserToken = typeof window !== 'undefined' ? window.sessionStorage.getItem('my_island_admin_session') : null;
  if (browserToken) headers.set('X-Dev-Auth', `browser:${browserToken}`);
  if (activeRolePreviewId) {
    if (options.method && options.method.toUpperCase() !== 'GET') throw new ApiError('api_error', 'Предпросмотр доступен только для чтения', 403);
    headers.set('X-Preview-Id', activeRolePreviewId);
    if (previewInitData && !browserToken) headers.set('X-Telegram-Init-Data', previewInitData);
  }
  if (activeTelegramInitData && !activeRolePreviewId && !browserToken)
    headers.set('X-Telegram-Init-Data', activeTelegramInitData);
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, { ...options, headers, credentials: 'include' });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ApiError('network_error', 'Сервис временно недоступен');
  }
  const body = (await response.json().catch(() => null)) as {
    detail?: unknown;
  } | null;
  if (!response.ok)
    throw new ApiError(
      response.status === 401 ? 'telegram_rejected' : 'api_error',
      typeof body?.detail === 'string'
        ? body.detail
        : `Запрос не выполнен (${response.status})`,
      response.status,
    );
  return body as T;
}

const formatDate = (value: string, long = false) =>
  new Intl.DateTimeFormat(
    'ru-RU',
    long
      ? { weekday: 'long', day: 'numeric', month: 'long' }
      : { day: 'numeric', month: 'short' },
  ).format(new Date(`${value}T12:00:00`));
const formatDue = (value?: string | null) =>
  !value
    ? 'Срок не указан'
    : new Intl.DateTimeFormat('ru-RU', {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(value));
const displayValue = (value: unknown, fallback = '') =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : fallback;
const humanGroupType = (groupType: unknown) =>
  ({
    class: 'Базовый класс',
    subject_group: 'Предметная группа',
    subject_subgroup: 'Предметная группа',
    exam_track: 'Экзаменационный трек',
    instructional_group: 'Учебная группа',
    classroom_course: 'Группа Classroom',
  })[displayValue(groupType)] || displayValue(groupType, 'Группа');
const scopeMarker = (lesson: Lesson) =>
  lesson.exam_track ||
  (lesson.subject_subgroup ? `группа ${lesson.subject_subgroup}` : '');

function LoadingState({ label }: { label: string }) {
  return (
    <div className="loading-state">
      <LoaderCircle className="spin" size={23} />
      <span>{label}</span>
    </div>
  );
}
function EmptyState({
  icon: Icon,
  title,
  detail,
}: {
  icon: typeof FileText;
  title: string;
  detail: string;
}) {
  return (
    <div className="empty-state">
      <span className="empty-icon">
        <Icon size={20} />
      </span>
      <strong>{title}</strong>
      <p>{detail}</p>
    </div>
  );
}
function LessonRow({ lesson }: { lesson: Lesson }) {
  const independentPractice = lesson.activity_format === 'independent_practice';
  return (
    <div className="lesson-card">
      <time>{formatLessonTimeRange(lesson.start_time, lesson.end_time) || 'Время не указано'}</time>
      <div className="lesson-card__body">
        <strong>{lesson.subject}</strong>
        <span>
          {independentPractice
            ? [
                lesson.audience,
                lesson.room,
                lesson.connection_info,
                lesson.responsible_teacher
                  ? `Ответственный за задание: ${lesson.responsible_teacher}`
                  : 'Самостоятельная практика',
                lesson.physical_presence === false ? 'Вы не ведёте это занятие' : '',
              ].filter(Boolean).join(' · ')
            : [lesson.audience, lesson.room, lesson.teacher, lesson.connection_info]
            .filter(Boolean)
            .join(' · ') || 'Детали уточняются'}
        </span>
        {scopeMarker(lesson) && <small>{scopeMarker(lesson)}</small>}
      </div>
      {independentPractice ? <span className="soft-badge">Самостоятельная практика</span> : lesson.lesson_type && lesson.lesson_type !== 'lesson' && (
        <span className="soft-badge">Особое</span>
      )}
    </div>
  );
}
function formatStudentLessonCount(count: number) {
  const lastTwo = count % 100;
  const last = count % 10;
  const noun = lastTwo >= 11 && lastTwo <= 14 ? 'занятий' : last === 1 ? 'занятие' : last >= 2 && last <= 4 ? 'занятия' : 'занятий';
  return `${count} ${noun}`;
}

function scheduleDetailKey(item: StudentScheduleItem, index: number) { return `lesson:${item.date}:${item.slot.start}:${item.state}:${index}`; }

function ScheduleItemRow({ item, index, onOpen }: { item: StudentScheduleItem; index: number; onOpen?: (key: string) => void }) {
  if (item.state === 'special_event') {
    const content = <><span className="student-schedule-event__mark" aria-hidden="true">✦</span><div><small>Событие</small><strong>{item.special_event?.title}</strong><span>{formatLessonTimeRange(item.slot.start, item.slot.end)} {item.room ? `· ${normalizeRoomDisplay(item.room)}` : ''}</span></div></>;
    return onOpen ? <button type="button" className="student-schedule-event student-schedule-lesson--button" onClick={() => onOpen(scheduleDetailKey(item, index))} aria-label={`Подробности события: ${item.special_event?.title}`}>{content}</button> : <article className="student-schedule-event">{content}</article>;
  }
  if (item.state === 'conflict') {
    const title = item.conflict?.alternatives.map((alternative) => alternative.title).join(' / ') || 'Расписание уточняется';
    const content = <><span className="student-schedule-conflict__mark" aria-hidden="true">?</span><div><small>{item.conflict?.label || 'Уточняется'}</small><strong>{title}</strong><span>{formatLessonTimeRange(item.slot.start, item.slot.end)}</span></div></>;
    return onOpen ? <button type="button" className="student-schedule-conflict student-schedule-lesson--button" onClick={() => onOpen(scheduleDetailKey(item, index))} aria-label={`Подробности занятия: ${title}`}>{content}</button> : <article className="student-schedule-conflict">{content}</article>;
  }
  if (item.state !== 'lesson') return null;
  const context = Array.isArray(item.group_context) ? item.group_context.join(' · ') : item.group_context;
  const independentPractice = item.activity_format === 'independent_practice';
  const row = <><time>{formatLessonTimeRange(item.slot.start, item.slot.end)}</time><div><strong>{item.canonical_title || 'Занятие'}</strong><span>{independentPractice ? [item.room ? normalizeRoomDisplay(item.room) : '', item.responsible_teacher ? `Ответственный за задание: ${item.responsible_teacher}` : 'Самостоятельная практика'].filter(Boolean).join(' · ') : [item.room ? normalizeRoomDisplay(item.room) : '', item.teacher || context].filter(Boolean).join(' · ') || 'Детали уточняются'}</span>{independentPractice ? <small>Самостоятельная практика</small> : null}</div></>;
  return onOpen ? <button type="button" className="student-schedule-lesson student-schedule-lesson--button" aria-label={`Подробности урока: ${item.canonical_title || 'Занятие'}`} onClick={() => onOpen(scheduleDetailKey(item, index))}>{row}</button> : <article className="student-schedule-lesson">{row}</article>;
}

function StudentSchedulePanel({ projection, selectedDay, onDayChange, detailKey, onOpenLesson, onBack, scheduleState }: { projection: StudentScheduleProjection; selectedDay: string; onDayChange: (day: string) => void; detailKey: string | null; onOpenLesson: (key: string) => void; onBack: () => void; scheduleState: string }) {
  const days = daysOfWeek(selectedDay);
  const day = projection.days.find((item) => item.date === selectedDay);
  const visibleItems = day?.items.filter((item) => item.state !== 'no_lesson' || item.no_lesson?.reason === 'break') || [];
  const hasLessons = day?.items.some((item) => item.state === 'lesson' || item.state === 'conflict' || item.state === 'special_event');
  const empty = scheduleMessage(scheduleState);
  const selectedDetail = projection.days.flatMap(item => item.items.map((entry, index) => ({ entry, index }))).find(({ entry, index }) => scheduleDetailKey(entry, index) === detailKey)?.entry;
  if (selectedDetail) {
    const context = Array.isArray(selectedDetail.group_context) ? selectedDetail.group_context.join(' · ') : selectedDetail.group_context;
    const title = selectedDetail.state === 'special_event' ? selectedDetail.special_event?.title || 'Событие' : selectedDetail.state === 'conflict' ? selectedDetail.conflict?.alternatives.map(item => item.title).join(' / ') || 'Занятие уточняется' : selectedDetail.canonical_title || 'Занятие';
  return <div className="section-panel student-lesson-detail"><button type="button" className="student-journal-back" aria-label="Назад к расписанию" onClick={onBack}><ChevronLeft size={23} aria-hidden="true" /></button><p className="eyebrow">Подробности занятия</p><h2>{title}</h2><dl><div><dt>Дата</dt><dd>{formatDate(selectedDetail.date, true)}</dd></div><div><dt>Время</dt><dd>{formatLessonTimeRange(selectedDetail.slot.start, selectedDetail.slot.end)}</dd></div>{selectedDetail.activity_format === 'independent_practice' ? <div><dt>Формат</dt><dd>Самостоятельная практика</dd></div> : null}{selectedDetail.activity_format === 'independent_practice' && selectedDetail.responsible_teacher ? <div><dt>Ответственный за задание</dt><dd>{selectedDetail.responsible_teacher}</dd></div> : null}{selectedDetail.teacher ? <div><dt>Преподаватель</dt><dd>{selectedDetail.teacher}</dd></div> : null}{selectedDetail.connection_info ? <div><dt>Подключение</dt><dd>{selectedDetail.connection_info}</dd></div> : null}{selectedDetail.room ? <div><dt>Кабинет</dt><dd>{normalizeRoomDisplay(selectedDetail.room)}</dd></div> : null}{context ? <div><dt>Группа</dt><dd>{context}</dd></div> : null}{selectedDetail.special_event?.metadata ? <div><dt>Сведения</dt><dd>{Object.values(selectedDetail.special_event.metadata).filter(value => typeof value === 'string' || typeof value === 'number').join(' · ')}</dd></div> : null}</dl></div>;
  }
  return (
    <div className="section-panel">
      <div className="day-picker">
        {days.map((day) => {
          const lessonCount = projection.days.find(item => item.date === day)?.items.filter(item => ['lesson', 'conflict', 'special_event'].includes(item.state)).length || 0;
          const isToday = day === schoolClock().day;
          return (
          <button
            key={day}
            className={[day === selectedDay ? 'is-active' : '', isToday ? 'is-today' : ''].filter(Boolean).join(' ')}
            aria-pressed={day === selectedDay}
            aria-label={`${new Intl.DateTimeFormat('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(`${day}T12:00:00`))}${isToday ? ', сегодня' : ''}, ${empty.code === 'empty' ? formatStudentLessonCount(lessonCount) : empty.title}`}
            onClick={() => onDayChange(day)}
          >
            <small>
              {shortWeekdayForDate(day)}
            </small>
            <strong>{day.slice(8)}</strong>
            <em>{lessonCount ? lessonCount : '—'}</em>
          </button>
        );})}
      </div>
      <div className="panel-date">
        <strong>{formatDate(selectedDay, true)}</strong>
        <span>{empty.code !== 'empty' ? empty.title : hasLessons ? formatStudentLessonCount(day?.items.filter((item) => ['lesson', 'conflict', 'special_event'].includes(item.state)).length || 0) : day?.mode === 'sdep' || day?.special?.kind === 'sdep' ? 'Самостоятельная работа' : day?.mode === 'online' ? 'Онлайн' : [0, 6].includes(new Date(`${selectedDay}T12:00:00`).getDay()) ? 'Выходной' : 'Нет занятий'}</span>
      </div>
      {day?.mode === 'online' ? <div className="campus-day-mode online"><strong>Онлайн</strong><span>Занятия проходят дистанционно.</span></div> : null}
      {day?.mode === 'sdep' || day?.special?.kind === 'sdep' ? <div className="student-schedule-sdep"><strong>SDEP</strong><span>Самостоятельная работа по расписанию.</span></div> : null}
      {visibleItems.length ? <div className="student-schedule-stack">
        {visibleItems.map((item) => item.state === 'no_lesson'
          ? <div className="student-schedule-gap" key={`${item.date}-${item.slot.start}`}><span />Перерыв</div>
          : <ScheduleItemRow item={item} index={day?.items.indexOf(item) ?? 0} onOpen={onOpenLesson} key={scheduleDetailKey(item, day?.items.indexOf(item) ?? 0)} />)}
      </div> : <EmptyState icon={CalendarDays} title={empty.title} detail={empty.detail} />}
    </div>
  );
}

function ProfilePanel({
  profile,
  roleLabel,
}: {
  profile?: Profile;
  roleLabel: string;
}) {
  return (
    <div className="section-panel">
      <div><h3 className="harbor-profile-name">{profile?.user.display_name}</h3>
        <span>{profile?.user.class_name || roleLabel}</span></div>
      <div className="verified-card">
        <ShieldCheck size={19} />
        <div>
          <strong>{activeRolePreviewId ? 'Школьная личность найдена' : 'Профиль подтверждён'}</strong>
          <span>Вам доступны разделы и группы, назначенные школой.</span>
        </div>
        <Check size={18} />
      </div>
      {profile && (
        <div className="profile-section">
          <div className="subsection-title">
            <Users size={16} /> Мои группы
          </div>
          {(profile.groups || []).map((group) => (
            <div className="group-card" key={`${group.id}-${group.name}`}>
              <div>
                <strong>{group.display_name || group.name}</strong>
                <span>
                  {[
                    group.subject,
                    group.subject_subgroup &&
                      `подгруппа ${group.subject_subgroup}`,
                  ]
                    .filter(Boolean)
                    .join(' · ') || 'Школьная группа'}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
function PendingState({
  state,
  onRetry,
  botUsername,
}: {
  botUsername?: string | null;
  state: Exclude<LoadState, 'loading' | 'approved'>;
  onRetry: () => void;
}) {
  const copy =
    state === 'needs_identity'
      ? [
          'Подключитесь к Острову',
          'Откройте школьного бота и отправьте заявку. После подтверждения администратором вы сможете войти.',
        ]
      : state === 'unmapped_profile'
        ? ['Школьный профиль не сопоставлен', 'Обратитесь к администратору школы для проверки привязки.']
      : state === 'revoked'
        ? ['Доступ приостановлен', 'Обратитесь к администратору школы, чтобы восстановить доступ.']
      : state === 'reopen_telegram'
        ? ['Откройте Остров заново', 'Закройте приложение и откройте его снова через школьного бота в Telegram.']
      : state === 'telegram_sdk_missing'
        ? [
            'Нужен запуск из Telegram',
            'Откройте приложение кнопкой внутри Telegram.',
          ]
        : state === 'telegram_init_data_empty'
          ? [
              'Нет данных Telegram',
              'Закройте Mini App и запустите его снова из бота.',
            ]
          : state === 'network_error'
            ? ['Сервер недоступен', 'Проверьте соединение и повторите попытку.']
            : ['Не удалось загрузить данные', 'Повторите вход из Telegram.'];
  return (
    <main className="status-screen">
      <div className="status-card-login">
        <span className="status-illustration">
          {state === 'needs_identity' ? (
            <LockKeyhole size={28} />
          ) : (
            <CircleAlert size={28} />
          )}
        </span>
        <p className="eyebrow">Мой Остров</p>
        <h1>{copy[0]}</h1>
        <p>{copy[1]}</p>
        {(state === 'needs_identity' || state === 'reopen_telegram') && botUsername && /^[A-Za-z0-9_]{5,32}$/.test(botUsername.replace(/^@/, '')) ? <a className="primary-button" href={`https://t.me/${botUsername.replace(/^@/, '')}`} target="_blank" rel="noreferrer">Открыть школьного бота</a> : null}
        <button className="primary-button" onClick={onRetry}>
          Повторить <RefreshCw size={17} />
        </button>
      </div>
    </main>
  );
}


type TeacherGroupDetail = {
  students: Array<Record<string, unknown>>;
  grade_histories: Array<Record<string, unknown>>;
  assessments: Array<Record<string, unknown>>;
  analytics: Record<string, unknown>;
};
type DayMode = { date: string; mode: 'online' | 'sdep'; class_name?: string };
type SchoolSchedule = StudentScheduleProjection & { state?: string; publications?: unknown[]; day_modes?: DayMode[] };
type StudentToday = { schedule?: Lesson[]; announcements?: Information[] };
type TeacherHome = { schedule?: Lesson[]; groups?: Group[]; information?: Information[] };
type LoadResult<T> = { value?: T; status: 'loading' | 'ready' | 'failed'; receivedAt?: number };

const schoolDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' });
const schoolTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function schoolClock(now = new Date()) {
  const parts = schoolDate.formatToParts(now);
  const datePart = (name: string) => parts.find(part => part.type === name)?.value;
  return { day: [datePart('year'), datePart('month'), datePart('day')].join('-'), minutes: clockMinutes(schoolTime.format(now)) };
}

function clockMinutes(raw: string | null | undefined) {
  const time = formatLessonTime(raw);
  if (!time) return -1;
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
}

function daysOfWeek(day: string) {
  const start = new Date(periodFor(day).start + 'T12:00:00');
  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    return dateISO(date);
  });
}

function scheduleMessage(state: string) {
  if (['not_published', 'canonical_not_materialized', 'draft', 'superseded'].includes(state)) return { code: 'unpublished', title: 'Неделя не опубликована', detail: 'Для этой недели школа ещё не опубликовала расписание.' };
  if (state === 'broken_publication') return { code: 'unavailable', title: 'Расписание недоступно', detail: 'Опубликованная версия не загрузилась. Повторите попытку позднее.' };
  if (/unavailable|not_available|missing|not_configured|error|blocked|disabled|not_found/.test(state)) return { code: 'unavailable', title: 'Расписание недоступно', detail: 'Повторите загрузку, когда источник снова будет доступен.' };
  return { code: 'empty', title: 'Занятий нет', detail: 'На этот день нет занятий в опубликованном расписании.' };
}

function useCampusRequest<T>(path: string | null, revision: number, onAccessError: (error: ApiError) => void): LoadResult<T> {
  const [current, setCurrent] = useState<(LoadResult<T> & { path: string }) | null>(null);
  const cache = useRef(new Map<string, { value: T; receivedAt: number }>());
  useEffect(() => {
    if (!path) return;
    const requestPath = path;
    const controller = new AbortController();
    setCurrent({ ...cache.current.get(requestPath), path: requestPath, status: 'loading' });
    const load = async () => {
      try {
        const value = await api<T>(requestPath, { signal: controller.signal });
        if (controller.signal.aborted) return;
        const receivedAt = Date.now();
        if (cache.current.size >= 5 && !cache.current.has(requestPath)) {
          const oldest = cache.current.keys().next().value;
          if (oldest) cache.current.delete(oldest);
        }
        cache.current.set(requestPath, { value, receivedAt });
        setCurrent({ path: requestPath, value, status: 'ready', receivedAt });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          cache.current.clear();
          setCurrent({ path: requestPath, status: 'failed' });
          onAccessError(error);
        } else {
          setCurrent({ ...cache.current.get(requestPath), path: requestPath, status: 'failed' });
        }
      }
    };
    void load();
    return () => controller.abort();
  }, [path, revision, onAccessError]);
  return current?.path === path ? current : { status: 'loading' as const };
}

function SourceNotice({ source, retry }: { source: LoadResult<unknown>; retry?: () => void }) {
  if (source.status === 'ready' || source.status === 'loading' && source.value !== undefined) return null;
  return <div className="harbor-notice"><output>
    {source.status === 'loading' ? 'Загружаем данные…' : source.value === undefined ? 'Источник временно недоступен.' :
      'Последний успешный снимок от ' + new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(source.receivedAt) + '. Источник временно недоступен.'}
    </output>{source.status === 'failed' && retry ? <button type="button" className="harbor-retry" onClick={retry}>Повторить</button> : null}
  </div>;
}

const buildings: CampusBuilding[] = ['today', 'directory', 'schedule', 'homework', 'grades', 'groups', 'homeroom', 'courses', 'information', 'profile'];

function navigationFromUrl(identityKey: string): CampusNavigationState {
  if (typeof window === 'undefined') return initialCampusNavigation;
  const storedIdentity = window.history.state?.campusIdentity;
  if (typeof storedIdentity === 'string' && storedIdentity !== identityKey) return initialCampusNavigation;
  if (storedIdentity === identityKey && window.history.state?.campusNavigation) return campusNavigationFromHistory(window.history.state.campusNavigation);
  const screen = new URLSearchParams(window.location.search).get('screen') as CampusBuilding | null;
  return screen && buildings.includes(screen) ? { ...initialCampusNavigation, building: screen, level: 'peek' } : initialCampusNavigation;
}

function useHarborNavigation(identityKey: string, scheduleContext: string) {
  const [navigation, dispatch] = useReducer(campusNavigationReducer, identityKey, navigationFromUrl);
  const latest = useRef(navigation);
  const write = useCallback((next: CampusNavigationState, replace: boolean) => {
    const url = new URL(window.location.href);
    if (next.building && next.building !== 'directory') url.searchParams.set('screen', next.building);
    else url.searchParams.delete('screen');
    if (!url.searchParams.has('embeddedPreview')) {
      if (scheduleContext === schoolClock().day) url.searchParams.delete('date');
      else url.searchParams.set('date', scheduleContext);
    }
    const state = { ...window.history.state, campusIdentity: identityKey, campusNavigation: next };
    if (replace) window.history.replaceState(state, '', url);
    else window.history.pushState(state, '', url);
    latest.current = next;
    dispatch({ type: 'restore', state: next });
  }, [identityKey, scheduleContext]);

  const apply = useCallback((action: CampusNavigationAction, replace = false) => {
    const previous = latest.current;
    const next = campusNavigationReducer(previous, action);
    if (next !== previous) write(next, replace);
  }, [write]);

  const open = useCallback((building: CampusBuilding, detailKey?: string) => {
    const previous = latest.current;
    const next = campusNavigationReducer(previous, { type: 'open-building', building });
    // Selecting a site in the directory keeps its place as the first entry above the island.
    next.historyDepth = previous.building ? previous.historyDepth : 1;
    write(next, Boolean(previous.building));
    if (detailKey) {
      apply({ type: 'expand' });
      apply({ type: 'open-detail', detailKey, detailContext: scheduleContext });
    }
  }, [apply, scheduleContext, write]);

  useEffect(() => {
    const safe = campusNavigationForContext(latest.current, scheduleContext);
    if (safe !== latest.current) write(safe, true);
    const restore = () => {
      const candidate = navigationFromUrl(identityKey);
      write(campusNavigationForContext(candidate, scheduleContext), true);
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [identityKey, scheduleContext, write]);

  useEffect(() => {
    write(latest.current, true);
  }, [write]);

  const back = useCallback(() => {
    const state = latest.current;
    if (state.historyDepth > 0) window.history.back();
    else if (state.level === 'detail') apply({ type: 'close-detail' }, true);
    else if (state.level === 'expanded') apply({ type: 'collapse' }, true);
    else apply({ type: 'close' }, true);
  }, [apply]);

  const close = useCallback(() => {
    const depth = latest.current.historyDepth;
    if (depth > 0) {
      latest.current = initialCampusNavigation;
      dispatch({ type: 'restore', state: initialCampusNavigation });
      window.history.go(-depth);
    } else apply({ type: 'close' }, true);
  }, [apply]);

  useTelegramBack(navigation.level !== 'closed', back);
  return { navigation, apply, open, back, close };
}

function teacherLessonKey(lesson: Lesson, index: number) {
  return ['teacher-lesson', lesson.lesson_date, lesson.start_time, index].join(':');
}

function lessonPlace(room?: string | null, format?: string | null, fallback?: string | null) {
  if (format === 'independent_practice') return [room ? normalizeRoomDisplay(room) : '', 'Самостоятельная практика'].filter(Boolean).join(' · ');
  return (room ? normalizeRoomDisplay(room) : '') || fallback || 'Место уточняется';
}

function handbookLessons(studentSchedule: StudentScheduleDay[], teachers: Lesson[], day: string, clock: ReturnType<typeof schoolClock>, mode: DayMode | undefined, source: LoadResult<SchoolSchedule>): { lead: HarborLesson; following: HarborLesson[] } {
  const entries = [
    ...studentSchedule.flatMap(entry => entry.items.flatMap((item, index) => item.state === 'no_lesson' ? [] : [{
      detailKey: scheduleDetailKey(item, index), date: item.date, start: item.slot.start, end: item.slot.end,
      name: item.state === 'conflict' ? item.conflict?.alternatives.map(row => row.title).join(' / ') || 'Расписание уточняется' :
        item.state === 'special_event' ? item.special_event?.title || 'Событие' : item.canonical_title || 'Занятие',
      place: lessonPlace(item.room, item.activity_format, entry.mode === 'online' ? 'Онлайн' : ''),
      context: [item.activity_format === 'independent_practice' ? item.responsible_teacher : item.teacher,
        Array.isArray(item.group_context) ? item.group_context.join(' · ') : item.group_context].filter(Boolean).join(' · '),
    }])),
    ...teachers.map((item, index) => ({
      detailKey: teacherLessonKey(item, index), date: item.lesson_date, start: item.start_time, end: item.end_time,
      name: item.subject, place: lessonPlace(item.room, item.activity_format, item.audience),
      context: item.room ? item.audience || undefined : undefined,
    })),
  ].filter(item => item.date >= day && clockMinutes(item.start) >= 0).sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  const currentMinutes = day === clock.day ? clock.minutes : -1;
  const during = entries.find(item => item.date === day && clockMinutes(item.start) <= currentMinutes && clockMinutes(item.end) > currentMinutes);
  const upcoming = entries.filter(item => item.date > day || clockMinutes(item.start) >= currentMinutes);
  const selected = during || upcoming[0];
  const show = (item: typeof selected, label: string) => ({
    label, name: item.name, detailKey: item.detailKey, date: item.date, place: item.place, context: item.context,
    time: [item.date !== day ? formatDate(item.date) : '', formatLessonTimeRange(item.start, item.end)].filter(Boolean).join(' · '),
  });
  const following = upcoming.filter(item => item !== selected).slice(0, 3).map(item => show(item, 'Дальше'));
  const state = scheduleMessage(source.value?.state || '');
  if (!source.value) return { lead: { label: 'Расписание', name: source.status === 'loading' ? 'Загружаем расписание…' : 'Расписание недоступно' }, following: [] };
  if (state.code !== 'empty') return { lead: { label: 'Расписание', name: state.title }, following: [] };
  if (mode?.mode === 'sdep' && (!selected || selected.date > day)) return { lead: { label: 'Сегодня по расписанию', name: 'Самостоятельная работа', place: mode.class_name }, following };
  if (selected) return { lead: show(selected, during ? 'Сейчас по расписанию' : 'Ближайшее занятие'), following };
  return { lead: { label: 'Расписание', name: entries.some(item => item.date === day) ? 'Учебный день закончен' : 'Ближайших занятий нет', place: mode?.mode === 'online' ? 'Дистанционный день' : undefined }, following: [] };
}

function TeacherSchedule({ schedule, dayModes, selectedDay, onDayChange, detailKey, onOpenLesson, scheduleState }: {
  schedule: Lesson[]; dayModes: DayMode[]; selectedDay: string; onDayChange: (day: string) => void;
  detailKey: string | null; onOpenLesson: (key: string) => void; scheduleState: string;
}) {
  const detail = schedule.find((entry, index) => teacherLessonKey(entry, index) === detailKey);
  if (detail) return <div className="harbor-entry-detail"><h3>{detail.subject}</h3><p>{formatDate(detail.lesson_date, true)} · {formatLessonTimeRange(detail.start_time, detail.end_time)}</p><LessonRow lesson={detail} /></div>;
  const selected = schedule.map((entry, index) => ({ entry, key: teacherLessonKey(entry, index) })).filter(({ entry }) => entry.lesson_date === selectedDay).sort((a, b) => a.entry.start_time.localeCompare(b.entry.start_time));
  const modes = [...new Map(dayModes.filter(item => item.date === selectedDay).map(item => [item.mode + ':' + (item.class_name || ''), item])).values()];
  const empty = scheduleMessage(scheduleState);
  return <div className="section-panel">
    <div className="day-picker">{daysOfWeek(selectedDay).map(day => <button type="button" key={day} className={day === selectedDay ? 'is-active' : ''} aria-pressed={day === selectedDay} aria-label={formatDate(day, true)} onClick={() => onDayChange(day)}><small>{shortWeekdayForDate(day)}</small><strong>{day.slice(8)}</strong></button>)}</div>
    <div className="panel-date"><strong>{formatDate(selectedDay, true)}</strong><span>{empty.code === 'empty' ? formatStudentLessonCount(selected.length) : empty.title}</span></div>
    {modes.map((item, index) => <div key={index} className={'campus-day-mode ' + item.mode}><strong>{item.mode === 'sdep' ? 'SDEP' : 'Онлайн'}</strong><span>{item.mode === 'sdep' ? 'Самостоятельная работа по расписанию' : 'Занятия проходят дистанционно'}{item.class_name ? ' · ' + item.class_name : ''}</span></div>)}
    {selected.length ? <div className="lesson-stack">{selected.map(({ entry, key }) => <div className="harbor-teacher-lesson" key={key}><LessonRow lesson={entry} /><button aria-label={'Подробности урока: ' + entry.subject} onClick={() => onOpenLesson(key)}><ChevronRight size={18} /></button></div>)}</div> : !modes.length ? <EmptyState icon={CalendarDays} title={empty.title} detail={empty.detail} /> : null}
  </div>;
}



function HomeworkRoom({ items, submissions, detailKey, open, filter, setFilter }: { items: Homework[]; submissions: Submission[]; detailKey: string | null; open: (key: string) => void; filter: string; setFilter: (value: string) => void }) {
  const selected = items.find(item => homeworkKey(item) === detailKey);
  if (selected) return <div className="harbor-entry-detail"><h3>{selected.title}</h3><p>{[selected.course_title, formatDue(selected.due_at), courseworkStatus(selected, submissions)].filter(Boolean).join(' · ')}</p>
    {selected.description ? <p>{selected.description}</p> : null}
    {selected.alternate_link && /^https:\/\//i.test(selected.alternate_link) ? <a href={selected.alternate_link} target="_blank" rel="noreferrer">Открыть в Classroom <ExternalLink size={15} /></a> : null}
  </div>;
  const visible = items.filter(item => (item.title + ' ' + (item.course_title || '')).toLocaleLowerCase('ru').includes(filter.toLocaleLowerCase('ru')));
  return <>
    {items.length ? <input className="harbor-filter" aria-label="Поиск задания" placeholder="Поиск задания" type="search" value={filter} onChange={event => setFilter(event.target.value)} /> : null}
    {visible.length ? <div className="harbor-entry-list">{visible.map(item => <button type="button" key={homeworkKey(item)} onClick={() => open(homeworkKey(item))}><span><strong>{item.title}</strong><small>{[item.course_title, formatDue(item.due_at), courseworkStatus(item, submissions)].filter(Boolean).join(' · ')}</small></span><ChevronRight size={17} aria-hidden="true" /></button>)}</div> : <EmptyState icon={BookOpen} title={items.length ? 'Задания не найдены' : 'Нет опубликованных заданий'} detail={items.length ? 'Измените поисковый запрос.' : 'Задания появятся после публикации в Classroom.'} />}
  </>;
}

function InformationRoom({ items, detailKey, open }: { items: Information[]; detailKey: string | null; open: (key: string) => void }) {
  const newsKey = (item: Information, index: number) => 'news:' + (item.id || index);
  const selected = items.find((item, index) => newsKey(item, index) === detailKey);
  if (selected) return <div className="harbor-entry-detail"><h3>{selected.title}</h3><p>{selected.body || selected.content}</p>{selected.author_name ? <small>{selected.author_name}</small> : null}</div>;
  return items.length ? <div className="harbor-entry-list">{items.map((item, index) => <button type="button" key={newsKey(item, index)} onClick={() => open(newsKey(item, index))}><span><strong>{item.title}</strong><small>{[item.pinned ? 'Закреплено' : '', item.author_name].filter(Boolean).join(' · ')}</small></span><ChevronRight size={17} aria-hidden="true" /></button>)}</div> :
    <EmptyState icon={Megaphone} title="Новых сообщений нет" detail="Здесь появятся объявления для вашей аудитории." />;
}

function CourseRoom({ items, detailKey, open }: { items: Array<Record<string, unknown>>; detailKey: string | null; open: (key: string) => void }) {
  const courses = [...new Map(items.map(item => [displayValue(item.external_course_id), item])).entries()].filter(([id]) => id);
  const courseId = detailKey?.split(':')[1];
  const selected = courses.find(([id]) => id === courseId)?.[1];
  if (selected) return <div className="harbor-entry-detail">
    <h3>{displayValue(selected.title, 'Курс Classroom')}</h3>
    <p>{[displayValue(selected.group_name), displayValue(selected.section)].filter(Boolean).join(' · ')}</p>
    {selected.description ? <p>{displayValue(selected.description)}</p> : null}
  </div>;
  return courses.length ? <div className="harbor-entry-list">{courses.map(([id, item]) => <button type="button" key={id} onClick={() => open('course:' + id)}><span><strong>{displayValue(item.title, 'Курс Classroom')}</strong><small>{[displayValue(item.group_name), displayValue(item.section)].filter(Boolean).join(' · ')}</small></span><ChevronRight size={17} aria-hidden="true" /></button>)}</div> :
    <EmptyState icon={BookOpen} title="Нет назначенных курсов" detail="Курсы Classroom появятся после привязки к вашим группам." />;
}

const groupTabs = ['overview', 'students', 'journal', 'analytics'] as const;
type GroupTab = typeof groupTabs[number];
const tabNames: Record<GroupTab, string> = { overview: 'Обзор', students: 'Ученики', journal: 'Работы', analytics: 'Показатели' };
function GroupRoom({ groups, courses, detailKey, teachingRevision, open, onAccessError, retry, tabs, onTabChange, search, setSearch }: {
  groups: Group[]; courses: Array<Record<string, unknown>>; detailKey: string | null; teachingRevision: number;
  open: (key: string) => void; onAccessError: (error: ApiError) => void; retry: () => void;
  tabs: Record<string, GroupTab>; onTabChange: (group: string, tab: GroupTab) => void;
  search: string; setSearch: (value: string) => void;
}) {
  const selectedId = detailKey?.split(':')[1] || '';
  const selected = groups.find(group => String(group.id) === selectedId);
  const checkGroupAccess = useCallback((error: ApiError) => {
    if (error.status === 401) onAccessError(error);
  }, [onAccessError]);
  const groupData = useCampusRequest<TeacherGroupDetail>(selected ? '/api/teacher/groups/' + encodeURIComponent(selectedId) : null, teachingRevision, checkGroupAccess);
  const detail = groupData.value;
  const tab = tabs[selectedId] || 'overview';
  const groupName = (group: Group) => group.display_name || group.name || 'Школьная группа';
  const visibleGroups = groups.filter(group => (groupName(group) + ' ' + (group.subject || '')).toLocaleLowerCase('ru').includes(search.toLocaleLowerCase('ru')));
  const studentKey = (student: Record<string, unknown>, index: number) => 'group:' + selectedId + ':student:' + (displayValue(student.id) || String(index));
  const workKey = (work: Record<string, unknown>, index: number) => 'group:' + selectedId + ':work:' + (displayValue(work.id) || String(index));
  const student = detail?.students.find((item, index) => studentKey(item, index) === detailKey);
  const work = detail?.assessments.find((item, index) => workKey(item, index) === detailKey);
  if (!selected) return <>{groups.length ? <input className="harbor-filter" type="search" aria-label="Поиск группы" placeholder="Поиск группы" value={search} onChange={event => setSearch(event.target.value)} /> : null}
    {visibleGroups.length ? <div className="harbor-entry-list">{visibleGroups.map(group => <button type="button" key={group.id} onClick={() => open('group:' + group.id)}><Users size={20} /><span><strong>{groupName(group)}</strong><small>{[group.subject || humanGroupType(group.group_type), group.student_count != null ? group.student_count + ' учеников' : ''].filter(Boolean).join(' · ')}</small></span><ChevronRight size={17} /></button>)}</div> : <EmptyState icon={Users} title={groups.length ? 'Группы не найдены' : 'Нет назначенных групп'} detail={groups.length ? 'Измените поисковый запрос.' : 'Группы появятся после назначения школой.'} />}
  </>;
  if (student) {
    const history = detail?.grade_histories.find(row => Boolean(displayValue(student.identity_id) && displayValue(row.identity_id) === displayValue(student.identity_id)) || Boolean(displayValue(student.id) && displayValue(row.journal_student_id) === displayValue(student.id)));
    const results = Array.isArray(history?.history) ? history.history as Array<Record<string, unknown>> : [];
    return <div className="harbor-entry-detail"><h3>{displayValue(student.display_name, 'Ученик')}</h3><p>{displayValue(student.class_name) || groupName(selected)}</p><SourceNotice source={groupData} retry={retry} />
      {results.length ? <ul>{results.map((result, index) => <li key={index}>{[displayValue(result.title || result.assessment_title, 'Работа'), displayValue(result.score ?? result.numeric_score), displayValue(result.status)].filter(Boolean).join(' · ')}</li>)}</ul> : <p>Сопоставленных результатов нет.</p>}
    </div>;
  }
  if (work) {
    const results = Array.isArray(work.results) ? work.results as Array<Record<string, unknown>> : [];
    return <div className="harbor-entry-detail"><h3>{displayValue(work.title, 'Работа')}</h3><p>{[displayValue(work.date), work.max_score != null ? 'Максимум ' + displayValue(work.max_score) : ''].filter(Boolean).join(' · ')}</p><SourceNotice source={groupData} retry={retry} />
      {results.length ? <ul>{results.map((result, index) => <li key={index}>{[displayValue(result.student_name ?? result.name, 'Ученик'), displayValue(result.score ?? result.numeric_score), displayValue(result.status)].filter(Boolean).join(' · ')}</li>)}</ul> : <p>Опубликованных результатов нет.</p>}
    </div>;
  }
  return <div className="harbor-entry-detail">
    <h3>{groupName(selected)}</h3>
    <div className="subtabs">{groupTabs.map(item => <button type="button" key={item} className={item === tab ? 'is-active' : ''} aria-pressed={item === tab} onClick={() => onTabChange(selectedId, item)}>{tabNames[item]}</button>)}</div>
    <SourceNotice source={groupData} retry={retry} />
    {detail ? tab === 'students' ? <div className="harbor-entry-list">
      {detail.students.length ? detail.students.map((item, index) => <button type="button" key={studentKey(item, index)} onClick={() => open(studentKey(item, index))}><span><strong>{displayValue(item.display_name)}</strong><small>{displayValue(item.class_name)}</small></span><ChevronRight size={17} /></button>) : <p>Подтверждённого состава нет.</p>}
    </div> : tab === 'journal' ? <div className="harbor-entry-list">
      {detail.assessments.length ? detail.assessments.map((item, index) => <button type="button" key={workKey(item, index)} onClick={() => open(workKey(item, index))}><span><strong>{displayValue(item.title)}</strong><small>{displayValue(item.date)}</small></span><ChevronRight size={17} /></button>) : <p>Подключённых работ нет.</p>}
    </div> : tab === 'analytics' ? <dl className="harbor-group-metrics">
      <div><dt>Результатов</dt><dd>{displayValue(detail.analytics.result_count, '—')}</dd></div>
      <div><dt>Числовых результатов</dt><dd>{displayValue(detail.analytics.numeric_count, '—')}</dd></div>
    </dl> : <>
      <p>{detail.students.length} учеников · {detail.assessments.length} работ</p>
      {courses.filter(course => String(course.group_id) === selectedId).map((item, index) => <p key={index}>{displayValue(item.title, 'Курс Classroom')}</p>)}
    </> : null}
  </div>;
}

function CampusRoleApp({
  role, identityKey, accountKey, day, clock, revision, onDayChange, onReload, onLogout, onAccessError, roleControl, embedded,
}: {
  role: 'student' | 'teacher'; identityKey: string; accountKey: string; day: string; clock: ReturnType<typeof schoolClock>; revision: number;
  onDayChange: (day: string) => void; onReload: () => void; onLogout: () => void; onAccessError: (error: ApiError) => void; roleControl?: React.ReactNode; embedded: boolean;
}) {
  const period = periodFor(day);
  const { navigation, apply, open, back, close } = useHarborNavigation(identityKey, day);
  const teacher = role === 'teacher';
  const [homeworkFilter, setHomeworkFilter] = useState('');
  const [groupFilter, setGroupFilter] = useState('');
  const [groupTabsState, setGroupTabs] = useState<Record<string, GroupTab>>({});
  const [journalPeriod, setJournalPeriod] = useState('current');
  const [teacherWorkTab, setTeacherWorkTab] = useState<'groups' | 'journals'>('groups');
  const [dismissedWarnings, setDismissedWarnings] = useState<string[]>([]);
  const profile = useCampusRequest<Profile>('/api/' + role + '/profile', revision, onAccessError);
  const schedule = useCampusRequest<SchoolSchedule>('/api/' + role + '/schedule?start_day=' + period.start + '&end_day=' + period.end, revision, onAccessError);
  const studentToday = useCampusRequest<StudentToday>(teacher ? null : '/api/student/today?day=' + clock.day + '&summary_only=true', revision, onAccessError);
  const teacherHome = useCampusRequest<TeacherHome>(teacher ? '/api/teacher/home?day=' + clock.day + '&summary_only=true' : null, revision, onAccessError);
  const homework = useCampusRequest<Coursework>(!teacher && navigation.building === 'homework' ? '/api/student/homework' : null, revision, onAccessError);
  const courses = useCampusRequest<{ items: Array<Record<string, unknown>> }>(teacher && (navigation.building === 'groups' || navigation.building === 'homeroom' || navigation.building === 'courses') ? '/api/teacher/courses' : null, revision, onAccessError);
  const roleApi = useCallback(async function requestRoleData<T>(path: string, options?: RequestInit) {
    try { return await api<T>(path, options); }
    catch (error) {
      if (error instanceof ApiError && error.status === 401) onAccessError(error);
      throw error;
    }
  }, [onAccessError]);
  const previewLoaded = Boolean(profile.value?.user);
  useEffect(() => {
    if (!embedded) return;
    if (previewLoaded) window.parent.postMessage({ type: 'my-island:preview-loaded' }, window.location.origin);
    else if (profile.status === 'failed') window.parent.postMessage({ type: 'my-island:preview-error', message: 'Не удалось загрузить профиль.' }, window.location.origin);
  }, [embedded, previewLoaded, profile.status]);
  const scheduleDays = (value?: SchoolSchedule): StudentScheduleDay[] => teacher ? [] : Array.isArray(value?.days) ? value.days : campusStudentDays(value?.items || [], value?.day_modes);
  const studentDays = scheduleDays(schedule.value);
  const teacherLessons = teacher ? campusLessons(schedule.value?.items) : [];
  const modes = schedule.value?.day_modes || [];
  const matchingMode = modes.find(item => item.date === day && item.mode === 'sdep') || modes.find(item => item.date === day);
  const studentMode = studentDays.find(item => item.date === day);
  const currentGuide = handbookLessons(studentDays, teacherLessons, day, clock, matchingMode || (studentMode?.special?.kind === 'sdep' ? { date: day, mode: 'sdep' } : undefined), schedule);

  const followingMonday = new Date(period.end + 'T12:00:00');
  followingMonday.setDate(followingMonday.getDate() + 1);
  const nextWeek = periodFor(dateISO(followingMonday));
  const lookAhead = !embedded && day === clock.day && schedule.status === 'ready' && Boolean(schedule.value)
    && scheduleMessage(schedule.value?.state || '').code === 'empty' && !currentGuide.lead.detailKey;
  const upcoming = useCampusRequest<SchoolSchedule>(lookAhead ? '/api/' + role + '/schedule?start_day=' + nextWeek.start + '&end_day=' + nextWeek.end : null, revision, onAccessError);
  const futureGuide = upcoming.value ? handbookLessons(scheduleDays(upcoming.value), teacher ? campusLessons(upcoming.value.items) : [], day, clock, undefined, upcoming) : null;
  const guide = futureGuide?.lead.detailKey && matchingMode?.mode !== 'sdep' ? futureGuide : currentGuide;

  if (!profile.value) return profile.status === 'failed' ? <PendingState state="api_error" onRetry={onReload} /> : <main className="status-screen"><LoadingState label="Загружаем профиль…" /></main>;
  if (!profile.value.user) return <PendingState state="unmapped_profile" onRetry={onReload} />;

  const homeGroups = teacherHome.value?.groups || [];
  const confirmedHomeroom = homeGroups.filter(item => item.is_homeroom);
  const assignments = homeGroups.filter(item => !item.is_homeroom);
  const information = teacher ? teacherHome.value?.information || [] : studentToday.value?.announcements || [];
  const homeworkItems = (homework.value?.items || []).filter(item => !item.state || item.state.toUpperCase() === 'PUBLISHED');
  const world = teacher ? 'faculty' : harborWorldForClass(profile.value.user.class_name);
  const entries: Array<{ id: HarborBuilding; building: CampusBuilding; title: string; label?: string; icon: typeof Users }> = [
    { id: 'schedule', building: 'schedule', title: 'Расписание', icon: CalendarDays },
    { id: 'work', building: teacher ? 'groups' : 'homework', title: teacher ? 'Группы и журналы' : 'Домашние задания', label: teacher ? 'Группы' : 'Задания', icon: teacher ? Users : BookOpen },
    { id: 'results', building: teacher ? 'courses' : 'grades', title: teacher ? 'Курсы Classroom' : 'Оценки', label: teacher ? 'Курсы' : undefined, icon: teacher ? BookOpen : BarChart3 },
    { id: 'news', building: 'information', title: 'Объявления', icon: Megaphone },
    { id: 'profile', building: 'profile', title: 'Профиль', icon: UserRound },
  ];
  if (confirmedHomeroom.length) entries.splice(1, 0, { id: 'homeroom', building: 'homeroom', title: 'Мой класс', icon: Users });
  const locations: HarborLocation[] = entries.map(({ building, label, ...entry }) => ({ ...entry, title: label || entry.title, open: () => open(building) }));
  const selected = entries.find(item => item.building === navigation.building);
  const detailKey = navigation.detailKey;
  const openDetail = (key: string) => apply({ type: 'open-detail', detailKey: key, detailContext: navigation.building === 'schedule' ? day : null });
  const toggle = () => navigation.level === 'peek' ? apply({ type: 'expand' }) : back();
  const section = navigation.building;
  const settings = detailKey === 'settings';
  const profileSource = <SourceNotice source={profile} retry={onReload} />;
  const profileRoom = <>{profileSource}<ProfilePanel profile={profile.value} roleLabel={teacher ? 'Преподаватель' : 'Ученик'} />
    <div className="harbor-profile-actions"><button type="button" onClick={() => openDetail('settings')}><Settings size={19} /> Настройки</button><button type="button" onClick={onReload}><RefreshCw size={17} /> Обновить данные</button><button type="button" onClick={onLogout}><LogOut size={17} /> {embedded ? 'В админку' : 'Завершить сессию'}</button></div>
  </>;
  const scheduleState = schedule.value?.state || '';
  const scheduleNoticeKey = 'my-island:harbor:notice:' + identityKey + ':' + period.start + ':' + scheduleState;
  const scheduleStatus = scheduleMessage(scheduleState);
  const scheduleNotice = scheduleStatus.code !== 'empty' && !dismissedWarnings.includes(scheduleNoticeKey) && !window.sessionStorage.getItem(scheduleNoticeKey) ?
    <div className="harbor-notice campus-schedule-notice"><strong>{scheduleStatus.title}</strong><p>{scheduleStatus.detail}</p><button type="button" aria-label="Закрыть предупреждение о расписании" onClick={() => {
      setDismissedWarnings(previous => [...previous, scheduleNoticeKey]);
      window.sessionStorage.setItem(scheduleNoticeKey, 'dismissed');
    }}><X size={17} /></button></div> : null;
  const scheduleDetail = (section === 'schedule' || section === 'today') && Boolean(detailKey);
  const dayPanel = <>
    {!scheduleDetail ? <CampusPeriod day={day} onChange={onDayChange} today={clock.day} /> : null}
    <SourceNotice source={schedule} retry={onReload} />
    {!scheduleDetail ? scheduleNotice : null}
    {schedule.value ? teacher ? <TeacherSchedule schedule={teacherLessons} dayModes={modes} selectedDay={day} onDayChange={onDayChange} detailKey={detailKey} onOpenLesson={openDetail} scheduleState={scheduleState} /> :
      <StudentSchedulePanel projection={{ ...schedule.value, days: studentDays }} selectedDay={day} onDayChange={onDayChange} detailKey={detailKey} onOpenLesson={openDetail} onBack={back} scheduleState={scheduleState} /> : null}
  </>;
  const sectionSummary = section === 'schedule' || section === 'today' ? <><SourceNotice source={schedule} retry={onReload} />{scheduleNotice || <div className="harbor-entry-detail"><h3>{guide.lead.name}</h3><p>{[guide.lead.time, guide.lead.place, guide.lead.context].filter(Boolean).join(' · ')}</p></div>}</> :
    section === 'grades' ? teacher || navigation.level !== 'peek' ? 'Школьные журналы' : <div className="grades-peek-content"><StudentGradesPeek api={roleApi} /><button type="button" className="grades-peek-action" onClick={() => apply({ type: 'expand' })}>Все оценки <ChevronRight size={16} /></button></div> :
    section === 'profile' ? <><h3 className="harbor-profile-name">{profile.value.user.display_name}</h3><button type="button" className="panel-refresh" onClick={() => { apply({ type: 'expand' }); openDetail('settings'); }}><Settings size={17} /> Настройки</button></> :
    section === 'homework' ? <><SourceNotice source={homework} retry={onReload} />{homework.value ? homeworkItems[0]?.title || 'Нет опубликованных заданий' : null}</> :
    section === 'information' ? <><SourceNotice source={teacher ? teacherHome : studentToday} retry={onReload} />{teacherHome.value || studentToday.value ? information[0]?.title || 'Новых сообщений нет' : null}</> :
    section === 'courses' ? <><SourceNotice source={courses} retry={onReload} />{courses.value ? displayValue(courses.value.items[0]?.title, 'Нет назначенных курсов') : null}</> :
    <SourceNotice source={teacherHome} retry={onReload} />;
  let room: React.ReactNode;
  if (section === 'schedule' || section === 'today') room = dayPanel;
  if (section === 'profile') room = profileRoom;
  if (section === 'homework' && !teacher) room = <><SourceNotice source={homework} retry={onReload} />{homework.value ? <HomeworkRoom items={homeworkItems} submissions={homework.value.submissions || []} detailKey={detailKey} open={openDetail} filter={homeworkFilter} setFilter={setHomeworkFilter} /> : null}</>;
  if (section === 'information') room = <><SourceNotice source={teacher ? teacherHome : studentToday} retry={onReload} />{teacherHome.value || studentToday.value ? <InformationRoom items={information} detailKey={detailKey} open={openDetail} /> : null}</>;
  if (section === 'groups' || section === 'homeroom') room = <>
    {section === 'groups' && !detailKey ? <div className="subtabs">{(['groups', 'journals'] as const).map(tab => <button key={tab} type="button" aria-pressed={teacherWorkTab === tab} className={teacherWorkTab === tab ? 'is-active' : ''} onClick={() => setTeacherWorkTab(tab)}>{tab === 'groups' ? 'Мои группы' : 'Журналы'}</button>)}</div> : null}
    {section === 'groups' && teacherWorkTab === 'journals' && navigation.level !== 'peek' ? <TeacherRoleJournals api={roleApi} revision={revision} /> : <>
    <SourceNotice source={teacherHome} retry={onReload} />{teacherHome.value ? <GroupRoom groups={section === 'homeroom' ? confirmedHomeroom : assignments} courses={courses.value?.items || []} detailKey={detailKey} teachingRevision={revision} tabs={groupTabsState} onTabChange={(group, tab) => setGroupTabs(previous => ({ ...previous, [group]: tab }))} search={groupFilter} setSearch={setGroupFilter} open={openDetail} onAccessError={onAccessError} retry={onReload} /> : null}</>}
  </>;
  if (section === 'courses' && teacher) room = <><SourceNotice source={courses} retry={onReload} />{courses.value ? <CourseRoom items={courses.value.items || []} detailKey={detailKey} open={openDetail} /> : null}</>;
  if (section === 'grades' && navigation.level !== 'peek') room = teacher ? <TeacherRoleJournals api={roleApi} revision={revision} /> : <StudentRoleJournals api={roleApi} revision={revision} selectedPeriod={journalPeriod} onPeriodChange={setJournalPeriod} selectedKey={detailKey} onOpenDetail={openDetail} onBackFromDetail={back} />;
  const title = settings ? 'Настройки' : section === 'directory' ? 'Места острова' : section === 'today' ? 'Сегодня' : selected?.title || (section === 'grades' && teacher ? 'Журналы' : '');
  const openLesson = (lesson: HarborLesson) => {
    if (lesson.date && day !== lesson.date) onDayChange(lesson.date);
    if (lesson.date && day !== lesson.date) {
      open('schedule');
      apply({ type: 'expand' });
      apply({ type: 'open-detail', detailKey: lesson.detailKey || '', detailContext: lesson.date });
    } else {
      open('schedule', lesson.detailKey);
    }
  };

  return <div className={embedded ? 'preview-runtime' : undefined}>
    {embedded ? <div className="preview-runtime-banner">Предпросмотр · {profile.value.user.display_name} · только чтение <button type="button" onClick={onLogout}>В админку</button></div> : null}
    <HarborShell world={world} identityKey={accountKey} locations={locations} active={selected?.id || null} title={title} level={navigation.level} settings={settings} directory={section === 'directory'}
      roomKey={[section, detailKey].filter(Boolean).join(':')} activeDay={formatDate(day, true)} lead={guide.lead} following={guide.following} nextLesson={openLesson}
      roleControl={roleControl} onDirectory={() => open('directory')} onBack={back} onClose={close} onToggle={toggle} peek={sectionSummary}
      bookNotice={<SourceNotice source={schedule} retry={onReload} />}>
      {room}{room && section !== 'profile' && !detailKey ? <button type="button" className="panel-refresh" onClick={onReload}><RefreshCw size={16} /> Обновить данные</button> : null}
    </HarborShell>
  </div>;
}



type EmbeddedPreviewConfig = { id: string; role: 'student' | 'teacher'; day: string; initData?: string; localAdmin?: boolean; revision?: number };

function initialDay() {
  if (typeof window === 'undefined') return null;
  const value = new URLSearchParams(window.location.search).get('date');
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) ? value : null;
}

export default function Home() {
  useTelegramLayout();
  const [embedded] = useState(() => typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('embeddedPreview'));
  const [config, setConfig] = useState<EmbeddedPreviewConfig | null>(null);
  const [state, setState] = useState<LoadState>('loading');
  const [accessError, setAccessError] = useState('');
  const [session, setSession] = useState<Session | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [desiredRole, setDesiredRole] = useState<CampusRole>(() => {
    const role = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('role');
    return role === 'admin' || role === 'teacher' ? role : 'student';
  });
  const [explicitDay, setExplicitDay] = useState(initialDay);
  const [clock, setClock] = useState(schoolClock);
  const [reload, setReload] = useState(0);
  const [readyRevision, setReadyRevision] = useState(0);
  const chosenDay = config?.day || explicitDay || clock.day;
  const actualRole = config?.role || session?.user.role;
  const refresh = useCallback(() => setReload(value => value + 1), []);

  useEffect(() => {
    if (!embedded) return;
    const receive = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== window.location.origin) return;
      const value = event.data;
      if (value?.type !== 'my-island:preview-config' || typeof value.id !== 'string' || !['student', 'teacher'].includes(value.role) || !/^\d{4}-\d{2}-\d{2}$/.test(value.day) || Number.isNaN(Date.parse(value.day))) return;
      const next = { id: value.id, role: value.role, day: value.day, initData: String(value.initData || ''), localAdmin: value.localAdmin === true, revision: Number(value.revision || 0) };
      activeRolePreviewId = next.id;
      previewInitData = next.initData;
      previewLocalAdmin = next.localAdmin;
      setState('approved');
      setAccessError('');
      setConfig(previous => previous && previous.id === next.id && previous.role === next.role && previous.day === next.day && previous.initData === next.initData && previous.localAdmin === next.localAdmin && previous.revision === next.revision ? previous : next);
    };
    window.addEventListener('message', receive);
    window.parent.postMessage({ type: 'my-island:preview-ready' }, window.location.origin);
    return () => {
      window.removeEventListener('message', receive);
      activeRolePreviewId = '';
      previewInitData = '';
      previewLocalAdmin = false;
    };
  }, [embedded]);

  useEffect(() => {
    if (embedded || signedOut) return;
    const controller = new AbortController();
    const authenticate = async () => {
      try {
        const telegram = await telegramInitData();
        if (controller.signal.aborted) return;
        if (telegram.kind !== 'ready') {
          setState(telegram.kind);
          setSession(null);
          return;
        }
        if (activeTelegramInitData && activeTelegramInitData !== telegram.value) {
          setSession(null);
          setState('loading');
        }
        activeTelegramInitData = telegram.value;
        const next = await api<Session>('/api/auth/session', {
          method: 'POST', body: JSON.stringify({ role: desiredRole, init_data: telegram.value || null }),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setSession(next);
        setAccessError('');
        setState(next.state === 'approved' ? 'approved' : next.state === 'revoked' ? 'revoked' : next.state === 'reopen_telegram' ? 'reopen_telegram' : 'needs_identity');
        setReadyRevision(reload);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && (error.kind === 'network_error' || (error.status || 0) >= 500)) {
          setState(previous => previous === 'approved' ? previous : 'network_error');
          setReadyRevision(reload);
          return;
        }
        setSession(null);
        setState(error instanceof ApiError && error.status === 403 ? 'needs_identity' : error instanceof ApiError ? error.kind : 'api_error');
      }
    };
    void authenticate();
    return () => controller.abort();
  }, [embedded, desiredRole, reload, signedOut]);

  useEffect(() => {
    const update = () => {
      const current = schoolClock();
      setClock(previous => previous.day === current.day && previous.minutes === current.minutes ? previous : current);
    };
    update();
    const timer = window.setInterval(update, 15000);
    let lastResume = Date.now();
    const resume = () => {
      if (document.visibilityState !== 'visible') return;
      update();
      if (Date.now() - lastResume > 4000) {
        lastResume = Date.now();
        refresh();
      }
    };
    const connect = () => {
      const app = window.Telegram?.WebApp;
      if (!app) return false;
      app.onEvent?.('activated', resume);
      detach = () => app.offEvent?.('activated', resume);
      return true;
    };
    let detach = () => {};
    const bridgeTimer = connect() ? undefined : window.setInterval(() => { if (connect()) window.clearInterval(bridgeTimer); }, 250);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(bridgeTimer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
      detach();
    };
  }, [refresh]);

  const onAccessError = useCallback((error: ApiError) => {
    if (embedded) {
      setAccessError(error.message);
      setState('api_error');
      window.parent.postMessage({ type: 'my-island:preview-error', message: error.message }, window.location.origin);
      return;
    }
    setSession(null);
    setState(error.status === 401 ? 'telegram_rejected' : 'unmapped_profile');
  }, [embedded]);

  const switchRole = (role: CampusRole) => {
    if (!session?.user.roles?.includes(role)) return;
    const url = new URL(window.location.href);
    url.searchParams.set('role', role);
    url.searchParams.delete('screen');
    window.history.replaceState({}, '', url);
    setState('loading');
    setDesiredRole(role);
  };

  const changeDay = (value: string) => {
    if (embedded) { window.parent.postMessage({ type: 'my-island:preview-date', day: value }, window.location.origin); return; }
    const url = new URL(window.location.href);
    if (value === clock.day) url.searchParams.delete('date');
    else url.searchParams.set('date', value);
    window.history.replaceState(window.history.state, '', url);
    setExplicitDay(value === clock.day ? null : value);
  };

  const leave = () => {
    if (embedded) { window.parent.postMessage({ type: 'my-island:preview-close' }, window.location.origin); return; }
    setSignedOut(true);
    setSession(null);
    setState('telegram_init_data_empty');
    setAccessError('Сессия завершена. Для входа откройте My Island снова.');
    const logout = window.sessionStorage.getItem('my_island_admin_session') ? api('/api/admin/auth/logout', { method: 'POST' }).catch(() => undefined) : Promise.resolve();
    window.sessionStorage.removeItem('my_island_admin_session');
    window.sessionStorage.removeItem('my_island_telegram_init_data');
    activeTelegramInitData = '';
    void logout.finally(() => window.Telegram?.WebApp?.close?.());
  };

  if (state === 'loading' || (embedded && !config)) return <main className="status-screen"><LoadingState label="Открываем остров…" /></main>;
  if (state !== 'approved') return <>{accessError ? <div className="campus-source-warning" role="alert">{accessError}</div> : null}<PendingState state={state} onRetry={signedOut ? () => window.location.reload() : embedded ? () => setState('approved') : refresh} botUsername={session?.bot_username} /></>;
  if (actualRole === 'admin' && session?.user.roles?.includes('admin')) return <ModernAdmin embeddedSession={session.user} onRoleChange={switchRole} />;
  if (actualRole !== 'teacher' && actualRole !== 'student') return <PendingState state="unmapped_profile" onRetry={refresh} />;
  const roleControl = !embedded && session ? <CampusRoleSwitch roles={session.user.roles || [session.user.role]} value={actualRole} onChange={switchRole} /> : undefined;
  const accountKey = config ? 'preview:' + config.id : 'account:' + session?.user.id;
  const identityKey = accountKey + ':' + (session?.user.identity_id || '') + ':' + actualRole;
  return <CampusRoleApp key={identityKey} identityKey={identityKey} accountKey={accountKey} role={actualRole} day={chosenDay} clock={clock} revision={embedded ? (config?.revision || 0) + reload : readyRevision}
    onDayChange={changeDay} onReload={refresh} onLogout={leave} onAccessError={onAccessError} roleControl={roleControl} embedded={embedded} />;
}


declare global {
  interface Window {
    Telegram?: {
      WebApp?: {
        initData?: string;
        close?: () => void;
        BackButton?: { show: () => void; hide: () => void; onClick: (callback: () => void) => void; offClick: (callback: () => void) => void };
        isVersionAtLeast?: (version: string) => boolean;
        ready?: () => void;
        expand?: () => void;
        viewportHeight?: number;
        viewportStableHeight?: number;
        isFullscreen?: boolean;
        safeAreaInset?: {
          top: number;
          right: number;
          bottom: number;
          left: number;
        };
        contentSafeAreaInset?: {
          top: number;
          right: number;
          bottom: number;
          left: number;
        };
        requestFullscreen?: () => void;
        disableVerticalSwipes?: () => void;
        enableVerticalSwipes?: () => void;
        onEvent?: (
          event: string,
          callback: (...args: unknown[]) => void,
        ) => void;
        offEvent?: (
          event: string,
          callback: (...args: unknown[]) => void,
        ) => void;
      };
    };
  }
}
