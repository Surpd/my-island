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
};
const timeRange = (start?: string | null, end?: string | null) => start && end ? start.slice(0, 5) + '–' + end.slice(0, 5) : 'Интервал неизвестен';
const formatText = (value?: string | null) => value ? formatLabels[value] || 'Другой формат' : 'Формат не указан';
const activityText = (value: string) => activityLabels[value] || 'Другое занятие';
const coverage = (row: Workload): Coverage => row.coverage_status === 'complete' && row.duration_coverage !== 'complete' ? 'partial' : row.coverage_status;

function WeekCoverage({weeks, status, children, refreshedAt}: {
  weeks: ScheduleWeek[]; status: Coverage; children?: ReactNode; refreshedAt?: string;
}) {
  return <section className="analytics-section admin-panel">
    <div className="analytics-section-heading"><h2>Опубликованные недели</h2><Pill kind={status}>{coverageLabels[status]}</Pill></div>
    <p>{weeks.filter(week => week.published).length} из {weeks.length} недель опубликовано{refreshedText(refreshedAt)}.</p>
    {children}
    {!!weeks.length && <details className="analytics-disclosure"><summary>Покрытие по неделям</summary>
      <DataTable title="Покрытие по неделям" headers={['Неделя с', 'Источник', 'Покрытие']}>
        {weeks.map(week => <tr key={week.week_start}>
          <th scope="row">{dateText(week.week_start)}</th>
          <td>{weekOrigins[week.origin] || (week.published ? 'Опубликованная редакция' : 'Нет подтверждённой редакции')}</td>
          <td>{coverageLabels[week.published ? week.coverage === 'complete' ? 'complete' : 'partial' : 'unavailable']}</td>
        </tr>)}
      </DataTable>
    </details>}
  </section>;
}

function DailyRows({row, teacher}: {row: Workload; teacher?: boolean}) {
  const days = row.day_summaries ?? row.observed_day_summaries;
  return <section className="analytics-section admin-panel"><h2>Интервалы по дням</h2>
    {!days?.length ? <Empty>В доступной части периода интервалы не найдены.</Empty> :
      <DataTable title="Интервалы по дням" headers={['День', 'Первое и последнее занятие', 'Размах дня, мин', 'Занято, мин', 'Окна, мин', ...(teacher ? ['Пересечения'] : [])]}>
        {days.map(day => <tr key={day.date}><th scope="row">{dateText(day.date)}</th><td>{timeRange(day.first_start, day.last_end)}</td>
          <td>{count(day.window_minutes)}</td><td>{count(day.occupied_minutes)}</td><td>{count(day.gap_minutes)}</td>
          {teacher && <td>{day.conflicts?.length ? day.conflicts.map(item => timeRange(item.start_time, item.end_time)).join(', ') : count(day.conflict_minutes)}</td>}
        </tr>)}
      </DataTable>}
  </section>;
}

