'use client';

import { useState, type ReactNode } from 'react';
import { ArrowUpRight } from 'lucide-react';
import {
  dateText, observedValue, useAnalyticsRequest, weekOf, type AnalyticsApi, type ClassReport, type ClassWorkload,
  type Coverage, type ScheduleWeek, type ScheduledItem, type TeacherReport, type TeacherWorkload, type Workload,
} from './admin-analytics-data';
import {
  activityLabels, analyticsUrl, count, coverageLabels, DataTable, Empty, formatLabels, groupTypes,
  Metrics, Pill, queryWith, refreshedText, RequestNotice, selectQuery, type Navigate,
} from './admin-analytics-ui';

type Props = {request: AnalyticsApi; params: URLSearchParams; navigate: Navigate; live: boolean};
const changeLabels: Record<string, string> = {
  moved: 'Перенос', duration_changed: 'Изменена длительность', teacher_replaced: 'Замена преподавателя',
  teachers_changed: 'Изменился состав преподавателей', cancelled: 'Отмена', added: 'Добавлено',
  unmatched_baseline: 'Назначение плана не сопоставлено', unmatched_published: 'Опубликованное назначение не сопоставлено',
};
const weekOrigins: Record<string, string> = {
  manual_week: 'Ручная публикация', approved_materialization: 'Утверждённая неделя',
  missing: 'Нет публикации', broken_head: 'Редакция недоступна', template_only: 'Есть только базовый план',
  withdrawn: 'Публикация отозвана',
};
const timeRange = (start?: string | null, end?: string | null) => start && end ? start.slice(0, 5) + '–' + end.slice(0, 5) : 'Интервал неизвестен';
const formatText = (value?: string | null) => value ? formatLabels[value] || 'Другой формат' : 'Формат не указан';
const activityText = (value: string) => activityLabels[value] || 'Другое занятие';
const classWorkloadExplanation = 'Считаются назначения по классу и его подгруппам. Параллельные занятия могут быть назначены разным ученикам.';
const coverage = (row: Workload): Coverage => row.coverage_status === 'complete' && row.duration_coverage !== 'complete' ? 'partial' : row.coverage_status;

function WeekCoverage({weeks, status, children, refreshedAt, navigate, params, retry}: {
  weeks: ScheduleWeek[]; status: Coverage; children?: ReactNode; refreshedAt?: string;
  navigate: Navigate; params: URLSearchParams; retry: () => void;
}) {
  const available = weeks.filter(week => week.published).length;
  const unavailable = weeks.filter(week => !week.published && !['broken_head', 'withdrawn'].includes(week.origin));
  const broken = weeks.filter(week => week.origin === 'broken_head');
  const withdrawn = weeks.filter(week => week.origin === 'withdrawn');
  const unresolved = weeks.reduce((total, week) => total + (week.unresolved_items || 0), 0);
  const unknown = weeks.some(week => week.published && week.coverage !== 'complete' && week.unresolved_items == null);
  const hasUncertainRecords = status === 'partial' && (unresolved > 0 || unknown);
  const openWeek = (week: ScheduleWeek) => navigate('/admin/schedule/published?' + queryWith({
    week_start: week.week_start, return_to: analyticsUrl(params),
  }, {edition: week.effective_week_id}));
  return <section className="analytics-section admin-panel">
    <div className="analytics-section-heading"><h2>Опубликованные недели</h2><Pill kind={status}>{coverageLabels[status]}</Pill></div>
    <p>{available} из {weeks.length} недель опубликовано{refreshedText(refreshedAt)}.</p>
    {unavailable.length > 0 && <p>{available ? 'Часть выбранного периода ещё не опубликована.'
      : weeks.length === 1 ? 'Неделя ещё не опубликована.' : 'Выбранные недели ещё не опубликованы.'}</p>}
    {broken.length > 0 && <p>Не удалось прочитать подтверждённую редакцию. <button type="button" className="admin-link" onClick={retry}>Повторить загрузку</button></p>}
    {withdrawn.length > 0 && <p>Отозваны публикации недель с {withdrawn.map(week => dateText(week.week_start)).join(', ')}.</p>}
    {unresolved > 0 && <p>Записи, отложенные до уточнения в выбранном периоде · {count(unresolved)}.</p>}
    {unknown && <p>Архив публикации не позволяет проверить полноту отдельных назначений.</p>}
    {available > 0 && <p>{status === 'complete' ? 'Показаны назначения из опубликованного расписания.'
      : 'Показаны только подтверждённые назначения из доступных публикаций. Итоги за весь период могут измениться.'}
      {hasUncertainRecords && ' Полноту отдельных строк нельзя установить по записям без подтверждённой связи.'}</p>}
    {children}
    {!!weeks.length && <details className="analytics-disclosure"><summary>Покрытие по неделям и действия</summary>
      <DataTable title="Покрытие по неделям" headers={['Неделя с', 'Источник', 'Покрытие', 'Действия']}>
        {weeks.map(week => <tr key={week.week_start}>
          <th scope="row">{dateText(week.week_start)}</th>
          <td>{weekOrigins[week.origin] || (week.published ? 'Опубликованная редакция' : 'Нет подтверждённой редакции')}</td>
          <td>{coverageLabels[week.published ? week.coverage === 'complete' ? 'complete' : 'partial' : 'unavailable']}</td>
          <td>
            {(week.published || week.origin === 'broken_head') && <button type="button" className="admin-link" onClick={() => openWeek(week)}>Открыть неделю</button>}
            {!week.published && week.origin !== 'broken_head' && <button type="button" className="admin-link"
              onClick={() => navigate('/admin/schedule/constructor?' + queryWith({edit_date: week.week_start, return_to: analyticsUrl(params)}))}>Перейти к черновику</button>}
            {week.unresolved_days?.map(day => <div key={day}><button type="button" className="admin-link"
              onClick={() => navigate('/admin/operations/day?' + queryWith({
                day, view: 'remarks', return_to: analyticsUrl(params),
              }, {edition: week.effective_week_id}))}>Замечания за {dateText(day)}</button></div>)}
          </td>
        </tr>)}
      </DataTable>
    </details>}
  </section>;
}

