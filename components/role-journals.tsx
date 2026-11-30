'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, ChevronLeft, ChevronRight, Info, LoaderCircle, RefreshCw } from 'lucide-react';
import { isDefaultJournalPeriod, journalCategoryLabel, journalPeriodNameWithNumber, studentPeriodStatus, studentSummaryPreview, journalKey, journalValue, recentResultsAcrossSubjects, recentStudentResults, recentStudentStatuses, studentJournalRows, studentPeriodKey, studentPeriodLabel, studentResultDisplay, type StudentJournalItem } from './student-journal-view';
import './student-journals.css';

export type RoleJournalsApi = <T>(path: string, options?: RequestInit) => Promise<T>;

export function StudentGradesPeek({ api }: { api: RoleJournalsApi }) {
  const [items, setItems] = useState<StudentJournalItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void api<{ items?: StudentJournalItem[] }>('/api/student/journals', { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) { setItems(Array.isArray(result?.items) ? result.items : []); setFailed(false); }
    }).catch(() => { if (!controller.signal.aborted) { setFailed(true); } });
    return () => controller.abort();
  }, [api]);
  const currentItems = (items || []).filter(isDefaultJournalPeriod);
  const recent = recentResultsAcrossSubjects(currentItems, 3);
  return <div className="student-grades-peek" aria-label="Последние оценки">
    {items === null ? <span className="student-grades-peek__quiet">Загружаем последние оценки…</span> : failed ? <span className="student-grades-peek__quiet">Не удалось загрузить оценки</span> : recent.length ? recent.map(({ item, assessment, result }) => <div key={`${journalKey(item)}:${assessment.id}`}>
      <span>{item.source.subject}{journalFreshness(item.source) ? <small>{journalFreshness(item.source)}</small> : null}</span><strong>{studentResultDisplay(result, assessment.max_score).value}</strong>
    </div>) : <span className="student-grades-peek__quiet">Пока нет опубликованных оценок</span>}
  </div>;
}

type TeacherJournalSource = {
  source_id: string | number;
  spreadsheet_title: string;
  grade: number;
  subject: string;
  sheet_title: string;
  academic_year: string;
  term_number?: number | null;
  period_status: string;
  group_marker: string;
  base_class_name?: string | null;
  subject_subgroup?: string | null;
  exam_track?: string | null;
};

type TeacherJournalDetail = {
  source_id: string | number;
  group_marker: string;
  source: {
    grade: number;
    subject: string;
    sheet_title: string;
    academic_year: string;
    term_number?: number | null;
    period_status: string;
    last_synced_at?: string | null;
    status?: string | null;
    last_error_code?: string | null;
  };
  students: Array<{
    journal_student_id: string | number;
    identity_id: string | number;
    display_name: string;
    class_name?: string | null;
    summaries: Array<{ label: string; summary_type: string; numeric_value: number | null; text_value: string | null }>;
  }>;
  assessments: Array<{
    id: string | number;
    title: string;
    date?: string | null;
    weight?: number | null;
    max_score?: number | null;
    results: Array<{ student_name: string; score: number | null; status?: string | null }>;
  }>;
};

function display(value: string | number | boolean | null | undefined, fallback = '—'): string {
  if (value === null || value === undefined || value === '') return fallback;
  const text = String(value).trim();
  if (!text) return fallback;
  // Spreadsheet formula errors are not meaningful journal results to students or teachers.
  if (text.startsWith('#')) return fallback;
  if (/^true$/i.test(text)) return 'Выполнено';
  if (/^false$/i.test(text)) return 'Не выполнено';
  return text;
}

function summaryText(summary: { summary_type: string; numeric_value: number | null; text_value: string | null }): string {
  const value = summary.numeric_value ?? summary.text_value;
  if (summary.summary_type === 'admission') {
    const normalized = String(value ?? '').trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return 'Допущен';
    if (normalized === 'false' || normalized === '0') return 'Не допущен';
    return '—';
  }
  return display(value);
}

function formatDate(value?: string | null): string {
  if (!value) return 'Дата не указана';
  const parsed = new Date(`${value.slice(0, 10)}T00:00:00`);
  return Number.isNaN(parsed.getTime()) ? value : new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long' }).format(parsed);
}

