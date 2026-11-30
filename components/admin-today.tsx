'use client';

import { adminOperationsReturnPath, adminTodayReturnPath } from './admin-route-view';
import { operationsViewKey, TodayViewScope, useTodayViews, widgetViewKey, type ComparisonMode } from './admin-today-context';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertCircle, ArrowDown, ArrowLeft, ArrowUp, BookOpen, CalendarDays,
  CalendarFold, CalendarRange, DoorOpen, LayoutGrid, Plus, RefreshCw, X,
} from 'lucide-react';
import {
  ChangesBody, DayProblems, DraftBody, JournalBody, Link, LoadBody, RecordBody,
  ScheduleBody, SourceView, WidgetDetails, dayText, publishedPath,
  type DayAlert, type DayReport, type DraftReport, type JournalReport, type Lesson,
  type LoadReport, type PersonalReport, type Publication, type Source, type TodayApi,
  type TodayNavigate,
} from './admin-today-widgets';

type Kind = 'operational_day' | 'attention' | 'day_changes' | 'next_week_drafts' | 'teacher_load' | 'class_load' | 'journals' | 'occupied_rooms';
type Widget = { instance_id: string; type: Kind; size: 'compact' | 'wide'; filters: Record<string, string>; expanded?: boolean };
type Definition = { endpoint: string; title: string; description: string; filters: string[] };
type Layout = {
  schema_version: number; revision: number; widgets: Widget[]; catalog: Partial<Record<Kind, Definition>>;
  school_day: string; selected_day: string; requests: Record<string, string[]>;
  unavailable_instances?: string[]; read_only?: boolean;
};
type FieldOption = { id: string | number; label: string };
type TodayProps = { api: TodayApi; navigate: TodayNavigate; search: string; isTeacher: boolean; identityId?: string | null };
type Editing = { widgets: Widget[]; revision: number; reset?: boolean; conflict?: Layout };
type WorkspaceError = { status?: number; details?: { code?: string; current?: Layout } };
const accessDenied = (error: unknown) => [401, 403].includes((error as WorkspaceError | undefined)?.status || 0);
const icons = {
  operational_day: CalendarDays, attention: AlertCircle, day_changes: CalendarFold, next_week_drafts: CalendarRange,
  teacher_load: Activity, class_load: Activity, journals: BookOpen, occupied_rooms: DoorOpen,
};
const labels: Record<string, string> = {
  day: 'Закрепить день', start_day: 'Начало периода', end_day: 'Конец периода',
  teacher_id: 'Преподаватель', group_id: 'Класс или группа', group_type: 'Тип группы',
  activity_type: 'Вид занятия', activity_format: 'Формат занятия', trajectory: 'Учебная траектория',
  grade: 'Параллель', subject: 'Предмет', academic_year: 'Учебный год', term_number: 'Период',
  group_marker: 'Группа в журнале', start: 'Работы с даты', end: 'Работы по дату',
  period_scope: 'Действующие и архивные журналы',
};
const dateFilters = new Set(['day', 'start_day', 'end_day', 'start', 'end']);
const predefined: Record<string, FieldOption[]> = {
  grade: Array.from({length: 11}, (_, index) => ({id: index + 1, label: String(index + 1)})),
  term_number: Array.from({length: 4}, (_, index) => ({id: index + 1, label: String(index + 1)})),
  period_scope: [{id: 'current', label: 'Действующие'}, {id: 'archive', label: 'Архивные'}, {id:'all', label:'Все'}],
  group_type: [{id: 'class', label: 'Базовый класс'}, {id: 'instructional', label: 'Учебная группа'},
    {id: 'exam_track', label: 'Экзаменационная группа'}],
  activity_type: [{id: 'lesson', label: 'Урок'}, {id: 'consultation', label: 'Консультация'},
    {id: 'laboratory', label: 'Лаборатория'}, {id: 'club', label: 'Кружок'}, {id: 'elective', label: 'Факультатив'}],
  activity_format: [{id: 'independent_practice', label: 'Самостоятельная практика'}],
};
const dayEndpoint = '/api/admin/operations/day';
const workspaceEndpoint = '/api/admin/workspace/layout';
const journalsEndpoint = '/api/admin/analytics/journals';
const waiting = {loading: true};
const inactive = {loading: false};
const iso = /^\d{4}-\d{2}-\d{2}$/;

function isDay(value: string) {
  if (!iso.test(value)) return false;
  const parsed = new Date(value + 'T12:00:00Z');
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().startsWith(value);
}