function DailyCounts({row, teacher}: {row: Workload; teacher?: boolean}) {
  const days = Object.entries(row.daily_counts ?? row.observed_daily_counts ?? {});
  const hasCancellation = days.some(([, value]) => value.cancelled);
  const activeCount = (value: number) => !teacher && !value && row.coverage_status !== 'complete' ? '—' : count(value);
  return <section className="analytics-section admin-panel"><h2>Занятия по дням</h2>
    {days.length ? <DataTable title="Занятия по дням" headers={['День', 'Уроки', 'Другие занятия', ...(teacher ? ['Ответственность за практикум'] : []), ...(hasCancellation ? ['Подтверждённые отмены'] : [])]}>
      {days.map(([day, value]) => <tr key={day}><th scope="row">{dateText(day)}</th><td>{activeCount(value.lessons)}</td>
        <td>{activeCount(value.activities)}</td>{teacher && <td>{count(value.responsibilities)}</td>}
        {hasCancellation && <td>{value.cancelled || '—'}</td>}</tr>)}
    </DataTable> : <Empty>{row.coverage_status === 'complete' ? 'В опубликованном расписании выбранного периода занятий нет.'
      : 'В доступной части периода подтверждённых занятий нет.'}</Empty>}
  </section>;
}

function DailyRows({row, teacher}: {row: Workload; teacher?: boolean}) {
  const days = row.day_summaries ?? row.observed_day_summaries;
  return <section className="analytics-section admin-panel"><h2>Интервалы по дням</h2>
    {!days?.length ? <Empty>Интервалы занятий за выбранный период отсутствуют.</Empty> :
      <DataTable title="Интервалы по дням" headers={['День', 'Первое и последнее занятие', 'Размах дня, мин', 'Занято, мин', 'Окна, мин', ...(teacher ? ['Пересечения'] : [])]}>
        {days.map(day => <tr key={day.date}><th scope="row">{dateText(day.date)}</th><td>{timeRange(day.first_start, day.last_end)}</td>
          <td>{count(day.window_minutes)}</td><td>{count(day.occupied_minutes)}</td><td>{count(day.gap_minutes)}</td>
          {teacher && <td>{day.conflicts?.length ? day.conflicts.map(item => timeRange(item.start_time, item.end_time)).join(', ') : count(day.conflict_minutes)}</td>}
        </tr>)}
      </DataTable>}
  </section>;
}