function journalFreshness(source: { last_synced_at?: string | null; status?: string | null; last_error_code?: string | null }): string {
  if ((!source.status || ['ready', 'empty'].includes(source.status)) && !source.last_error_code) return '';
  return source.last_synced_at ? 'Последний успешный снимок · ' + formatDate(source.last_synced_at) : 'Журнал временно недоступен';
}

function termLabel(source: { grade: number; term_number?: number | null; period_status: string }): string {
  const term = source.term_number ? journalPeriodNameWithNumber(source.grade, source.term_number) : '';
  const period = source.period_status === 'archived' ? 'архив' : source.period_status === 'unassigned' ? 'период не указан' : '';
  return [term, period].filter(Boolean).join(' · ') || 'текущий журнал';
}

function valueText(score: number | null, status?: string | null): string {
  return score === null || score === undefined ? display(status) : display(score);
}

export type JournalView = 'current' | 'archived' | 'all';

function periodMatches(status: string | undefined, view: JournalView): boolean {
  if (view === 'all') return true;
  if (view === 'archived') return status === 'archived';
  return status === 'current';
}

function PeriodViewControl({ view, onChange }: { view: JournalView; onChange: (view: JournalView) => void }) {
  return <label className="journal-period-filter">Период
    <select value={view} onChange={(event) => onChange(event.target.value as JournalView)}>
      <option value="current">Текущие</option>
      <option value="archived">Архив</option>
      <option value="all">Все периоды</option>
    </select>
  </label>;
}

function periodEmptyText(view: JournalView, archivedAvailable: boolean, unassignedAvailable: boolean, mappingState?: string | null): string {
  if (mappingState === 'missing_mapping') return 'В школьных журналах пока нет сопоставленной записи этого ученика. Проверьте сопоставление ученика с журналом.';
  if (mappingState === 'unlinked_mapping') return 'Запись ученика найдена, но её сопоставление ещё не подтверждено. После подтверждения здесь появятся результаты.';
  if (mappingState === 'mapped_empty') return 'Сопоставление подтверждено, но опубликованных оценок пока нет.';
  if (view === 'archived') return 'В архивных журналах подтверждённых записей пока нет.';
  if (view === 'current' && unassignedAvailable && !archivedAvailable) return 'Текущих записей пока нет. Часть журналов ещё не привязана к периоду; они доступны в выборе «Все периоды».';
  if (view === 'current' && unassignedAvailable) return 'Текущих записей пока нет. Журналы без назначенного периода доступны в выборе «Все периоды». Архивные результаты тоже можно открыть в выборе периода.';
  if (view === 'current' && archivedAvailable) return 'В текущем периоде записей пока нет. Архивные результаты доступны в выборе периода.';
  if (view === 'current') return 'Подтверждённых записей в текущем школьном журнале пока нет.';
  return 'Подтверждённых записей в школьных журналах пока нет.';
}

function journalError(error: unknown, fallback: string): string {
  const status = typeof error === 'object' && error !== null && 'status' in error
    ? Number((error as { status?: unknown }).status)
    : undefined;
  const message = error instanceof Error ? error.message : '';
  if (status === 401) return 'Сессия устарела. Перезапустите приложение и попробуйте снова.';
  if (status === 403) return 'У этой учётной записи нет доступа к выбранным школьным журналам.';
  if (message === 'Сервис временно недоступен') return 'Сервис временно недоступен. Проверьте соединение и попробуйте снова.';
  if (typeof status === 'number' && status >= 500) return 'Сервис журналов временно недоступен. Попробуйте позже.';
  return fallback;
}

