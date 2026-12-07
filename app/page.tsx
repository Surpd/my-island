'use client';

import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  BarChart3, BookOpen, CalendarDays, ChevronRight, CircleAlert, ExternalLink,
  FileText, Laptop, LoaderCircle, LockKeyhole, LogOut, Megaphone, RefreshCw, Settings, UserRound, Users, X,
} from 'lucide-react';
import { campusLessons, campusStudentDays, type CampusActivity, type CampusLesson } from '../components/campus-schedule';
import { CampusLessonDetail, CampusLessonRow, hasCampusLessonDetails } from '../components/campus-lesson';
import { shortWeekdayForDate } from '../components/schedule-weekdays';
import { formatLessonTime, formatLessonTimeRange } from '../components/lesson-time';
import { normalizeRoomDisplay } from '../components/schedule-rooms';
import { CampusRoleSwitch, CampusPeriod, dateISO, periodFor, useTelegramBack, type CampusRole } from '../components/campus-controls';
import { campusNavigationForContext, campusNavigationFromHistory, campusNavigationReducer, initialCampusNavigation, type CampusBuilding, type CampusNavigationAction, type CampusNavigationState } from '../components/campus-navigation';
import { HarborShell, type HarborLesson } from '../components/harbor-shell';
import { harborWorldForClass, type HarborBuilding, type HarborLocation } from '../components/harbor-map';
import { StudentRoleJournals, TeacherRoleJournals, type JournalView } from '../components/role-journals';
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
type Lesson = CampusLesson;
type StudentDayBlock = {
  lesson_date: string;
  kind: 'sdep';
  label: string;
  title: string;
  description: string;
};
type StudentScheduleItem = CampusActivity & {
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
  subject?: string | null;
  audience?: string | null;
  kind?: 'assignment' | 'material';
  materials?: Array<{ title?: string; url?: string; type?: string }>;
  link?: string | null;
  sync_state?: string | null;
};
type Coursework = { items: Homework[]; classroom_state?: string | null; last_synced_at?: string | null };

function homeworkKey(item: Homework) {
  return 'homework:' + (item.external_course_id || '') + ':' + item.external_coursework_id;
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
  const deadline = new AbortController();
  const abort = () => deadline.abort();
  const timer = window.setTimeout(abort, 12000);
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    const response = await fetch(API_BASE + path, { ...options, headers, credentials: 'include', signal: deadline.signal });
    const body = await response.json().catch(() => null) as { detail?: unknown } | null;
    if (deadline.signal.aborted) throw new DOMException('Запрос прерван', 'AbortError');
    if (!response.ok) throw new ApiError(
      response.status === 401 ? 'telegram_rejected' : 'api_error',
      typeof body?.detail === 'string' ? body.detail : 'Запрос не выполнен (' + response.status + ')',
      response.status,
    );
    if (body === null) throw new ApiError('api_error', 'Получен пустой ответ сервера');
    return body as T;
  } catch (error) {
    if (options.signal?.aborted || error instanceof ApiError) throw error;
    throw new ApiError('network_error', 'Сервис временно недоступен');
  } finally {
    window.clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}

const formatDate = (value: string, long = false) =>
  new Intl.DateTimeFormat(
    'ru-RU',
    long
      ? { weekday: 'long', day: 'numeric', month: 'long' }
      : { day: 'numeric', month: 'short' },
  ).format(new Date(`${value}T12:00:00`));
const fullLessonDate = (value: string) => new Intl.DateTimeFormat('ru-RU', { dateStyle: 'full' })
  .format(new Date(`${value}T12:00:00`));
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
function formatStudentLessonCount(count: number) {
  const lastTwo = count % 100;
  const last = count % 10;
  const noun = lastTwo >= 11 && lastTwo <= 14 ? 'занятий' : last === 1 ? 'занятие' : last >= 2 && last <= 4 ? 'занятия' : 'занятий';
  return `${count} ${noun}`;
}

function studentLessonTitle(item: StudentScheduleItem) {
  if (item.state === 'conflict') return item.conflict?.alternatives.map(alternative => alternative.title).join(' / ') || 'Расписание уточняется';
  return item.special_event?.title || item.canonical_title || 'Занятие';
}

function scheduleDetailKey(item: StudentScheduleItem) {
  return JSON.stringify(['lesson', item.date, item.lesson_id || [item.slot.start, item.slot.end, studentLessonTitle(item)], item.state,
    item.state === 'conflict' ? studentLessonTitle(item) : '']);
}

function studentLessonGroup(item: StudentScheduleItem) {
  return Array.isArray(item.group_context) ? item.group_context.join(' · ') : item.group_context;
}