function Assignments({row, navigate, params}: {row: Workload; navigate: Navigate; params: URLSearchParams}) {
  const items = row.items || [];
  const requestedLimit = Number(params.get('assignments'));
  const limit = requestedLimit >= 20 && Number.isSafeInteger(requestedLimit) ? Math.min(items.length, requestedLimit) : 20;
  const returnTo = analyticsUrl(params);
  function showMore() {
    const target = new URL(analyticsUrl(params, {assignments: String(limit + 20)}), window.location.origin);
    const url = new URL(window.location.href);
    if (url.hash.startsWith('#/admin/')) url.hash = target.pathname + target.search;
    else {
      const transport = url.searchParams.get('role');
      url.pathname = target.pathname;
      url.search = target.search;
      if (transport) url.searchParams.set('role', transport);
    }
    window.history.replaceState(window.history.state, '', url);
    window.dispatchEvent(new Event('my-island:admin-view-changed'));
  }
  return <section className="analytics-section admin-panel"><div className="analytics-section-heading"><h2>Исходные назначения</h2><small>{items.length} наблюдений</small></div>
    {!items.length ? <Empty>В доступной части периода назначения не найдены.</Empty> :
      <DataTable title="Исходные назначения" headers={['Занятие', 'День и время', 'Формат', 'Длительность, мин', 'Источник']}>
        {items.slice(0, limit).map(item => <tr key={item.id || item.occurrence_id} data-admin-scroll-anchor={'assignment:' + (item.id || item.occurrence_id)}>
          <th scope="row">{item.activity || activityText(item.activity_type)}
            {!!item.audiences?.length && <small>{item.audiences.join(' · ')}</small>}
            {item.room && <small>Кабинет {item.room}</small>}
          </th>
          <td>{dateText(item.date)}<small>{timeRange(item.start_time, item.end_time)}</small></td>
          <td>{activityText(item.activity_type)}<small>{formatText(item.activity_format || item.delivery_mode)}</small>
            {item.role === 'responsible' && <small>Ответственный за практику</small>}
          </td>
          <td>{count(item.duration_minutes)}</td>
          <td>
            {item.provenance.sources.map((source, index) => <div key={source.block_key + ':' + source.assignment_id}>
              <button type="button" className="admin-link" onClick={() => navigate('/admin/schedule/published?' + queryWith({
                week_start: weekOf(item.date).start_day, day: item.date, block: source.block_key,
                edition: item.provenance.effective_week_id || '', return_to: returnTo,
              }))}>{index === 0 ? 'Открыть в расписании' : 'Открыть назначение ' + (index + 1)} <ArrowUpRight size={14} /></button>
              {source.lesson_id && <button type="button" className="admin-link" onClick={() => navigate('/admin/schedule/constructor?' + queryWith({
                edit_date: item.date, return_to: returnTo,
              }, {lesson: source.lesson_id}))}>Открыть в конструкторе <ArrowUpRight size={14} /></button>}
            </div>)}
            <details className="analytics-source"><summary>Идентификаторы источника</summary>
              {item.provenance.sources.map(source => <small key={source.block_key + ':' + source.assignment_id}>
                Блок {source.block_key} · назначение {source.assignment_id}
              </small>)}
              {item.provenance.effective_week_id && <small>Редакция {item.provenance.effective_week_id}</small>}
            </details>
          </td>
        </tr>)}
      </DataTable>}
    {items.length > limit && <button type="button" className="admin-button admin-button--quiet" onClick={showMore}>Показать ещё назначения</button>}
  </section>;
}