function Assignments({row, navigate, returnTo}: {row: Workload; navigate: Navigate; returnTo: string}) {
  const [limit, setLimit] = useState(20);
  const items = row.items || [];
  return <section className="analytics-section admin-panel"><div className="analytics-section-heading"><h2>Исходные назначения</h2><small>{items.length} наблюдений</small></div>
    {!items.length ? <Empty>В доступной части периода назначения не найдены.</Empty> :
      <DataTable title="Исходные назначения" headers={['Занятие', 'День и время', 'Формат', 'Длительность, мин', 'Источник']}>
        {items.slice(0, limit).map(item => <tr key={item.id || item.occurrence_id}>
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
    {items.length > limit && <button type="button" className="admin-button admin-button--quiet" onClick={() => setLimit(limit + 20)}>Показать ещё назначения</button>}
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
    <Metrics values={[
      ['Назначено в плане', observedValue(value.baseline_scheduled_minutes, value.observed_baseline_scheduled_minutes, ' мин')],
      ['Назначено в публикациях', observedValue(row.scheduled_minutes, row.observed_scheduled_minutes, ' мин')],
      ['Разница', value.scheduled_minutes_delta != null ? (value.scheduled_minutes_delta > 0 ? '+' : '') + value.scheduled_minutes_delta + ' мин' : 'Нет данных'],
    ]} />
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
  return <DataTable title={title} headers={[title, ...fields(rows[0]).map(([label]) => label), 'Покрытие']}>
    {rows.map(row => {
      const [id, label, subtitle] = name(row);
      return <tr key={id}><th scope="row"><button type="button" className="admin-link" onClick={() => onSelect(id)}>{label}</button>
        {subtitle && <small>{subtitle}</small>}</th>
        {fields(row).map(([key, value]) => <td key={key}>{value}</td>)}
        <td><Pill kind={coverage(row)}>{coverageLabels[coverage(row)]}</Pill></td>
      </tr>;
    })}
  </DataTable>;
}

const teacherFields = (row: TeacherWorkload): Metric[] => [
  ['Занятия', observedValue(row.lesson_count, row.observed_lesson_count)],
  ['Назначено', observedValue(row.scheduled_minutes, row.observed_scheduled_minutes, ' мин')],
  ['Занято', observedValue(row.occupied_minutes, row.observed_occupied_minutes, ' мин')],
  ['Окна', observedValue(row.gap_minutes, row.observed_gap_minutes, ' мин')],
  ['Пересечения', observedValue(row.conflict_minutes, row.observed_conflict_minutes, ' мин')],
  ['Факультативы', observedValue(row.optional_minutes, row.observed_optional_minutes, ' мин')],
];
function classFields(row: ClassWorkload): Metric[] {
  const days = row.day_summaries ?? row.observed_day_summaries;
  function total(key: 'window_minutes' | 'gap_minutes') {
    const values = days?.map(day => day[key]).filter(value => value != null);
    return values?.length ? values.reduce((result, value) => result + value, 0) : days?.length === 0 ? 0 : null;
  }
  return [
    ['Обязательные занятия', observedValue(row.lesson_count, row.observed_lesson_count)],
    ['Занятые интервалы', observedValue(row.scheduled_minutes, row.observed_scheduled_minutes, ' мин')],
    ['Назначено', observedValue(row.assignment_minutes, row.observed_assignment_minutes, ' мин')],
    ['Размах дней', observedValue(row.window_minutes ?? (row.day_summaries && total('window_minutes')),
      row.observed_window_minutes ?? total('window_minutes'), ' мин')],
    ['Окна', observedValue(row.gap_minutes ?? (row.day_summaries && total('gap_minutes')),
      row.observed_gap_minutes ?? total('gap_minutes'), ' мин')],
    ['Дополнительные занятия', observedValue(row.optional_lesson_count, row.observed_optional_lesson_count)],
    ['Дополнительные минуты', observedValue(row.optional_minutes, row.observed_optional_minutes, ' мин')],
  ];
}

export function Teachers({request, params, navigate, live}: Props) {
  const id = params.get('teacher_id');
  const filters = selectQuery(params, ['start_day', 'end_day', 'teacher_id', 'group_id', 'activity_type', 'activity_format']);
  const response = useAnalyticsRequest<TeacherReport>(request, '/api/admin/analytics/teachers?' + queryWith(filters, {compact: id ? null : 'true'}), live);
  const data = response.data;
  const row = id ? data?.teachers.find(teacher => String(teacher.teacher_id) === id) : undefined;
  const reportCoverage = data?.coverage_status === 'complete' && data.teachers.some(teacher => coverage(teacher) !== 'complete') ? 'partial' : data?.coverage_status;
  return <>
    <RequestNotice {...response} />
    {data && <>
      <WeekCoverage weeks={data.coverage.weeks} status={row ? coverage(row) : reportCoverage || 'unavailable'} refreshedAt={response.refreshedAt}>
        {!!data.coverage.unassigned_teacher_items && <p>Занятия без подтверждённого преподавателя · {count(data.coverage.unassigned_teacher_items)}.</p>}
      </WeekCoverage>
      {id ? row ? <>
        <section className="analytics-section admin-panel"><h2>{row.teacher_name}</h2><Metrics values={teacherFields(row)} /></section>
        <DailyRows row={row} teacher /><Comparison row={row} key={'comparison:' + id} />
        <Assignments row={row} navigate={navigate} returnTo={analyticsUrl(params)} key={id} />
      </> : <Empty>Преподаватель не найден в выбранном периоде.</Empty> : <section className="analytics-section admin-panel"><h2>Нагрузка преподавателей</h2>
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
      || data?.groups.some(group => coverage(group) !== 'complete') ? 'partial' : 'complete';
  return <>
    <RequestNotice {...response} />
    {data && <>
      <WeekCoverage weeks={weeks} status={row ? coverage(row) : reportCoverage} refreshedAt={response.refreshedAt}>
        {!!data.coverage.unknown_audience_items && <p>Назначения с неполным покрытием аудитории · {count(data.coverage.unknown_audience_items)}.</p>}
        {!!data.coverage.unknown_parent_items && <p>Историческая принадлежность группы не подтверждена · {count(data.coverage.unknown_parent_items)} назначений.</p>}
      </WeekCoverage>
      {id ? row ? <>
        <section className="analytics-section admin-panel"><h2>{row.group_name}</h2><Metrics values={classFields(row)} /></section>
        <DailyRows row={row} /><Distributions row={row} />
        <Assignments row={row} navigate={navigate} returnTo={analyticsUrl(params)} key={id} />
      </> : <Empty>Группа не найдена с выбранными фильтрами.</Empty> : <section className="analytics-section admin-panel"><h2>Нагрузка классов и групп</h2>
        <WorkloadTable rows={data.groups} title="Класс или группа" fields={classFields}
          name={group => [group.group_id, group.group_name, groupTypes[group.group_type] || 'Учебная группа']}
          onSelect={group_id => navigate(analyticsUrl(params, {group_id}))} />
      </section>}
    </>}
  </>;
}
