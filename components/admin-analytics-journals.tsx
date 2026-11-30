'use client';

import { ArrowUpRight } from 'lucide-react';
import { dateText, dateTimeText, useAnalyticsRequest, type AnalyticsApi, type JournalCounts,
  type JournalDebts, type JournalDetail, type JournalOverview, type JournalSnapshot, type JournalSource } from './admin-analytics-data';
import { analyticsUrl, count, DataTable, Empty, groupLabel, Metrics, Pill, queryWith, RequestNotice, selectQuery, snapshots, type Navigate } from './admin-analytics-ui';
import { journalCategoryLabel, journalPeriodNameWithNumber } from './student-journal-view';

const journalPeriodFields = ['grade', 'subject', 'academic_year', 'term_number', 'group_marker', 'period_scope'];
const journalFields = [...journalPeriodFields, 'start', 'end'];
const journalScopes = [['current', 'Текущие журналы'], ['archive', 'Архив'], ['all', 'Все журналы']];
const debtStateLabels = {
  confirmed_positive: 'Подтверждённые записи', confirmed_zero: 'Подтверждённый ноль',
  unsupported: 'Нет поля о долгах', unavailable: 'Сведения не подтверждены',
};
const journalPeriod = ({grade, term_number, academic_year}: Pick<JournalSource, 'grade' | 'term_number' | 'academic_year'>) =>
  [academic_year, term_number ? journalPeriodNameWithNumber(grade, term_number) : 'Период не указан'].filter(Boolean).join(' · ');
const percent = new Intl.NumberFormat('ru-RU', {style: 'percent', maximumFractionDigits: 1});

function journalLink(sourceId: string | number, marker: string | null, returnTo: string, extra: Record<string, string> = {}) {
  return '/admin/journals?' + queryWith({source_id: String(sourceId), return_to: returnTo, ...extra}, {group_marker: marker});
}
function journalValues(row: JournalCounts): Array<[string, string]> {
  return [
    ['Заполненность', row.eligible_cells && row.numeric_results != null && row.status_only != null ? percent.format(
      (row.numeric_results + row.status_only) / row.eligible_cells) : 'Нет данных'],
    ['Числовые оценки', count(row.numeric_results)],
    ['Ячейки со статусами', count(row.status_only)],
    ['Пустые ячейки', count(row.empty_cells)],
  ];
}
function SnapshotInfo({source}: {source: JournalSource}) {
  return <><Pill kind={source.snapshot_state}>{snapshots[source.snapshot_state]}</Pill>
    <small>{source.last_synced_at ? dateTimeText(source.last_synced_at) + ' (МСК)' : 'Дата загрузки неизвестна'}</small>
    {(source.last_error_code || source.status === 'error') && <small>Ошибка синхронизации</small>}</>;
}
function debtEmptyText(data: JournalDebts) {
  const coverage = data.debt_coverage;
  if (coverage?.confirmed_zero) return coverage.unsupported || coverage.unavailable
    ? 'Нулевой долг подтверждён только по части источников.' : 'В выбранных снимках подтверждён нулевой долг.';
  if (coverage?.unsupported && !coverage.unavailable) return 'В выбранных журналах нет импортированного поля «Долги по работам».';
  return 'В выбранной области нет данных, по которым можно подтвердить долг или его отсутствие.';
}
function sourceCell(item: JournalDebts['items'][number]) {
  if (!/^[\w-]+$/.test(item.spreadsheet_id) || !/^\d+$/.test(String(item.sheet_id)) || !/^[A-Z]+\d+$/i.test(item.source_coordinate)) return null;
  return 'https://docs.google.com/spreadsheets/d/' + item.spreadsheet_id + '/edit#gid=' + item.sheet_id + '&range=' + item.source_coordinate;
}