function Comparison({row}: {row: TeacherWorkload}) {
  const value = row.comparison;
  const [limit, setLimit] = useState(20);
  if (!value) return null;
  const changes = value.changes || [];
  function itemText(item: ScheduledItem | null) {
    return item ? <>{item.activity || activityText(item.activity_type)}<small>{dateText(item.date)} · {timeRange(item.start_time, item.end_time)} · {observedValue(item.duration_minutes, null, ' мин')}</small>
      <small>{item.role === 'lead' ? 'Ведёт занятие' : item.role === 'responsible' ? 'Ответственный за практику' : 'Без назначения этого преподавателя'}</small>
      <small>{item.provenance.sources.map(source => 'Блок ' + source.block_key).join(' · ')}</small></> : '—';
  }
  return <section className="analytics-section admin-panel"><div className="analytics-section-heading"><h2>Сравнение с базовым планом</h2>
    <Pill kind={value.baseline_coverage}>{coverageLabels[value.baseline_coverage]}</Pill></div>
    <p>Для каждой опубликованной недели используется закреплённая редакция плана.</p>
    <details className="analytics-disclosure"><summary>Сравнение длительности</summary><Metrics values={[
      ['Назначено в плане', observedValue(value.baseline_scheduled_minutes, value.observed_baseline_scheduled_minutes, ' мин')],
      ['Назначено в публикациях', observedValue(row.scheduled_minutes, row.observed_scheduled_minutes, ' мин')],
      ['Разница', value.scheduled_minutes_delta != null ? (value.scheduled_minutes_delta > 0 ? '+' : '') + value.scheduled_minutes_delta + ' мин' : 'Нет данных'],
    ]} /></details>
    {value.weeks.length > 0 && <details className="analytics-disclosure"><summary>Редакции базового плана</summary><ul>
      {value.weeks.map(week => <li key={week.week_start}>{dateText(week.week_start)} · {week.baseline_known ? 'План подтверждён' : 'План не подтверждён'}{week.base_version_id && <small> · {week.base_version_id}</small>}</li>)}
    </ul></details>}
    {changes.length > 0 ? <DataTable title="Различия между базовым планом и публикациями" headers={['Изменение', 'В плане', 'В публикации']}>
      {changes.slice(0, limit).map((change, index) => <tr key={index}>
        <th scope="row">{change.kinds.map(kind => changeLabels[kind] || 'Изменение').join(' · ')}</th>
        <td>{itemText(change.before)}</td><td>{itemText(change.after)}</td>
      </tr>)}
    </DataTable> : <Empty>{value.baseline_coverage === 'complete' && row.coverage_status === 'complete' ? 'Изменений не найдено.' : 'Для доступной части периода изменений не найдено.'}</Empty>}
    {changes.length > limit && <button type="button" className="admin-button admin-button--quiet" onClick={() => setLimit(limit + 20)}>Показать ещё изменения</button>}
  </section>;
}

function Distributions({row}: {row: ClassWorkload}) {
  const tables = [
    {title: 'По предметам', itemLabel: 'Предмет', values: row.subject_minutes ?? row.observed_subject_minutes, label: (key: string) => key === 'unknown' ? 'Предмет не указан' : key},
    {title: 'По форматам', itemLabel: 'Формат', values: row.format_minutes ?? row.observed_format_minutes, label: formatText},
  ];
  return <div className="analytics-split">{tables.map(table => <section className="analytics-section admin-panel" key={table.title}>
    <h2>{table.title}</h2><p>Минуты обязательных назначений{coverage(row) === 'partial' ? ' · известная часть периода' : ''}</p>
    {table.values && Object.keys(table.values).length ? <DataTable title={table.title} headers={[table.itemLabel, 'Назначено, мин']}>
      {Object.entries(table.values).sort((a, b) => b[1] - a[1]).map(([key, minutes]) => <tr key={key}><th scope="row">{table.label(key)}</th><td>{count(minutes)}</td></tr>)}
    </DataTable> : <Empty>Распределение недоступно для этого диапазона.</Empty>}
  </section>)}</div>;
}

type Metric = [label: string, value: ReactNode];
function WorkloadTable<T extends Workload>({rows, title, name, fields, onSelect}: {
  rows: T[]; title: string; name: (row: T) => [string, string, string?];
  fields: (row: T) => Metric[]; onSelect: (id: string) => void;
}) {
  if (!rows.length) return <Empty>В доступной части периода записи не найдены.</Empty>;
  return <DataTable title={title} headers={[title, ...fields(rows[0]).map(([label]) => label)]}>
    {rows.map(row => {
      const [id, label, subtitle] = name(row);
      return <tr key={id}><th scope="row"><button type="button" className="admin-link" onClick={() => onSelect(id)}>{label}</button>
        {subtitle && <small>{subtitle}</small>}{!!row.unresolved_items && <small>Отложенные назначения · {count(row.unresolved_items)}</small>}</th>
        {fields(row).map(([key, value]) => <td key={key}>{value}</td>)}
      </tr>;
    })}
  </DataTable>;
}

function workloadCounts(row: Workload, requireCompleteForZero = false): Metric[] {
  const counts = row.activity_counts ?? row.observed_activity_counts;
  const formats = row.format_counts ?? row.observed_format_counts;
  const other = counts && Object.entries(counts).filter(([type]) => type !== 'lesson');
  const displayZero = !requireCompleteForZero || row.coverage_status === 'complete';
  return [
    ['Уроки', counts?.lesson || (counts && displayZero ? '0' : '—')],
    ['Другие занятия', other?.length ? other.map(([type, value]) => <div key={type}>{activityText(type)} · {count(value)}</div>) : other && displayZero ? '0' : '—'],
    ['Из них самостоятельная практика', formats?.independent_practice || (formats && displayZero ? '0' : '—')],
  ];
}