export function StudentRoleJournals({ api, revision = 0, selectedPeriod, onPeriodChange, selectedKey: controlledKey, onOpenDetail, onBackFromDetail, onSaveScroll, initialScrollTop = 0 }: { api: RoleJournalsApi; revision?: number; selectedPeriod?: string; onPeriodChange?: (period: string) => void; selectedKey?: string | null; onOpenDetail?: (key: string, scrollTop: number) => void; onBackFromDetail?: () => void; onSaveScroll?: (scrollTop: number) => void; initialScrollTop?: number }) {
  const [items, setItems] = useState<StudentJournalItem[] | null>(null);
  const [mappingState, setMappingState] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [localView, setView] = useState('current');
  const view = selectedPeriod ?? localView;
  const [workLimit, setWorkLimit] = useState(8);
  const [reload, setReload] = useState(0);
  const [localSelectedKey, setLocalSelectedKey] = useState('');
  const isControlled = controlledKey !== undefined;
  const selectedKey = isControlled ? controlledKey || '' : localSelectedKey;
  const setSelectedKey = (key: string) => {
    if (!isControlled) { setLocalSelectedKey(key); return; }
    if (!key && selectedKey) onBackFromDetail?.();
  };
  const sectionRef = useRef<HTMLElement>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);
  const listScrollTop = useRef(0);
  const previousDetailKey = useRef('');

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setError('');
      try {
        const result = await api<{ items?: StudentJournalItem[]; mapping_state?: string }>('/api/student/journals', { signal: controller.signal });
        if (controller.signal.aborted) return;
        setItems(Array.isArray(result?.items) ? result.items : []);
        setMappingState(result?.mapping_state || null);
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError(journalError(cause, 'Не удалось загрузить результаты школьного журнала.'));
        if (cause && typeof cause === 'object' && 'status' in cause && (cause.status === 401 || cause.status === 403)) {
          setItems(null);
          setMappingState(null);
        }
      }
    }
    void load();
    return () => controller.abort();
  }, [api, reload, revision]);

  const visibleItems = useMemo(() => (items || []).filter(item => view === 'current' ? isDefaultJournalPeriod(item) : view.startsWith('period:') ? studentPeriodKey(item) === view : periodMatches(studentPeriodStatus(item), view as JournalView)), [items, view]);
  const periods = new Map((items || []).map(item => [studentPeriodKey(item), studentPeriodLabel(item)]));
  const currentPeriods = new Map((items || []).filter(isDefaultJournalPeriod).map(item => [studentPeriodKey(item), studentPeriodLabel(item)]));
  const periodGroups = new Map<string, StudentJournalItem[]>();
  for (const item of visibleItems) { const key = studentPeriodKey(item); periodGroups.set(key, [...(periodGroups.get(key) || []), item]); }
  const legacySecondTerm = items?.some(({ source }) => source.grade >= 5 && source.grade <= 9
    && source.academic_year === '2026/27' && source.term_number === 1 && source.period_status === 'current');
  const currentLabel = currentPeriods.size === 1 ? [...currentPeriods.values()][0] : legacySecondTerm
    ? journalPeriodNameWithNumber(7, 2) + ' · 2026/27'
    : 'Текущий период';
  const disambiguation = (item: StudentJournalItem) => {
    const peers = (periodGroups.get(studentPeriodKey(item)) || []).filter(peer => peer.source.subject === item.source.subject);
    if (peers.length < 2) return '';
    const sameGroup = peers.filter(peer => peer.student.group_marker === item.student.group_marker).length > 1;
    return [item.student.group_marker !== 'all' ? `Группа ${item.student.group_marker}` : '', sameGroup ? item.source.sheet_title || item.source.spreadsheet_title : ''].filter(Boolean).join(' · ');
  };
  const selected = visibleItems.find(item => journalKey(item) === selectedKey);
  const scrollContainer = useCallback(() => sectionRef.current?.closest<HTMLElement>('.harbor-room-content') || sectionRef.current?.closest<HTMLElement>('.sheet-full'), []);
  useEffect(() => {
    const previousKey = previousDetailKey.current;
    previousDetailKey.current = selectedKey;
    if (!isControlled || !previousKey || selectedKey) return;
    requestAnimationFrame(() => {
      if (!sectionRef.current?.closest('.harbor-room-content')) scrollContainer()?.scrollTo({ top: listScrollTop.current });
      Array.from(sectionRef.current?.querySelectorAll<HTMLButtonElement>('.student-subject-row') || [])
        .find(button => button.dataset.journalKey === previousKey)?.focus({ preventScroll: true });
    });
  }, [selectedKey, isControlled, scrollContainer]);
  useEffect(() => {
    if (!selectedKey && initialScrollTop > 0) scrollContainer()?.scrollTo({ top: initialScrollTop });
  }, [initialScrollTop, items, selectedKey, scrollContainer]);
  const archivedAvailable = Boolean(items?.some(item => studentPeriodStatus(item) === 'archived'));
  const unassignedAvailable = Boolean(items?.some(item => item.source?.period_status === 'unassigned'));
  const openJournal = (item: StudentJournalItem) => {
    setWorkLimit(8);
    listScrollTop.current = scrollContainer()?.scrollTop || 0;
    onSaveScroll?.(listScrollTop.current);
    if (isControlled) onOpenDetail?.(journalKey(item), listScrollTop.current);
    else window.history.pushState({ ...window.history.state, campusJournalDetail: true }, '', window.location.href);
    if (!isControlled) setLocalSelectedKey(journalKey(item));
    requestAnimationFrame(() => {
      scrollContainer()?.scrollTo({ top: 0 });
      detailHeadingRef.current?.focus({ preventScroll: true });
    });
  };
  const backToSubjects = () => {
    if (isControlled) { onBackFromDetail?.(); return; }
    if (window.history.state?.campusJournalDetail) window.history.back();
    else setSelectedKey('');
  };
  useEffect(() => {
    const restoreSubjects = () => {
      const previousKey = selectedKey;
      setLocalSelectedKey('');
      requestAnimationFrame(() => {
        scrollContainer()?.scrollTo({ top: listScrollTop.current });
        Array.from(sectionRef.current?.querySelectorAll<HTMLButtonElement>('.student-subject-row') || [])
          .find(button => button.dataset.journalKey === previousKey)?.focus({ preventScroll: true });
      });
    };
    if (isControlled) return;
    const onBackRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ handled: boolean }>).detail;
      if (selectedKey) { detail.handled = true; window.history.back(); }
    };
    const onPopState = () => {
      if (selectedKey && !window.history.state?.campusJournalDetail) restoreSubjects();
    };
    document.addEventListener('my-island:back-request', onBackRequest);
    window.addEventListener('popstate', onPopState);
    return () => {
      document.removeEventListener('my-island:back-request', onBackRequest);
      window.removeEventListener('popstate', onPopState);
    };
  }, [selectedKey, scrollContainer, isControlled, onBackFromDetail, onOpenDetail]);
  const changePeriod = (next: string) => {
    if (onPeriodChange) onPeriodChange(next);
    else setView(next);
    setSelectedKey(''); listScrollTop.current = 0;
    scrollContainer()?.scrollTo({ top: 0 });
  };

  const emptyView = ['current', 'archived', 'all'].includes(view) ? view as JournalView : 'all';
  const works = selected ? studentJournalRows(selected, true) : [];
  const detailSummaries = selected?.summaries.filter(summary => journalValue(summary.numeric_value ?? summary.text_value)) || [];
  const highlights = detailSummaries.filter(summary => ['term_grade', 'final_grade'].includes(summary.summary_type));
  const otherSummaries = detailSummaries.filter(summary => !highlights.includes(summary));
  const summaryLabel = (summary: StudentJournalItem['summaries'][number]) => summary.summary_type === 'average_grade' ? `Показатель источника («${summary.label}»)` : summary.label;
  return <section ref={sectionRef} className="student-journals" aria-labelledby="student-journals-title">
    {!selected ? <header className="student-journals-heading">
      <h2 id="student-journals-title">Оценки</h2>
      <select aria-label="Период" value={view} onChange={event => changePeriod(event.target.value)}>
        <option value="current">{currentLabel}</option><option value="archived">Архив</option><option value="all">Все периоды</option>
        {[...periods].filter(([key]) => !(currentPeriods.size === 1 && currentPeriods.has(key))).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </header> : null}
    {!selected && visibleItems.length ? <div className="student-subject-columns" aria-hidden="true"><span>Предмет</span><span>Последние результаты</span><span /></div> : null}
    {error ? <p className="sync-summary sync-summary--empty" role="alert">{items ? 'Последний успешный снимок. ' : ''}{error} <button className="panel-refresh" onClick={() => { setSelectedKey(''); setReload(value => value + 1); }}><RefreshCw size={15} /> Повторить</button></p> : null}
    {items === null && !error ? <output className="loading-state"><LoaderCircle size={17} className="spin" /> Загружаем результаты</output> : null}
    {items !== null ? <>
      {!visibleItems.length ? <p className="sync-summary sync-summary--empty">{periodEmptyText(emptyView, archivedAvailable, unassignedAvailable, mappingState)}</p> : null}
      {selected ? <div className="student-journal-detail">
        <header className="student-journal-header">
          <button type="button" className="student-journal-back" aria-label="К предметам" title="К предметам" onClick={backToSubjects}><ChevronLeft size={23} aria-hidden="true" /></button>
          <div><h2 id="student-journals-title" ref={detailHeadingRef} tabIndex={-1}>{selected.source.subject}</h2><p>{studentPeriodLabel(selected)}{disambiguation(selected) ? ` · ${disambiguation(selected)}` : ''}</p></div>
        </header>
        {journalFreshness(selected.source) ? <p className="sync-summary">{journalFreshness(selected.source)}</p> : null}
        {highlights.length ? <dl className="student-journal-summaries">{highlights.map(summary => <div key={`${summary.summary_type}:${summary.label}`}><dt>{summary.label}</dt><dd>{typeof summary.numeric_value === 'number' ? journalValue(summary.numeric_value) : summaryText(summary)}</dd></div>)}</dl> : null}
        <ol className="student-journal-assessments" aria-label="Работы: сначала последние">{works.slice(0, workLimit).map(({ assessment, result }) => {
          const presentation = studentResultDisplay(result, assessment.max_score);
          const maximum = assessment.max_score != null && assessment.max_score > 0 ? journalValue(assessment.max_score) : '';
          return <li className={`student-assessment is-${presentation.kind}`} key={assessment.id} data-harbor-record={'student-work:' + assessment.id}>
            <div><strong>{assessment.title}</strong><div className="student-assessment-date"><small>{[formatDate(assessment.assessed_on), journalCategoryLabel(assessment.category), assessment.weight != null ? `Вес ${journalValue(assessment.weight)}` : ''].filter(Boolean).join(' · ')}</small>
              {maximum ? <details className="student-assessment-meta"><summary aria-label="Максимальный балл" title="Максимальный балл"><Info size={13} aria-hidden="true" /></summary><span>Максимум {maximum}</span></details> : null}
            </div></div>
            <span className={`student-result is-${presentation.kind}`}>{presentation.value}{presentation.note ? <small>{presentation.note}</small> : null}</span>
          </li>;
        })}</ol>
        {works.length > workLimit && <button type="button" className="panel-refresh" onClick={() => setWorkLimit(value => value + 8)}>Показать ещё ({works.length - workLimit})</button>}
        {!works.length ? <p className="sync-summary sync-summary--empty">Работы пока не опубликованы.</p> : null}
        <details className="student-journal-more"><summary>Показатели и сведения о журнале</summary>
          {otherSummaries.length ? <dl className="student-journal-summaries">{otherSummaries.map(summary => <div key={`${summary.summary_type}:${summary.label}`}><dt>{summaryLabel(summary)}</dt><dd>{typeof summary.numeric_value === 'number' ? journalValue(summary.numeric_value) : summaryText(summary)}</dd></div>)}</dl> : null}
          <p>{selected.source.sheet_title}</p>{selected.source.last_synced_at ? <p>Обновлено {formatDate(selected.source.last_synced_at)}</p> : null}
        </details>
      </div> : <div className="student-subject-list" aria-label="Предметы и результаты">{[...periodGroups].map(([key, groupItems]) => <div className="student-subject-group" key={key}>
        {periodGroups.size > 1 || view === 'all' || view === 'archived' ? <h3>{periods.get(key)}</h3> : null}
        {groupItems.map(item => {
          const context = disambiguation(item);
          const results = recentStudentResults(item).slice(0, 3);
          const statuses = recentStudentStatuses(item);
          return <button type="button" className="student-subject-row" key={journalKey(item)} data-journal-key={journalKey(item)} data-harbor-record={journalKey(item)} aria-label={`Открыть журнал: ${item.source.subject}`} onClick={() => openJournal(item)}>
            <span className="student-subject-copy"><strong title={item.source.subject}>{item.source.subject}</strong>{context ? <small>{context}</small> : null}{journalFreshness(item.source) ? <small>{journalFreshness(item.source)}</small> : null}{studentSummaryPreview(item).map(summary => <small key={summary.label}>Итог · {journalValue(summary.numeric_value ?? summary.text_value)}</small>)}</span>
            <span className="student-subject-results" aria-label={results.length ? 'Последние оценки' : 'Нет оценок'}>{results.length ? results.map(({ assessment, result }) => { const presentation = studentResultDisplay(result, assessment.max_score); return <b className={`is-${presentation.kind}`} key={assessment.id}>{presentation.value}</b>; }) : <span>—</span>}{statuses.length ? <small className="student-subject-status">{statuses.map(({ status }) => status).join(' · ')}</small> : null}</span>
            <ChevronRight size={17} aria-hidden="true" />
          </button>;
        })}
      </div>)}</div>}
    </> : null}
  </section>;
}