export function Journals({request, params, navigate, live}: {request: AnalyticsApi; params: URLSearchParams; navigate: Navigate; live: boolean}) {
  const sourceId = params.get('source_id');
  const marker = params.get('group_marker');
  const debts = params.get('view') === 'debts';
  const scope = params.get('period_scope') || 'current';
  const returnTo = analyticsUrl(params);
  const offset = Math.max(0, Math.trunc(Number(params.get('offset')) || 0));
  const base = '/api/admin/analytics/journals';
  const all = useAnalyticsRequest<JournalOverview>(request, !sourceId && !debts ? base + '?' + queryWith(selectQuery(params, journalFields)) : null, live);
  const detail = useAnalyticsRequest<JournalDetail>(request, sourceId && !debts ? '/api/admin/journals/' + encodeURIComponent(sourceId)
    + '/analytics?' + queryWith(selectQuery(params, ['group_marker', 'start', 'end'])) : null, live);
  const periodFields = selectQuery(params, journalPeriodFields);
  const debtResult = useAnalyticsRequest<JournalDebts>(request, debts ? base + '/debts?' + queryWith(periodFields, {
    source_id: sourceId, offset: String(offset),
  }) : null, live);
  const response = debts ? debtResult : sourceId ? detail : all;
  const info = detail.data;
  const debtData = debtResult.data;
  const debtColumn = all.data?.items.some(item => item.confirmed_debt_rows != null);
  const hasDebtReport = debts || debtColumn || info?.source.confirmed_debt_rows != null;
  return <>
    {!sourceId && <nav className="analytics-tabs" aria-label="Периоды журналов">
      {journalScopes.map(([value, label]) => <button type="button" key={value} aria-current={scope === value ? 'page' : undefined}
        onClick={() => { if (value !== scope) navigate(analyticsUrl(params, {period_scope: value, view: null, offset: null})); }}>{label}</button>)}
    </nav>}
    {hasDebtReport && <div className="analytics-section-heading analytics-journal-switch">
      <button type="button" aria-pressed={!debts} className={'admin-button ' + (!debts ? 'admin-button--primary' : 'admin-button--quiet')}
        onClick={() => navigate(analyticsUrl(params, {view: null, offset: null}))}>Снимки журналов</button>
      <button type="button" aria-pressed={debts} className={'admin-button ' + (debts ? 'admin-button--primary' : 'admin-button--quiet')}
        onClick={() => navigate(analyticsUrl(params, {view: 'debts', offset: null}))}>Подтверждённые долги</button>
    </div>}
    <RequestNotice {...response} />
    {all.data && <section className="analytics-section admin-panel"><h2>Заполненность журналов</h2>
      <p>Заполненная ячейка содержит числовой результат или статус. Числовой ноль считается результатом.</p>
      {!all.data.items.length ? <Empty>{scope === 'current' && all.data.current_academic_year === null
        ? 'Текущие учебные периоды ещё не настроены. Можно открыть архив или все журналы.' : 'Журналы с выбранными фильтрами не найдены.'}</Empty> :
        <DataTable title="Заполненность журналов" headers={['Предмет и период', 'Снимок', 'Заполненность', 'Числовые оценки', 'Ячейки со статусами', 'Пустые ячейки', 'Несопоставленные строки', ...(debtColumn ? ['Долги по работам'] : [])]}>
          {all.data.items.map(item => <tr key={item.id}><th scope="row">
            <button className="admin-link" type="button" onClick={() => navigate(analyticsUrl(params, {source_id: String(item.id)}))}>{item.subject}</button>
            <small>{item.grade} класс · {journalPeriod(item)}{item.effective_period === 'archive' ? ' · Архив' : item.effective_period === 'unassigned' ? ' · Без привязки к периоду' : ''}</small>
          </th><td><SnapshotInfo source={item} /></td>
            {journalValues(item).map(([label, value]) => <td key={label}>{value}</td>)}
            <td>{count(item.unlinked_individual_rows)}{item.team_rows ? <small>Командные строки · {count(item.team_rows)}</small> : null}</td>
            {debtColumn && <td>{item.confirmed_debt_rows ? <button className="admin-link" type="button" aria-label={'Подтверждённые долги, записей ' + count(item.confirmed_debt_rows)} onClick={() => navigate(analyticsUrl(params, {view: 'debts', source_id: String(item.id)}))}>{count(item.confirmed_debt_rows)}</button>
              : item.confirmed_debt_rows === 0 ? '0' : item.debt_state ? debtStateLabels[item.debt_state] : 'Нет данных'}</td>}
          </tr>)}
        </DataTable>}
    </section>}
    {info && <section className="analytics-section admin-panel">
      <div className="analytics-section-heading"><div><h2>{info.source.subject}</h2><p>{info.source.grade} класс · {journalPeriod(info.source)}</p></div>
        <button type="button" className="admin-button admin-button--quiet" onClick={() => navigate(journalLink(info.source.id, marker, returnTo))}>Открыть журнал <ArrowUpRight size={15} /></button></div>
      <div className="analytics-source-date"><SnapshotInfo source={info.source} /></div>
      <Metrics values={[...journalValues(info.totals),
        ['Несопоставленные строки', info.source.snapshot_state === 'unavailable' ? 'Нет данных' : count(info.roster.unlinked_individual_rows)],
        ['Командные строки', info.source.snapshot_state === 'unavailable' ? 'Нет данных' : count(info.roster.team_rows)]]} />
      {info.roster.unlinked_individual_rows > 0 && info.source.snapshot_state !== 'unavailable' && <p>Данные по составу покрыты не полностью. Несопоставленные строки можно проверить в журнале.</p>}
      {!!info.undated_assessments && <p>Работы без даты · {info.undated_assessments}. При фильтрации по датам они исключаются.</p>}
      {info.source.snapshot_state === 'unavailable' || !info.works.length ? <Empty>{info.source.snapshot_state === 'unavailable' ? 'Снимок результатов недоступен.' : 'Работы с выбранными фильтрами не найдены.'}</Empty>
        : <DataTable title="Работы журнала" headers={['Работа', 'Группа', 'Числовые оценки', 'Со статусом', 'Пустые']}>
          {info.works.map(work => <tr key={work.assessment_id}><th scope="row">
            <button type="button" className="admin-link" onClick={() => navigate(journalLink(info.source.id, marker || (work.group_marker !== 'all' ? work.group_marker : null), returnTo, {assessment_id: String(work.assessment_id)}))}>{work.title}</button>
            <small>{work.assessed_on ? dateText(work.assessed_on) : 'Без даты'}{work.category ? ' · ' + journalCategoryLabel(work.category) : ''}</small>
            <small>{[work.max_score != null ? 'Максимум ' + count(work.max_score) : null, work.weight != null ? 'Вес ' + count(work.weight) : null].filter(Boolean).join(' · ')}</small>
          </th><td>{groupLabel(work.group_marker)}</td><td>{count(work.numeric_results)}</td><td>{count(work.status_only)}</td><td>{count(work.empty_cells)}</td></tr>)}
        </DataTable>}
    </section>}
    {debtData && <section className="analytics-section admin-panel">
      <div className="analytics-section-heading"><h2>Подтверждённые долги за учебный период</h2>
        {!!debtData.total_count && <small>Подтверждённых записей · {count(debtData.total_count)}</small>}</div>
      <p>Показаны положительные значения из колонки «Долги по работам» для сопоставленных учеников и командных строк. Итоговая колонка относится ко всему учебному периоду.</p>
      <div className="analytics-section-heading">
        {Object.entries(debtData.coverage).map(([key, total]) => <Pill kind={key as JournalSnapshot} key={key}>{snapshots[key as JournalSnapshot]} · {count(total)}</Pill>)}
      </div>
      {!debtData.items.length ? <Empty>{debtEmptyText(debtData)}</Empty>
        : <DataTable title="Подтверждённые учебные долги" headers={['Ученик или команда', 'Предмет и период', 'Исходное значение', 'Снимок', 'Источник']}>
          {debtData.items.map(item => {
            const cell = sourceCell(item);
            return <tr key={item.source_id + ':' + item.row_id + ':' + item.source_coordinate}>
              <th scope="row">{item.display_name}<small>{item.entry_kind === 'team' ? 'Командная строка · ' : ''}{item.grade} класс{item.group_marker !== 'all' ? ' · ' + groupLabel(item.group_marker) : ''}</small></th>
              <td>{item.subject}<small>{journalPeriod(item)}</small></td>
              <td>{item.text_value || count(item.numeric_value)}<small>{item.label}</small></td>
              <td><Pill kind={item.snapshot_state}>{snapshots[item.snapshot_state]}</Pill><small>{dateTimeText(item.last_synced_at)} (МСК)</small></td>
              <td><button type="button" className="admin-link" onClick={() => navigate(journalLink(item.source_id, item.group_marker === 'all' ? null : item.group_marker, returnTo, {row_id: String(item.row_id)}))}>Строка журнала</button>
                {cell && <small><a href={cell} target="_blank" rel="noreferrer">Ячейка {item.source_coordinate} ↗</a></small>}
              </td>
            </tr>;
          })}
        </DataTable>}
      {debtData.total_count > 30 && <div className="analytics-section-heading">
        <small>{offset + 1}–{offset + debtData.items.length} из {debtData.total_count}</small>
        <button type="button" className="admin-button admin-button--quiet" disabled={offset === 0} onClick={() => navigate(analyticsUrl(params, {offset: String(Math.max(0, offset - 30))}))}>Назад</button>
        <button type="button" className="admin-button admin-button--quiet" disabled={offset + 30 >= debtData.total_count} onClick={() => navigate(analyticsUrl(params, {offset: String(offset + 30)}))}>Дальше</button>
      </div>}
    </section>}
  </>;
}