function teacherFields(row: TeacherWorkload): Metric[] {
  const changes = row.comparison?.change_counts;
  return [
    ...workloadCounts(row),
    ['Ответственность за практикум', count(row.responsible_count ?? row.observed_responsible_count)],
    ['Добавлено / отменено / изменено', changes && row.coverage_status !== 'unavailable' && row.comparison?.baseline_coverage !== 'unavailable'
      ? [changes.added, changes.cancelled, changes.changed].map(value => count(value)).join(' / ') : '—'],
    ['Пересечения', count(row.conflict_count ?? row.observed_conflict_count)],
  ];
}

function classFields(row: ClassWorkload): Metric[] {
  const changes = row.change_counts;
  return [
    ...workloadCounts(row, true),
    ['Блоки · добавлено / изменено', changes ? [changes.added, changes.changed].map(value => count(value)).join(' / ') : '—'],
    ['Подтверждённые отмены занятий', changes && (changes.cancelled || row.coverage_status === 'complete') ? count(changes.cancelled) : '—'],
  ];
}

function ClassCancellations({row, params, navigate}: {row: ClassWorkload; params: URLSearchParams; navigate: Navigate}) {
  const cancellations = row.cancellations || [];
  if (!cancellations.length) return null;
  return <section className="analytics-section admin-panel">
    <h2>Подтверждённые отмены</h2>
    <DataTable title="Подтверждённые отмены" headers={['Занятие', 'День и запланированное время', 'Публикация']}>
      {cancellations.map(item => <tr key={item.occurrence_id}>
        <th scope="row">{item.activity || activityText(item.activity_type)}</th>
        <td>{dateText(item.date)}<small>{timeRange(item.start_time, item.end_time)}</small></td>
        <td>{item.provenance.sources.map((source, index) => <div key={source.block_key + ':' + source.assignment_id}>
          <button type="button" className="admin-link" onClick={() => navigate('/admin/schedule/published?' + queryWith({
            week_start: weekOf(item.date).start_day, day: item.date, block: source.block_key, return_to: analyticsUrl(params),
          }, {edition: item.provenance.effective_week_id}))}>
            {index ? 'Открыть назначение ' + (index + 1) : 'Открыть в расписании'} <ArrowUpRight size={14} />
          </button>
        </div>)}</td>
      </tr>)}
    </DataTable>
  </section>;
}

function durationDetails(row: Workload, teacher?: boolean): Metric[] {
  const metric = (value: number | null | undefined) => value == null ? 'Нет данных' : count(value) + ' мин';
  return [
    ['Назначено', metric(teacher ? row.scheduled_minutes ?? row.observed_scheduled_minutes : row.assignment_minutes ?? row.observed_assignment_minutes)],
    ['Занято', metric(teacher ? row.occupied_minutes ?? row.observed_occupied_minutes : row.scheduled_minutes ?? row.observed_scheduled_minutes)],
    ['Окна', metric(row.gap_minutes ?? row.observed_gap_minutes)],
    ['Дополнительные занятия', metric(row.optional_minutes ?? row.observed_optional_minutes)],
    ...(teacher ? [['Пересечения', metric(row.conflict_minutes ?? row.observed_conflict_minutes)] as Metric] : []),
  ];
}

function WorkloadDetails({row, teacher}: {row: Workload; teacher?: boolean}) {
  return <>
    <DailyCounts row={row} teacher={teacher} />
    <details className="analytics-section admin-panel"><summary>Длительность и интервалы</summary>
      {row.duration_coverage === 'partial' && <p>У части назначений длительность не подтверждена.</p>}
      <Metrics values={durationDetails(row, teacher)} />
      <DailyRows row={row} teacher={teacher} />
      {!teacher && <Distributions row={row as ClassWorkload} />}
    </details>
  </>;
}

