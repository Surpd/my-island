'use client';

import { useMemo, useState, type SubmitEvent } from 'react';
import { ArrowLeft, ChevronDown, RefreshCw } from 'lucide-react';
import { useAnalyticsRequest, useAnalyticsSchoolWeek, type AnalyticsApi } from './admin-analytics-data';
import { activityLabels, analyticsUrl, formatLabels, groupLabel, groupTypes, periodText, selectQuery, type Navigate } from './admin-analytics-ui';
import { Teachers, Classes } from './admin-analytics-schedule';
import { Journals } from './admin-analytics-journals';
import { journalPeriodNameWithNumber, journalPeriodNumbers } from './student-journal-view';
import { adminTodayReturnPath } from './admin-route-view';
import './admin-analytics.css';

type Props = {request: AnalyticsApi; navigate: Navigate; search: string; active?: boolean};
type Report = 'teachers' | 'classes' | 'journals';
type Option = {value: string; label: string};
type Group = {
  id: string | number; name: string; display_name?: string; group_type: string;
  base_class_name?: string | null; subject?: string | null; subject_subgroup?: string | null; exam_track?: string | null;
};
type JournalFilterRow = {source_id: string | number; grade: number; subject: string; academic_year: string | null; term_number: number | null; group_marker: string | null};
type FilterOptions = {groups: Option[]; groupTypes: Option[]; trajectories: Option[]; journals?: JournalFilterRow[]};
const reports: Record<Report, string> = {teachers: 'Преподаватели', classes: 'Классы и группы', journals: 'Журналы'};
const optionsFrom = (labels: Record<string, string>) => Object.entries(labels).map(([value, label]) => ({value, label}));
const returnContext = (params: URLSearchParams) => selectQuery(params, ['return_to', 'return_widget']);

function FilterSelect({name, label, current, options, empty, currentLabel}: {
  name: string; label: string; current: string | null; options: Option[]; empty: string; currentLabel?: string;
}) {
  const [value, setValue] = useState(current || '');
  return <label>{label}<select name={name} value={value} onChange={event => setValue(event.target.value)}><option value="">{empty}</option>
    {value && !options.some(option => option.value === value) && <option value={value}>{currentLabel || value}</option>}
    {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select></label>;
}

function FilterInput({name, label, current, type, placeholder}: {name: string; label: string; current: string | null; type?: string; placeholder?: string}) {
  return <label>{label}<input name={name} type={type || 'text'} defaultValue={current || ''} placeholder={placeholder} required={name === 'start_day' || name === 'end_day'} /></label>;
}

function ReportFilters({report, params, options, navigate}: {
  report: Report; params: URLSearchParams; options: FilterOptions; navigate: Navigate;
}) {
  const [validation, setValidation] = useState('');
  const source = params.get('source_id');
  const debts = params.get('view') === 'debts';
  const start = params.get(report === 'journals' ? 'start' : 'start_day');
  const end = params.get(report === 'journals' ? 'end' : 'end_day');
  const grade = params.get('grade');
  const availableGroups = options.journals?.filter(row => !source || String(row.source_id) === source);
  function journalOptions(field: 'academic_year' | 'group_marker', labelFor: (value: string) => string = value => value) {
    const rows = field === 'group_marker' ? availableGroups : options.journals;
    return [...new Set(rows?.map(item => item[field]))].filter((value): value is string => Boolean(value))
      .sort((a, b) => a.localeCompare(b, 'ru', {numeric: true})).map(value => ({value, label: labelFor(value)}));
  }
  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = new URLSearchParams(params);
    for (const [name, value] of new FormData(event.currentTarget)) {
      const text = typeof value === 'string' ? value.trim() : '';
      if (text) next.set(name, text);
      else next.delete(name);
    }
    next.delete('offset');
    if (report === 'journals' && !source && options.journals?.length && next.get('subject') &&
      ['grade', 'term_number', 'academic_year'].some(key => next.get(key) !== params.get(key)) &&
      !options.journals.some(row => row.subject === next.get('subject') &&
        (!next.get('grade') || String(row.grade) === next.get('grade')) &&
        (!next.get('academic_year') || row.academic_year === next.get('academic_year')) &&
        (!next.get('term_number') || String(row.term_number) === next.get('term_number')))) next.delete('subject');
    const first = next.get(report === 'journals' ? 'start' : 'start_day');
    const last = next.get(report === 'journals' ? 'end' : 'end_day');
    if (first && last && (first > last || report !== 'journals' && Date.parse(last) - Date.parse(first) >= 366 * 86400000)) {
      setValidation(report === 'journals' ? 'Конечная дата должна быть не раньше начальной.' : 'Укажите диапазон от 1 до 366 дней.');
      return;
    }
    setValidation('');
    if (analyticsUrl(next) !== analyticsUrl(params)) navigate(analyticsUrl(next));
  }
  return <form className="analytics-filters" action="/admin/analytics" method="get" onSubmit={submit}>
    <input type="hidden" name="report" value={report} />
    {report === 'journals' ? <>
      {!source && <>
        <FilterSelect name="grade" label="Класс" current={grade} options={Array.from({length: 11}, (_, i) => ({value: String(i + 1), label: String(i + 1) + ' класс'}))} empty="Все классы" />
        <FilterSelect name="academic_year" label="Учебный год" current={params.get('academic_year')} options={journalOptions('academic_year')} empty="Все учебные годы" />
        <FilterSelect name="term_number" label="Учебный период" current={params.get('term_number')} options={(grade ? journalPeriodNumbers(Number(grade)) : [1, 2, 3]).map(value => ({value: String(value), label: grade ? journalPeriodNameWithNumber(Number(grade), value) : 'Период ' + value}))} empty="Все периоды" />
      </>}
      <FilterSelect name="group_marker" label="Группа журнала" current={params.get('group_marker')} options={journalOptions('group_marker', groupLabel)} empty="Все группы" />
      {!debts && <><FilterInput type="date" name="start" label="Работы с даты" current={start} /><FilterInput type="date" name="end" label="Работы по дату" current={end} /></>}
    </> : <>
      <FilterInput type="date" name="start_day" label="С даты" current={start} />
      <FilterInput type="date" name="end_day" label="По дату" current={end} />
      <FilterSelect name="group_id" label="Класс или группа" current={params.get('group_id')} options={options.groups} currentLabel="Выбранная группа" empty="Все группы" />
      {report === 'teachers' ? <>
        <FilterSelect name="activity_type" label="Тип занятия" current={params.get('activity_type')} options={optionsFrom(activityLabels)} empty="Все типы" />
        <FilterSelect name="activity_format" label="Формат" current={params.get('activity_format')} options={optionsFrom({online: formatLabels.online, normal: formatLabels.normal, independent_practice: formatLabels.independent_practice})} empty="Все форматы" />
      </> : <>
        <FilterSelect name="group_type" label="Тип группы" current={params.get('group_type')} options={options.groupTypes} empty="Все типы" />
        <FilterSelect name="trajectory" label="Учебная траектория" current={params.get('trajectory')} options={options.trajectories} empty="Все траектории" />
      </>}
    </>}
    <button className="admin-button admin-button--primary analytics-apply" type="submit">Применить</button>
    <button className="admin-button admin-button--quiet analytics-apply" type="button" onClick={() => navigate(analyticsUrl({report, ...returnContext(params)}))}><RefreshCw size={14} /> Сбросить</button>
    {validation && <p role="alert" className="analytics-validation">{validation}</p>}
  </form>;
}

