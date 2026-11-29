'use client';

import type { MouseEvent, ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { journalPeriodNameWithNumber } from './student-journal-view';

export type TodayApi = <T>(path: string, init?: RequestInit) => Promise<T>;
export type TodayNavigate = (href: string) => void;
export type Source<T> = { data?: T; error?: unknown; loading: boolean };
export type Publication = {
  week_start: string; published: boolean; origin: string; coverage: string;
  effective_week_id: string | null; revision?: number | string | null;
};
type Named = { id: string; name?: string | null };
type Interval = { day: string; start: string; end: string };
export type Lesson = {
  id: string; activity?: string | null; start: string; end: string; room?: string | null;
  groups: Named[]; teachers: Named[]; previous_teachers?: Named[]; responsible_teachers?: Named[];
  teacher_ids: string[]; responsible_teacher_ids: string[]; block_keys: string[]; group_ids: string[];
  grade_scope?: string | null; delivery_mode: string; change: string; changes?: string[];
  href: string; previous_interval?: Interval; replacement_interval?: Interval;
};
export type DayAlert = {
  id: string; code: string; resource?: string; occurrence_ids?: string[];
  lesson_id?: string; activity?: string | null; start?: string; end?: string; reasons?: string[]; href: string;
};
export type DayReport = {
  day: string; timezone: string; publication: Publication; status: string; scheduled_count: number | null;
  items: Lesson[]; alerts: DayAlert[]; rooms: { catalog_coverage: string; occupied: string[] };
};
export type PersonalReport = {
  state?: string; publications?: Publication[];
  items: Array<{
    activity?: string | null; start_time?: string | null; end_time?: string | null;
    room?: string | null; delivery_mode?: string; audiences?: string[]; audience_group_ids?: string[]; teacher_names?: string[];
    physical_presence?: boolean; responsible_teachers?: string[];
    provenance?: { block_key?: string };
  }>;
};
type Draft = {
  id: string; name: string; revision: number; readiness: string; href: string;
  deferred_count?: number; blockers?: Array<{ code?: string; message?: string; lesson_id?: string }>;
};
export type DraftReport = { week_start: string; items: Draft[] };
type WorkloadRow = {
  teacher_id?: string; teacher_name?: string; group_id?: string; group_name?: string;
  scheduled_minutes?: number | null; observed_scheduled_minutes?: number | null;
  comparison?: { scheduled_minutes_delta: number | null; change_count: number; baseline_coverage: string };
};
export type LoadReport = {
  start_day: string; end_day: string; status: string; coverage_status?: string;
  scheduled_person_minutes?: number | null; observed_scheduled_person_minutes?: number | null;
  teachers?: WorkloadRow[]; groups?: WorkloadRow[];
  coverage: { published_weeks?: number; weeks: unknown[] };
};
type Journal = {
  id: string; subject: string | null; grade: number | null; academic_year: string | null; term_number: number | null;
  snapshot_state: 'current' | 'last_success' | 'unavailable'; last_synced_at: string | null;
  last_error_code: string | null; eligible_cells: number | null; numeric_results: number | null;
  status_only: number | null; empty_cells: number | null; confirmed_debt_rows?: number | null;
  unlinked_individual_rows?: number | null;
};
export type JournalReport = { source_count: number; items: Journal[] };

const weekdayFormat = new Intl.DateTimeFormat('ru-RU', {weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC'});
const dateFormat = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short', timeZone: 'UTC'});
const timestamp = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow'});
export const dayText = (day: string, weekday = false) => (weekday ? weekdayFormat : dateFormat).format(new Date(day + 'T12:00:00Z'));
const syncedText = (value: string) => timestamp.format(new Date(value));

export function Link({ href, navigate, children, quiet = false }: { href: string; navigate: TodayNavigate; children: ReactNode; quiet?: boolean }) {
  function follow(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(href);
  }
  return <a className={quiet ? 'today-link today-link--quiet' : 'today-link'} href={href} onClick={follow}>{children}</a>;
}

export function SourceView<T>({ source, retry, label, children }: {
  source: Source<T>; retry?: () => void; label: string; children: (data: T) => ReactNode;
}) {
  return <>
    {source.data !== undefined ? children(source.data) : null}
    {source.loading && <output className="today-note">{source.data !== undefined ? 'Обновляем…' : 'Загружаем…'}</output>}
    {Boolean(source.error) && <div className="today-source-error">
      <output>{label}{source.data !== undefined && ' Показаны данные последней загрузки.'}</output>
      {retry && <button className="today-link" onClick={retry}>Повторить</button>}
    </div>}
  </>;
}

export function dayRecordPath(href: string, returnTo: string) {
  const url = new URL(href, 'https://my-island.invalid');
  url.searchParams.set('return_to', returnTo);
  return '/admin/operations/day?' + url.searchParams.toString();
}

export function analyticsPath(report: 'teachers' | 'classes' | 'journals', sourceHref = '', extra: Record<string, string> = {}) {
  const query = new URLSearchParams(sourceHref.split('?')[1] || '');
  query.delete('compact');
  query.set('report', report);
  for (const [key, value] of Object.entries(extra)) query.set(key, value);
  return '/admin/analytics?' + query.toString();
}

export function publishedPath(publication: Publication, day?: string, block?: string, returnTo?: string) {
  const params = new URLSearchParams({week_start: publication.week_start});
  if (publication.effective_week_id) params.set('edition', publication.effective_week_id);
  if (day) params.set('day', day);
  if (block) params.set('block', block);
  if (returnTo) params.set('return_to', returnTo);
  return '/admin/schedule/published?' + params.toString();
}

const changes: Record<string, string> = {
  moved: 'Перенос', teacher_replaced: 'Замена преподавателя', cancelled: 'Отмена',
  added: 'Добавление', changed: 'Изменение занятия', unmatched: 'Изменение без исходной записи',
};
const reasons: Record<string, string> = {
  deferred_lesson: 'Отложенное занятие', no_published_week: 'Нет опубликованной недели',
  broken_head: 'Опубликованная редакция недоступна', teacher_overlap: 'Пересечение у преподавателя',
  room_overlap: 'Пересечение в кабинете', review_required: 'Требуется проверка',
  audience_unresolved: 'Требуется уточнить состав группы', missing_teacher: 'Требуется назначить преподавателя',
  missing_room: 'Требуется указать кабинет', teacher_conflict: 'Проверьте пересечение у преподавателя',
  room_conflict: 'Проверьте пересечение в кабинете', student_conflict: 'Проверьте пересечение у учеников',
  TEACHER_OVERLAP: 'Пересечение у преподавателя', ROOM_OVERLAP: 'Пересечение в кабинете',
  STUDENT_OVERLAP: 'Пересечение у учеников',
};
const reasonLabel = (code?: string) => (code && reasons[code]) || 'Требуется проверка записи';
const clock = (time?: string | null) => time && /^\d{1,2}:\d{2}/.test(time) ? time.slice(0, 5).padStart(5, '0') : '';
const intervalText = (start?: string | null, end?: string | null) => [clock(start), clock(end)].filter(Boolean).join('–') || 'Время не указано';
const named = (values?: Named[]) => values?.map(value => value.name).filter(Boolean).join(', ') || '';

export function changeText(lesson: Lesson) {
  const details = (lesson.changes || [lesson.change]).map(change => changes[change]).filter(Boolean);
  const previous = lesson.previous_interval;
  const replacement = lesson.replacement_interval;
  if (previous) details.push(`было ${dayText(previous.day)} · ${intervalText(previous.start, previous.end)}`);
  if (replacement) details.push(`перенесено на ${dayText(replacement.day)} · ${intervalText(replacement.start, replacement.end)}`);
  if (named(lesson.previous_teachers)) details.push(`было ${named(lesson.previous_teachers)}`);
  return details.join(' · ');
}

function venue(lesson: { room?: string | null; delivery_mode?: string }) {
  if (lesson.delivery_mode === 'online') return 'Онлайн';
  if (lesson.delivery_mode === 'sdep') return 'Самостоятельный день';
  return lesson.room ? `Кабинет ${lesson.room}` : 'Кабинет не указан';
}

interface LessonLine { id: string; title: string; start?: string | null; end?: string | null; detail: string; href?: string; change?: string; }
function LessonRows({ items, navigate }: { items: LessonLine[]; navigate: TodayNavigate }) {
  return <ul className="today-list today-lesson-list">{items.map(item => <li key={item.id}>
    <span className="today-time">{intervalText(item.start, item.end)}</span>
    <div><strong>{item.href ? <Link href={item.href} navigate={navigate} quiet>{item.title}</Link> : item.title}</strong>
      {item.change && <small className="today-change">{item.change}</small>}
      <small>{item.detail}</small>
    </div>
  </li>)}</ul>;
}

function schoolLine(lesson: Lesson, returnTo: string): LessonLine {
  return {
    id: lesson.id, title: lesson.activity || 'Занятие', start: lesson.start, end: lesson.end,
    detail: [named(lesson.groups) || (lesson.grade_scope && `Параллель ${lesson.grade_scope}`), venue(lesson),
      named(lesson.teachers) || (named(lesson.responsible_teachers) && `Ответственные · ${named(lesson.responsible_teachers)}`),
    ].filter(Boolean).join(' · '),
    href: dayRecordPath(lesson.href, returnTo), change: changeText(lesson),
  };
}

export function ScheduleBody({ data, personal, isPersonal, schoolView, linkView, identityId, navigate, returnTo, today, selectedDay, now, refresh }: {
  data: DayReport; personal?: Source<PersonalReport>; isPersonal: boolean; identityId?: string | null;
  schoolView: boolean; linkView: () => void;
  navigate: TodayNavigate; returnTo: string; today: string; selectedDay?: string; now: string; refresh: () => void;
}) {
  const own = isPersonal && !schoolView;
  function schedule(lines: LessonLine[]) {
    const current = data.day === today
      ? lines.filter(row => clock(row.start) && clock(row.end) && clock(row.start) <= now && now < clock(row.end)).slice(0, 3) : [];
    const upcoming = data.day === today
      ? lines.filter(row => clock(row.start) > now).slice(0, 3) : [];
    const wholeDay = !current.length && !upcoming.length;
    return lines.length ? <>
      {!!current.length && <><h3>Идёт сейчас</h3><LessonRows items={current} navigate={navigate} /></>}
      {!!upcoming.length && <><h3>Ближайшие занятия</h3><LessonRows items={upcoming} navigate={navigate} /></>}
      {wholeDay && <><h3>Занятия дня</h3><LessonRows items={lines.slice(0, 3)} navigate={navigate} /></>}
      {lines.length > (wholeDay ? 3 : current.length + upcoming.length) && <details className="today-expand"><summary>Все занятия дня · {lines.length}</summary><LessonRows items={lines} navigate={navigate} /></details>}
    </> : <p className="today-note">На этот день занятий нет.</p>;
  }
  return <>
    {(data.day !== selectedDay || isPersonal) && <div className="today-card-meta">
      {data.day !== selectedDay && <span>{dayText(data.day, true)}</span>}
      {isPersonal && <button className="today-link" onClick={linkView}>{schoolView ? 'Моё расписание' : 'Все занятия школы'}</button>}
    </div>}
    {!data.publication.published ? <p className="today-note">{reasonLabel(data.publication.origin === 'broken_head' ? 'broken_head' : 'no_published_week')}.</p>
      : own && !identityId ? <p className="today-note">Привязка к подтверждённому профилю преподавателя отсутствует.</p>
      : own && personal ? <SourceView source={personal} label="Личное расписание временно недоступно." retry={refresh}>{projected => {
        if (projected.state === 'not_configured' || projected.state === 'teacher_not_found') return <p className="today-note">Профиль преподавателя не сопоставлен.</p>;
        const edition = projected.publications?.find(item => item.week_start === data.publication.week_start);
        if (!edition || edition.effective_week_id !== data.publication.effective_week_id) return <div className="today-source-error"><span>Обновите данные дня, чтобы открыть текущую опубликованную редакцию.</span><button className="today-link" onClick={refresh}>Обновить</button></div>;
        return schedule(projected.items.map((item, index) => {
          const candidates = data.items.filter(row => row.change !== 'cancelled' && row.activity === item.activity
            && row.block_keys.includes(item.provenance?.block_key || '')
            && [...row.teacher_ids, ...row.responsible_teacher_ids].includes(identityId || ''));
          const groupIds = new Set(item.audience_group_ids || []);
          const exact = candidates.filter(row => row.group_ids.length === groupIds.size && row.group_ids.every(id => groupIds.has(id)));
          const matched = candidates.length === 1 ? candidates[0] : exact.length === 1 ? exact[0] : undefined;
          const link = matched ? dayRecordPath(matched.href, returnTo) : publishedPath(data.publication, data.day, item.provenance?.block_key, returnTo);
          return {id: `${item.provenance?.block_key || 'lesson'}-${index}`, title: item.activity || 'Занятие',
            start: item.start_time, end: item.end_time, detail: [item.audiences?.join(', '), venue(item),
              item.physical_presence === false ? 'Ответственный за самостоятельную практику' : item.teacher_names?.join(', ')].filter(Boolean).join(' · '),
            href: link, change: matched ? changeText(matched) : undefined};
        }));
      }}</SourceView>
      : schedule(data.items.filter(item => item.change !== 'cancelled').map(item => schoolLine(item, returnTo)))}
    {data.publication.published && data.publication.coverage !== 'complete' && <p className="today-note">{data.publication.coverage === 'unknown'
      ? 'Покрытие опубликованной недели не подтверждено.' : 'Покрытие опубликованной недели неполное.'}</p>}
    {data.publication.published && <Link href={publishedPath(data.publication, data.day, undefined, returnTo)} navigate={navigate}>Опубликованное расписание <ChevronRight size={15} /></Link>}
  </>;
}

export function ChangesBody({ data, navigate, returnTo, selectedDay }: { data: DayReport; navigate: TodayNavigate; returnTo: string; selectedDay?: string }) {
  const rows = data.items.filter(item => item.change !== 'unchanged').map(item => schoolLine(item, returnTo));
  return <>{data.day !== selectedDay && <p className="today-note">{dayText(data.day, true)}</p>}{!data.publication.published
    ? <p className="today-note">Изменения появятся после публикации недели.</p>
    : rows.length ? <LessonRows items={rows} navigate={navigate} /> : <p className="today-note">Изменений на этот день нет.</p>}</>;
}

type Problem = { alerts: DayAlert[]; ids: Set<string> };
function groupProblems(alerts: DayAlert[]) {
  const groups: Problem[] = [];
  for (const alert of alerts) {
    const ids = new Set(alert.occurrence_ids || []);
    const overlap = groups.filter(group => [...ids].some(id => group.ids.has(id)));
    for (const group of overlap) {
      group.ids.forEach(id => ids.add(id));
      groups.splice(groups.indexOf(group), 1);
    }
    groups.push({alerts: [alert, ...overlap.flatMap(group => group.alerts)], ids});
  }
  return groups;
}

export function alertText(alert: DayAlert, lessons: Lesson[]) {
  if (alert.code === 'teacher_overlap') {
    const teacher = lessons.flatMap(row => row.teachers).find(row => row.id === alert.resource);
    if (teacher?.name) return `Пересечение у преподавателя · ${teacher.name}`;
  }
  if (alert.code === 'room_overlap' && alert.resource) return `Пересечение · кабинет ${alert.resource}`;
  return reasonLabel(alert.code);
}

export function DayProblems({ data, navigate, returnTo }: { data: DayReport; navigate: TodayNavigate; returnTo: string }) {
  const groups = groupProblems(data.alerts);
  if (!groups.length) return <p className="today-note">В расписании на этот день проблем не обнаружено.</p>;
  return <ul className="today-list today-issues">{groups.map(group => {
    const lessons = data.items.filter(item => group.ids.has(item.id));
    const titles = [...new Set(group.alerts.map(alert => alertText(alert, lessons)))];
    const related = [...new Set(lessons.map(row => `${intervalText(row.start, row.end)} · ${row.activity || 'Занятие'}`))];
    const primary = group.alerts[0];
    return <li key={primary.id}>
      <div><strong>{group.alerts.length === 1 ? titles[0] : 'Связанные пересечения занятий'}</strong>
        {group.alerts.length > 1 && <small>{titles.join(' · ')}</small>}
        {related.length > 0 && <small>{related.join(' / ')}</small>}
        {(primary.start || primary.activity) && <small>{[primary.activity, primary.start && intervalText(primary.start, primary.end)].filter(Boolean).join(' · ')}</small>}
        {Boolean(primary.reasons?.length) && <small>{[...new Set(primary.reasons?.map(reasonLabel))].join(' · ')}</small>}
      </div>
      {group.alerts.length === 1
        ? <Link href={dayRecordPath(primary.href, returnTo)} navigate={navigate}>Разобрать <ChevronRight size={15} /></Link>
        : <details className="today-expand"><summary>Связанные записи</summary>
          <ul className="today-list">{group.alerts.map(alert => <li key={alert.id}><Link href={dayRecordPath(alert.href, returnTo)} navigate={navigate}>{alertText(alert, lessons)} <ChevronRight size={15}/></Link></li>)}</ul>
        </details>}
    </li>;
  })}</ul>;
}

export function RecordBody({ record, related, publication, day, returnTo, navigate }: {
  record: Lesson | DayAlert; related: Lesson[]; publication: Publication; day: string; returnTo: string; navigate: TodayNavigate;
}) {
  return <>
    <p className="today-note">{dayText(day, true)}</p>
    {'change' in record ? <LessonRows items={[{...schoolLine(record, returnTo), href: undefined}]} navigate={navigate} /> : <>
      <h3>{alertText(record, related)}</h3>
      {(record.start || record.activity) && <p>{[record.activity, record.start && intervalText(record.start, record.end)].filter(Boolean).join(' · ')}</p>}
      {Boolean(record.reasons?.length) && <p>{[...new Set(record.reasons?.map(reasonLabel))].join(' · ')}</p>}
      {!!related.length && <LessonRows items={related.map(item => schoolLine(item, returnTo))} navigate={navigate} />}
    </>}
    <div className="today-card-links">
      {publication.published && <Link href={publishedPath(publication, day, 'block_keys' in record ? record.block_keys[0] : undefined, returnTo)} navigate={navigate}>Открыть опубликованное расписание <ChevronRight size={15}/></Link>}
      {'code' in record && <Link href="/admin/schedule/constructor" navigate={navigate}>Открыть конструктор расписания <ChevronRight size={15}/></Link>}
    </div>
  </>;
}

export function DraftBody({ data, preview, select, navigate }: { data: DraftReport; preview: Source<DraftReport>;
  select: (id: string) => void; navigate: TodayNavigate }) {
  const reviewed = new Map(preview.data?.items.filter(item => item.readiness !== 'requires_preview').map(item => [item.id, item]));
  return <>
    <p className="today-note">Неделя с {dayText(data.week_start)}</p>
    {!data.items.length ? <p className="today-note">Школьных черновиков на эту неделю пока нет.</p> : <ul className="today-list today-drafts">{data.items.map(entry => {
      const checked = reviewed.get(entry.id);
      const draft = checked?.revision === entry.revision ? checked : entry;
      return <li key={draft.id}>
        <div><strong>{draft.name}</strong><small>{draft.readiness === 'ready' ? 'Готов к публикации'
          : draft.readiness === 'blocked' ? 'Публикацию блокируют проблемы' : 'Готовность ещё не проверена'}
          {draft.deferred_count ? ` · отложено занятий ${draft.deferred_count}` : ''}</small>
          {Boolean(draft.blockers?.length) && <ul className="today-blockers">{draft.blockers?.map((blocker, index) => <li key={`${blocker.lesson_id}-${blocker.code}-${index}`}>{blocker.lesson_id
            ? <Link href={draft.href + '&lesson=' + encodeURIComponent(blocker.lesson_id)} navigate={navigate}>{blocker.message || reasonLabel(blocker.code)}</Link>
            : blocker.message || reasonLabel(blocker.code)}</li>)}</ul>}
        </div>
        <div className="today-card-links">
          {draft.readiness === 'requires_preview' && <button className="today-link" onClick={() => select(draft.id)}>Проверить готовность</button>}
          <Link href={draft.href} navigate={navigate}>В конструктор <ChevronRight size={15}/></Link>
        </div>
      </li>;
    })}</ul>}
    {preview.loading && <output className="today-note">Проверяем готовность черновика…</output>}
    {Boolean(preview.error) && <output className="today-source-error">Проверка черновика временно недоступна. Выберите вариант снова.</output>}
  </>;
}

function metric(value: number | null | undefined, observed?: number | null) {
  if (value != null) return `${value} мин`;
  return observed == null ? 'Нет данных' : `${observed} мин по доступным данным`;
}

export function LoadBody({ data, report, href, navigate }: { data: LoadReport; report: 'teachers' | 'classes'; href: string; navigate: TodayNavigate }) {
  const teachers = report === 'teachers';
  const rows = teachers ? data.teachers || [] : data.groups || [];
  const changed = rows.filter(row => row.comparison && (row.comparison.change_count || row.comparison.scheduled_minutes_delta))
    .sort((a,b) => Math.abs(b.comparison?.scheduled_minutes_delta || 0) - Math.abs(a.comparison?.scheduled_minutes_delta || 0));
  const only = rows.length === 1 ? rows[0] : null;
  const available = teachers ? data.coverage_status !== 'unavailable' : Boolean(data.coverage.published_weeks);
  const incomplete = data.status === 'partial' || data.coverage_status === 'partial';
  return <>
    <p className="today-note">{dayText(data.start_day)} — {dayText(data.end_day)}{incomplete && ' · неполное покрытие'}</p>
    {available ? <>
      {teachers && <div className="today-metrics">
        <strong>{metric(data.scheduled_person_minutes ?? data.observed_scheduled_person_minutes)}</strong>
        <span>{data.scheduled_person_minutes == null && data.observed_scheduled_person_minutes != null
          ? 'По доступному расписанию преподавателей' : 'По расписанию преподавателей'}</span>
      </div>}
      {!teachers && !rows.length && <p className="today-note">Для выбранных фильтров занятий нет.</p>}
      {!teachers && rows.length > 0 && <ul className="today-list">
        {rows.slice(0, 4).map(row => <li key={row.group_id}><Link href={analyticsPath(report, href, {group_id: row.group_id || ''})} navigate={navigate}>{row.group_name}</Link><small>{metric(row.scheduled_minutes, row.observed_scheduled_minutes)}</small></li>)}
      </ul>}
      {changed.length > 0 && <><h3>Изменения относительно базового плана</h3><ul className="today-list">
        {changed.slice(0, 4).map(row => {
          const delta = row.comparison?.scheduled_minutes_delta;
          return <li key={row.teacher_id}><Link href={analyticsPath(report, href, {teacher_id: row.teacher_id || ''})} navigate={navigate}>{row.teacher_name}</Link>
            <small>{delta != null ? `${delta > 0 ? '+' : ''}${delta} мин` : 'Сравнение минут недоступно'}{row.comparison?.change_count ? ` · изменений ${row.comparison.change_count}` : ''}</small></li>;
        })}
      </ul></>}
      {teachers && !changed.length && <p className="today-note">{only?.comparison?.baseline_coverage === 'complete' || rows.some(row => row.comparison?.baseline_coverage === 'complete')
        ? (incomplete ? 'По доступным данным отличий от базового плана нет.' : 'Отличий от базового плана нет.')
        : 'Базовое сравнение недоступно.'}</p>}
    </> : <p className="today-note">Опубликованных данных за период нет.</p>}
    <Link href={analyticsPath(report, href)} navigate={navigate}>Подробная аналитика <ChevronRight size={15}/></Link>
  </>;
}

const journalPeriod = (grade?: number | null, term?: number | null) => term
  ? grade ? journalPeriodNameWithNumber(grade, term) : `Период ${term}`
  : '';
const journalName = (source: Journal) => [source.subject || 'Журнал', source.grade && `${source.grade} класс`,
  source.academic_year, journalPeriod(source.grade, source.term_number)].filter(Boolean).join(' · ');
const journalProblem = (source: Journal) => source.last_error_code || source.snapshot_state !== 'current';

export function JournalBody({ data, href = '', navigate, returnTo, issuesOnly = false }: {
  data: JournalReport; href?: string; navigate: TodayNavigate; returnTo: string; issuesOnly?: boolean;
}) {
  const params = new URLSearchParams(href.split('?')[1] || '');
  const scope = [params.get('subject'), params.get('grade') && `${params.get('grade')} класс`,
    journalPeriod(Number(params.get('grade')) || null, Number(params.get('term_number')) || null),
    params.get('academic_year'), params.get('group_marker') && `Группа ${params.get('group_marker')}`].filter(Boolean).join(' · ');
  const detailPath = (extra: Record<string, string> = {}) => analyticsPath('journals', href, {return_to: returnTo, ...extra});
  const issues = data.items.filter(journalProblem);
  const failures = issues.filter(item => item.last_error_code);
  const debts = data.items.filter(item => item.confirmed_debt_rows != null);
  const debtCount = debts.reduce((sum, item) => sum + (item.confirmed_debt_rows ?? 0), 0);
  const unmatched = data.items.filter(item => !!item.unlinked_individual_rows);
  const unmatchedCount = unmatched.reduce((sum, item) => sum + (item.unlinked_individual_rows ?? 0), 0);
  return <>
    {issuesOnly ? <h3>Проблемы источников журналов</h3> : <>
      <p className="today-note">{scope || 'Все школьные журналы · все учебные периоды'}</p>
      {!data.source_count ? <p className="today-note">Журналы по выбранным фильтрам отсутствуют.</p> : <>
        {debts.length > 0 ? <>
          <div className="today-metrics"><strong>{debtCount}</strong><span>Подтверждённые записи о долге</span></div>
          {debts.length < data.items.length && <p className="today-note">Сведения о долгах доступны по {debts.length} из {data.items.length} журналов.</p>}
          {debtCount > 0 && <Link href={detailPath({view: 'debts'})} navigate={navigate}>Открыть записи о долгах <ChevronRight size={15}/></Link>}
        </> : <p className="today-note">Подтверждённые сведения о долгах пока недоступны.</p>}
          {(debtCount > 0 || unmatchedCount > 0) && <details className="today-expand"><summary>Долги и сопоставление по журналам</summary>
            <ul className="today-list">{data.items.filter(item => !!item.confirmed_debt_rows || !!item.unlinked_individual_rows).map(source => <li key={source.id}>
              <Link href={detailPath({source_id: source.id})} navigate={navigate}>{journalName(source)}</Link>
              <small>{[source.confirmed_debt_rows ? `Подтверждённые записи о долге · ${source.confirmed_debt_rows}` : '',
                source.unlinked_individual_rows ? `Строки без сопоставления · ${source.unlinked_individual_rows}` : ''].filter(Boolean).join(' • ')}</small>
            </li>)}</ul>
          </details>}
        {unmatchedCount > 0 && <p className="today-note">Строки, требующие сопоставления с учениками · {unmatchedCount}</p>}
      </>}
    </>}
    {issues.length ? <details className="today-expand" open={issuesOnly || undefined}><summary>Журналы с ошибками обновления · {failures.length}{issues.length > failures.length && ` · другие проблемы · ${issues.length - failures.length}`}</summary><ul className="today-list">
      {issues.map(source => <li key={source.id}>
        <Link href={detailPath({source_id: source.id})} navigate={navigate}>{journalName(source)}</Link>
        <small>{source.last_error_code ? 'Ошибка обновления · ' : ''}{source.last_synced_at
          ? `Последнее успешное обновление · ${syncedText(source.last_synced_at)} МСК` : 'Нет успешной загрузки'}</small></li>)}
    </ul></details> : (data.source_count > 0 || issuesOnly) && <p className="today-note">{data.source_count
      ? 'Ошибок обновления в выбранных журналах нет.' : 'Источники журналов ещё не подключены.'}</p>}
    {!issuesOnly && <Link href={detailPath()} navigate={navigate}>Аналитика журналов <ChevronRight size={15}/></Link>}
  </>;
}