export function Teachers({request, params, navigate, live}: Props) {
  const id = params.get('teacher_id');
  const filters = selectQuery(params, ['start_day', 'end_day', 'teacher_id', 'group_id', 'activity_type', 'activity_format']);
  const response = useAnalyticsRequest<TeacherReport>(request, '/api/admin/analytics/teachers?' + queryWith(filters, {compact: id ? null : 'true'}), live);
  const data = response.data;
  const row = id ? data?.teachers.find(teacher => String(teacher.teacher_id) === id) : undefined;
  const reportCoverage = data?.coverage_status;
  return <>
    <RequestNotice {...response} />
    {data && <>
      <WeekCoverage weeks={data.coverage.weeks} status={reportCoverage || 'unavailable'} refreshedAt={response.refreshedAt} navigate={navigate} params={params} retry={response.retry}>
        {!!data.coverage.unassigned_teacher_items && <p>Занятия без подтверждённого преподавателя · {count(data.coverage.unassigned_teacher_items)}.</p>}
      </WeekCoverage>
      {id ? row ? <>
        <section className="analytics-section admin-panel"><h2>{row.teacher_name}</h2><Metrics values={teacherFields(row)} /></section>
        {!!row.unresolved_items && <Empty>С преподавателем связаны отложенные назначения · {count(row.unresolved_items)}. Связь найдена в архиве публикации.</Empty>}
        <WorkloadDetails row={row} teacher /><Comparison row={row} key={'comparison:' + id} />
        <Assignments row={row} navigate={navigate} params={params} key={id} />
      </> : <Empty>Преподаватель не найден в выбранном периоде.</Empty> : <section className="analytics-section admin-panel"><h2>Нагрузка преподавателей</h2>
        <p>Считаются запланированные назначения. Совместное занятие учитывается один раз у каждого ведущего преподавателя. Ответственность за самостоятельную практику показана отдельно.</p>
        {data.coverage_status === 'complete' && data.teachers.length > 0 && data.teachers.every(teacher =>
          teacher.activity_counts && !Object.values(teacher.activity_counts).some(Boolean) && !teacher.responsible_count) &&
          <Empty>В опубликованной части выбранного периода занятий по этим фильтрам нет.</Empty>}
        <WorkloadTable rows={data.teachers} title="Преподаватель" fields={teacherFields}
          name={teacher => [teacher.teacher_id, teacher.teacher_name]}
          onSelect={teacher_id => navigate(analyticsUrl(params, {teacher_id}))} />
      </section>}
    </>}
  </>;
}

export function Classes({request, params, navigate, live}: Props) {
  const id = params.get('group_id');
  const filters = selectQuery(params, ['start_day', 'end_day', 'group_id', 'group_type', 'trajectory']);
  const response = useAnalyticsRequest<ClassReport>(request, '/api/admin/analytics/classes?' + queryWith(filters, {compact: id ? null : 'true'}), live);
  const data = response.data;
  const row = id ? data?.groups.find(group => String(group.group_id) === id) : undefined;
  const weeks = data?.coverage.weeks || [];
  const reportCoverage = !weeks.some(week => week.published) ? 'unavailable'
    : data?.coverage.unknown_audience_items || data?.coverage.unknown_parent_items
      || weeks.some(week => !week.published || week.coverage !== 'complete')
      ? 'partial' : 'complete';
  return <>
    <RequestNotice {...response} />
    {data && <>
      <WeekCoverage weeks={weeks} status={reportCoverage} refreshedAt={response.refreshedAt} navigate={navigate} params={params} retry={response.retry}>
        {!!data.coverage.unknown_audience_items && <p>Назначения с неполным покрытием аудитории · {count(data.coverage.unknown_audience_items)}.</p>}
        {!!data.coverage.unknown_parent_items && <p>Историческая принадлежность группы не подтверждена · {count(data.coverage.unknown_parent_items)} назначений.</p>}
      </WeekCoverage>
      {id ? row ? <>
        <section className="analytics-section admin-panel"><h2>{row.group_name}</h2><p>{classWorkloadExplanation}</p><Metrics values={classFields(row)} /></section>
        {!!row.unresolved_items && <Empty>Отложенные назначения, связанные с учениками класса · {count(row.unresolved_items)}.</Empty>}
        <WorkloadDetails row={row} />
        <ClassCancellations row={row} params={params} navigate={navigate} />
        <Assignments row={row} navigate={navigate} params={params} key={id} />
      </> : <Empty>Группа не найдена с выбранными фильтрами.</Empty> : <section className="analytics-section admin-panel"><h2>Нагрузка классов и групп</h2>
        <p>{classWorkloadExplanation}</p>
        {reportCoverage === 'complete' && data.groups.length > 0 && data.groups.every(group =>
          group.activity_counts && !Object.values(group.activity_counts).some(Boolean)) &&
          <Empty>В опубликованной части выбранного периода занятий по этим фильтрам нет.</Empty>}
        <WorkloadTable rows={data.groups} title="Класс или группа" fields={classFields}
          name={group => [group.group_id, group.group_name, groupTypes[group.group_type] || 'Учебная группа']}
          onSelect={group_id => navigate(analyticsUrl(params, {group_id}))} />
      </section>}
    </>}
  </>;
}