function ScheduleItemRow({ item, onOpen }: { item: StudentScheduleItem; onOpen: (key: string) => void }) {
  if (item.state === 'no_lesson') return null;
  const notice = item.state === 'conflict' ? item.conflict?.label || 'Расписание уточняется' : undefined;
  return <CampusLessonRow activity={item} title={studentLessonTitle(item)} start={item.slot.start} end={item.slot.end} group={studentLessonGroup(item)} notice={notice} recordKey={scheduleDetailKey(item)}
    open={hasCampusLessonDetails(item, item.special_event?.metadata) ? () => onOpen(scheduleDetailKey(item)) : undefined} />;
}

function StudentSchedulePanel({ projection, selectedDay, onDayChange, detailKey, onOpenLesson, scheduleState }: { projection: StudentScheduleProjection; selectedDay: string; onDayChange: (day: string) => void; detailKey: string | null; onOpenLesson: (key: string) => void; scheduleState: string }) {
  const days = daysOfWeek(selectedDay);
  const day = projection.days.find((item) => item.date === selectedDay);
  const visibleItems = day?.items.filter((item) => item.state !== 'no_lesson' || item.no_lesson?.reason === 'break') || [];
  const hasLessons = day?.items.some((item) => item.state === 'lesson' || item.state === 'conflict' || item.state === 'special_event');
  const empty = scheduleMessage(scheduleState);
  const selectedDetail = projection.days.flatMap(item => item.items).find(entry => scheduleDetailKey(entry) === detailKey);
  if (selectedDetail) {
    const eventInfo = Object.values(selectedDetail.special_event?.metadata || {})
      .filter(value => typeof value === 'string' || typeof value === 'number').join(' · ');
    return <CampusLessonDetail activity={selectedDetail} title={studentLessonTitle(selectedDetail)} date={fullLessonDate(selectedDetail.date)}
      start={selectedDetail.slot.start} end={selectedDetail.slot.end} group={studentLessonGroup(selectedDetail)} notice={eventInfo} />;
  }
  return (
    <div className="section-panel campus-schedule-panel">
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
      {day?.mode === 'online' ? <div className="campus-day-mode online"><Laptop size={17} aria-hidden="true" /><strong>Дистанционный день</strong><span>Занятия вашего класса проходят дистанционно.</span></div> : null}
      {day?.mode === 'sdep' || day?.special?.kind === 'sdep' ? <div className="campus-day-mode sdep"><BookOpen size={17} aria-hidden="true" /><strong>SDEP</strong><span>Самостоятельная работа вашего класса по расписанию.</span></div> : null}
      {visibleItems.length ? <div className="student-schedule-stack">
        {visibleItems.map((item) => item.state === 'no_lesson'
          ? <div className="student-schedule-gap" key={`${item.date}-${item.slot.start}`}><span />Перерыв</div>
          : <ScheduleItemRow item={item} onOpen={onOpenLesson} key={scheduleDetailKey(item)} />)}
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
  return <div className="harbor-profile-summary">
    <h3 className="harbor-profile-name">{profile?.user.display_name || roleLabel}</h3>
    <p>{[roleLabel, profile?.user.class_name].filter(Boolean).join(' · ')}</p>
    {roleLabel === 'Ученик' && Boolean(profile?.groups?.length) && <details>
      <summary>Мои группы ({profile?.groups?.length})</summary>
      <ul>{profile?.groups?.map(group => <li key={group.id || group.name}>{campusGroupName(group.display_name || group.name, group.subject || 'Школьная группа')}</li>)}</ul>
    </details>}
  </div>;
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
  if (state === 'publication_withdrawn') return { code: 'unpublished', title: 'Публикация отозвана', detail: 'Расписание за эту неделю появится после новой публикации.' };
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
    // Following a link in a lesson keeps the original lesson in browser and Telegram history.
    const replace = Boolean(previous.building) && !detailKey && building !== 'directory';
    next.historyDepth = previous.historyDepth + (replace ? 0 : 1);
    write(next, replace);
    if (detailKey) {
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

function teacherLessonKey(lesson: Lesson) {
  return JSON.stringify(['teacher-lesson', lesson.lesson_date,
    lesson.lesson_id || [lesson.start_time, lesson.end_time, lesson.subject, [...(lesson.audience_group_ids || [])].sort()]]);
}

function lessonPlace(activity: CampusActivity) {
  if (activity.delivery_mode === 'online') return 'Онлайн';
  return normalizeRoomDisplay(activity.room) || activity.place
    || (activity.activity_format === 'independent_practice' ? 'Практикум' : 'Место уточняется');
}

function handbookLessons(studentSchedule: StudentScheduleDay[], teachers: Lesson[], day: string, clock: ReturnType<typeof schoolClock>, mode: DayMode | undefined, source: LoadResult<SchoolSchedule>): { lead: HarborLesson; following: HarborLesson[] } {
  const entries = [
    ...studentSchedule.flatMap(entry => entry.items.flatMap(item => item.state === 'no_lesson' ? [] : [{
      detailKey: hasCampusLessonDetails(item, item.special_event?.metadata) ? scheduleDetailKey(item) : undefined, date: item.date, start: item.slot.start, end: item.slot.end,
      name: item.state === 'conflict' ? item.conflict?.alternatives.map(row => row.title).join(' / ') || 'Расписание уточняется' :
        item.state === 'special_event' ? item.special_event?.title || 'Событие' : item.canonical_title || 'Занятие',
      place: lessonPlace(item),
      context: [item.activity_format === 'independent_practice' ? item.responsible_teacher : item.teacher,
        Array.isArray(item.group_context) ? item.group_context.join(' · ') : item.group_context].filter(Boolean).join(' · '),
    }])),
    ...teachers.map(item => ({
      detailKey: hasCampusLessonDetails(item) ? teacherLessonKey(item) : undefined, date: item.lesson_date, start: item.start_time, end: item.end_time,
      name: item.subject, place: lessonPlace(item),
      context: [item.class_name, item.audience].filter(Boolean).join(' · ') || undefined,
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
  return { lead: { label: 'Расписание', name: entries.some(item => item.date === day) ? 'Учебный день закончен' : 'Ближайших занятий нет', place: mode?.mode === 'online' ? [mode.class_name, 'Дистанционный день'].filter(Boolean).join(' · ') : undefined }, following: [] };
}

function TeacherSchedule({ schedule, dayModes, selectedDay, onDayChange, detailKey, onOpenLesson, scheduleState, groups, onOpenGroup }: {
  schedule: Lesson[]; dayModes: DayMode[]; selectedDay: string; onDayChange: (day: string) => void;
  detailKey: string | null; onOpenLesson: (key: string) => void; scheduleState: string;
  groups: Group[]; onOpenGroup: (group: Group) => void;
}) {
  const detail = schedule.find(entry => teacherLessonKey(entry) === detailKey);
  if (detail) {
    const linkedGroups = groups.filter(group => detail.audience_group_ids?.includes(String(group.id)));
    return <CampusLessonDetail activity={detail} title={detail.subject} date={fullLessonDate(detail.lesson_date)}
      start={detail.start_time} end={detail.end_time} group={detail.audience}
      actions={linkedGroups.length ? linkedGroups.map(group => <button type="button" key={group.id} onClick={() => onOpenGroup(group)}>
        <Users size={16} aria-hidden="true" />Открыть группу «{campusGroupName(group.display_name || group.name, 'Школьная группа')}»
      </button>) : undefined} />;
  }
  const selected = schedule.filter(entry => entry.lesson_date === selectedDay).sort((a, b) => a.start_time.localeCompare(b.start_time));
  const modes = [...new Map(dayModes.filter(item => item.date === selectedDay).map(item => [item.mode + ':' + (item.class_name || ''), item])).values()];
  const empty = scheduleMessage(scheduleState);
  return <div className="section-panel campus-schedule-panel">
    <div className="day-picker">{daysOfWeek(selectedDay).map(day => <button type="button" key={day} className={day === selectedDay ? 'is-active' : ''} aria-pressed={day === selectedDay} aria-label={formatDate(day, true)} onClick={() => onDayChange(day)}><small>{shortWeekdayForDate(day)}</small><strong>{day.slice(8)}</strong></button>)}</div>
    <div className="panel-date"><strong>{formatDate(selectedDay, true)}</strong><span>{empty.code === 'empty' ? formatStudentLessonCount(selected.length) : empty.title}</span></div>
    {modes.map(item => <div key={item.mode + ':' + item.class_name} className={'campus-day-mode ' + item.mode}>
      {item.mode === 'sdep' ? <BookOpen size={17} aria-hidden="true" /> : <Laptop size={17} aria-hidden="true" />}
      <strong>{item.mode === 'sdep' ? 'SDEP' : 'Дистанционный день'}</strong>
      <span>{item.mode === 'sdep' ? 'Самостоятельная работа по расписанию' : 'Занятия проходят дистанционно'}{item.class_name ? ' · ' + item.class_name : ''}</span>
    </div>)}
    {selected.length ? <div className="lesson-stack">{selected.map(entry => <CampusLessonRow activity={entry} title={entry.subject} start={entry.start_time}
      end={entry.end_time} group={entry.audience} key={teacherLessonKey(entry)} recordKey={teacherLessonKey(entry)}
      open={hasCampusLessonDetails(entry, groups.some(group => entry.audience_group_ids?.includes(String(group.id))))
        ? () => onOpenLesson(teacherLessonKey(entry)) : undefined} />)}</div>
      : !modes.length ? <EmptyState icon={CalendarDays} title={empty.title} detail={empty.detail} /> : null}
  </div>;
}




function HomeworkRoom({ items, detailKey, open, filter, setFilter, state, subjectFilter, setSubjectFilter, dueFilter, setDueFilter }: { items: Homework[]; detailKey: string | null; open: (key: string) => void; filter: string; setFilter: (value: string) => void; state?: string | null; subjectFilter: string; setSubjectFilter: (value: string) => void; dueFilter: string; setDueFilter: (value: string) => void }) {
  const [now, setNow] = useState(0);
  useEffect(() => {
    const timer = window.setTimeout(() => setNow(Date.now()), 0);
    return () => window.clearTimeout(timer);
  }, []);
  const selected = items.find(item => homeworkKey(item) === detailKey);
  const stale = state === 'error' || state === 'partial_error';
  if (selected) return <div className="harbor-entry-detail"><h3>{selected.title}</h3>{stale ? <output>Данные могут быть устаревшими.</output> : null}<p>{[selected.course_title, selected.subject, selected.audience, formatDue(selected.due_at)].filter(Boolean).join(' · ')}</p>
    {selected.description ? <p>{selected.description}</p> : null}
    {selected.materials?.length ? <div className="campus-classroom-materials"><strong>Материалы</strong>{selected.materials.map((material, index) => /^https:\/\//i.test(material.url || '') ? <a key={`${selected.external_coursework_id}:${index}`} href={material.url} target="_blank" rel="noreferrer" referrerPolicy="no-referrer"><FileText size={15} />{material.title || material.type || 'Открыть материал'}<ExternalLink size={13} /></a> : null)}</div> : null}
    {(selected.alternate_link || selected.link) && /^https:\/\//i.test(selected.alternate_link || selected.link || '') ? <a href={selected.alternate_link || selected.link || undefined} target="_blank" rel="noreferrer" referrerPolicy="no-referrer">Открыть в Classroom <ExternalLink size={15} /></a> : null}
  </div>;
  const subjects = [...new Set(items.map(item => item.subject).filter((value): value is string => Boolean(value)))].sort((a, b) => a.localeCompare(b, 'ru'));
  const visible = items.filter(item => {
    const textMatch = (item.title + ' ' + (item.course_title || '') + ' ' + (item.subject || '')).toLocaleLowerCase('ru').includes(filter.toLocaleLowerCase('ru'));
    const due = item.due_at ? new Date(item.due_at).getTime() : null;
    return textMatch && (subjectFilter === 'all' || item.subject === subjectFilter) &&
      (dueFilter === 'all' || (dueFilter === 'no_due' ? due === null : due !== null && (dueFilter === 'past' ? due < now : due >= now)));
  });
  const bySubject = new Map<string, Homework[]>();
  for (const item of [...visible].sort((a, b) => (a.due_at || '￿').localeCompare(b.due_at || '￿'))) {
    const subject = item.subject || item.course_title || 'Другие предметы';
    const group = bySubject.get(subject) || [];
    group.push(item);
    bySubject.set(subject, group);
  }
  return <>
    {stale && items.length ? <output className="campus-classroom-stale">Не все курсы удалось обновить. Показаны последние доступные задания.</output> : null}
    {items.length ? <div className="campus-classroom-filters"><input className="harbor-filter" aria-label="Поиск задания" placeholder="Поиск задания" type="search" value={filter} onChange={event => setFilter(event.target.value)} /><label>Предмет<select aria-label="Фильтр по предмету" value={subjectFilter} onChange={event => setSubjectFilter(event.target.value)}><option value="all">Все предметы</option>{subjects.map(subject => <option key={subject} value={subject}>{subject}</option>)}</select></label><label>Срок<select aria-label="Фильтр по сроку" value={dueFilter} onChange={event => setDueFilter(event.target.value)}><option value="all">Любой срок</option><option value="upcoming">Предстоящие</option><option value="past">Прошедшие</option><option value="no_due">Без срока</option></select></label></div> : null}
    {bySubject.size ? <div className="campus-classroom-subjects">{[...bySubject].map(([subject, group]) => (
      <section key={subject}>
        <h3>{subject}</h3>
        <div className="harbor-entry-list">{group.map(item => (
          <button type="button" key={homeworkKey(item)} data-harbor-record={homeworkKey(item)} onClick={() => open(homeworkKey(item))}>
            <span><strong>{item.title}</strong><small>{[item.course_title === subject ? null : item.course_title,
              item.kind === 'material' ? 'Материал' : (formatDue(item.due_at) || 'Без срока')].filter(Boolean).join(' · ')}</small></span>
            <ChevronRight size={17} aria-hidden="true" />
          </button>
        ))}</div>
      </section>
    ))}</div> : <EmptyState icon={BookOpen} title={items.length ? 'Задания не найдены' : state === 'not_connected' ? 'Classroom не подключён' : state === 'unmapped' ? 'Курсы ещё не сопоставлены' : state === 'error' || state === 'partial_error' ? 'Не удалось обновить задания' : state === 'access_lost' ? 'Доступ к курсу утрачен' : state === 'not_synced' ? 'Синхронизация ещё не выполнялась' : 'Нет опубликованных заданий'} detail={items.length ? 'Измените поисковый запрос.' : state === 'not_connected' ? 'Обратитесь к администратору школы.' : state === 'unmapped' ? 'Задания появятся после того, как администратор подтвердит аудитории курсов.' : state === 'error' || state === 'partial_error' ? 'Попробуйте обновить данные позже.' : state === 'access_lost' ? 'Сообщите администратору школы.' : state === 'not_synced' ? 'Данные появятся после первой синхронизации Classroom.' : 'Для ваших подтверждённых аудиторий заданий и материалов пока нет.'} />}
  </>;
}

function InformationRoom({ items, detailKey, open }: { items: Information[]; detailKey: string | null; open: (key: string) => void }) {
  const newsKey = (item: Information, index: number) => 'news:' + (item.id || index);
  const selected = items.find((item, index) => newsKey(item, index) === detailKey);
  if (selected) return <div className="harbor-entry-detail"><h3>{selected.title}</h3><p>{selected.body || selected.content}</p>{selected.author_name ? <small>{selected.author_name}</small> : null}</div>;
  return items.length ? <div className="harbor-entry-list">{items.map((item, index) => <button type="button" key={newsKey(item, index)} data-harbor-record={newsKey(item, index)} onClick={() => open(newsKey(item, index))}><span><strong>{item.title}</strong><small>{[item.pinned ? 'Закреплено' : '', item.author_name].filter(Boolean).join(' · ')}</small></span><ChevronRight size={17} aria-hidden="true" /></button>)}</div> :
    <EmptyState icon={Megaphone} title="Новых сообщений нет" detail="Здесь появятся объявления для вашей аудитории." />;
}

function campusGroupName(name: string, fallback = '') {
  const math = /^grade(\d+)-math-([a-z])$/i.exec(name);
  if (math) return math[1] + ' класс · Математика · группа ' + math[2].toUpperCase();
  return /^(grade\d+[:_-]|english:)/i.test(name) ? fallback || 'Школьная группа' : name || fallback;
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
  const groupName = (group: Group) => campusGroupName(group.display_name || group.name, [group.base_class_name, group.subject, group.subject_subgroup].filter(Boolean).join(' · ') || 'Школьная группа');
  const visibleGroups = groups.filter(group => (groupName(group) + ' ' + (group.subject || '')).toLocaleLowerCase('ru').includes(search.toLocaleLowerCase('ru')));
  const studentKey = (student: Record<string, unknown>, index: number) => 'group:' + selectedId + ':student:' + (displayValue(student.id) || String(index));
  const workKey = (work: Record<string, unknown>, index: number) => 'group:' + selectedId + ':work:' + (displayValue(work.id) || String(index));
  const student = detail?.students.find((item, index) => studentKey(item, index) === detailKey);
  const work = detail?.assessments.find((item, index) => workKey(item, index) === detailKey);
  if (!selected) return <>{groups.length ? <input className="harbor-filter" type="search" aria-label="Поиск группы" placeholder="Поиск группы" value={search} onChange={event => setSearch(event.target.value)} /> : null}
    {visibleGroups.length ? <div className="harbor-entry-list">{visibleGroups.map(group => <button type="button" key={group.id} data-harbor-record={'group:' + group.id} onClick={() => open('group:' + group.id)}><span><strong>{groupName(group)}</strong><small>{[group.subject || humanGroupType(group.group_type), group.student_count != null ? group.student_count + ' учеников' : ''].filter(Boolean).join(' · ')}</small></span><ChevronRight size={17} /></button>)}</div> : <EmptyState icon={Users} title={groups.length ? 'Группы не найдены' : 'Нет назначенных групп'} detail={groups.length ? 'Измените поисковый запрос.' : 'Группы появятся после назначения школой.'} />}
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
      {detail.students.length ? detail.students.map((item, index) => <button type="button" key={studentKey(item, index)} data-harbor-record={studentKey(item, index)} onClick={() => open(studentKey(item, index))}><span><strong>{displayValue(item.display_name)}</strong><small>{displayValue(item.class_name)}</small></span><ChevronRight size={17} /></button>) : <p>Подтверждённого состава нет.</p>}
    </div> : tab === 'journal' ? <div className="harbor-entry-list">
      {detail.assessments.length ? detail.assessments.map((item, index) => <button type="button" key={workKey(item, index)} data-harbor-record={workKey(item, index)} onClick={() => open(workKey(item, index))}><span><strong>{displayValue(item.title)}</strong><small>{displayValue(item.date)}</small></span><ChevronRight size={17} /></button>) : <p>Подключённых работ нет.</p>}
    </div> : tab === 'analytics' ? <dl className="harbor-group-metrics">
      <div><dt>Результатов</dt><dd>{displayValue(detail.analytics.result_count, '—')}</dd></div>
      <div><dt>Числовых результатов</dt><dd>{displayValue(detail.analytics.numeric_count, '—')}</dd></div>
    </dl> : <>
      <p>{detail.students.length} учеников · {detail.assessments.length} работ</p>
      {courses.filter(course => String(course.group_id) === selectedId).map((item, index) => <p key={index}>{campusGroupName(displayValue(item.title), 'Курс Classroom')}</p>)}
    </> : null}
  </div>;
}

type TeacherWorkspace = {
  tab: 'groups' | 'journals';
  view: JournalView;
  sourceKeys: Partial<Record<JournalView, string>>;
};

function readTeacherWorkspace(key: string): TeacherWorkspace {
  const fallback: TeacherWorkspace = { tab: 'groups', view: 'current', sourceKeys: {} };
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(key) || 'null') as Partial<TeacherWorkspace> | null;
    if (!saved) return fallback;
    const sourceKeys: Partial<Record<JournalView, string>> = {};
    for (const view of ['current', 'archived', 'all'] as const) {
      const value = saved.sourceKeys?.[view];
      if (typeof value === 'string' && value.length <= 256) sourceKeys[view] = value;
    }
    return { tab: saved.tab === 'journals' ? 'journals' : 'groups',
      view: saved.view === 'archived' || saved.view === 'all' ? saved.view : 'current', sourceKeys };
  } catch {
    return fallback;
  }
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
  const [homeworkSubjectFilter, setHomeworkSubjectFilter] = useState('all');
  const [homeworkDueFilter, setHomeworkDueFilter] = useState('all');
  const [groupFilter, setGroupFilter] = useState('');
  const [groupTabsState, setGroupTabs] = useState<Record<string, GroupTab>>({});
  const [journalPeriod, setJournalPeriod] = useState('current');
  const teacherWorkspaceKey = 'my-island:teacher-journals:' + identityKey;
  const [teacherWorkspace, setTeacherWorkspace] = useState(() => readTeacherWorkspace(teacherWorkspaceKey));
  const teacherWorkTab = teacherWorkspace.tab;
  function saveTeacherWorkspace(next: TeacherWorkspace) {
    setTeacherWorkspace(next);
    try { window.sessionStorage.setItem(teacherWorkspaceKey, JSON.stringify(next)); } catch { /* Keep this selection in memory. */ }
  }
  const setTeacherWorkTab = (tab: TeacherWorkspace['tab']) => saveTeacherWorkspace({ ...teacherWorkspace, tab });
  const teacherJournalKey = teacherWorkspace.sourceKeys[teacherWorkspace.view] || '';
  const [dismissedWarnings, setDismissedWarnings] = useState<string[]>([]);
  const profile = useCampusRequest<Profile>('/api/' + role + '/profile', revision, onAccessError);
  const schedule = useCampusRequest<SchoolSchedule>('/api/' + role + '/schedule?start_day=' + period.start + '&end_day=' + period.end, revision, onAccessError);
  const studentToday = useCampusRequest<StudentToday>(teacher ? null : '/api/student/today?day=' + clock.day + '&summary_only=true', revision, onAccessError);
  const teacherHome = useCampusRequest<TeacherHome>(teacher ? '/api/teacher/home?day=' + clock.day + '&summary_only=true' : null, revision, onAccessError);
  const homework = useCampusRequest<Coursework>(!teacher && navigation.building === 'homework' ? '/api/student/homework' : null, revision, onAccessError);
  const teacherClassroom = useCampusRequest<Coursework>(teacher && navigation.building === 'courses' ? '/api/teacher/classroom/items' : null, revision, onAccessError);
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
  const hasPublishedSchedule = scheduleMessage(schedule.value?.state || '').code === 'empty';
  const scheduleDays = (value?: SchoolSchedule): StudentScheduleDay[] => teacher || scheduleMessage(value?.state || '').code !== 'empty'
    ? [] : Array.isArray(value?.days) ? value.days : campusStudentDays(value?.items || [], value?.day_modes);
  const studentDays = scheduleDays(schedule.value);
  const teacherLessons = teacher && hasPublishedSchedule ? campusLessons(schedule.value?.items) : [];
  const modes = hasPublishedSchedule ? schedule.value?.day_modes || [] : [];
  const matchingMode = modes.find(item => item.date === day && item.mode === 'sdep') || modes.find(item => item.date === day);
  const studentMode = studentDays.find(item => item.date === day);
  const currentGuide = handbookLessons(studentDays, teacherLessons, day, clock, matchingMode || (studentMode?.special?.kind === 'sdep' ? { date: day, mode: 'sdep' } : undefined), schedule);

  const followingMonday = new Date(period.end + 'T12:00:00');
  followingMonday.setDate(followingMonday.getDate() + 1);
  const nextWeek = periodFor(dateISO(followingMonday));
  const lookAhead = !embedded && day === clock.day && schedule.status === 'ready' && Boolean(schedule.value)
    && scheduleMessage(schedule.value?.state || '').code === 'empty' && !currentGuide.lead.date;
  const upcoming = useCampusRequest<SchoolSchedule>(lookAhead ? '/api/' + role + '/schedule?start_day=' + nextWeek.start + '&end_day=' + nextWeek.end : null, revision, onAccessError);
  const futureGuide = upcoming.value ? handbookLessons(scheduleDays(upcoming.value), teacher ? campusLessons(upcoming.value.items) : [], day, clock, undefined, upcoming) : null;
  const guide = futureGuide?.lead.date && matchingMode?.mode !== 'sdep' ? futureGuide : currentGuide;

  if (!profile.value) return profile.status === 'failed' ? <PendingState state="network_error" onRetry={onReload} /> : <main className="status-screen"><LoadingState label="Загружаем профиль…" /></main>;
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
    { id: 'results', building: teacher ? 'courses' : 'grades', title: teacher ? 'Задания и материалы' : 'Оценки', label: teacher ? 'Задания' : undefined, icon: teacher ? BookOpen : BarChart3 },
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
  const teacherJournalOpen = teacher && (section === 'grades' || section === 'groups' && teacherWorkTab === 'journals');
  const scrollRoomKey = [section, detailKey, section === 'schedule' || section === 'today' ? day : null,
    section === 'grades' && !teacher ? journalPeriod : null, section === 'groups' ? teacherWorkTab : null,
  ].filter(Boolean).join(':');
  const teacherScrollKey = JSON.stringify([teacherWorkspace.view, teacherJournalKey]);
  const teacherJournals = <TeacherRoleJournals api={roleApi} revision={revision} view={teacherWorkspace.view} selectedKey={teacherJournalKey}
    onViewChange={view => saveTeacherWorkspace({ ...teacherWorkspace, view })}
    onSourceChange={key => saveTeacherWorkspace({ ...teacherWorkspace, sourceKeys: { ...teacherWorkspace.sourceKeys, [teacherWorkspace.view]: key } })} />;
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
    {schedule.value ? teacher ? <TeacherSchedule schedule={teacherLessons} dayModes={modes} groups={assignments} onOpenGroup={group => { setTeacherWorkTab('groups'); open('groups', 'group:' + group.id); }} selectedDay={day} onDayChange={onDayChange} detailKey={detailKey} onOpenLesson={openDetail} scheduleState={scheduleState} /> :
      <StudentSchedulePanel projection={{ ...schedule.value, days: studentDays }} selectedDay={day} onDayChange={onDayChange} detailKey={detailKey} onOpenLesson={openDetail} scheduleState={scheduleState} /> : null}
  </>;
  let room: React.ReactNode;
  if (section === 'schedule' || section === 'today') room = dayPanel;
  if (section === 'profile') room = profileRoom;
  if (section === 'homework' && !teacher) room = <><SourceNotice source={homework} retry={onReload} />{homework.value ? <HomeworkRoom items={homeworkItems} state={homework.value.classroom_state} detailKey={detailKey} open={openDetail} filter={homeworkFilter} setFilter={setHomeworkFilter} subjectFilter={homeworkSubjectFilter} setSubjectFilter={setHomeworkSubjectFilter} dueFilter={homeworkDueFilter} setDueFilter={setHomeworkDueFilter} /> : null}</>;
  if (section === 'information') room = <><SourceNotice source={teacher ? teacherHome : studentToday} retry={onReload} />{teacherHome.value || studentToday.value ? <InformationRoom items={information} detailKey={detailKey} open={openDetail} /> : null}</>;
  if (section === 'groups' || section === 'homeroom') room = <>
    {section === 'groups' && !detailKey ? <div className="subtabs harbor-teacher-work-tabs" data-harbor-scroll-header>{(['groups', 'journals'] as const).map(tab => <button key={tab} type="button" aria-pressed={teacherWorkTab === tab} className={teacherWorkTab === tab ? 'is-active' : ''} onClick={() => setTeacherWorkTab(tab)}>{tab === 'groups' ? 'Мои группы' : 'Журналы'}</button>)}</div> : null}
    {section === 'groups' && teacherWorkTab === 'journals' ? teacherJournals : <>
    <SourceNotice source={teacherHome} retry={onReload} />{teacherHome.value ? <GroupRoom groups={section === 'homeroom' ? confirmedHomeroom : assignments} courses={[]} detailKey={detailKey} teachingRevision={revision} tabs={groupTabsState} onTabChange={(group, tab) => setGroupTabs(previous => ({ ...previous, [group]: tab }))} search={groupFilter} setSearch={setGroupFilter} open={openDetail} onAccessError={onAccessError} retry={onReload} /> : null}</>}
  </>;
  if (section === 'courses' && teacher) room = <><SourceNotice source={teacherClassroom} retry={onReload} />{teacherClassroom.value ? <HomeworkRoom items={teacherClassroom.value.items || []} state={teacherClassroom.value.classroom_state} detailKey={detailKey} open={openDetail} filter={homeworkFilter} setFilter={setHomeworkFilter} subjectFilter={homeworkSubjectFilter} setSubjectFilter={setHomeworkSubjectFilter} dueFilter={homeworkDueFilter} setDueFilter={setHomeworkDueFilter} /> : null}</>;
  if (section === 'grades') room = teacher ? teacherJournals : <StudentRoleJournals api={roleApi} revision={revision} selectedPeriod={journalPeriod} onPeriodChange={setJournalPeriod} selectedKey={detailKey} onOpenDetail={openDetail} onBackFromDetail={back} />;
  const title = settings ? 'Настройки' : section === 'directory' ? 'Места острова' : section === 'today' ? 'Сегодня' : selected?.title || (section === 'grades' && teacher ? 'Журналы' : '');
  const openLesson = (lesson: HarborLesson) => {
    if (lesson.date && day !== lesson.date) onDayChange(lesson.date);
    if (lesson.date && day !== lesson.date) {
      open('schedule');
      if (lesson.detailKey) apply({ type: 'open-detail', detailKey: lesson.detailKey, detailContext: lesson.date });
    } else {
      open('schedule', lesson.detailKey);
    }
  };

  return <div className={embedded ? 'preview-runtime' : undefined}>
    {embedded ? <div className="preview-runtime-banner">Предпросмотр · {profile.value.user.display_name} · только чтение <button type="button" onClick={onLogout}>В админку</button></div> : null}
    <HarborShell telegramChrome={!embedded} world={world} identityKey={accountKey} locations={locations} active={selected?.id || null} title={title} level={navigation.level} expanded={navigation.level === 'expanded' || (navigation.level === 'detail' && !navigation.inlineDetail)} settings={settings} directory={section === 'directory'}
      roomKey={teacherJournalOpen ? 'teacher-journal:' + teacherScrollKey : scrollRoomKey}
      persistentScrollKey={teacherJournalOpen ? teacherWorkspaceKey + ':scroll:' + teacherScrollKey : undefined} activeDay={formatDate(day, true)} lead={guide.lead} following={guide.following} nextLesson={openLesson}
      roleControl={roleControl} onDirectory={() => open('directory')} onBack={back} onClose={close} onToggle={toggle}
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
        headerColor?: string;
        backgroundColor?: string;
        bottomBarColor?: string;
        setHeaderColor?: (color: string) => void;
        setBackgroundColor?: (color: string) => void;
        setBottomBarColor?: (color: string) => void;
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
