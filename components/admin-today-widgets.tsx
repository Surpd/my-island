'use client';

import type { MouseEvent, ReactNode } from 'react';
import { useId, useLayoutEffect, useRef } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { journalPeriodNameWithNumber } from './student-journal-view';
import type { ClassWorkload, TeacherWorkload } from './admin-analytics-data';
import { emptyChangeFilters, operationsViewKey, todayRowLimit, useTodayView, type ComparisonMode } from './admin-today-context';

export type TodayApi = <T>(path: string, init?: RequestInit) => Promise<T>;
export type TodayNavigate = (href: string) => void;
export type Source<T> = { data?: T; error?: unknown; loading: boolean };
export type Publication = {
  week_start: string; published: boolean; origin: string; coverage: string;
  effective_week_id: string | null; revision?: number | string | null;
};
type Named = { id: string; name?: string | null; group_type?: string | null; base_class_name?: string | null };
type Interval = { day: string; start: string; end: string };
export type Lesson = {
  id: string; lesson_id?: string | null; activity?: string | null; start: string; end: string; room?: string | null;
  groups: Named[]; teachers: Named[]; previous_teachers?: Named[]; responsible_teachers?: Named[];
  previous_groups?: Named[]; previous_responsible_teachers?: Named[];
  teacher_ids: string[]; responsible_teacher_ids: string[]; block_keys: string[]; group_ids: string[];
  grade_scope?: string | null; delivery_mode: string; change: string; changes?: string[];
  href: string; previous_interval?: Interval; replacement_interval?: Interval;
  day?: string; replacement_block_key?: string;
  previous_fields?: Partial<Record<'activity' | 'activity_type' | 'delivery_mode' | 'activity_format' | 'room' | 'grade_scope' | 'group_ids' | 'responsible_teacher_ids', string | string[] | null>>;
};
export type DayAlert = {
  id: string; code: string; resource?: string; occurrence_ids?: string[];
  lesson_id?: string; activity?: string | null; start?: string; end?: string; reasons?: string[]; href: string;
};
export const comparisonNames: Record<ComparisonMode, string> = {
  template: 'Базовый шаблон', revision: 'Предыдущая редакция этой недели', calendar: 'Предыдущая календарная неделя',
};
export type DayReport = {
  day: string; timezone: string; publication: Publication; status: string; scheduled_count: number | null;
  items: Lesson[]; alerts: DayAlert[]; rooms: { catalog_coverage: string; occupied: string[] };
  change_items?: Lesson[]; comparison?: {mode: ComparisonMode; status: 'available' | 'partial' | 'unavailable';
    unmatched_count?: number; basis?: {week_start?: string; revision?: string | number | null; effective_week_id?: string | null}};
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
export type LoadReport = {
  start_day: string; end_day: string; status: string; coverage_status?: string;
  teachers?: (TeacherWorkload & {comparison?: {change_count?: number}})[]; groups?: ClassWorkload[];
  coverage: { published_weeks?: number; weeks: unknown[] };
};
type Journal = {
  id: string; subject: string | null; grade: number | null; academic_year: string | null; term_number: number | null;
  snapshot_state: 'current' | 'last_success' | 'unavailable'; last_synced_at: string | null;
  last_error_code: string | null; eligible_cells: number | null; numeric_results: number | null;
  unlinked_individual_rows?: number | null;
  latest_observed_change_at?: string | null;
  latest_observed_changes?: {work_count:number; works: {title:string | null; changed_count:number; removed_count:number}[]} | null;
  effective_period?: 'current' | 'archive' | 'unassigned';
  requires_attention?: boolean;
};
export type JournalReport = { source_count: number; current_academic_year?: string | null; items: Journal[];
  period_scope?: 'current' | 'archive' | 'all';
  summary?: {successful_source_count: number; attention_source_count: number; last_success_source_count: number;
    unlinked_individual_rows: number | null; latest_success_at: string | null; latest_observed_change_at: string | null} };

const weekdayFormat = new Intl.DateTimeFormat('ru-RU', {weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC'});
const dateFormat = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short', timeZone: 'UTC'});
const timestamp = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow'});
export const dayText = (day: string, weekday = false) => (weekday ? weekdayFormat : dateFormat).format(new Date(day + 'T12:00:00Z'));
const syncedText = (value: string) => timestamp.format(new Date(value));

function Metrics({items}: {items: readonly (readonly [string, number | string | null | undefined])[]}) {
  return <dl className="today-metric-grid">{items.map(([label, value]) => <div key={label}>
    <dt>{label}</dt><dd>{value ?? '—'}</dd>
  </div>)}</dl>;
}

export function WidgetDetails({ list, total, shown = 0, resultCount = total - shown, children, expanded = false, label = 'Подробности', preview }: {
  list: string; total: number; resultCount?: number; shown?: number; children: (limit: number) => ReactNode; expanded?: boolean; label?: string; preview?: ReactNode;
}) {
  const {key, view, update} = useTodayView();
  const {open, limit} = view?.disclosures?.[list] || {open: expanded, limit: todayRowLimit};
  const save = (next: {open: boolean; limit: number}) => update(key, current => ({
    ...current, disclosures: {...current.disclosures, [list]:next},
  }));
  const button = useRef<HTMLButtonElement>(null);
  const top = useRef<number | null>(null);
  const id = useId();
  useLayoutEffect(() => {
    if (top.current !== null && button.current) {
      window.scrollBy(0, button.current.getBoundingClientRect().top - top.current);
      top.current = null;
    }
  }, [open]);
  if (total <= shown) return preview || null;
  function toggle() {
    top.current = button.current?.getBoundingClientRect().top ?? null;
    save({open:!open, limit});
  }
  return <div className="today-disclosure" data-admin-scroll-detail="" data-admin-scroll-anchor={JSON.stringify([key, list])}>
    <button ref={button} type="button" className="today-link" aria-controls={id} aria-expanded={open} onClick={toggle}>
      <ChevronDown size={15} aria-hidden="true"/>{open ? 'Свернуть' : label}{open ? '' : ` · ещё ${total - shown}`}
    </button>
    <div id={id} hidden={!open} className="today-disclosure-body">
      {open && <>
        {children(limit)}
        {resultCount > limit && <button type="button" className="today-link" onClick={() => save({open, limit:limit + todayRowLimit})}>
          Показать ещё {Math.min(todayRowLimit, resultCount - limit)} из {resultCount - limit}
        </button>}
        {limit > todayRowLimit && <button type="button" className="today-link" onClick={() => {
          save({open:false, limit});
          button.current?.focus({preventScroll: true});
          button.current?.scrollIntoView({block: 'nearest'});
        }}>Свернуть подробности</button>}
      </>}
    </div>
    {!open && preview}
  </div>;
}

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
  broken_head: 'Опубликованная редакция недоступна', withdrawn: 'Публикация недели отозвана', teacher_overlap: 'Пересечение у преподавателя',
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
  if (lesson.previous_fields && 'room' in lesson.previous_fields) {
    const room = lesson.previous_fields.room;
    details.push(typeof room === 'string' && room ? `был кабинет: ${room}` : 'кабинет ранее не был указан');
  }
  if (typeof lesson.previous_fields?.activity === 'string') details.push(`было занятие: ${lesson.previous_fields.activity}`);
  if (lesson.previous_fields && 'group_ids' in lesson.previous_fields) details.push(named(lesson.previous_groups)
    ? `были группы: ${named(lesson.previous_groups)}` : 'изменился состав групп');
  if (lesson.previous_fields && 'responsible_teacher_ids' in lesson.previous_fields) details.push(named(lesson.previous_responsible_teachers)
    ? `были ответственные: ${named(lesson.previous_responsible_teachers)}` : 'изменились ответственные');
  if (lesson.previous_fields && ('activity_type' in lesson.previous_fields || 'activity_format' in lesson.previous_fields)) details.push('изменился формат занятия');
  if (typeof lesson.previous_fields?.grade_scope === 'string') details.push(`была параллель ${lesson.previous_fields.grade_scope}`);
  if (lesson.previous_fields && 'delivery_mode' in lesson.previous_fields) details.push('изменился режим проведения');
  return details.join(' · ');
}

function venue(lesson: { room?: string | null; delivery_mode?: string }) {
  if (lesson.delivery_mode === 'online') return 'Онлайн';
  if (lesson.delivery_mode === 'sdep') return 'Самостоятельный день';
  return lesson.room ? `Кабинет ${lesson.room}` : 'Кабинет не указан';
}

interface LessonLine { id: string; title: string; start?: string | null; end?: string | null; detail: string; href?: string; change?: string; }
function LessonRows({ items, navigate, list }: { items: LessonLine[]; navigate: TodayNavigate; list?: string }) {
  const {key} = useTodayView();
  return <ul className="today-list today-lesson-list">{items.map(item => <li key={item.id}
    data-admin-scroll-detail={list ? '' : undefined}
    data-admin-scroll-anchor={list ? JSON.stringify([key, list, item.id]) : undefined}>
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
    detail: [lesson.day && dayText(lesson.day), named(lesson.groups) || (lesson.grade_scope && `Параллель ${lesson.grade_scope}`), venue(lesson),
      named(lesson.teachers) || (named(lesson.responsible_teachers) && `Ответственные · ${named(lesson.responsible_teachers)}`),
    ].filter(Boolean).join(' · '),
    href: dayRecordPath(lesson.href, returnTo), change: changeText(lesson),
  };
}

export function ScheduleBody({ data, personal, isPersonal, schoolView, linkView, identityId, navigate, returnTo, today, selectedDay, now, refresh, expanded }: {
  data: DayReport; personal?: Source<PersonalReport>; isPersonal: boolean; identityId?: string | null;
  schoolView: boolean; linkView: () => void;
  navigate: TodayNavigate; returnTo: string; today: string; selectedDay?: string; now: string; refresh: () => void; expanded?: boolean;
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
      <WidgetDetails list={own ? 'personal-schedule' : 'school-schedule'} total={lines.length} shown={wholeDay ? 3 : current.length + upcoming.length} resultCount={lines.length} label="Все занятия дня" expanded={expanded}>
        {limit => <LessonRows items={lines.slice(0, limit)} navigate={navigate}/>}
      </WidgetDetails>
    </> : <p className="today-note">На этот день занятий нет.</p>;
  }
  return <>
    {(data.day !== selectedDay || isPersonal) && <div className="today-card-meta">
      {data.day !== selectedDay && <span>{dayText(data.day, true)}</span>}
      {isPersonal && <button className="today-link" onClick={linkView}>{schoolView ? 'Моё расписание' : 'Все занятия школы'}</button>}
    </div>}
    {!data.publication.published ? <p className="today-note">{reasonLabel(data.publication.origin === 'broken_head' || data.publication.origin === 'withdrawn' ? data.publication.origin : 'no_published_week')}.</p>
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

const changeCategories = [
  ['cancelled', 'Отмены'], ['moved', 'Переносы'], ['teacher_replaced', 'Замены'],
  ['added', 'Добавления'], ['changed', 'Другие'],
] as const;
const categoriesOf = (row: Lesson) => (row.changes || [row.change]).map(kind => kind === 'unmatched' ? 'changed' : kind);
const namesFor = (rows: Named[]) => [...new Map(rows.map(row => [row.id, row])).values()]
  .filter(row => row.name).sort((a, b) => (a.name || '').localeCompare(b.name || '', 'ru'));
const groupsOf = (row: Lesson) => [...row.groups, ...(row.previous_groups || [])];
const classOf = (row: Lesson) => [...new Set(groupsOf(row).flatMap(group =>
  group.base_class_name || (group.group_type === 'class' ? group.name || [] : [])).concat(
  row.grade_scope ? [`Параллель ${row.grade_scope}`] : []))];
const teachersOf = (row: Lesson) => [...row.teachers, ...(row.previous_teachers || []),
  ...(row.responsible_teachers || []), ...(row.previous_responsible_teachers || [])];

export function ChangesBody({ data, navigate, returnTo, reportPath, selectedDay, comparison, setComparison, expanded, full = false }: {
  data: DayReport; navigate: TodayNavigate; returnTo: string; selectedDay?: string; comparison: ComparisonMode;
  setComparison: (mode: ComparisonMode) => void; expanded?: boolean; full?: boolean; reportPath?: string;
}) {
  const {key, view, update} = useTodayView();
  const filters = view?.filters || emptyChangeFilters;
  const matchingReport = !data.comparison || data.comparison.mode === comparison;
  const rows = matchingReport ? data.change_items || data.items.filter(item => item.change !== 'unchanged') : [];
  const filtered = rows.filter(row => (!filters.type || categoriesOf(row).includes(filters.type))
    && (!filters.className || classOf(row).includes(filters.className))
    && (!filters.group || groupsOf(row).some(group => group.id === filters.group))
    && (!filters.teacher || teachersOf(row).some(teacher => teacher.id === filters.teacher)));
  const priority = (row: Lesson) => changeCategories.findIndex(([kind]) => categoriesOf(row).includes(kind));
  const ranked = [...filtered].sort((a, b) => priority(a) - priority(b));
  const status = data.comparison?.status;
  const basis = data.comparison?.basis;
  const href = '/admin/operations/day?' + new URLSearchParams({day: data.day, view: 'changes', compare: comparison, return_to: returnTo});
  const recordReturn = reportPath || returnTo;
  function openReport(path: string) {
    update(operationsViewKey(data.day, 'changes', returnTo), () => ({filters, disclosures: {
      changes: {open:true, limit:view?.disclosures?.changes?.limit ?? todayRowLimit},
    }}));
    navigate(path);
  }
  const filterFields = [
    ['type', 'Вид изменения', changeCategories.map(([id, name]) => ({id, name}))],
    ['className', 'Класс', [...new Set(rows.flatMap(classOf))].sort((a, b) => a.localeCompare(b, 'ru', {numeric:true})).map(name => ({id:name, name}))],
    ['group', 'Группа', namesFor(rows.flatMap(groupsOf))],
    ['teacher', 'Преподаватель', namesFor(rows.flatMap(teachersOf))],
  ] as const;
  return <>
    {data.day !== selectedDay && <p className="today-note">{dayText(data.day, true)}</p>}
    <label className="today-filter">Основание сравнения<select value={comparison} onChange={event => {
      update(key, current => ({...current, filters:emptyChangeFilters}));
      setComparison(event.target.value as ComparisonMode);
    }}>{Object.entries(comparisonNames).map(([mode, name]) => <option key={mode} value={mode}>{name}</option>)}</select></label>
    {comparison === 'template' && <p className="today-note">Отличия выбранного дня от шаблона опубликованной недели.</p>}
    {matchingReport && basis?.week_start && <p className="today-note">Сравнение с неделей от {dayText(basis.week_start)}
      {typeof basis.revision === 'number' && ` · редакция ${basis.revision}`}.</p>}
    {!data.publication.published ? <p className="today-note">Для сравнения нужна действующая публикация.</p>
      : !matchingReport ? null
      : status === 'unavailable' ? <p className="today-note">Сопоставимая опубликованная редакция отсутствует.</p>
      : <>
        {status === 'partial' && <p className="today-note">Сравнение неполное.
          {!!data.comparison?.unmatched_count && ` Без надёжной связи: ${data.comparison.unmatched_count} записей.`}</p>}
        {rows.length ? <>
          <strong>Занятий с отличиями · {rows.length}</strong>
          <Metrics items={changeCategories.map(([type, label]) => [label, rows.filter(row => categoriesOf(row).includes(type)).length])}/>
          <p className="today-note">Одно занятие может попасть в несколько категорий.</p>
          <WidgetDetails list="changes" total={rows.length} shown={full ? 0 : Math.min(rows.length, 2)} resultCount={filtered.length}
            preview={full ? undefined : <LessonRows items={ranked.slice(0, 2).map(row => schoolLine(row, recordReturn))} navigate={navigate} list="changes-preview"/>}
            label="Развернуть изменения" expanded={full || expanded}>
            {limit => <>
              <div className="today-filter-grid">{filterFields.map(([field, label, options]) =>
                <label key={field}>{label}<select value={filters[field]}
                  onChange={event => {
                    const value = event.target.value;
                    update(key, current => ({...current, filters:{...(current.filters || emptyChangeFilters), [field]:value}}));
                  }}>
                  <option value="">Все</option>
                  {filters[field] && !options.some(option => option.id === filters[field]) && <option value={filters[field]}>Нет в текущих данных</option>}
                  {options.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
                </select></label>)}</div>
              <p className="today-note">Найдено · {filtered.length}{filtered.length > limit && ` · показано ${limit}`}</p>
              {filtered.length ? <LessonRows items={ranked.slice(0, limit).map(row => schoolLine(row, recordReturn))} navigate={navigate} list="changes-expanded"/>
                : <p className="today-note">По выбранным фильтрам записей нет.</p>}
            </>}
          </WidgetDetails>
        </> : <p className="today-note">{status === 'partial' ? 'В доступных данных отличия не подтверждены.' : 'Отличий на этот день нет.'}</p>}
      </>}
    {!full && data.publication.published && <Link href={href} navigate={openReport}>Сравнение расписания <ChevronRight size={15}/></Link>}
  </>;
}

type Problem = { alerts: DayAlert[]; ids: Set<string> };
function groupProblems(alerts: DayAlert[]) {
  const owners = new Map<string, number>();
  const parent = alerts.map((_, index) => index);
  function root(index: number) {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  }
  alerts.forEach((alert, index) => {
    for (const id of alert.occurrence_ids || []) {
      const owner = owners.get(id);
      if (owner !== undefined) parent[root(index)] = root(owner);
      else owners.set(id, index);
    }
  });
  const groups = new Map<number, Problem>();
  alerts.forEach((alert, index) => {
    const key = root(index);
    const group = groups.get(key) || {alerts: [], ids: new Set<string>()};
    group.alerts.push(alert);
    for (const id of alert.occurrence_ids || []) group.ids.add(id);
    groups.set(key, group);
  });
  return [...groups.values()];
}

export function alertText(alert: DayAlert, lessons: Lesson[]) {
  if (alert.code === 'teacher_overlap') {
    const teacher = lessons.flatMap(row => row.teachers).find(row => row.id === alert.resource);
    if (teacher?.name) return `Пересечение у преподавателя · ${teacher.name}`;
  }
  if (alert.code === 'room_overlap' && alert.resource) return `Пересечение · кабинет ${alert.resource}`;
  return reasonLabel(alert.code);
}

export function DayProblems({ data, navigate, returnTo, expanded, full = false }: {
  data: DayReport; navigate: TodayNavigate; returnTo: string; expanded?: boolean; full?: boolean;
}) {
  const groups = groupProblems(data.alerts);
  if (!groups.length) return <p className="today-note">В расписании на этот день проблем не обнаружено.</p>;
  const byKind = new Map<string, number>();
  for (const alert of data.alerts) {
    const kind = reasonLabel(alert.code);
    byKind.set(kind, (byKind.get(kind) || 0) + 1);
  }
  const render = (values: Problem[]) => <ul className="today-list today-issues">{values.map(group => {
    const lessons = data.items.filter(item => group.ids.has(item.id));
    const titles = [...new Set(group.alerts.map(alert => alertText(alert, lessons)))];
    const related = [...new Set(lessons.map(row => `${intervalText(row.start, row.end)} · ${row.activity || 'Занятие'}`))];
    const primary = group.alerts[0];
    return <li key={primary.id}>
      <div><strong>{group.alerts.length === 1 ? titles[0] : 'Связанные пересечения занятий'}</strong>
        {group.alerts.length > 1 && <small>{titles.slice(0, 2).join(' · ')}</small>}
        {related.length > 0 && <small>{related.slice(0, 2).join(' / ')}{related.length > 2 && ` · ещё ${related.length - 2}`}</small>}
        {(primary.start || primary.activity) && <small>{[primary.activity, primary.start && intervalText(primary.start, primary.end)].filter(Boolean).join(' · ')}</small>}
        {Boolean(primary.reasons?.length) && <small>{[...new Set(primary.reasons?.map(reasonLabel))].join(' · ')}</small>}
      </div>
      {group.alerts.length === 1
        ? <Link href={dayRecordPath(primary.href, returnTo)} navigate={navigate}>Разобрать <ChevronRight size={15} /></Link>
        : <WidgetDetails list={`problem:${primary.id}`} label="Связанные записи" total={group.alerts.length}>
          {limit => <ul className="today-list">{group.alerts.slice(0, limit).map(alert => <li key={alert.id}><Link href={dayRecordPath(alert.href, returnTo)} navigate={navigate}>{alertText(alert, lessons)} <ChevronRight size={15}/></Link></li>)}</ul>}
        </WidgetDetails>}
    </li>;
  })}</ul>;
  const shown = full ? 0 : Math.min(groups.length, 1);
  return <>
    <ul className="today-status-summary">{[...byKind].map(([label, count]) => <li key={label}>{label} · <strong>{count}</strong></li>)}</ul>
    {shown > 0 && render(groups.slice(0, shown))}
    <WidgetDetails list="problems" label="Все проблемы расписания" total={groups.length} shown={shown} expanded={full || expanded}>
      {limit => render(groups.slice(shown, shown + limit))}
    </WidgetDetails>
    {!full && <Link href={'/admin/operations/day?' + new URLSearchParams({day:data.day, view:'problems', return_to:returnTo})}
      navigate={navigate}>Замечания к расписанию <ChevronRight size={15}/></Link>}
  </>;
}

export function RecordBody({ record, related, publication, day, returnTo, navigate }: {
  record: Lesson | DayAlert; related: Lesson[]; publication: Publication; day: string; returnTo: string; navigate: TodayNavigate;
}) {
  const recordReturn = dayRecordPath(record.href, returnTo);
  const affected = 'change' in record ? [record] : related;
  const publishedTargets = [...new Map(affected.flatMap(item => item.block_keys.map(block => [block, item] as const))).entries()];
  const draftTargets = [...new Map(('change' in record ? affected : [record, ...affected]).flatMap(item =>
    item.lesson_id ? [[item.lesson_id, item.activity || 'Занятие'] as const] : [],
  )).entries()];
  const draftPath = (lesson?: string) => '/admin/schedule/constructor?' + new URLSearchParams({
    edit_date: day, ...(lesson ? {lesson} : {}), return_to: recordReturn,
  });
  return <>
    <p className="today-note">{dayText(day, true)}</p>
    {'change' in record ? <LessonRows items={[{...schoolLine(record, returnTo), href: undefined}]} navigate={navigate} /> : <>
      <h3>{alertText(record, related)}</h3>
      {(record.start || record.activity) && <p>{[record.activity, record.start && intervalText(record.start, record.end)].filter(Boolean).join(' · ')}</p>}
      {Boolean(record.reasons?.length) && <p>{[...new Set(record.reasons?.map(reasonLabel))].join(' · ')}</p>}
      {!!related.length && <LessonRows items={related.map(item => schoolLine(item, returnTo))} navigate={navigate} />}
    </>}
    <div className="today-card-links">
      {publication.published && (publishedTargets.length ? publishedTargets.map(([block, item]) => <Link key={block} href={publishedPath(publication, item.day || item.replacement_interval?.day || day, item.replacement_block_key || block, recordReturn)} navigate={navigate}>
        {publishedTargets.length === 1 ? 'Открыть занятие в опубликованном расписании' : 'В расписании: ' + (item.activity || 'Занятие')} <ChevronRight size={15}/>
      </Link>) : <Link href={publishedPath(publication, day, undefined, recordReturn)} navigate={navigate}>Открыть опубликованную неделю <ChevronRight size={15}/></Link>)}
      {'code' in record && (draftTargets.length ? draftTargets.map(([lesson, label]) => <Link key={lesson} href={draftPath(lesson)} navigate={navigate}>
        {draftTargets.length === 1 ? 'Открыть занятие в конструкторе' : 'В конструкторе: ' + label} <ChevronRight size={15}/>
      </Link>) : <Link href={draftPath()} navigate={navigate}>К черновикам этой недели <ChevronRight size={15}/></Link>)}
    </div>
  </>;
}

export function DraftBody({ data, preview, select, navigate, returnTo, expanded }: { data: DraftReport; preview: Source<DraftReport>;
  select: (id: string) => void; navigate: TodayNavigate; returnTo: string; expanded?: boolean }) {
  const reviewed = new Map(preview.data?.items.filter(item => item.readiness !== 'requires_preview').map(item => [item.id, item]));
  const drafts = data.items.map(entry => {
    const checked = reviewed.get(entry.id);
    return checked?.revision === entry.revision ? checked : entry;
  }).sort((a, b) => Number(b.readiness === 'blocked') - Number(a.readiness === 'blocked'));
  const list = (items: Draft[]) => <ul className="today-list today-drafts">{items.map(draft => <li key={draft.id}>
        <div><strong>{draft.name}</strong><small>{draft.readiness === 'ready' ? 'Готов к публикации'
          : draft.readiness === 'blocked' ? 'Публикацию блокируют проблемы' : 'Готовность ещё не проверена'}
          {draft.deferred_count ? ` · отложено занятий ${draft.deferred_count}` : ''}</small>
          {!!draft.blockers?.length && <WidgetDetails list={`blockers:${draft.id}`} total={draft.blockers.length} label="Причины блокировки">
            {limit => <ul className="today-blockers">{draft.blockers?.slice(0, limit).map((blocker, index) => <li key={`${blocker.lesson_id}-${blocker.code}-${index}`}>{blocker.lesson_id
              ? <Link href={draft.href + '&' + new URLSearchParams({lesson:blocker.lesson_id, return_to:returnTo})} navigate={navigate}>{blocker.message || reasonLabel(blocker.code)}</Link>
              : blocker.message || reasonLabel(blocker.code)}</li>)}</ul>}
          </WidgetDetails>}
        </div>
        <div className="today-card-links">
          {draft.readiness === 'requires_preview' && <button className="today-link" onClick={() => select(draft.id)}>Проверить готовность</button>}
          <Link href={draft.href + '&' + new URLSearchParams({return_to:returnTo})} navigate={navigate}>В конструктор <ChevronRight size={15}/></Link>
        </div>
      </li>)}</ul>;
  return <>
    <p className="today-note">Неделя с {dayText(data.week_start)}{drafts.length > 0 && ` · вариантов ${drafts.length}`}</p>
    {drafts.length ? <>
      {list(drafts.slice(0, 2))}
      <WidgetDetails list="drafts" total={drafts.length} shown={2} label="Все черновики" expanded={expanded}>{limit => list(drafts.slice(2, limit + 2))}</WidgetDetails>
    </> : <p className="today-note">Школьных черновиков на эту неделю пока нет.</p>}
    <Link href={'/admin/schedule/constructor?' + new URLSearchParams({edit_date:data.week_start, return_to:returnTo})} navigate={navigate}>Раздел расписания <ChevronRight size={15}/></Link>
    {preview.loading && <output className="today-note">Проверяем готовность черновика…</output>}
    {Boolean(preview.error) && <output className="today-source-error">Проверка черновика временно недоступна. Выберите вариант снова.</output>}
  </>;
}

export function LoadBody({ data, report, href, navigate, returnTo, expanded }: {
  data: LoadReport; report: 'teachers' | 'classes'; href: string; navigate: TodayNavigate; returnTo: string; expanded?: boolean;
}) {
  const teachers = report === 'teachers';
  const rows: (TeacherWorkload | ClassWorkload)[] = teachers ? data.teachers || [] : data.groups || [];
  const counts = (row: TeacherWorkload | ClassWorkload) => {
    const activity = row.activity_counts ?? row.observed_activity_counts;
    return [activity ? activity.lesson || 0 : null,
      activity ? Object.entries(activity).reduce((sum, [type, value]) => sum + (type === 'lesson' ? 0 : value), 0) : null];
  };
  const changes = (row: TeacherWorkload | ClassWorkload) => 'group_id' in row ? row.change_counts
    : row.comparison?.baseline_coverage !== 'unavailable' ? row.comparison?.change_counts : null;
  const responsibility = (row: TeacherWorkload | ClassWorkload) => row.responsible_count ?? row.observed_responsible_count;
  const ranked = [...rows].sort((a, b) => (changes(b)?.cancelled || 0) - (changes(a)?.cancelled || 0)
    || (changes(b)?.changed || 0) - (changes(a)?.changed || 0));
  const available = teachers ? data.coverage_status !== 'unavailable' : Boolean(data.coverage.published_weeks);
  const incomplete = data.status === 'partial' || data.coverage_status === 'partial' || rows.some(row => row.coverage_status === 'partial');
  const total = (pick: (row: TeacherWorkload | ClassWorkload) => number | null | undefined) => {
    const values = rows.map(pick).filter((n): n is number => n != null);
    const value = values.reduce((sum, n) => sum + n, 0);
    return values.length && (value || !incomplete) ? value : null;
  };
  const list = (items: typeof rows, detail = false) => <ul className="today-list">{items.map(row => {
    const [lessons, activities] = counts(row);
    const delta = changes(row);
    const present = (value: number | null | undefined) => value == null || (value === 0 && row.coverage_status !== 'complete') ? '—' : value;
    const [id, label, field] = 'group_id' in row ? [row.group_id, row.group_name, 'group_id'] : [row.teacher_id, row.teacher_name, 'teacher_id'];
    const minutes = row.scheduled_minutes ?? row.observed_scheduled_minutes;
    const gaps = row.gap_minutes ?? row.observed_gap_minutes;
    return <li key={id}><Link href={analyticsPath(report, href, {[field]:id, return_to:returnTo})} navigate={navigate}>{label}</Link>
      <small>Уроки · {present(lessons)} · другие занятия · {present(activities)}
        {teachers && ` · ответственность · ${present(responsibility(row))}`}</small>
      {delta && <small>Отменено · {present(delta.cancelled)} · изменено · {present(delta.changed)} · добавлено · {present(delta.added)}</small>}
      {detail && (minutes != null || gaps != null) && <small>
        {minutes != null && `По расписанию ${minutes} мин`}{minutes != null && gaps != null && ' · '}{gaps != null && `окна ${gaps} мин`}
      </small>}
    </li>;
  })}</ul>;
  const visible = teachers ? 1 : 2;
  return <>
    <p className="today-note">{dayText(data.start_day)} — {dayText(data.end_day)}{incomplete && ' · неполное покрытие'}</p>
    {available ? <>
      {teachers && rows.length > 0 && <><Metrics items={[
        ['Уроки', total(row => counts(row)[0])], ['Другие занятия', total(row => counts(row)[1])],
        ['Курирует практикум', total(responsibility)], ['Отменено', total(row => changes(row)?.cancelled)],
        ['Изменено', total(row => changes(row)?.changed)],
      ]}/><p className="today-note">Назначения по преподавателям. Изменения относительно базового плана.</p></>}
      {!teachers && rows.length > 0 && <p className="today-note">Назначения по классам и группам. У параллельных занятий может быть разный состав.</p>}
      {!rows.length ? <p className="today-note">По выбранным фильтрам записей нет.</p> : <>
        {list(ranked.slice(0, visible))}
        <WidgetDetails list="load" total={ranked.length} shown={visible} resultCount={ranked.length} label="Подробности нагрузки" expanded={expanded}>
          {limit => list(ranked.slice(0, limit), true)}
        </WidgetDetails>
      </>}
    </> : <p className="today-note">Опубликованных данных за период нет.</p>}
    <Link href={analyticsPath(report, href, {return_to:returnTo})} navigate={navigate}>Подробная аналитика <ChevronRight size={15}/></Link>
  </>;
}

const journalPeriod = (grade?: number | null, term?: number | null) => term
  ? grade ? journalPeriodNameWithNumber(grade, term) : `Период ${term}`
  : '';
const journalName = (source: Journal) => [source.subject || 'Журнал', source.grade && `${source.grade} класс`,
  source.academic_year, journalPeriod(source.grade, source.term_number)].filter(Boolean).join(' · ');
const journalProblem = (source: Journal) => source.requires_attention
  ?? Boolean(source.last_error_code || source.snapshot_state !== 'current' || source.unlinked_individual_rows);
const journalScopes = {current: 'Действующие периоды', archive: 'Архивные периоды', all: 'Все периоды'};
const journalStates = {current: 'Действующий', archive: 'Архив', unassigned: 'Период не определён'};

export function JournalBody({ data, href = '', navigate, returnTo, issuesOnly = false, expanded, settings }: {
  data: JournalReport; href?: string; navigate: TodayNavigate; returnTo: string; issuesOnly?: boolean; expanded?: boolean; settings?: string;
}) {
  const params = new URLSearchParams(href.split('?')[1] || '');
  const scope = [params.get('subject'), params.get('grade') && `${params.get('grade')} класс`,
    journalPeriod(Number(params.get('grade')) || null, Number(params.get('term_number')) || null),
    params.get('academic_year') || (data.period_scope === 'current' && data.current_academic_year),
    params.get('group_marker') && `Группа ${params.get('group_marker')}`].filter(Boolean).join(' · ');
  const detailPath = analyticsPath('journals', href, {return_to: returnTo});
  const issues = data.items.filter(journalProblem);
  const failures = issues.filter(item => item.last_error_code);
  const priority = (source: Journal) => (source.last_error_code ? 4 : 0)
    + (source.snapshot_state === 'unavailable' ? 2 : 0) + (source.unlinked_individual_rows ? 1 : 0);
  const rows = [...(issuesOnly ? issues : data.items)].sort((a, b) => priority(b) - priority(a)
    || (b.last_synced_at || '').localeCompare(a.last_synced_at || ''));
  const shown = Math.min(rows.length, issuesOnly ? 1 : 2);
  const list = (items: Journal[], detail = false) => <ul className="today-list">{items.map(source => <li key={source.id}>
    <Link href={'/admin/journals?' + new URLSearchParams({source_id:String(source.id), return_to:returnTo})} navigate={navigate}>{journalName(source)}</Link>
    <small>{source.effective_period && `${journalStates[source.effective_period]} · `}
      {source.last_error_code ? 'Ошибка обновления · ' : ''}{source.last_synced_at
      ? `Успешная загрузка ${syncedText(source.last_synced_at)} МСК` : 'Успешной загрузки ещё нет'}</small>
    {!!source.unlinked_individual_rows && <small>Строки без сопоставления · {source.unlinked_individual_rows}</small>}
    {source.latest_observed_change_at && <small>Импорт обнаружил изменение {syncedText(source.latest_observed_change_at)} МСК</small>}
    {detail && source.latest_observed_changes?.works.map((work, index) => <small key={index}>
      {work.title || 'Работа без заголовка'} · {[
        work.changed_count && `изменено ячеек ${work.changed_count}`,
        work.removed_count && `удалено ячеек ${work.removed_count}`,
      ].filter(Boolean).join(' · ')}
    </small>)}
    {detail && !!source.latest_observed_changes && source.latest_observed_changes.work_count > source.latest_observed_changes.works.length
      && <small>Другие затронутые работы · {source.latest_observed_changes.work_count - source.latest_observed_changes.works.length}</small>}
  </li>)}</ul>;
  return <>
    {issuesOnly ? <h3>Проблемы источников журналов</h3> : <>
      <p className="today-note">{[journalScopes[data.period_scope || 'all'], scope].filter(Boolean).join(' · ')}</p>
      {data.source_count > 0 && <Metrics items={[
        ['Обновились успешно', data.summary?.successful_source_count ?? data.items.filter(item => item.snapshot_state === 'current').length],
        ['Требуют внимания', issues.length], ['Ошибки синхронизации', failures.length],
        ['Строки без сопоставления', data.summary?.unlinked_individual_rows],
      ]}/>}
      {data.summary?.latest_success_at && <p className="today-note">Последняя успешная загрузка · {syncedText(data.summary.latest_success_at)} МСК</p>}
      {data.summary?.latest_observed_change_at && <p className="today-note">Последнее изменение, замеченное при импорте · {syncedText(data.summary.latest_observed_change_at)} МСК</p>}
    </>}
    {issuesOnly && issues.length > 0 && <p className="today-note">Требуют внимания · {issues.length} · ошибок обновления {failures.length}</p>}
    {rows.length ?
      <WidgetDetails list="journals" total={rows.length} shown={shown} resultCount={rows.length} label={issuesOnly ? 'Все проблемные журналы' : 'Журналы по предметам'}
        expanded={expanded} preview={list(rows.slice(0, shown))}>
        {limit => list(rows.slice(0, limit), true)}
      </WidgetDetails>
    : <p className="today-note">{data.source_count ? 'Действующие журналы не требуют внимания.' : 'По выбранным фильтрам журналов нет.'}</p>}
    <div className="today-card-links">
      <Link href={detailPath} navigate={navigate}>Аналитика журналов <ChevronRight size={15}/></Link>
      {settings && <Link href={settings} navigate={navigate}>Фильтры виджета</Link>}
    </div>
  </>;
}