function todayPath(day?: string, editing = false) {
  const params = new URLSearchParams();
  if (day) params.set('day', day);
  if (editing) params.set('workspace', 'edit');
  return params.size ? '/admin?' + params.toString() : '/admin';
}

function withDay(path: string, day?: string) {
  return day ? path + '?day=' + encodeURIComponent(day) : path;
}

function useSources(api: TodayApi, urls: string[], revision: number) {
  const key = urls.join('\n');
  const current = useMemo(() => new Set(key ? key.split('\n') : []), [key]);
  const active = useRef(current);
  const pending = useRef(new Map<string, AbortController>());
  const lastRevision = useRef(new Map<string, number>());
  const [sources, setSources] = useState<Record<string, Source<unknown> & {revision: number}>>({});
  useEffect(() => () => {
    pending.current.forEach(controller => controller.abort());
    pending.current.clear();
    lastRevision.current.clear();
  }, []);
  useEffect(() => {
    active.current = current;
    for (const [url, controller] of pending.current) {
      if (!current.has(url)) controller.abort();
    }
    for (const url of lastRevision.current.keys()) {
      if (!current.has(url)) lastRevision.current.delete(url);
    }
    for (const url of current) {
      if (lastRevision.current.get(url) === revision) continue;
      pending.current.get(url)?.abort();
      const controller = new AbortController();
      pending.current.set(url, controller);
      lastRevision.current.set(url, revision);
      const complete = (outcome: Source<unknown>) => {
        if (controller.signal.aborted) return;
        setSources(previous => ({
          ...Object.fromEntries(Object.entries(previous).filter(([href]) => active.current.has(href))),
          [url]: {data: previous[url]?.data, ...outcome, revision},
        }));
      };
      void api<unknown>(url, {signal: controller.signal, cache: 'no-store'}).then(data => {
        complete({data, loading: false});
      }).catch(error => {
        complete({error, loading: false, ...(accessDenied(error) ? {data: undefined} : {})});
      }).finally(() => {
        if (pending.current.get(url) === controller) pending.current.delete(url);
      });
    }
  }, [api, current, revision]);
  return function source<T>(url?: string): Source<T> {
    if (!url) return inactive;
    const result = sources[url] as (Source<T> & {revision: number}) | undefined;
    if (!result) return waiting;
    return result.revision === revision ? result : {
      data: result.data, error: accessDenied(result.error) ? result.error : undefined, loading: true,
    };
  };
}