export function TeacherRoleJournals({ api, revision = 0, view, selectedKey, onViewChange, onSourceChange }: {
  api: RoleJournalsApi; revision?: number; view: JournalView; selectedKey: string;
  onViewChange: (view: JournalView) => void; onSourceChange: (key: string) => void;
}) {
  const [sources, setSources] = useState<TeacherJournalSource[] | null>(null);
  const [detail, setDetail] = useState<TeacherJournalDetail | null>(null);
  const [sourceError, setSourceError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [sourceReload, setSourceReload] = useState(0);
  const [detailReload, setDetailReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        setSourceError('');
        const result = await api<{ items?: TeacherJournalSource[] }>('/api/teacher/journals', { signal: controller.signal });
        if (!controller.signal.aborted) {
          setSourceError('');
          setSources(Array.isArray(result?.items) ? result.items : []);
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          if (cause && typeof cause === 'object' && 'status' in cause && (cause.status === 401 || cause.status === 403)) setSources(null);
          setSourceError(journalError(cause, 'Не удалось загрузить доступные журналы.'));
        }
      }
    }
    void load();
    return () => controller.abort();
  }, [api, sourceReload, revision]);

  const visibleSources = useMemo(() => (sources || []).filter((source) => periodMatches(source.period_status, view)), [sources, view]);
  const selected = visibleSources.find((item) => `${item.source_id}:${item.group_marker}` === selectedKey) || visibleSources[0] || null;
  useEffect(() => {
    const sourceId = String(selected?.source_id ?? '');
    const groupMarker = selected?.group_marker ?? '';
    if (!sourceId || !groupMarker) return;
    const controller = new AbortController();
    async function loadDetail() {
      try {
        const result = await api<TeacherJournalDetail>(`/api/teacher/journals/${encodeURIComponent(sourceId)}/${encodeURIComponent(groupMarker)}`, { signal: controller.signal });
        if (!controller.signal.aborted) {
          setDetail(result);
          setDetailError('');
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          if (cause && typeof cause === 'object' && 'status' in cause && (cause.status === 401 || cause.status === 403)) setDetail(null);
          setDetailError(journalError(cause, 'Не удалось открыть этот журнал.'));
        }
      }
    }
    void loadDetail();
    return () => controller.abort();
  }, [api, selected?.source_id, selected?.group_marker, detailReload, revision]);

  const detailMatchesSelection = Boolean(selected && detail
    && String(detail.source_id) === String(selected.source_id)
    && detail.group_marker === selected.group_marker);
  const currentDetail = detailMatchesSelection ? detail : null;
  const detailLoading = Boolean(selected && !currentDetail && !detailError);
  const archivedAvailable = Boolean(sources?.some((item) => item.period_status === 'archived'));

  return (
    <section className="profile-section" aria-labelledby="teacher-journals-title">
      <div className="subsection-title" id="teacher-journals-title"><BookOpen size={16} /> Журналы по назначениям</div>
      {sourceError ? <p className="sync-summary sync-summary--empty" role="alert">{sources ? 'Последний успешный список журналов. ' : ''}{sourceError} <button className="panel-refresh" onClick={() => setSourceReload((value) => value + 1)}><RefreshCw size={15} /> Повторить</button></p> : null}
      {sources === null && !sourceError ? <div className="loading-state"><LoaderCircle size={17} className="spin" /> Загружаем доступные журналы</div> : null}
      {sources !== null ? <>
          <div className="journal-detail-nav"><PeriodViewControl view={view} onChange={next => { setDetailError(''); onViewChange(next); }} /></div>
          {!visibleSources.length ? <p className="sync-summary sync-summary--empty">{sources.length === 0 ? 'Подтверждённых назначений на группы журнала пока нет.' : view === 'archived' ? 'Для архивных журналов назначений нет.' : view === 'current' && sources.some((item) => item.period_status === 'unassigned') ? 'В текущем периоде назначений нет. Журналы без назначенного периода доступны в выборе «Все периоды».' : view === 'current' && archivedAvailable ? 'В текущем периоде назначений нет. Архивные журналы доступны в выборе периода.' : 'Подтверждённых назначений на группы журнала пока нет.'}</p> : <>
          <div className="journal-detail-nav"><label>Источник и группа
            <select value={selected ? `${selected.source_id}:${selected.group_marker}` : ''} onChange={(event) => { setDetailError(''); onSourceChange(event.target.value); }}>
              {visibleSources.map((source) => {
                const key = `${source.source_id}:${source.group_marker}`;
                return <option key={key} value={key}>{source.grade} класс · {source.subject} · группа {source.group_marker} · {termLabel(source)}</option>;
              })}
            </select>
          </label></div>
          {selected ? <p className="sync-summary">{currentDetail?.source?.grade || selected.grade} класс · {currentDetail?.source?.subject || selected.subject} · {currentDetail?.source?.academic_year || selected.academic_year} · {termLabel(currentDetail?.source || selected)}{selected.base_class_name ? ` · ${selected.base_class_name}` : ''}{selected.subject_subgroup ? ` · подгруппа ${selected.subject_subgroup}` : ''}</p> : null}
          {detailMatchesSelection && detail && journalFreshness(detail.source) ? <p className="sync-summary">{journalFreshness(detail.source)}</p> : null}
          {detailError ? <p className="sync-summary sync-summary--empty" role="alert">{detailMatchesSelection ? 'Последний успешный снимок. ' : ''}{detailError} <button className="panel-refresh" onClick={() => { setDetailError(''); setDetailReload((value) => value + 1); }}><RefreshCw size={15} /> Повторить</button></p> : null}
          {detailLoading ? <div className="loading-state"><LoaderCircle size={17} className="spin" /> Загружаем журнал</div> : detailMatchesSelection && detail && (detail.assessments.length > 0 || detail.students.some((student) => student.summaries.length > 0)) ? (
            <>
              {detail.assessments.length ? <div className="assessment-list">
                {detail.assessments.map((assessment) => (
                  <article className="profile-section" key={assessment.id} data-harbor-record={'teacher-work:' + assessment.id}>
                    <div className="assessment-card">
                      <div><strong>{assessment.title}</strong><small>{formatDate(assessment.date)} · вес {display(assessment.weight)} · максимум {display(assessment.max_score)}</small></div>
                      <span className="count-badge">{assessment.results.length} оценок</span>
                    </div>
                    {assessment.results.length ? <div className="assessment-list">{assessment.results.map((result, index) => <div className="context-link" key={`${result.student_name}:${index}`}><span>{result.student_name}</span><strong>{valueText(result.score, result.status)}</strong></div>)}</div> : <p className="sync-summary sync-summary--empty">Оценок по этой работе пока нет.</p>}
                  </article>
                ))}
              </div> : null}
              {detail.students.some((student) => student.summaries.length) ? <>
                <div className="subsection-title">Сводные показатели учеников</div>
                <div className="assessment-list">{detail.students.flatMap((student) => student.summaries.map((summary) => <div className="context-link" key={`${student.journal_student_id}:${summary.summary_type}:${summary.label}`}><span>{student.display_name} · {summary.label}</span><strong>{summaryText(summary)}</strong></div>))}</div>
              </> : null}
            </>
          ) : !detailLoading && detailMatchesSelection && !detailError ? <p className="sync-summary sync-summary--empty">В выбранной группе пока нет работ с доступными сводными показателями.</p> : null}
          </>}
      </> : null}
      <button className="panel-refresh" onClick={() => setSourceReload((value) => value + 1)}><RefreshCw size={15} /> Обновить список журналов</button>
    </section>
  );
}