export function AdminAnalytics({request, navigate, search, active = true}: Props) {
  const week = useAnalyticsSchoolWeek();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const query = useMemo(() => new URLSearchParams(search), [search]);
  const candidate = query.get('report');
  const report: Report = candidate === 'classes' || candidate === 'journals' ? candidate : 'teachers';
  const params = useMemo(() => {
    const values = new URLSearchParams(query);
    values.set('report', report);
    if (report === 'journals') {
      const scope = values.get('period_scope');
      if (scope !== 'current' && scope !== 'archive' && scope !== 'all')
        values.set('period_scope', values.has('academic_year') || values.has('term_number') ? 'all' : 'current');
    } else {
      if (!values.get('start_day')) values.set('start_day', week.start_day);
      if (!values.get('end_day')) values.set('end_day', query.get('start_day') || week.end_day);
    }
    return values;
  }, [query, report, week.start_day, week.end_day]);
  const groupData = useAnalyticsRequest<{items: Group[]}>(request, report === 'journals' ? null : '/api/admin/groups?include_archived=true', false);
  const journalData = useAnalyticsRequest<{items: JournalFilterRow[]; current_academic_year?: string | null}>(request,
    report === 'journals' ? '/api/admin/analytics/journals/filters?period_scope=' + (params.get('source_id') ? 'all' : params.get('period_scope')) : null, false);
  const groups = groupData.data?.items || [];
  const options = {
    journals: journalData.data?.items,
    groups: groups.map(group => ({value: String(group.id), label: group.display_name || group.name})),
    groupTypes: [...new Set(['class', 'subject_group', ...groups.map(group => group.group_type)])].filter(Boolean)
      .map(value => ({value, label: groupTypes[value] || 'Другая учебная группа'})),
    trajectories: [...new Set(groups.map(group => [group.base_class_name, group.subject, group.subject_subgroup, group.exam_track].filter(Boolean).join('/')))]
      .filter(Boolean).map(value => ({value, label: value.split('/').join(' · ')})),
  };
  const debts = params.get('view') === 'debts';
  const todayReturn = adminTodayReturnPath(params.get('return_to'));
  const returnField = report === 'journals' ? params.get('source_id') && 'source_id' : report === 'teachers' ? params.get('teacher_id') && 'teacher_id' : params.get('group_id') && 'group_id';
  const returnLabel = {teachers: 'К списку преподавателей', classes: 'К списку классов и групп', journals: 'К общему отчёту журналов'}[report];
  const start = params.get(report === 'journals' ? 'start' : 'start_day');
  const end = params.get(report === 'journals' ? 'end' : 'end_day');
  const activeFilters = report === 'journals' ? [
    params.get('grade') && params.get('grade') + ' класс', params.get('subject'), params.get('academic_year'),
    params.get('term_number') && (params.get('grade') ? journalPeriodNameWithNumber(Number(params.get('grade')), Number(params.get('term_number'))) : 'Период ' + params.get('term_number')),
    params.get('group_marker') && groupLabel(params.get('group_marker')),
  ] : [options.groups.find(option => option.value === params.get('group_id'))?.label,
    groupTypes[params.get('group_type') || ''], params.get('trajectory')?.split('/').join(' · '),
    activityLabels[params.get('activity_type') || ''], formatLabels[params.get('activity_format') || '']];
  return <div className="admin-analytics">
    <nav className="analytics-tabs" aria-label="Отчёты аналитики">{Object.entries(reports).map(([key, label]) =>
      <button type="button" aria-current={report === key ? 'page' : undefined} onClick={() => {
        if (report === key) return;
        const dates = key !== 'journals' && report !== 'journals' ? selectQuery(params, ['start_day', 'end_day']) : {};
        setFiltersOpen(false);
        navigate(analyticsUrl({report: key, ...dates, ...returnContext(params)}));
      }} key={key}>{label}</button>
    )}</nav>
    {returnField && <button type="button" className="admin-back" onClick={() => navigate(analyticsUrl(params, {[returnField]: null, offset: null}))}>
      <ArrowLeft size={15} /> {returnLabel}</button>}
    {todayReturn && <button type="button" className="admin-back" onClick={() => navigate(todayReturn)}>
      <ArrowLeft size={15} /> К рабочему столу</button>}
    <section className={`analytics-section admin-panel${report === 'journals' ? ' analytics-journal-filters' : ''}`}>
      <div className="analytics-section-heading analytics-filter-heading"><h2>Фильтры</h2>
        <button type="button" className="admin-button admin-button--quiet analytics-filter-toggle" aria-controls="analytics-filter-fields"
          aria-expanded={filtersOpen} onClick={() => setFiltersOpen(value => !value)}>
          {filtersOpen ? 'Свернуть фильтры' : 'Настроить фильтры'} <ChevronDown size={15} />
        </button>
        {report === 'journals' && !params.get('source_id') && <search className="analytics-subject-quick" aria-label="Фильтр по предмету">
          <label htmlFor="analytics-quick-subject">Предмет</label><select id="analytics-quick-subject" name="subject" value={params.get('subject') || ''} onChange={event => navigate(analyticsUrl(params, {subject: event.target.value, offset: null}))}>
          <option value="">Все предметы</option>
          {[...new Set([params.get('subject'), ...(options.journals || [])
            .filter(row => !params.get('grade') || String(row.grade) === params.get('grade'))
            .filter(row => !params.get('term_number') || String(row.term_number) === params.get('term_number'))
            .filter(row => !params.get('academic_year') || row.academic_year === params.get('academic_year'))
            .map(row => row.subject)].filter((value): value is string => Boolean(value)))]
            .sort((a, b) => a.localeCompare(b, 'ru')).map(value => <option key={value}>{value}</option>)}
          </select>
        </search>}
        <small>{debts ? 'Итог за учебный период' : report === 'journals' && params.get('period_scope') === 'current' && !start && !end
          ? ['Текущие учебные периоды', journalData.data?.current_academic_year].filter(Boolean).join(' · ') : periodText(start, end)}</small>
      </div>
      {activeFilters.some(Boolean) && <p className="analytics-filter-current">{activeFilters.filter(Boolean).join(' · ')}</p>}
      <div id="analytics-filter-fields" className={filtersOpen ? 'is-open' : undefined}>
        <ReportFilters key={params.toString()} report={report} params={params} options={options} navigate={href => {setFiltersOpen(false); navigate(href);}} />
        {groupData.error != null && <p className="analytics-validation">Справочник групп временно недоступен. Остальные фильтры работают.</p>}
        {journalData.error != null && <p className="analytics-validation">Не удалось загрузить варианты фильтров журнала. <button type="button" className="admin-link" onClick={journalData.retry}>Повторить</button></p>}
      </div>
      {report !== 'journals' && <p>Расчёт по опубликованному расписанию. Проведение занятий и посещаемость здесь не учитываются.</p>}
    </section>
    {report === 'teachers' && <Teachers request={request} params={params} navigate={navigate} live={active} />}
    {report === 'classes' && <Classes request={request} params={params} navigate={navigate} live={active} />}
    {report === 'journals' && <Journals request={request} params={params} navigate={navigate} live={active} />}
  </div>;
}