function useResume(refresh: () => void, timeZone: string, schoolDay?: string, enabled = true) {
  const [now, setNow] = useState(() => new Date());
  const refreshRef = useRef(refresh);
  const expectedDay = useRef(schoolDay);
  useEffect(() => {
    refreshRef.current = refresh;
    expectedDay.current = schoolDay;
  }, [refresh, schoolDay]);
  useEffect(() => {
    if (!enabled) return;
    const dayFormat = new Intl.DateTimeFormat('sv-SE', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit'});
    let checkedDay = expectedDay.current;
    let resumedAt = 0;
    const clock = () => {
      const value = new Date();
      setNow(value);
      const schoolNow = dayFormat.format(value);
      if (document.visibilityState === 'visible' && checkedDay && schoolNow !== checkedDay) {
        checkedDay = schoolNow;
        refreshRef.current();
      } else if (!checkedDay) checkedDay = expectedDay.current;
    };
    const resume = () => {
      if (document.visibilityState !== 'visible' || Date.now() - resumedAt < 750) return;
      resumedAt = Date.now();
      checkedDay = dayFormat.format(new Date());
      setNow(new Date());
      refreshRef.current();
    };
    const timer = window.setInterval(clock, 30000);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('focus', resume);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('focus', resume);
    };
  }, [enabled, timeZone]);
  return new Intl.DateTimeFormat('en-GB', {timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(now);
}

function invalidDate(filters: Widget['filters']) {
  const {start_day, end_day, start, end} = filters;
  if (start && end && start > end) return 'end';
  if (end_day && (!start_day || end_day < start_day || Date.parse(end_day) - Date.parse(start_day) >= 366 * 86400000)) return 'end_day';
  return '';
}

function Settings({ layout, edit, update, busy, problem, save, accept, api }: {
  layout: Layout; edit: Editing; update: (next: Widget[]) => void;
  busy: boolean; problem: string; save: (reset: boolean, replace?: boolean) => void;
  accept: () => void; api: TodayApi;
}) {
  const [catalog, setCatalog] = useState(false);
  const [lastAdded, setLastAdded] = useState('');
  const [attempted, setAttempted] = useState(false);
  const lastRow = useRef<HTMLLIElement | null>(null);
  const validationAlert = useRef<HTMLParagraphElement | null>(null);
  useEffect(() => { if (lastAdded) lastRow.current?.focus(); }, [lastAdded]);
  const foldOptions = useMemo(() => new Set(edit.widgets.flatMap(widget => layout.catalog[widget.type]?.filters || [])), [edit.widgets, layout.catalog]);
  const teachersHref = foldOptions.has('teacher_id') ? '/api/admin/people?kind=teacher' : undefined;
  const groupsHref = foldOptions.has('group_id') ? '/api/admin/people/filters' : undefined;
  const journalOptions = foldOptions.has('group_marker') ? journalsEndpoint + '/filters' : undefined;
  const source = useSources(api, [teachersHref, groupsHref, journalOptions].filter((url): url is string => Boolean(url)), 0);
  const teachers = source<{items: Array<{id: string; display_name: string}>}>(teachersHref);
  const groups = source<{groups: Array<{id: string; name: string; display_name?: string | null}>}>(groupsHref);
  const journals = source<{items: Array<{
    subject?: string | null; academic_year?: string | null; group_marker?: string | null;
  }> }>(journalOptions);
  const options: Record<string, FieldOption[] | undefined> = {
    ...predefined,
    teacher_id: teachers.data?.items.map(item => ({id: item.id, label: item.display_name})),
    group_id: groups.data?.groups.map(item => ({id: item.id, label: item.display_name || item.name})),
  };
  for (const field of ['subject', 'academic_year', 'group_marker'] as const) {
    const values = journals.data?.items.flatMap(item => item[field] || []);
    if (values?.length) options[field] = [...new Set(values)].sort((a,b) => a.localeCompare(b, 'ru')).map(value => ({id: value, label: value}));
  }
  function move(index: number, direction: number) {
    const reordered = [...edit.widgets];
    [reordered[index], reordered[index + direction]] = [reordered[index + direction], reordered[index]];
    update(reordered);
  }
  function change(id: string, next: (widget: Widget) => Widget) {
    update(edit.widgets.map(widget => widget.instance_id === id ? next(widget) : widget));
  }
  function add(type: Kind) {
    const id = crypto.randomUUID();
    update([...edit.widgets, {instance_id: id, type, size: 'compact', filters: {}}]);
    setLastAdded(id);
  }
  const valid = !edit.widgets.some(widget => invalidDate(widget.filters));
  useEffect(() => { if ((attempted && !valid) || problem) validationAlert.current?.focus(); }, [attempted, valid, problem]);
  return <form className="today-settings" aria-labelledby="today-settings-title"
    onSubmit={event => {
      event.preventDefault();
      setAttempted(true);
      if (valid) save(false);
      else validationAlert.current?.focus();
    }}>
    <div className="today-settings-header">
      <div><h2 id="today-settings-title">Настройка рабочего стола</h2><p>Раскладка сохраняется в вашем аккаунте.</p></div>
      <button type="button" className="admin-button" aria-expanded={catalog} onClick={() => setCatalog(!catalog)}><Plus size={17}/> Каталог виджетов</button>
    </div>
    {catalog && <div className="today-catalog" aria-label="Доступные виджеты">
      {Object.entries(layout.catalog).map(([type, definition]) => <article key={type}>
        <strong>{definition.title}</strong><p>{definition.description}</p>
        <button type="button" className="today-link" disabled={busy || edit.widgets.length >= 24} onClick={() => add(type as Kind)}><Plus size={15}/> Добавить {definition.title.toLocaleLowerCase('ru-RU')}</button>
      </article>)}
      {edit.widgets.length >= 24 && <p className="today-note">Добавлено максимально возможное число виджетов.</p>}
    </div>}
    {!edit.widgets.length && <p className="today-empty">Рабочий стол пуст. Выберите виджеты в каталоге.</p>}
    <ol className="today-edit-list">
      {edit.widgets.map((widget, index) => {
        const definition = layout.catalog[widget.type];
        const title = definition?.title || 'Виджет временно недоступен';
        const Icon = icons[widget.type] || LayoutGrid;
        return <li key={widget.instance_id} tabIndex={-1} ref={widget.instance_id === lastAdded ? lastRow : undefined}>
          <div className="today-edit-heading"><Icon size={19} aria-hidden="true"/><strong>{title}</strong>
            <div className="today-card-links">
              <button type="button" className="admin-button admin-button--quiet" disabled={busy || index === 0} onClick={() => move(index, -1)}><ArrowUp size={15}/> Выше</button>
              <button type="button" className="admin-button admin-button--quiet" disabled={busy || index === edit.widgets.length - 1} onClick={() => move(index, 1)}><ArrowDown size={15}/> Ниже</button>
              <button type="button" className="admin-button admin-button--quiet" disabled={busy} onClick={() => update(edit.widgets.filter(value => value.instance_id !== widget.instance_id))}><X size={15}/> Скрыть</button>
            </div>
          </div>
          <fieldset className="today-edit-fields" disabled={busy}>
            <legend className="today-visually-hidden">{`Виджет ${index + 1} · ${title}`}</legend>
            <label>Размер<select name={widget.instance_id + '-size'} value={widget.size} onChange={event => {
              const size = event.target.value as Widget['size'];
              change(widget.instance_id, item => ({...item, size}));
            }}><option value="compact">Компактный</option><option value="wide">Широкий</option></select></label>
            <label>Подробности при входе<select value={widget.expanded ? 'open' : 'closed'} onChange={event => {
              const expanded = event.target.value === 'open';
              change(widget.instance_id, item => ({...item, expanded}));
            }}><option value="closed">Свёрнуты</option><option value="open">Развёрнуты</option></select></label>
            {definition?.filters.map(field => {
              const current = widget.filters[field] || '';
              const available = options[field];
              const invalid = attempted && invalidDate(widget.filters) === field;
              const name = widget.instance_id + '-' + field;
              const onChange = (value: string) => change(widget.instance_id, item => {
                const filters = {...item.filters};
                if (value) filters[field] = value;
                else delete filters[field];
                return {...item, filters};
              });
              return <label key={field}>{labels[field] || field}{available ? <select name={name} value={current} onChange={event => onChange(event.target.value)}>
                <option value="">{field === 'period_scope' ? 'По умолчанию' : 'Любой'}</option>
                {current && !available.some(option => String(option.id) === current) && <option value={current}>Текущее значение · {current}</option>}
                {available.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
              </select> : <input name={name} type={dateFilters.has(field) ? 'date' : 'text'}
                aria-invalid={invalid} aria-describedby={invalid ? 'today-edit-validation' : undefined}
                placeholder={dateFilters.has(field) ? undefined : 'Любое значение'}
                maxLength={dateFilters.has(field) ? undefined : 128}
                value={current} onChange={event => onChange(event.target.value)} />}</label>;
            })}
          </fieldset>
        </li>;
      })}
    </ol>
    {((attempted && !valid) || problem) && <p id="today-edit-validation" tabIndex={-1} ref={validationAlert} className="today-source-error" role="alert">{problem || 'Проверьте порядок дат. Период нагрузки должен занимать от 1 до 366 дней.'}</p>}
    {edit.conflict && <div className="today-conflict" role="alert">
      <strong>Раскладка изменилась на другом устройстве.</strong>
      <p>{edit.conflict.read_only ? 'Другой клиент сохранил настройки в более новой версии формата.' : 'Можно загрузить текущую раскладку или явно заменить её своими правками.'}</p>
      <div className="today-card-links">
        <button type="button" className="admin-button" disabled={busy} onClick={accept}>Загрузить текущую раскладку</button>
        {!edit.conflict.read_only && <button type="button" className="admin-button admin-button--primary" disabled={busy || (!valid && !edit.reset)} onClick={() => save(Boolean(edit.reset), true)}>Заменить своими настройками</button>}
      </div>
    </div>}
    <div className="today-edit-actions">
      <button type="submit" className="admin-button admin-button--primary" disabled={busy || Boolean(edit.conflict)}>{busy ? 'Сохраняем…' : 'Сохранить раскладку'}</button>
      <button type="button" className="admin-button" disabled={busy || Boolean(edit.conflict)} onClick={() => save(true)}>Вернуть стандартную раскладку</button>
    </div>
  </form>;
}

function panelSource<T>(loader: <V>(url?: string) => Source<V>, hrefs: string[], endpoint: string) {
  return loader<T>(hrefs.find(href => href.split('?')[0] === endpoint));
}

function WorkspaceEditor({layout, layoutHref, api, onSaved}: {
  layout: Layout; layoutHref: string; api: TodayApi; onSaved: (layout: Layout, notice: string, done: boolean) => void;
}) {
  const [edit, setEdit] = useState<Editing>(() => ({widgets: layout.widgets, revision: layout.revision}));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const saving = useRef<AbortController | null>(null);
  useEffect(() => () => saving.current?.abort(), []);

  async function save(reset: boolean, replace = false) {
    if (busy || layout.read_only || (edit.conflict && !replace)) return;
    const expected = replace ? edit.conflict?.revision : edit.revision;
    if (expected == null) return;
    setBusy(true);
    setProblem('');
    const controller = new AbortController();
    saving.current = controller;
    try {
      const result = await api<Layout>(layoutHref, {signal: controller.signal, method: 'PUT',
        body: JSON.stringify({expected_revision: expected, schema_version: 1, widgets: reset ? null : edit.widgets})});
      if (!controller.signal.aborted) onSaved(result, reset ? 'Стандартная раскладка восстановлена.' : 'Раскладка сохранена.', true);
    } catch (error) {
      if (controller.signal.aborted) return;
      const details = (error as WorkspaceError).details;
      if (details?.code === 'layout_changed' && details.current) {
        setEdit({...edit, reset, conflict: details.current});
      } else {
        setProblem((error as WorkspaceError).status === 422
          ? 'Сервер отклонил фильтры. Проверьте введённые значения.'
          : 'Сохранение не подтверждено. Ваши правки доступны в редакторе. Попробуйте ещё раз.');
      }
    } finally {
      if (!controller.signal.aborted) {
        saving.current = null;
        setBusy(false);
      }
    }
  }

  function accept() {
    if (!edit.conflict) return;
    onSaved(edit.conflict, 'Загружена текущая раскладка.', false);
    setEdit({widgets: edit.conflict.widgets, revision: edit.conflict.revision});
  }

  return <Settings layout={layout} edit={edit} api={api} busy={busy} problem={problem}
    update={widgets => setEdit({...edit, widgets})} accept={accept} save={(reset, replace) => void save(reset, replace)} />;
}

export function AdminToday({api, navigate, search, identityId, isTeacher}: TodayProps) {
  const query = new URLSearchParams(search);
  const selected = query.get('day');
  const pinnedDay = selected && isDay(selected) ? selected : undefined;
  const editing = query.get('workspace') === 'edit';
  const returnTo = todayPath(pinnedDay);
  const [revision, setRevision] = useState(0);
  const [dashboardRevision, setDashboardRevision] = useState(0);
  const refresh = () => { setRevision(previous => previous + 1); setDashboardRevision(previous => previous + 1); };
  const reloadCards = () => setDashboardRevision(previous => previous + 1);
  const layoutHref = withDay(workspaceEndpoint, pinnedDay);
  const read = useSources(api, [layoutHref], revision);
  const received = read<Layout>(layoutHref);
  const [saved, setSaved] = useState<Layout>();
  const loaded = received.data?.selected_day === (pinnedDay || received.data?.school_day) ? received.data : undefined;
  const denied = accessDenied(received.error);
  const layout = !denied && saved && saved.selected_day === (pinnedDay || loaded?.school_day || saved.school_day)
    && (!loaded || saved.revision >= loaded.revision) ? saved : loaded;
  const [notice, setNotice] = useState('');

  const {views, update} = useTodayViews();
  const keyFor = (widget: Widget) => widgetViewKey(layout?.selected_day || '', widget.instance_id);
  const paths = useMemo(() => {
    const byWidget: Record<string, string[]> = {};
    for (const [href, widgets] of Object.entries(layout?.requests || {})) {
      for (const id of widgets) (byWidget[id] ||= []).push(href);
    }
    return byWidget;
  }, [layout?.requests]);
  const resolvedPreview: Record<string, string> = {};
  const personalPaths: Record<string, string> = {};
  const comparisonPaths: Record<string, string> = {};
  for (const widget of layout?.widgets || []) {
    const id = widget.instance_id;
    const view = views.get(keyFor(widget));
    const hrefs = paths[id];
    if (!hrefs) continue;
    if (view?.draftPreview && hrefs.includes(view.draftPreview.base)) {
      resolvedPreview[id] = view.draftPreview.base + '&draft_id=' + encodeURIComponent(view.draftPreview.id);
    }
    const selectedDay = widget.filters.day || layout?.selected_day;
    if (widget.type === 'operational_day' && selectedDay && isTeacher && identityId && !view?.schoolView) {
      personalPaths[id] = '/api/teacher/schedule?start_day=' + encodeURIComponent(selectedDay);
    }
    if (widget.type === 'day_changes' && view?.comparison && view.comparison !== 'template') {
      const base = hrefs.find(href => href.startsWith(dayEndpoint + '?'));
      if (base) comparisonPaths[id] = base + '&compare=' + view.comparison;
    }
  }
  const sourcePaths = editing ? [] : [...new Set([
    ...Object.keys(layout?.requests || {}), ...Object.values(personalPaths), ...Object.values(resolvedPreview), ...Object.values(comparisonPaths),
  ])];
  const data = useSources(api, sourcePaths, dashboardRevision);
  const dayReport = data<DayReport>(sourcePaths.find(href => href === withDay(dayEndpoint, layout?.selected_day)));
  const now = useResume(refresh, dayReport.data?.timezone || 'Europe/Moscow', layout?.school_day);

  function body(widget: Widget) {
    const key = keyFor(widget);
    const view = views.get(key);
    const hrefs = paths[widget.instance_id] || [];
    const returnTo = '/admin?' + new URLSearchParams({...(layout?.selected_day ? {day:layout.selected_day} : {}), return_widget:widget.instance_id});
    const sourceDay = panelSource<DayReport>(data, hrefs, dayEndpoint);
    const sourceJournal = panelSource<JournalReport>(data, hrefs, journalsEndpoint);
    const retry = reloadCards;
    if (layout?.unavailable_instances?.includes(widget.instance_id)) return <p className="today-note">Источник этого виджета временно недоступен.</p>;
    if (widget.type === 'operational_day') return <SourceView source={sourceDay} label="Опубликованное расписание временно недоступно." retry={retry}>{day =>
      <ScheduleBody data={day} personal={data<PersonalReport>(personalPaths[widget.instance_id])} isPersonal={isTeacher}
        schoolView={Boolean(view?.schoolView)}
        linkView={() => update(key, current => ({...current, schoolView:!current.schoolView}))}
        identityId={identityId} navigate={navigate} returnTo={returnTo} today={layout?.school_day || day.day}
        selectedDay={layout?.selected_day} now={now} refresh={retry} expanded={widget.expanded} />}</SourceView>;
    if (widget.type === 'day_changes') {
      const comparison = view?.comparison || 'template';
      const alternate = comparisonPaths[widget.instance_id];
      const requested = alternate ? data<DayReport>(alternate) : sourceDay;
      return <SourceView source={{...requested, data:requested.data || sourceDay.data}}
        label="Изменения расписания временно недоступны." retry={retry}>{day =>
        <ChangesBody data={day} navigate={navigate} returnTo={returnTo} selectedDay={layout?.selected_day} comparison={comparison}
          expanded={widget.expanded} setComparison={mode => update(key, current => ({...current, comparison:mode}))} />}</SourceView>;
    }
    if (widget.type === 'attention') return <>
      <SourceView source={sourceDay} label="Проверка расписания временно недоступна." retry={retry}>{day =>
        <>{day.day !== layout?.selected_day && <p className="today-note">{dayText(day.day, true)}</p>}<DayProblems data={day} navigate={navigate} returnTo={returnTo} expanded={widget.expanded} /></>}</SourceView>
      {hrefs.some(href => href.split('?')[0] === journalsEndpoint) && <SourceView source={sourceJournal} label="Состояние журналов временно недоступно." retry={retry}>{journals =>
        <JournalBody data={journals} href={hrefs.find(href => href.split('?')[0] === journalsEndpoint)} navigate={navigate} returnTo={returnTo} issuesOnly expanded={widget.expanded} />}</SourceView>}
    </>;
    if (widget.type === 'next_week_drafts') {
      const href = hrefs[0];
      return <SourceView source={data<DraftReport>(href)} label="Черновики следующей недели временно недоступны." retry={retry}>{drafts =>
        <DraftBody data={drafts} preview={data<DraftReport>(resolvedPreview[widget.instance_id])} navigate={navigate}
          returnTo={returnTo} expanded={widget.expanded} select={id => {
          if (view?.draftPreview?.id === id) reloadCards();
          update(key, current => ({...current, draftPreview:{id, base:href}}));
        }} />}</SourceView>;
    }
    if (widget.type === 'journals') return <SourceView source={sourceJournal} label="Журналы временно недоступны." retry={retry}>{journals =>
      <JournalBody data={journals} href={hrefs[0]} navigate={navigate} returnTo={returnTo} expanded={widget.expanded} settings={todayPath(pinnedDay, true)} />}</SourceView>;
    if (widget.type === 'occupied_rooms') return <SourceView source={sourceDay} label="Сведения о кабинетах временно недоступны." retry={retry}>{day =>
      <><p className="today-note">{dayText(day.day, true)}</p>
        <p>{!day.publication.published ? day.publication.origin === 'withdrawn' ? 'Публикация недели отозвана.' : 'Неделя не опубликована.' : day.rooms.occupied.length
          ? `Кабинетов занято · ${day.rooms.occupied.length}` : 'В опубликованном дне кабинеты не назначены.'}</p>
        <WidgetDetails list="rooms" total={day.rooms.occupied.length} label="Назначенные кабинеты" expanded={widget.expanded}>
          {limit => <p>{day.rooms.occupied.slice(0, limit).join(', ')}</p>}
        </WidgetDetails>
        <p className="today-note">Полнота справочника помещений не подтверждена.</p>
        {day.publication.published && <Link href={publishedPath(day.publication, day.day, undefined, returnTo)} navigate={navigate}>Открыть расписание</Link>}
      </>}</SourceView>;
    return <SourceView source={data<LoadReport>(hrefs[0])} label="Нагрузка временно недоступна." retry={retry}>{load =>
      <LoadBody data={load} href={hrefs[0]} report={widget.type === 'teacher_load' ? 'teachers' : 'classes'} navigate={navigate}
        returnTo={returnTo} expanded={widget.expanded} />}</SourceView>;
  }

  const displayDay = layout?.selected_day || pinnedDay;
  return <div className="admin-today" data-admin-today-day={!editing ? layout?.selected_day : undefined}>
    <div className="today-toolbar">
      <div className="today-day-control">
        {displayDay && <span className="today-day-label">{dayText(displayDay, true)}</span>}
        <label><span>Выбрать день</span><input name="day" type="date" value={displayDay || ''} disabled={editing}
          onChange={event => event.target.value ? navigate(todayPath(event.target.value)) : navigate('/admin')}/></label>
        {pinnedDay && !editing && <Link href="/admin" navigate={navigate}>Сегодня</Link>}
      </div>
      <div className="today-card-links">
        {editing ? <Link href={returnTo} navigate={navigate}><ArrowLeft size={16}/> К рабочему столу</Link>
          : <>
            <button className="admin-button admin-button--quiet" onClick={refresh}><RefreshCw size={15}/> Обновить</button>
            {layout && !layout.read_only && <Link href={todayPath(pinnedDay, true)} navigate={navigate}><LayoutGrid size={16}/> Настроить рабочий стол</Link>}
          </>}
      </div>
    </div>
    {notice && <output className="today-notice">{notice}</output>}
    {Boolean(received.error) && <div className="today-source-error">
      <output>{denied ? 'Доступ к рабочему столу не подтверждён. Войдите снова.' : 'Настройки рабочего стола временно недоступны.'}</output>
      <button className="today-link" onClick={refresh}>Повторить</button>
    </div>}
    {!layout && received.loading && <output className="today-note">Загружаем рабочий стол…</output>}
    {layout?.read_only && <p className="today-empty">Раскладка сохранена в более новой версии приложения. Обновите приложение, чтобы открыть её.</p>}
    {layout && !layout.read_only && (editing ? <WorkspaceEditor layout={layout} layoutHref={layoutHref} api={api}
      onSaved={(result, message, done) => {
        setSaved(result);
        setNotice(message);
        if (done) navigate(returnTo);
      }} />
      : layout.widgets.length ? <div className="today-grid">{layout.widgets.map(widget => {
        const Icon = icons[widget.type] || LayoutGrid;
        const key = keyFor(widget);
        const title = widget.type === 'operational_day' && isTeacher && !views.get(key)?.schoolView
          ? 'Моё расписание' : layout.catalog[widget.type]?.title || 'Виджет временно недоступен';
        return <TodayViewScope.Provider key={key} value={key}><section className={`today-panel today-panel--${widget.size}`} aria-label={title}
          data-admin-scroll-anchor={`widget:${widget.instance_id}`}>
          <div className="today-panel-heading"><Icon size={20} aria-hidden="true"/><h2>{title}</h2></div>
          {body(widget)}
        </section></TodayViewScope.Provider>;
      })}</div> : <section className="today-empty">
        <h2>Рабочий стол пуст</h2><p>Выберите виджеты, которые хотите видеть при входе.</p>
        <Link href={todayPath(pinnedDay, true)} navigate={navigate}>Добавить виджеты <Plus size={16}/></Link>
      </section>)}
  </div>;
}

type RecordResponse = { record: Lesson | DayAlert; day: string; publication: Publication; related?: Lesson[] };
export function OperationalRecord({ api, navigate, search }: Pick<TodayProps, 'api' | 'navigate' | 'search'>) {
  const params = new URLSearchParams(search);
  const day = params.get('day');
  const edition = params.get('edition');
  const record = params.get('record');
  const remarks = params.get('view') === 'remarks';
  const showProblems = params.get('view') === 'problems';
  const showChanges = params.get('view') === 'changes';
  const mode = params.get('compare');
  const comparison: ComparisonMode = mode === 'revision' || mode === 'calendar' ? mode : 'template';
  const requestedReturn = params.get('return_to');
  const validDay = day && isDay(day) ? day : undefined;
  const analyticsReturn = requestedReturn && /^\/admin\/analytics(?:\?|$)/.test(requestedReturn) ? requestedReturn : undefined;
  const reportReturn = adminOperationsReturnPath(requestedReturn);
  const returnTo = reportReturn || analyticsReturn || adminTodayReturnPath(requestedReturn) || todayPath(validDay);
  const listView = showChanges ? 'changes' : showProblems ? 'problems' : remarks ? 'remarks' : 'record';
  const reportParams = new URLSearchParams(search);
  reportParams.delete('role');
  const reportPath = adminOperationsReturnPath('/admin/operations/day?' + reportParams);
  const path = validDay && (remarks || showProblems || showChanges || edition && record) ? dayEndpoint + '?' + new URLSearchParams({
    day: validDay, ...(edition ? {edition} : {}), ...(record ? {record} : {}),
    ...(mode || showChanges ? {compare:comparison} : {}),
    ...(params.get('basis_edition') ? {basis_edition:params.get('basis_edition')!} : {}),
  }) : undefined;
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(current => current + 1);
  const sources = useSources(api, path ? [path] : [], revision);
  const result = sources<RecordResponse>(path);
  const remarkSource = sources<DayReport>(path);
  useResume(refresh, 'Europe/Moscow', undefined, Boolean(path));
  const stale = (result.error as WorkspaceError | undefined)?.status === 409;
  return <TodayViewScope.Provider value={operationsViewKey(validDay || '', listView, returnTo)}><div className="admin-today">
    <Link href={returnTo} navigate={navigate}><ArrowLeft size={16}/> {reportReturn || analyticsReturn ? 'К отчёту' : 'К рабочему столу'}</Link>
    <section className="today-panel">
      <h2>{showChanges ? 'Сравнение расписания' : remarks || showProblems ? 'Замечания к опубликованному дню' : 'Запись опубликованного дня'}</h2>
      {stale ? <div className="today-source-error"><output>Состояние публикации изменилось. Откройте день, чтобы увидеть актуальные записи.</output>
        <Link href={remarks && validDay ? '/admin/operations/day?' + new URLSearchParams({day: validDay, view: 'remarks', return_to: returnTo}) : reportReturn || todayPath(validDay)} navigate={navigate}>
          Открыть текущую редакцию</Link></div>
        : !path ? <p className="today-note">Выберите запись на рабочем столе.</p>
        : showChanges ? <SourceView source={remarkSource} retry={refresh} label="Сравнение временно недоступно.">{data =>
          <ChangesBody data={data} navigate={navigate} returnTo={returnTo} reportPath={reportPath || undefined} full comparison={comparison} setComparison={value => {
            params.set('compare', value);
            navigate('/admin/operations/day?' + params);
          }}/>
        }</SourceView>
        : remarks || showProblems ? <SourceView source={remarkSource} retry={refresh} label="Замечания временно недоступны.">{data =>
          <DayProblems data={remarks ? {...data, alerts: data.alerts.filter(alert => alert.code === 'deferred_lesson')} : data}
            navigate={navigate} returnTo={reportPath || returnTo} full />}
        </SourceView> : <SourceView source={result} retry={refresh} label="Запись временно недоступна.">{data =>
          <RecordBody record={data.record} publication={data.publication} related={data.related || []} day={data.day} returnTo={returnTo} navigate={navigate} />}</SourceView>}
    </section>
  </div></TodayViewScope.Provider>;
}
