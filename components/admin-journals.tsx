'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type SubmitEvent } from 'react';
import { AlertTriangle, ArrowLeft, BookOpen, ExternalLink, LoaderCircle, RefreshCw, Search, Settings } from 'lucide-react';
import { journalCategoryLabel, journalPeriodNameWithNumber, journalPeriodNumbers } from './student-journal-view';
import { GoogleConnectionCard } from '@/components/google-connection-card';
import { JournalCycleManagement } from './journal-cycle-management';
import { AdminArchivedJournalSummary, AdminModernJournal, isArchivedFirstTermJournal, isModernJournalDetail } from './admin-modern-journal';
import './admin-journal-catalog.css';

type ApiRequest = <T>(path: string, init?: RequestInit) => Promise<T>;
type JournalSource = {
  id: string | number; spreadsheet_id: string; spreadsheet_title: string; grade: number;
  subject: string; sheet_title: string; sheet_id?: string | number | null; status: string;
  academic_year?: string; term_number?: number | null; period_status?: 'current' | 'archived' | 'unassigned';
  last_synced_at?: string | null; last_error?: string | null; last_error_code?: string | null; last_error_details?: string | null; auto_sync_enabled?: boolean | number;
  sync_mode?: 'auto' | 'manual' | 'deferred' | 'excluded'; deferred_reason?: string | null; deferred_at?: string | null; deferred_by?: string | null;
  classification?: string | null; classification_reason?: string | null;
  excluded_from_journals?: boolean;
  assessment_count?: number; result_count?: number; roster_student_count?: number; team_count?: number;
  unmapped_count?: number; markers?: string[]; refreshing?: boolean;
  active_run_id?: string | number | null;
};
type JournalPreflightTab = { sheet_id?: string; label?: string; status: string; reason?: string; connected?: boolean };
type JournalImportTab = { sheet_id?: string; subject?: string; status: string; error?: string };
type KnownJournalSource = { grade: number; spreadsheet_id: string; connected: boolean };
type GradeResult = { numeric_score: number | null; status: string | boolean | null } | null;
type JournalStudent = { id: string | number; display_name: string; group_marker: string; identity_id?: string | number | null; class_name?: string | null; canonical_classes?: string[]; match_status: string; entry_kind?: 'individual' | 'team'; members?: Array<{ identity_id: string | number; display_name: string; class_name?: string | null }>; summaries: Array<{ label: string; summary_type?: string; numeric_value: number | null; text_value: string | null }>; results: Record<string, GradeResult> };
type JournalGroupMapping = { group_marker: string; group_id?: string | number | null; base_class_name?: string | null; subject_subgroup?: string | null; classroom_course_id?: string | null; exam_track?: string | null; source?: string | null };
type CanonicalGroup = { id: string | number; name: string; display_name?: string | null; group_type: string; subject?: string | null; base_class_name?: string | null; subject_subgroup?: string | null; exam_track?: string | null; student_count?: number };
type JournalDetail = { source: JournalSource; groups: string[]; group_labels?: Record<string, string>; mappings?: JournalGroupMapping[]; assessments: Array<{ id: string | number; title: string; category?: string | null; assessed_on?: string | null; weight?: number | null; max_score?: number | null; group_marker: string }>; students: JournalStudent[] };
type JournalSyncRun = { id: string | number; trigger_kind: string; status: string; started_at: string; finished_at?: string | null; error?: string | null; counts?: Record<string, number> };
type JournalBatchRefresh = { items: Array<{ run_id: string; grade: number }>; busy: unknown[]; skipped: unknown[] };
type PersonOption = { id: string | number; display_name: string; class_name?: string | null };
type PersonResults = { items: PersonOption[] };
type MatchSuggestion = { identity_id: string | number; display_name: string; class_name?: string | null; status?: string; groups?: Array<{ id: string | number; name: string }>; reason?: string };
type MatchingData = { individuals: Array<{ source_name: string; subject_count: number; record_count: number; result_count: number; suggestion: null | MatchSuggestion }>; linked?: Array<{ source_name: string; identity_id: string | number; identity_name: string; class_name?: string | null; record_count: number; subject_count: number; result_count: number; suggestions?: MatchSuggestion[] }>; teams: Array<{ id: string | number; source_id: string | number; display_name: string; subject: string; group_marker: string; result_count: number; members: Array<{ identity_id: string | number; display_name: string; class_name?: string | null }> }> };
type MatchPreview = { source_name: string; identity: { id: string | number; display_name: string; status: string; class_name?: string | null; groups: Array<{ id: string | number; name: string }> }; subject_count: number; record_count: number; result_count: number; preview_token: string; replace_existing?: boolean };
type Candidate = { id: string | number; display_name: string; class_name?: string | null; status?: string };
type MatchingBatchPreview = { preview_token: string | null; items?: Array<{ source_name: string; display_name?: string; record_count?: number; result_count?: number; subject_count?: number }>; duplicates?: Array<{ id: string | number; display_name: string; class_name?: string | null; status?: string }>; can_confirm?: boolean; affected_count?: number; identity?: Candidate; cross_grade?: boolean; [key: string]: unknown };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Не удалось выполнить запрос. Проверьте подключение и повторите попытку.';
}

function dateText(value?: string | null): string {
  if (!value) return 'ещё не обновлялся';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
}

function assessmentDateText(value?: string | null): string {
  if (!value) return 'дата не указана';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('ru-RU', { dateStyle: 'medium' });
}

function scoreText(value: GradeResult): string {
  if (!value) return '—';
  if (value.numeric_score !== null && value.numeric_score !== undefined) return String(value.numeric_score).replace('.', ',');
  const status = value.status === null || value.status === undefined ? '' : String(value.status).trim();
  if (status.toLowerCase() === 'true') return 'Выполнено';
  if (status.toLowerCase() === 'false') return 'Не выполнено';
  return status || '—';
}

function JournalSourceRecord({detail, assessmentId, rowId}: {detail: JournalDetail; assessmentId?: string; rowId?: string}) {
  const work = detail.assessments.find(item => String(item.id) === assessmentId);
  const row = detail.students.find(item => String(item.id) === rowId);
  if (!assessmentId && !rowId) return null;
  if (!work && !row) return <p className="admin-help-text">Исходная запись из отчёта не найдена в текущем снимке.</p>;
  return <section className="admin-panel journal-work-list journal-source-record" aria-label="Исходная запись из отчёта">
    {work && <><h3>{work.title}</h3>
      <p>{[assessmentDateText(work.assessed_on), journalCategoryLabel(work.category), work.max_score != null ? `Максимум ${work.max_score}` : null].filter(Boolean).join(' · ')}</p>
      <ul>{detail.students.filter(student => work.group_marker === 'all' || student.group_marker === work.group_marker).map(student => {
        const value = student.results[String(work.id)];
        const status = value?.numeric_score != null && value.status != null && String(value.status).toLowerCase() !== 'graded'
          ? scoreText({numeric_score: null, status: value.status}) : null;
        return <li key={student.id}><span>{student.display_name}{student.entry_kind === 'team' ? ' · команда' : ''}</span>
          <strong>{value ? scoreText(value) : 'Пусто'}{status ? ` · ${status}` : ''}</strong></li>;
      })}</ul></>}
    {row && <><h3>{row.display_name}{row.entry_kind === 'team' ? ' · команда' : ''}</h3>
      <p>{row.group_marker === 'all' ? `${detail.source.grade} класс` : detail.group_labels?.[row.group_marker] || `Группа ${row.group_marker}`}</p>
      <ul>{row.summaries.filter(item => item.summary_type === 'assessment_debt' && item.label.trim().toLocaleLowerCase('ru') === 'долги по работам')
        .map(item => <li key={item.label}><span>{item.label}</span><strong>{item.text_value ?? (item.numeric_value != null ? String(item.numeric_value) : 'Пусто')}</strong></li>)}</ul>
    </>}
  </section>;
}

function JournalWorkList({ detail }: { detail: JournalDetail }) {
  const [limit, setLimit] = useState(8);
  const works = [...detail.assessments].sort((a, b) => (b.assessed_on || '').localeCompare(a.assessed_on || ''));
  return <section className="admin-panel journal-work-list"><h3>Работы</h3>
    {works.length === 0 && <p>Работ пока нет.</p>}
    {works.slice(0, limit).map(work => <details key={work.id}>
      <summary><strong>{work.title}</strong><small>{[assessmentDateText(work.assessed_on), journalCategoryLabel(work.category), work.weight != null ? `Вес ${work.weight}` : ''].filter(Boolean).join(' · ')}</small></summary>
      <ul>{detail.students.filter(student => work.group_marker === 'all' || student.group_marker === work.group_marker).map(student => <li key={student.id}><span>{student.display_name}</span><strong>{scoreText(student.results[String(work.id)])}</strong></li>)}</ul>
    </details>)}
    {works.length > limit && <button className="admin-button admin-button--quiet" onClick={() => setLimit(value => value + 8)}>Показать ещё ({works.length - limit})</button>}
  </section>;
}

function subjectName(source: JournalSource): string {
  return (source.subject || source.sheet_title).trim().replace(/\s+/g, ' ');
}

function subjectKey(source: JournalSource): string {
  return subjectName(source).toLocaleLowerCase('ru').replaceAll('ё', 'е');
}

function isAuxiliaryTab(source: JournalSource): boolean {
  return source.classification === 'instructions' || source.classification === 'derived_results'
    || /^(?:I{1,3}\s*·\s*)?как работать$/iu.test(source.sheet_title.trim());
}

function journalSubjectGroups(sources: JournalSource[]) {
  const groups = new Map<string, { subject: string; periods: JournalSource[] }>();
  for (const source of sources) {
    if (isAuxiliaryTab(source)) continue;
    const key = subjectKey(source);
    const group = groups.get(key) || { subject: subjectName(source), periods: [] };
    group.periods.push(source);
    groups.set(key, group);
  }
  return [...groups.values()].map(group => ({
    ...group,
    periods: group.periods.sort((a, b) => (a.term_number || 0) - (b.term_number || 0)),
  }));
}

function activeJournalPeriod(sources: JournalSource[], grade: number): number {
  if (grade < 10) return 2;
  const current = sources.find(source => source.period_status === 'current');
  return current?.term_number === 2 ? 2 : 1;
}

function subjectCountLabel(count: number): string {
  const last = count % 10;
  const teen = count % 100 >= 11 && count % 100 <= 14;
  return `${count} ${!teen && last === 1 ? 'предмет' : !teen && last >= 2 && last <= 4 ? 'предмета' : 'предметов'}`;
}

function sourceMode(source: JournalSource, overrides: Record<string, 'auto' | 'manual' | 'deferred' | 'excluded'>): 'auto' | 'manual' | 'deferred' | 'excluded' {
  return overrides[String(source.id)] || source.sync_mode || (source.excluded_from_journals ? 'excluded' : source.auto_sync_enabled ? 'auto' : 'manual');
}

function sourceHasError(source: JournalSource): boolean {
  return Boolean(source.last_error || source.status === 'error');
}

function journalGoogleUrl(source: JournalSource): string {
  const base = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(source.spreadsheet_id)}/edit`;
  return source.sheet_id == null ? base : `${base}#gid=${encodeURIComponent(String(source.sheet_id))}`;
}

function JournalSourceMenu({ source, busy, onRefresh, onDisable, detail = false }: {
  source: JournalSource;
  busy: boolean;
  onRefresh: () => void;
  onDisable: () => void;
  detail?: boolean;
}) {
  const menuId = `journal-source-menu-${source.id}`;
  const title = `Настройки вкладки «${subjectName(source)}»`;
  return <>
    <button type="button" className={detail ? 'admin-button admin-button--quiet' : 'journal-source-menu-button'}
      aria-label={detail ? 'Настройки вкладки' : title} title={title} popoverTarget={menuId}><Settings size={18} aria-hidden="true" />
      {detail ? 'Настройки вкладки' : null}
    </button>
    <div popover="auto" id={menuId} className="journal-source-menu">
      <strong>{subjectName(source)}</strong>
      {source.term_number ? <small>{journalPeriodNameWithNumber(source.grade, source.term_number)}</small> : null}
      <a href={journalGoogleUrl(source)} target="_blank" rel="noreferrer"><ExternalLink size={16} /> Открыть вкладку в Google</a>
      <button type="button" popoverTarget={menuId} popoverTargetAction="hide" disabled={busy} onClick={onRefresh}><RefreshCw size={16} /> Обновить вкладку</button>
      <button type="button" className="journal-menu-danger" popoverTarget={menuId} popoverTargetAction="hide" disabled={busy} onClick={onDisable}>Отключить вкладку</button>
    </div>
  </>;
}

function candidateGrade(candidate?: Candidate | null): number | null {
  const match = candidate?.class_name?.match(/\d+/);
  return match ? Number(match[0]) : null;
}

export function AdminJournals({ api, apiOrigin, readOnly = false, sourceId, group, assessmentId, rowId, returnTo, navigate }: {
  api: ApiRequest; apiOrigin: string; readOnly?: boolean; sourceId?: string; group?: string; assessmentId?: string;
  rowId?: string; returnTo?: string; navigate?: (href: string) => void;
}) {
  const technicalPanelRef = useRef<HTMLElement | null>(null);
  const technicalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [technicalStudent, setTechnicalStudent] = useState<JournalStudent | null>(null);
  useEffect(() => {
    if (technicalStudent) technicalPanelRef.current?.focus();
  }, [technicalStudent]);
  const [sources, setSources] = useState<JournalSource[]>([]);
  const [canonicalGroups, setCanonicalGroups] = useState<CanonicalGroup[]>([]);
  const [knownSources, setKnownSources] = useState<KnownJournalSource[]>([]);
  const [schedulerConfigured, setSchedulerConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [selectedId, setSelectedId] = useState<string | number | null>(null);
  const [selectedGrade, setSelectedGrade] = useState(5);
  const [catalogPeriod, setCatalogPeriod] = useState(2);
  const [catalogSubject, setCatalogSubject] = useState('');
  const [catalogSearch, setCatalogSearch] = useState('');
  const catalogScroll = useRef<{top: number; left: number; bookId: string} | null>(null);
  const catalogContainer = useRef<HTMLElement | null>(null);
  const restoreCatalog = useRef(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [batchNotice, setBatchNotice] = useState('');
  const [batchRuns, setBatchRuns] = useState<JournalBatchRefresh | null>(null);
  const [selectedTerm, setSelectedTerm] = useState<number | null>(null);
  const [detail, setDetail] = useState<JournalDetail | null>(null);
  const [syncHistory, setSyncHistory] = useState<JournalSyncRun[]>([]);
  const [groupMarker, setGroupMarker] = useState('');
  const [busy, setBusy] = useState('');
  const [actionError, setActionError] = useState('');
  const [connectionUrl, setConnectionUrl] = useState('');
  const [preflight, setPreflight] = useState<{ key: string; token: string | null; tabs: JournalPreflightTab[] } | null>(null);
  const [selectedSheetIds, setSelectedSheetIds] = useState<string[]>([]);
  const [connectionGrade, setConnectionGrade] = useState(5);
  const [connectionPeriod, setConnectionPeriod] = useState(2);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [matchingBook, setMatchingBook] = useState('');
  const [matching, setMatching] = useState<MatchingData | null>(null);
  const [matchingByBook, setMatchingByBook] = useState<Record<string, MatchingData>>({});
  const [matchingErrors, setMatchingErrors] = useState<Record<string, string>>({});
  const [matchingOpen, setMatchingOpen] = useState(false);
  const [matchSearch, setMatchSearch] = useState<Record<string, string>>({});
  const [matchOptions, setMatchOptions] = useState<Record<string, PersonOption[]>>({});
  const searchRequestIds = useRef<Record<string, number>>({});
  const previewRequestId = useRef(0);
  const [matchChoice, setMatchChoice] = useState<Record<string, string>>({});
  const [groupMapChoice, setGroupMapChoice] = useState<Record<string, string>>({});
  const [matchPreview, setMatchPreview] = useState<MatchPreview | null>(null);
  const [teamChoices, setTeamChoices] = useState<Record<string, string[]>>({});
  const [candidateQuery, setCandidateQuery] = useState('');
  const [candidateScope, setCandidateScope] = useState<'class' | 'school'>('class');
  const [candidateOptions, setCandidateOptions] = useState<Candidate[]>([]);
  const [candidateId, setCandidateId] = useState('');
  const [candidateSelection, setCandidateSelection] = useState<Candidate | null>(null);
  const [allowCrossGrade, setAllowCrossGrade] = useState(false);
  const [activeCandidateIndex, setActiveCandidateIndex] = useState(-1);
  const [selectedAliases, setSelectedAliases] = useState<string[]>([]);
  const [batchPreview, setBatchPreview] = useState<MatchingBatchPreview | null>(null);
  const [createStudent, setCreateStudent] = useState({ surname: '', given_name: '', comment: '' });
  const [createPreview, setCreatePreview] = useState<MatchingBatchPreview | null>(null);
  const [sourceModes, setSourceModes] = useState<Record<string, 'auto' | 'manual' | 'deferred' | 'excluded'>>({});
  const detailRequest = useRef(0);

  const loadSources = useCallback(async () => {
    try {
      const result = await api<{ items: JournalSource[]; known_sources?: KnownJournalSource[]; scheduler_configured?: boolean }>('/api/admin/journals');
      setSources(result.items || []);
      setKnownSources(result.known_sources || []);
      setSchedulerConfigured(Boolean(result.scheduler_configured));
      return result.items || [];
    } catch (error) {
      setLoadError(errorText(error));
      return [];
    } finally {
      setLoading(false);
    }
  }, [api]);

  const loadDetail = useCallback(async (id: string | number, marker = '', requestedTerm?: number, signal?: AbortSignal, exact = false) => {
    const sequence = ++detailRequest.current;
    const stale = () => signal?.aborted || sequence !== detailRequest.current;
    setDetail(null);
    setTechnicalStudent(null);
    setSyncHistory([]);
    setSelectedId(id);
    setGroupMarker(marker);
    try {
      const query = marker ? `?group_marker=${encodeURIComponent(marker)}` : '';
      let result = await api<JournalDetail>(`/api/admin/journals/${encodeURIComponent(String(id))}/detail${query}`, {signal});
      if (stale()) return;
      if (!exact && !marker && !isModernJournalDetail(result) && result.groups.some((item) => ['A', 'B', 'C'].includes(item))) {
        marker = result.groups.find(item => ['A', 'B', 'C'].includes(item))!;
        setGroupMarker(marker);
        result = await api<JournalDetail>(`/api/admin/journals/${encodeURIComponent(String(id))}/detail?group_marker=${encodeURIComponent(marker)}`, {signal});
      }
      if (stale()) return;
      setDetail(result);
      setSelectedTerm(requestedTerm ?? result.source.term_number ?? null);
      const history = await api<{ items: JournalSyncRun[] }>(`/api/admin/journals/${encodeURIComponent(String(id))}/sync-history`, {signal});
      if (!stale()) setSyncHistory(history.items || []);
    } catch (error) {
      if (!stale()) setActionError(errorText(error));
    }
  }, [api]);

  useEffect(() => {
    if (!sourceId) return;
    const controller = new AbortController();
    void Promise.resolve().then(() => {
      if (!controller.signal.aborted) return loadDetail(sourceId, group || '', undefined, controller.signal, Boolean(assessmentId || rowId));
    });
    return () => controller.abort();
  }, [sourceId, group, assessmentId, rowId, loadDetail]);

  useEffect(() => {
    if (batchRuns) return;
    const runningSource = sources.find((source) => source.active_run_id);
    const runId = runningSource?.active_run_id;
    if (!runId) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const run = await api<JournalSyncRun>(`/api/admin/journals/sync-runs/${encodeURIComponent(String(runId))}`);
        if (cancelled) return;
        await loadSources();
        if (run.status !== 'running') {
          if (run.status === 'error') setActionError('Не удалось обновить журнал. Предыдущие данные сохранены. Повторите обновление позже.');
          else if (run.status === 'partial') setActionError('Часть предметов не обновилась. Проверьте сообщения в карточках предметов.');
          if (selectedId) await loadDetail(selectedId, groupMarker, selectedTerm ?? undefined);
        }
      } catch {
        if (!cancelled) void loadSources();
      }
    }, 3000);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [api, sources, loadSources, loadDetail, selectedId, groupMarker, selectedTerm, batchRuns]);

  useEffect(() => {
    if (!batchRuns?.items.length) return;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      try {
        const runs = await Promise.all(batchRuns.items.map(item =>
          api<JournalSyncRun>(`/api/admin/journals/sync-runs/${encodeURIComponent(item.run_id)}`)));
        if (cancelled) return;
        const completed = runs.filter(run => run.status !== 'running');
        if (completed.length < runs.length) {
          setBatchNotice(`Обновляем журналы · ${completed.length} из ${runs.length} таблиц`);
          timer = window.setTimeout(poll, 3000);
          return;
        }
        const errors = completed.filter(run => run.status !== 'success').length;
        const skipped = batchRuns.busy.length + batchRuns.skipped.length;
        setBatchNotice([`Таблиц обновлено полностью — ${runs.length - errors}`,
          errors ? `с ошибками — ${errors}` : '', skipped ? `пропущено — ${skipped}` : ''].filter(Boolean).join(' · '));
        setBatchRuns(null);
        await loadSources();
      } catch {
        if (cancelled) return;
        setBatchNotice('Не удалось получить итог общего запуска. Статусы доступны в обновлениях.');
        setBatchRuns(null);
        void loadSources();
      }
    };
    timer = window.setTimeout(poll, 1500);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [api, batchRuns, loadSources]);

  useEffect(() => {
    let active = true;
    api<{ items: JournalSource[]; known_sources?: KnownJournalSource[]; scheduler_configured?: boolean }>('/api/admin/journals')
      .then((result) => {
        if (!active) return;
        setSources(result.items || []);
        setKnownSources(result.known_sources || []);
        const firstConnectedGrade = result.known_sources?.find((source) => source.connected)?.grade ?? result.items?.[0]?.grade;
        if (firstConnectedGrade && !sourceId) {
          setSelectedGrade(firstConnectedGrade);
          setCatalogPeriod(activeJournalPeriod((result.items || []).filter(item => item.grade === firstConnectedGrade), firstConnectedGrade));
        }
        setSchedulerConfigured(Boolean(result.scheduler_configured));
      })
      .catch((error: unknown) => { if (active) setLoadError(errorText(error)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [api, sourceId]);

  useEffect(() => {
    let active = true;
    api<{ items: CanonicalGroup[] }>('/api/admin/groups')
      .then((result) => { if (active) setCanonicalGroups(result.items || []); })
      .catch(() => { if (active) setCanonicalGroups([]); });
    return () => { active = false; };
  }, [api]);

  const books = useMemo(() => {
    const map = new Map<string, { id: string; title: string; grade: number; spreadsheetId: string; subjects: JournalSource[]; refreshing: boolean }>();
    for (const source of sources) {
      const mode = sourceMode(source, sourceModes);
      if (mode === 'excluded' || isAuxiliaryTab(source)) continue;
      const key = source.spreadsheet_id;
      const book = map.get(key) || { id: key, title: source.spreadsheet_title, grade: source.grade, spreadsheetId: key, subjects: [], refreshing: false };
      book.subjects.push(source);
      book.refreshing ||= Boolean(source.refreshing || source.active_run_id) || source.status === 'refreshing';
      map.set(key, book);
    }
    return [...map.values()].sort((a, b) => a.grade - b.grade || a.title.localeCompare(b.title, 'ru'));
  }, [sources, sourceModes]);

  const selectedSource = sources.find((source) => String(source.id) === String(selectedId));
  const activeGroupMarker = groupMarker || detail?.groups.find((marker) => marker !== 'all') || detail?.groups[0] || '';
  const allMarkerStudents = detail?.students.filter((student) => student.group_marker === 'all' && student.entry_kind !== 'team') || [];
  const allMarkerLinked = allMarkerStudents.filter((student) => student.match_status === 'linked' && student.identity_id != null);
  const allMarkerWithMembership = allMarkerLinked.filter((student) => (student.canonical_classes || []).length > 0);
  const allMarkerClasses = [...new Set(allMarkerWithMembership.flatMap((student) => student.canonical_classes || (student.class_name ? [student.class_name] : [])))].sort();
  const allMarkerMissingMembership = allMarkerLinked.length - allMarkerWithMembership.length;
  const journalGroupLabel = (marker: string) => detail?.group_labels?.[marker] ||
    (/^block (\d+)$/.test(marker) ? `Без названия · ${marker.slice(6)}` :
      /^группа\s/iu.test(marker) ? marker : `Группа ${marker}`);
  const unnamedGroup = detail?.groups.some((marker) => /^block \d+$/.test(marker) && !detail.group_labels?.[marker]);
  const activeGroupMapping = detail?.mappings?.find((mapping) => mapping.group_marker === activeGroupMarker);
  const groupMapKey = detail && activeGroupMarker ? `${detail.source.id}:${activeGroupMarker}` : '';
  const selectedGroupMapId = groupMapKey ? groupMapChoice[groupMapKey] ?? String(activeGroupMapping?.group_id ?? '') : '';
  const gradeList = useMemo(() => knownSources.length ? knownSources.map((source) => source.grade).sort((a, b) => a - b) : [5, 6, 7, 8, 9, 10, 11], [knownSources]);
  const gradeBooks = books.filter((book) => book.grade === selectedGrade);
  const gradeJournalSources = sources.filter((source) => source.grade === selectedGrade);
  const activeGradeSources = gradeJournalSources.filter((source) => sourceMode(source, sourceModes) !== 'excluded');
  const visibleSources = gradeBooks.flatMap(book => book.subjects).filter(source => source.term_number === catalogPeriod);
  const catalogSubjects = [...new Map(journalSubjectGroups(visibleSources)
    .map(group => [subjectKey(group.periods[0]), group.subject])).entries()].sort((a, b) => a[1].localeCompare(b[1], 'ru'));
  const catalogSearchKey = catalogSearch.trim().toLocaleLowerCase('ru').replaceAll('ё', 'е');
  const displayedBooks = gradeBooks.map(book => ({
    ...book,
    groups: journalSubjectGroups(book.subjects).filter(({periods}) => {
      const key = subjectKey(periods[0]);
      const active = periods.find(item => item.term_number === catalogPeriod);
      return (!catalogSubject || (catalogSubject === key && active)) && key.includes(catalogSearchKey)
        && (!onlyErrors || (active && sourceHasError(active)));
    }),
  })).filter(book => book.groups.length > 0);
  useEffect(() => {
    if (detail || !restoreCatalog.current || !catalogScroll.current) return;
    restoreCatalog.current = false;
    const {top, left, bookId} = catalogScroll.current;
    const catalog = catalogContainer.current;
    const area = catalog?.closest('#harbor-room-content');
    const table = Array.from(catalog?.querySelectorAll<HTMLElement>('[data-journal-book]') || [])
      .find(item => item.dataset.journalBook === bookId);
    if (table) table.scrollLeft = left;
    if (area) area.scrollTop = top;
    else window.scrollTo({top, behavior: 'instant'});
  }, [detail]);
  const visibleErrors = visibleSources.filter(sourceHasError);
  const latestSync = visibleSources.reduce<string | undefined>((latest, source) =>
    source.last_synced_at && (!latest || source.last_synced_at > latest) ? source.last_synced_at : latest, undefined);
  const automaticSources = visibleSources.filter(source => sourceMode(source, sourceModes) === 'auto'
    && source.period_status === 'current');
  const detailExcluded = detail ? sourceMode(detail.source, sourceModes) === 'excluded' : false;
  const detailSubjects = useMemo(() => detail ? journalSubjectGroups(sources.filter((source) => source.grade === detail.source.grade && source.spreadsheet_id === detail.source.spreadsheet_id && source.academic_year === detail.source.academic_year && (String(source.id) === String(detail.source.id) || sourceMode(source, sourceModes) !== 'excluded'))) : [], [sources, sourceModes, detail]);
  const matchingBookEntry = books.find((book) => book.spreadsheetId === matchingBook);
  const crossGradeCandidate = candidateScope === 'school' && candidateGrade(candidateSelection) !== null && candidateGrade(candidateSelection) !== (matchingBookEntry?.grade || selectedGrade);
  const periodSources = useMemo(() => detail ? detailSubjects.find(group => subjectKey(group.periods[0]) === subjectKey(detail.source))?.periods || [] : [], [detailSubjects, detail]);
  const detailPeriods = detail ? journalPeriodNumbers(detail.source.grade) : [];
  const visibleDetailPeriods = [...new Set([...detailPeriods, ...periodSources.flatMap(source => source.term_number ? [source.term_number] : [])])];
  const selectedPeriodSource = periodSources.find((source) => source.term_number === selectedTerm);
  const viewingEmptyTerm = (selectedTerm !== null && !selectedPeriodSource) || (selectedTerm !== null && detail?.source.term_number !== selectedTerm) || detail?.source.period_status === 'unassigned';
  const modernDetail = detail && isModernJournalDetail(detail);
  const archivedDetail = detail && isArchivedFirstTermJournal(detail);

  function summaryDisplay(student: JournalStudent, kind: string): string {
    const summary = student.summaries.find((item) => item.summary_type === kind);
    if (!summary) return '—';
    if (summary.text_value?.trim().startsWith('#')) return '—';
    if (kind === 'admission') {
      const value = String(summary.text_value ?? summary.numeric_value ?? '').trim().toLocaleLowerCase();
      if (['true', '1', 'да'].includes(value)) return 'Допущен';
      if (['false', '0', 'нет'].includes(value)) return 'Не допущен';
      return summary.text_value || '—';
    }
    if (summary.numeric_value !== null && summary.numeric_value !== undefined) {
      return kind === 'average_grade' ? new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(summary.numeric_value) : String(summary.numeric_value).replace('.', ',');
    }
    return summary.text_value || '—';
  }

  const preflightKey = JSON.stringify([connectionGrade, connectionUrl.trim(), connectionPeriod]);
  const checked = preflight?.key === preflightKey ? preflight : null;
  const verifiedSubjects = checked?.tabs.filter(tab => tab.status === 'success').length || 0;
  const eligibleSheetIds = new Set(checked?.tabs.filter(tab => tab.status === 'success').map(tab => tab.sheet_id) || []);
  const selectedVerifiedIds = selectedSheetIds.filter(id => eligibleSheetIds.has(id));
  const hasPreflight = Boolean(checked?.token && selectedVerifiedIds.length > 0);

  async function previewConnection() {
    const key = preflightKey;
    setBusy('preview'); setActionError(''); setPreflight(null); setSelectedSheetIds([]);
    try {
      const result = await api<{ preflight_token?: string; tabs: JournalPreflightTab[] }>('/api/admin/journals/connect', {
        method: 'POST', body: JSON.stringify({ spreadsheet_url: connectionUrl, grade: connectionGrade, term_number: connectionPeriod, dry_run: true, auto_sync_enabled: false }),
      });
      setPreflight({ key, token: result.preflight_token || null, tabs: result.tabs });
      setSelectedSheetIds(result.tabs.flatMap(tab => tab.status === 'success' && tab.sheet_id ? [tab.sheet_id] : []));
    } catch (error) { setActionError(errorText(error)); }
    finally { setBusy(''); }
  }

  async function connect(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!hasPreflight || !checked?.token || busy) return;
    setBusy('connect'); setActionError('');
    try {
      const result = await api<{ status: string; spreadsheet_id: string; message?: string; tabs?: JournalImportTab[] }>('/api/admin/journals/connect', {
        method: 'POST', body: JSON.stringify({ spreadsheet_url: connectionUrl, grade: connectionGrade, auto_sync_enabled: false, term_number: connectionPeriod,
          selected_sheet_ids: selectedVerifiedIds, preflight_token: checked.token }),
      });
      setPreflight(null);
      setSelectedSheetIds([]);
      if (result.status === 'blocked') {
        setPreflight({ key: preflightKey, token: null, tabs: (result.tabs || []).map(tab => ({
          sheet_id: tab.sheet_id, label: tab.subject, status: tab.status, reason: tab.error,
        })) });
        setActionError(`${result.message || 'Таблица не прошла повторную проверку.'} Ничего не импортировано.`);
        return;
      }
      setConnectionOpen(false); setConnectionUrl('');
      const next = await loadSources();
      const source = next.find((item) => item.spreadsheet_id === result.spreadsheet_id && item.term_number === connectionPeriod && item.grade === connectionGrade);
      if (source) await loadDetail(source.id);
      if (result.status === 'partial' || result.status === 'failed') {
        const tabs = result.tabs || [];
        const failures = tabs.filter(tab => tab.status === 'error');
        setActionError(`Импортировано вкладок: ${tabs.filter(tab => tab.status === 'success').length}. Не обновилось: ${failures.length}. ${failures.map(tab => [tab.subject, tab.error].filter(Boolean).join(': ')).join(' ')}`);
      }
    } catch (error) { setPreflight(null); setActionError(errorText(error)); }
    finally { setBusy(''); }
  }

  function connectKnownSource(source: KnownJournalSource) {
    setConnectionGrade(source.grade);
    setConnectionPeriod(source.grade === selectedGrade ? catalogPeriod :
      activeJournalPeriod(sources.filter(item => item.spreadsheet_id === source.spreadsheet_id && item.grade === source.grade), source.grade));
    setConnectionUrl(source.spreadsheet_id);
    setPreflight(null);
    setActionError('');
    setConnectionOpen(true);
  }

  async function refreshBook(spreadsheetId: string, grade: number, term: number) {
    setBusy(`refresh:${spreadsheetId}`); setActionError('');
    try {
      const query = new URLSearchParams({ grade: String(grade), spreadsheet_id: spreadsheetId, term_number: String(term) });
      const result = await api<{ status: string; run_id?: string }>(`/api/admin/journals/refresh-grade?${query}`, { method: 'POST' });
      await loadSources();
      if (result.status === 'running') return;
      if (selectedId) await loadDetail(selectedId, groupMarker, selectedTerm ?? undefined);
      if (result.status !== 'success') setActionError('Не все вкладки обновились. Для ошибочных вкладок сохранены предыдущие данные; подробности доступны в карточках предметов.');
    } catch (error) { setActionError(errorText(error)); await loadSources(); }
    finally { setBusy(''); }
  }

  async function refreshAll() {
    setBusy('refresh-all');
    setActionError('');
    setBatchNotice('');
    try {
      const result = await api<JournalBatchRefresh>('/api/admin/journals/refresh-all', { method: 'POST' });
      if (result.items.length) {
        setBatchRuns(result);
        setBatchNotice(`Обновляем журналы · 0 из ${result.items.length} таблиц`);
      } else {
        setBatchNotice(result.busy.length ? 'Таблицы уже обновляются.' : 'Нет подключённых вкладок выбранных учебных периодов для обновления.');
      }
      await loadSources();
    } catch (error) { setActionError(errorText(error)); }
    finally { setBusy(''); }
  }

  function openConnectionForm() {
    setConnectionGrade(selectedGrade);
    setConnectionPeriod(catalogPeriod);
    setConnectionUrl('');
    setPreflight(null);
    setSelectedSheetIds([]);
    setActionError('');
    setConnectionOpen(true);
  }

  async function saveGroupMapping(marker: string, groupId: string) {
    if (!detail || !marker || !groupId) return;
    setBusy('map-group'); setActionError('');
    try {
      await api('/api/admin/journals/group-mappings', {
        method: 'POST', body: JSON.stringify({ source_id: String(detail.source.id), group_marker: marker, group_id: groupId }),
      });
      await loadDetail(detail.source.id, marker);
    } catch (error) { setActionError(errorText(error)); }
    finally { setBusy(''); }
  }

  async function setAutomation(spreadsheetId: string, grade: number, term: number) {
    setBusy(`auto:${spreadsheetId}`); setActionError('');
    try {
      await api('/api/admin/journals/auto-sync', { method: 'POST',
        body: JSON.stringify({ spreadsheet_id: spreadsheetId, enabled: true, grade, term_number: term }) });
      const sourceIds = sources.filter(source => source.spreadsheet_id === spreadsheetId && source.grade === grade
        && source.term_number === term && sourceMode(source, sourceModes) !== 'excluded').map(source => String(source.id));
      setSourceModes(current => {
        const next = { ...current };
        for (const id of sourceIds) delete next[id];
        return next;
      });
      await loadSources();
    } catch (error) { setActionError(errorText(error)); }
    finally { setBusy(''); }
  }

  async function openMatching(spreadsheetId: string, force = false) {
    previewRequestId.current += 1;
    setMatchingBook(spreadsheetId); setMatching(null); setMatchPreview(null); setMatchSearch({}); setMatchOptions({}); setMatchChoice({}); setTeamChoices({}); searchRequestIds.current = {}; setActionError(''); setBusy('matching');
    setCandidateQuery(''); setCandidateId(''); setCandidateSelection(null); setCandidateOptions([]); setActiveCandidateIndex(-1); setCandidateScope('class'); setAllowCrossGrade(false); setSelectedAliases([]); setBatchPreview(null); setCreatePreview(null);
    const cached = matchingByBook[spreadsheetId];
    if (cached && !force) { setMatching(cached); setBusy(''); return; }
    try {
      const result = await api<MatchingData>(`/api/admin/journals/matching?spreadsheet_id=${encodeURIComponent(spreadsheetId)}`);
      setMatching(result); setMatchingByBook((current) => ({ ...current, [spreadsheetId]: result }));
      setMatchingErrors((current) => { const next = { ...current }; delete next[spreadsheetId]; return next; });
    }
    catch (error) {
      const errorMessage = errorText(error);
      setActionError(errorMessage);
      setMatchingErrors({ ...matchingErrors, [spreadsheetId]: errorMessage });
    }
    finally { setBusy(''); }
  }

  function leaveJournal() {
    detailRequest.current += 1;
    restoreCatalog.current = true;
    setDetail(null);
    setSelectedId(null);
  }

  function openDetailMatching(spreadsheetId: string) {
    leaveJournal();
    setMatchingOpen(true);
    void openMatching(spreadsheetId);
  }

  async function searchMatchPeople(key: string, query: string) {
    previewRequestId.current += 1;
    setMatchSearch((current) => ({ ...current, [key]: query })); setMatchPreview(null);
    const requestId = (searchRequestIds.current[key] || 0) + 1;
    searchRequestIds.current[key] = requestId;
    if (!key.startsWith('team:')) setMatchOptions((current) => ({ ...current, [key]: [] }));
    if (query.trim().length < 2) return;
    try { const className = matchingBookEntry ? `&class_name=${encodeURIComponent(`${matchingBookEntry.grade}`)}` : ''; const result = await api<PersonResults>(`/api/admin/people?kind=student&q=${encodeURIComponent(query)}${className}`); if (searchRequestIds.current[key] === requestId) setMatchOptions((current) => ({ ...current, [key]: key.startsWith('team:') ? [...(current[key] || []), ...(result.items || [])].filter((person, index, all) => all.findIndex((candidate) => String(candidate.id) === String(person.id)) === index) : result.items || [] })); }
    catch (error) { if (searchRequestIds.current[key] === requestId) setActionError(errorText(error)); }
  }

  useEffect(() => {
    if (!matchingBook || candidateId) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const query = new URLSearchParams({ grade: String(matchingBookEntry?.grade || selectedGrade), scope: candidateScope, q: candidateQuery.trim() });
        const result = await api<{ items?: Candidate[] }>(`/api/admin/journals/matching/candidates?${query}`);
        if (!cancelled) setCandidateOptions(result.items || []);
      } catch (error) { if (!cancelled) setActionError(errorText(error)); }
    }, 180);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [api, candidateId, candidateQuery, candidateScope, matchingBook, matchingBookEntry?.grade, selectedGrade]);

  useEffect(() => {
    if (activeCandidateIndex < 0) return;
    document.getElementById(`journal-candidate-${activeCandidateIndex}`)?.scrollIntoView({ block: 'nearest' });
  }, [activeCandidateIndex]);

  async function previewBatch() {
    if (!matchingBook || !candidateId || !selectedAliases.length || (crossGradeCandidate && !allowCrossGrade)) return;
    setBusy('batch-preview'); setActionError('');
    try { setBatchPreview(await api<MatchingBatchPreview>('/api/admin/journals/matching/batch-preview', { method: 'POST', body: JSON.stringify({ spreadsheet_id: matchingBook, source_names: selectedAliases, identity_id: candidateId, allow_cross_grade: allowCrossGrade }) })); }
    catch (error) { setActionError(errorText(error)); }
    finally { setBusy(''); }
  }

  async function confirmBatch() {
    if (!batchPreview?.preview_token || batchPreview.can_confirm === false || (crossGradeCandidate && !allowCrossGrade)) return;
    setBusy('batch-confirm'); setActionError('');
    try { await api('/api/admin/journals/matching/batch-confirm', { method: 'POST', body: JSON.stringify({ spreadsheet_id: matchingBook, source_names: selectedAliases, identity_id: candidateId, preview_token: batchPreview.preview_token, allow_cross_grade: allowCrossGrade }) }); setBatchPreview(null); setSelectedAliases([]); await openMatching(matchingBook, true); await loadSources(); }
    catch (error) { setActionError(errorText(error)); }
    finally { setBusy(''); }
  }

  async function previewCreateStudent() {
    if (!matchingBook || !selectedAliases.length || !createStudent.surname.trim() || !createStudent.given_name.trim() || !matchingBookEntry) return;
    setBusy('create-preview'); setActionError('');
    try { setCreatePreview(await api<MatchingBatchPreview>('/api/admin/journals/matching/create-preview', { method: 'POST', body: JSON.stringify({ spreadsheet_id: matchingBook, source_names: selectedAliases, surname: createStudent.surname.trim(), given_name: createStudent.given_name.trim(), grade: matchingBookEntry.grade, comment: createStudent.comment.trim() }) })); }
    catch (error) { setActionError(errorText(error)); }
    finally { setBusy(''); }
  }

  async function confirmCreateStudent() {
    if (!createPreview?.preview_token || createPreview.can_confirm === false || !matchingBookEntry) return;
    setBusy('create-confirm'); setActionError('');
    try { await api('/api/admin/journals/matching/create-confirm', { method: 'POST', body: JSON.stringify({ spreadsheet_id: matchingBook, source_names: selectedAliases, surname: createStudent.surname.trim(), given_name: createStudent.given_name.trim(), grade: matchingBookEntry.grade, comment: createStudent.comment.trim(), preview_token: createPreview.preview_token }) }); setCreatePreview(null); setSelectedAliases([]); setCreateStudent({ surname: '', given_name: '', comment: '' }); await openMatching(matchingBook, true); await loadSources(); }
    catch (error) { setActionError(errorText(error)); }
    finally { setBusy(''); }
  }

  async function setSourceMode(source: JournalSource, mode: 'auto' | 'manual' | 'deferred' | 'excluded') {
    setBusy(`source:${source.id}`); setActionError('');
    try {
      const reason = mode === 'deferred' ? window.prompt('Причина откладывания вкладки (необязательно)') : null;
      if (mode === 'deferred' && reason === null) return;
      await api('/api/admin/journals/source-settings', { method: 'POST', body: JSON.stringify({ source_id: source.id, mode, ...(mode === 'deferred' && reason?.trim() ? { reason: reason.trim() } : {}) }) });
      setSourceModes((current) => ({ ...current, [String(source.id)]: mode }));
      if (mode === 'excluded' && String(selectedId) === String(source.id)) {
        leaveJournal(); setUpdatesOpen(true);
      }
      await loadSources();
    }
    catch (error) { setActionError(errorText(error)); }
    finally { setBusy(''); }
  }

  async function refreshSource(source: JournalSource) {
    setBusy(`source-refresh:${source.id}`); setActionError('');
    try {
      await api('/api/admin/journals/source-refresh', { method: 'POST', body: JSON.stringify({ source_id: source.id }) });
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      await loadSources();
      if (String(selectedId) === String(source.id)) await loadDetail(source.id, groupMarker, selectedTerm ?? undefined);
      setBusy('');
    }
  }

  async function previewMatch(sourceName: string, replaceExisting = false) {
    const identityId = matchChoice[sourceName]; if (!identityId) return;
    const requestId = ++previewRequestId.current;
    setBusy(`preview:${sourceName}`); setActionError(''); setMatchPreview(null);
    try { const preview = await api<MatchPreview>('/api/admin/journals/matching/preview', { method: 'POST', body: JSON.stringify({ spreadsheet_id: matchingBook, source_name: sourceName, identity_id: identityId, ...(replaceExisting ? { replace_existing: true } : {}) }) }); if (previewRequestId.current === requestId) setMatchPreview({ ...preview, replace_existing: replaceExisting }); }
    catch (error) { setActionError(errorText(error)); }
    finally { setBusy(''); }
  }

  async function confirmMatch() {
    if (!matchPreview) return;
    setBusy('confirm-match'); setActionError('');
    try {
      const result = await api<{ matched_records: number; updated_results: number }>('/api/admin/journals/matching/confirm', { method: 'POST', body: JSON.stringify({ spreadsheet_id: matchingBook, source_name: matchPreview.source_name, identity_id: matchPreview.identity.id, preview_token: matchPreview.preview_token, ...(matchPreview.replace_existing ? { replace_existing: true } : {}) }) });
      setMatchPreview(null); await openMatching(matchingBook, true); if (selectedId) await loadDetail(selectedId, groupMarker, selectedTerm ?? undefined); await loadSources();
      setActionError(`Связь ${matchPreview.replace_existing ? 'исправлена' : 'сохранена'}: ${result.matched_records} записей, обновлено результатов: ${result.updated_results}.`);
    } catch (error) { setActionError(errorText(error)); }
    finally { setBusy(''); }
  }

  async function saveTeamMembers(teamId: string | number) {
    const ids = teamChoices[String(teamId)] || matching?.teams.find((team) => String(team.id) === String(teamId))?.members.map((member) => String(member.identity_id)) || [];
    setBusy(`team:${teamId}`); setActionError('');
    try { await api(`/api/admin/journals/teams/${teamId}/members`, { method: 'PUT', body: JSON.stringify({ identity_ids: ids }) }); await openMatching(matchingBook, true); if (selectedId) await loadDetail(selectedId, groupMarker, selectedTerm ?? undefined); await loadSources(); }
    catch (error) { setActionError(errorText(error)); }
    finally { setBusy(''); }
  }

  function resultTable(rows: JournalStudent[], teams = false) {
    const core = [{ kind: 'average_grade', label: 'Средняя' }, { kind: 'admission', label: 'Допуск' }, { kind: 'term_grade', label: 'Итоговая' }];
    const tableId = `journal-${detail?.source.id}-${teams ? 'teams' : 'students'}`;
    return <section className="admin-panel admin-table-panel journal-table-panel">
      <div className="admin-table-meta"><span>{rows.length} {teams ? 'команд' : 'учеников'} · {detail?.assessments.length || 0} работ</span><span>0 — нулевой результат · — нет результата · «н» — пропуск</span></div>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The horizontal scroll region must be keyboard reachable. */}
      <section className="admin-table-wrap journal-table-wrap" tabIndex={0} aria-label={teams ? 'Результаты команд, прокрутка таблицы' : 'Результаты учеников, прокрутка таблицы'}>
        <table className="admin-table journal-table">
          <caption className="journal-table-caption">{detail?.source.subject} · {teams ? 'Командные результаты' : 'Результаты учеников'}. Баллы работ показаны без цветовой шкалы; цветом выделена итоговая отметка 1–5 из источника.</caption>
          <thead><tr>
            <th scope="col" className="journal-student-column">{teams ? 'Команда' : 'Ученик'}</th>
            {detail?.assessments.map((assessment) => <th scope="col" id={`${tableId}-work-${assessment.id}`} className="journal-assessment-column" key={assessment.id}><strong title={assessment.title}>{assessment.title}</strong><small>{assessmentDateText(assessment.assessed_on)}</small><small>вес {assessment.weight ?? '—'} · макс. {assessment.max_score ?? '—'}</small></th>)}
            {core.map((item) => <th scope="col" id={`${tableId}-${item.kind}`} className={`journal-summary-column journal-summary--${item.kind}`} key={item.kind}>{item.label}</th>)}
          </tr></thead>
          <tbody>{rows.map((student) => <tr key={student.id}>
            <th scope="row" id={`${tableId}-student-${student.id}`} className="journal-student-column">
              <strong className="journal-student-name">{student.display_name}</strong>
              <small className="journal-student-meta">{teams ? `Участники: ${(student.members || []).map((member) => member.display_name).join(', ') || 'не указаны'}` : <>{student.group_marker === 'all' ? `${detail?.source.grade || ''} класс` : `группа ${student.group_marker}`}{student.match_status === 'linked' ? '' : ' · не сопоставлен'}</>}</small>
              {student.summaries.some((item) => !['average_grade', 'admission', 'term_grade'].includes(item.summary_type || '')) ? <button className="admin-link journal-row-action" onClick={(event) => { technicalTriggerRef.current = event.currentTarget; setTechnicalStudent(student); }}>Технические показатели</button> : null}
              {!teams && student.match_status !== 'linked' ? <button className="admin-link journal-row-action" onClick={() => { setDetail(null); setSelectedId(null); setMatchingOpen(true); if (detail?.source.spreadsheet_id) void openMatching(detail.source.spreadsheet_id); }}><Search size={13} /> Сопоставить ученика</button> : null}
            </th>
            {detail?.assessments.map((assessment) => {
              const result = student.results[String(assessment.id)] || null;
              const text = scoreText(result);
              const status = result?.numeric_score != null && result.status != null && String(result.status).toLowerCase() !== 'graded' ? scoreText({ numeric_score: null, status: result.status }) : '';
              return <td className="journal-score-cell" headers={`${tableId}-student-${student.id} ${tableId}-work-${assessment.id}`} key={assessment.id}><span className={`journal-result ${text === '—' ? 'journal-result--empty' : ''}`} title={`${student.display_name} · ${assessment.title}: ${text}${assessment.max_score != null ? ` / ${assessment.max_score}` : ''}`}>
                {text}{result?.numeric_score != null && assessment.max_score != null ? <small className="journal-result-maximum"> / {assessment.max_score}</small> : null}
              </span>{status ? <small className="journal-result-status">{status}</small> : null}</td>;
            })}
            {core.map((item) => {
              const value = summaryDisplay(student, item.kind);
              // The API exposes no grading-scale metadata for individual works.
              // Only the explicit term_grade summary identifies an ordinary mark.
              const mark = item.kind === 'term_grade' && /^[1-5]$/.test(value) ? value : '';
              return <td className={`journal-score-cell journal-score-cell--summary journal-summary--${item.kind}`} headers={`${tableId}-student-${student.id} ${tableId}-${item.kind}`} key={item.kind}><span className={`journal-result ${mark ? `journal-mark journal-mark--${mark}` : ''}`}>{value}</span></td>;
            })}
          </tr>)}</tbody>
        </table>
      </section>
      {technicalStudent && rows.some((row) => row.id === technicalStudent.id) ? <section ref={technicalPanelRef} tabIndex={-1} className="journal-technical-panel" aria-label={`Технические показатели: ${technicalStudent.display_name}`}><div><strong>{technicalStudent.display_name}</strong><button className="admin-link" onClick={() => { setTechnicalStudent(null); technicalTriggerRef.current?.focus(); }}>Закрыть показатели</button></div><dl>{technicalStudent.summaries.filter((item) => !['average_grade', 'admission', 'term_grade'].includes(item.summary_type || '')).map((item, index) => <div key={index}><dt>{item.label}</dt><dd>{item.numeric_value ?? item.text_value ?? '—'}</dd></div>)}</dl></section> : null}
    </section>;
  }

  if (loading) return <div className="admin-loading"><LoaderCircle size={17} className="admin-spin" /> Загружаем журналы…</div>;

  return <div className="admin-stack journal-workspace">
    {navigate && returnTo && /^\/admin\/analytics(?:\?|$)/.test(returnTo) &&
      <button type="button" className="admin-back" onClick={() => navigate(returnTo)}><ArrowLeft size={15} /> К аналитике</button>}

    {actionError ? <div className="admin-error" role="alert"><AlertTriangle size={17} /><div><strong>Синхронизация журнала</strong><p>{actionError}</p></div><button className="admin-link" onClick={() => setActionError('')}>Закрыть</button></div> : null}
    {loadError ? <div className="admin-error" role="alert"><AlertTriangle size={17} /><div><strong>Не удалось загрузить список</strong><p>{loadError}</p></div><button className="admin-button admin-button--quiet" onClick={() => { setLoading(true); setLoadError(''); void loadSources(); }}>Повторить</button></div> : null}

    {!detail ? <>
      <div className="journal-catalog-actions">
        <div className="journal-update-status" aria-live="polite">
          <span>{!schedulerConfigured ? 'Обновление по расписанию пока не настроено'
            : automaticSources.length === visibleSources.length && visibleSources.length ? 'Автообновление каждый час'
            : automaticSources.length ? 'Автообновление не для всех вкладок периода'
            : 'Автообновление для этого периода не включено'}</span>
          {latestSync ? <span>Последнее успешное обновление · {dateText(latestSync)}</span> : null}
          {batchNotice ? <strong>{batchNotice}</strong> : null}
        </div>
        {!readOnly && <div className="admin-button-row">
          <button type="button" className="admin-button admin-button--quiet" aria-controls="journal-updates-panel" aria-expanded={updatesOpen} onClick={() => setUpdatesOpen(open => !open)}>
            <Settings size={16} /> Обновления и источники{visibleErrors.length ? <span className="journal-error-count">{visibleErrors.length}</span> : null}
          </button>
          <button type="button" className="admin-button admin-button--primary" disabled={Boolean(busy || batchRuns) || !books.length} onClick={() => void refreshAll()}>
            <RefreshCw size={16} /> {batchRuns ? 'Обновляем журналы…' : 'Обновить все'}
          </button>
        </div>}
      </div>
      <div className="journal-grade-tabs" role="tablist" aria-label="Класс">
        {gradeList.map(grade => {
          const gradeSources = books.filter(book => book.grade === grade).flatMap(book => book.subjects);
          const connected = knownSources.find(item => item.grade === grade)?.connected ?? Boolean(gradeSources.length);
          const count = journalSubjectGroups(gradeSources).length;
          return <button key={grade} role="tab" aria-selected={selectedGrade === grade} className={selectedGrade === grade ? 'is-active' : ''} onClick={() => {
            setSelectedGrade(grade);
            const period = activeJournalPeriod(gradeSources, grade);
            setCatalogPeriod(period);
            if (!gradeSources.some(source => source.term_number === period && subjectKey(source) === catalogSubject)) setCatalogSubject('');
            setOnlyErrors(false);
            setActionError('');
          }}>{grade} класс<span>{count ? subjectCountLabel(count) : connected ? 'Нет активных вкладок' : 'Не подключён'}</span></button>;
        })}
      </div>
      <div className="journal-group-tabs" role="tablist" aria-label="Период класса">
        {journalPeriodNumbers(selectedGrade).map(term => <button key={term} role="tab" aria-selected={catalogPeriod === term}
          className={catalogPeriod === term ? 'is-active' : ''} onClick={() => {
            setCatalogPeriod(term);
            if (!gradeBooks.some(book => book.subjects.some(source => source.term_number === term && subjectKey(source) === catalogSubject))) setCatalogSubject('');
            setOnlyErrors(false);
          }}>
          {journalPeriodNameWithNumber(selectedGrade, term)}
        </button>)}
      </div>
      {!readOnly && updatesOpen ? <section id="journal-updates-panel" className="admin-panel journal-updates-panel">
        <div className="journal-updates-heading">
          <h2>Обновления и источники</h2>
          <button type="button" className="admin-link" onClick={() => setUpdatesOpen(false)}>Закрыть</button>
        </div>
        <div className="admin-button-row">
          <button type="button" className="admin-button admin-button--quiet" onClick={openConnectionForm}>
            <BookOpen size={15} /> Подключить Google Таблицу
          </button>
          <button type="button" className="admin-button admin-button--quiet" disabled={Boolean(busy) || !gradeBooks.length} onClick={() => {
            setMatchingOpen(true);
            const book = gradeBooks[0];
            if (book) void openMatching(book.spreadsheetId);
          }}><Search size={15} /> Сопоставить учеников</button>
        </div>
        {visibleErrors.length ? <section className="journal-update-errors" aria-label="Ошибки обновления">
          <h3>Ошибки обновления · {visibleErrors.length}</h3>
          {visibleErrors.map(source => <div className="journal-source-error" key={source.id}>
            <AlertTriangle size={16} />
            <span><strong>{subjectName(source)}</strong> · {source.last_error || 'Вкладка не обновилась.'}</span>
            <button type="button" className="admin-link" disabled={Boolean(busy || batchRuns || source.active_run_id)} onClick={() => void refreshSource(source)}>Повторить</button>
          </div>)}
        </section> : null}
        {gradeBooks.map(book => <div className="journal-book-sync" key={book.id}>
          <strong>{book.title}</strong>
          <button type="button" className="admin-button admin-button--quiet" disabled={Boolean(busy || batchRuns || book.refreshing) || !book.subjects.some(source => source.term_number === catalogPeriod)}
            onClick={() => void refreshBook(book.spreadsheetId, book.grade, catalogPeriod)}>
            <RefreshCw size={15} /> {book.refreshing ? 'Обновляется' : 'Обновить выбранный период'}
          </button>
          {book.subjects.some(source => source.term_number === catalogPeriod
            && source.period_status === 'current'
            && sourceMode(source, sourceModes) !== 'auto') ? <button type="button" className="admin-button admin-button--quiet"
              disabled={Boolean(busy || batchRuns) || !schedulerConfigured}
              onClick={() => void setAutomation(book.spreadsheetId, book.grade, catalogPeriod)}>
              Включить почасовое обновление периода
            </button> : null}
        </div>)}
        {gradeJournalSources.length ? <details className="journal-tab-settings">
          <summary>Режимы синхронизации и отключённые вкладки</summary>
          <p className="admin-help-text">Автоматические вкладки обновляются по расписанию. Ручные обновляются по команде администратора. Отключённые сохраняют импортированные данные. Выберите для них ручной или автоматический режим, чтобы возобновить обновления.</p>
          {gradeJournalSources.map(source => {
            const mode = sourceMode(source, sourceModes);
            return <div className="journal-tab-setting-row" key={source.id}>
              <span><strong>{source.sheet_title}</strong><small>{mode === 'excluded' ? 'Отключена в My Island' : source.last_error || source.classification_reason ||
                (source.last_synced_at ? dateText(source.last_synced_at) : 'Ещё не обновлялась')}</small></span>
              <a href={journalGoogleUrl(source)} className="admin-link" target="_blank" rel="noreferrer">Открыть в Google</a>
              {mode === 'excluded' && source.last_synced_at ? <button type="button" className="admin-link"
                onClick={() => void loadDetail(source.id)}>Сохранённые оценки</button> : null}
              <select aria-label={'Режим синхронизации: ' + source.sheet_title} value={mode} disabled={Boolean(busy || batchRuns)}
                onChange={event => void setSourceMode(source, event.target.value as 'auto' | 'manual' | 'deferred' | 'excluded')}>
                <option value="auto">Автоматически</option><option value="manual">Только вручную</option><option value="deferred">Отложен</option><option value="excluded">Исключён</option>
              </select>
            </div>;
          })}
        </details> : null}
        <JournalCycleManagement api={api} sources={sources} onSourcesChanged={() => void loadSources()} />
        <details><summary>Аккаунт Google</summary><GoogleConnectionCard api={api} apiOrigin={apiOrigin} /></details>
      </section> : null}
      {connectionOpen ? <section className="admin-panel journal-connect-panel"><div><h2>Подключить Google Таблицу</h2><p className="admin-help-text">Выберите класс и период, затем проверьте предметные вкладки перед импортом.</p></div><form onSubmit={(event) => void connect(event)}><label htmlFor="journal-grade-select">Класс</label><select id="journal-grade-select" value={connectionGrade} onChange={(event) => { const grade = Number(event.target.value); setConnectionGrade(grade); setConnectionPeriod(activeJournalPeriod(sources.filter(source => source.grade === grade), grade)); setPreflight(null); }}>{gradeList.map((grade) => <option value={grade} key={grade}>{grade} класс</option>)}</select><label htmlFor="journal-period-select">Учебный период</label><select id="journal-period-select" value={connectionPeriod} onChange={event => { setConnectionPeriod(Number(event.target.value)); setPreflight(null); }}>{journalPeriodNumbers(connectionGrade).map(term => <option value={term} key={term}>{journalPeriodNameWithNumber(connectionGrade, term)}</option>)}</select><label htmlFor="journal-source-url">Ссылка на таблицу</label><input id="journal-source-url" value={connectionUrl} onChange={(event) => { setConnectionUrl(event.target.value); setPreflight(null); }} placeholder="https://docs.google.com/spreadsheets/d/…" required />{checked && <fieldset className="journal-import-pick">
      <legend>Предметные вкладки · {journalPeriodNameWithNumber(connectionGrade, connectionPeriod)}</legend>
      <output aria-live="polite">{verifiedSubjects
        ? `Выбрано: ${selectedVerifiedIds.length} из ${verifiedSubjects} проверенных вкладок.`
        : 'Нет проверенных предметных вкладок для импорта.'}</output>
      <p className="admin-help-text">Новые вкладки без галочки не подключатся. Уже подключённые вкладки без галочки не обновятся сейчас, но останутся подключёнными.</p>
      <ul>{checked.tabs.map((tab, index) => {
        const gid = tab.sheet_id;
        const label = tab.label || 'Вкладка';
        const ready = Boolean(gid && tab.status === 'success' && checked.token);
        return <li key={`${gid || 'tab'}:${index}`}>
          {ready && gid ? <label aria-label={label}><input type="checkbox" aria-label={label} checked={selectedVerifiedIds.includes(gid)} disabled={Boolean(busy)}
            onChange={event => setSelectedSheetIds(previous => event.target.checked ? [...previous, gid] : previous.filter(id => id !== gid))} />
            <span><strong>{label}</strong><small>{tab.connected ? 'Уже подключена · ' : ''}Проверена</small></span></label>
            : <span><strong>{label}</strong><small>{tab.reason || 'Не импортируется'}</small></span>}
        </li>;
      })}</ul>
      </fieldset>}<div className="admin-button-row"><button type="button" className="admin-button admin-button--quiet" disabled={Boolean(busy) || !connectionUrl.trim()} onClick={() => void previewConnection()}>Проверить без сохранения</button><button className="admin-button admin-button--primary" disabled={Boolean(busy) || !hasPreflight}>{busy === 'connect' ? <LoaderCircle size={15} className="admin-spin" /> : null} Подключить и импортировать</button><button type="button" className="admin-button admin-button--quiet" onClick={() => { setConnectionOpen(false); setPreflight(null); }}>Отмена</button></div></form></section> : null}
      {matchingOpen ? <section className="admin-panel journal-central-matching"><div className="journal-central-matching-heading"><div><p className="admin-eyebrow">ЖУРНАЛЫ</p><h2>Сопоставление учеников и команд</h2><p className="admin-help-text">Записи сгруппированы по имени внутри каждой таблицы и охватывают все её предметы. Выберите таблицу, чтобы загрузить её сопоставления.</p>{Object.keys(matchingByBook).length ? <p className="admin-help-text">Загружено таблиц: {Object.keys(matchingByBook).length} · ожидают: {Object.values(matchingByBook).reduce((sum, data) => sum + data.individuals.length, 0)} имён · {Object.values(matchingByBook).reduce((sum, data) => sum + data.teams.length, 0)} команд</p> : null}</div><button className="admin-button admin-button--quiet" onClick={() => { setMatchingOpen(false); setMatching(null); setMatchingBook(''); }}>Закрыть</button></div><div className="journal-matching-books">{books.map((book) => { const data = matchingByBook[book.spreadsheetId]; return <button key={book.spreadsheetId} disabled={busy === 'matching-all'} className={`journal-matching-book ${matchingBook === book.spreadsheetId ? 'is-active' : ''}`} onClick={() => { setSelectedGrade(book.grade); void openMatching(book.spreadsheetId); }}><strong>{book.grade} класс · {book.title}</strong><span>{data ? `${data.individuals.length} имён ожидают · ${data.teams.length} команд` : matchingErrors[book.spreadsheetId] ? 'Ошибка загрузки' : 'Загрузка…'}</span></button>; })}</div>
        {matchingBook && !matching && busy === 'matching' ? <div className="admin-loading"><LoaderCircle size={16} className="admin-spin" /> Загружаем сопоставления…</div> : null}
        {matchingBook && matchingErrors[matchingBook] && !matching ? <div className="journal-source-error" role="alert"><AlertTriangle size={14} /><span>{matchingErrors[matchingBook]}</span><button className="admin-link" onClick={() => void openMatching(matchingBook)}>Повторить</button></div> : null}
        {matchingBook && matching ? <div className="journal-matching-panel" aria-label={`Сопоставление: ${matchingBookEntry?.grade || ''} класс`}><p className="admin-help-text">Таблица: {matchingBookEntry?.title || matchingBook}</p>
          <section className="journal-batch-tools" aria-labelledby="journal-batch-title"><h3 id="journal-batch-title">Быстрое сопоставление</h3><p className="admin-help-text">Отметьте варианты имени из этой таблицы, найдите ученика и проверьте список затронутых записей перед сохранением.</p>
            <fieldset className="journal-alias-list"><legend>Имена из таблицы</legend>{matching.individuals.map((item, index) => { const checkboxId = `journal-alias-${index}`; return <label aria-label={item.source_name} htmlFor={checkboxId} key={`alias:${item.source_name}`}><input id={checkboxId} type="checkbox" checked={selectedAliases.includes(item.source_name)} onChange={(event) => { setBatchPreview(null); setCreatePreview(null); setSelectedAliases((values) => event.target.checked ? [...values, item.source_name] : values.filter((name) => name !== item.source_name)); }} /><span><strong>{item.source_name}</strong><small>{item.record_count} записей · {item.subject_count} предмета</small></span></label>; })}</fieldset>
            <div className="journal-candidate-picker"><fieldset className="journal-scope-tabs"><legend>Область поиска учеников</legend><button type="button" className={candidateScope === 'class' ? 'is-active' : ''} aria-pressed={candidateScope === 'class'} onClick={() => { setCandidateScope('class'); setCandidateId(''); setCandidateSelection(null); setCandidateQuery(''); setCandidateOptions([]); setActiveCandidateIndex(-1); setAllowCrossGrade(false); setBatchPreview(null); }}>Этот класс · {matchingBookEntry?.grade || selectedGrade}</button><button type="button" className={candidateScope === 'school' ? 'is-active' : ''} aria-pressed={candidateScope === 'school'} onClick={() => { setCandidateScope('school'); setCandidateId(''); setCandidateSelection(null); setCandidateQuery(''); setCandidateOptions([]); setActiveCandidateIndex(-1); setAllowCrossGrade(false); setBatchPreview(null); }}>Вся школа</button></fieldset>
              <label className="journal-combobox-label" htmlFor="journal-candidate-search">Найти ученика<input id="journal-candidate-search" role="combobox" aria-autocomplete="list" aria-expanded={candidateOptions.length > 0} aria-controls="journal-candidate-options" aria-activedescendant={activeCandidateIndex >= 0 ? `journal-candidate-${activeCandidateIndex}` : undefined} value={candidateQuery} onKeyDown={(event) => { if (event.key === 'ArrowDown' && candidateOptions.length) { event.preventDefault(); setActiveCandidateIndex((index) => (index + 1) % candidateOptions.length); } else if (event.key === 'ArrowUp' && candidateOptions.length) { event.preventDefault(); setActiveCandidateIndex((index) => index <= 0 ? candidateOptions.length - 1 : index - 1); } else if (event.key === 'Enter' && activeCandidateIndex >= 0) { event.preventDefault(); const person = candidateOptions[activeCandidateIndex]; if (person) { setCandidateId(String(person.id)); setCandidateSelection(person); setCandidateQuery(`${person.display_name} · ${person.class_name || 'класс не указан'}`); setCandidateOptions([]); setActiveCandidateIndex(-1); setAllowCrossGrade(false); } } else if (event.key === 'Escape') setCandidateOptions([]); }} onChange={(event) => { setCandidateQuery(event.target.value); setCandidateId(''); setCandidateSelection(null); setCandidateOptions([]); setActiveCandidateIndex(-1); setAllowCrossGrade(false); setBatchPreview(null); setCreatePreview(null); }} placeholder="Введите фамилию или имя" /></label>
              {candidateOptions.length ? (
                /* eslint-disable-next-line jsx-a11y/prefer-tag-over-role, jsx-a11y/no-noninteractive-element-to-interactive-role -- Custom searchable combobox needs an ARIA listbox; native select cannot filter by this search field. */
                <ul id="journal-candidate-options" className="journal-candidate-options" role="listbox" aria-label="Найденные ученики">{candidateOptions.map((person, index) => (
                  /* eslint-disable-next-line jsx-a11y/prefer-tag-over-role, jsx-a11y/no-noninteractive-element-to-interactive-role -- Active descendants are custom selectable options; native option requires a select parent. */
                  <li id={`journal-candidate-${index}`} role="option" aria-selected={activeCandidateIndex === index} tabIndex={-1} key={person.id} onMouseEnter={() => setActiveCandidateIndex(index)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setCandidateId(String(person.id)); setCandidateSelection(person); setCandidateQuery(`${person.display_name} · ${person.class_name || 'класс не указан'}`); setCandidateOptions([]); setActiveCandidateIndex(-1); setAllowCrossGrade(false); } }} onClick={() => { setCandidateId(String(person.id)); setCandidateSelection(person); setCandidateQuery(`${person.display_name} · ${person.class_name || 'класс не указан'}`); setCandidateOptions([]); setActiveCandidateIndex(-1); setAllowCrossGrade(false); }}><strong>{person.display_name}</strong><small>{person.class_name || 'Класс не указан'}</small></li>
                ))}</ul>
              ) : null}
              {crossGradeCandidate ? <label className="journal-cross-grade-confirm"><input type="checkbox" checked={allowCrossGrade} onChange={(event) => { setAllowCrossGrade(event.target.checked); setBatchPreview(null); }} /><span>Подтверждаю другой класс ученика; состав классов не изменится</span></label> : null}
              <button className="admin-button admin-button--quiet" disabled={!selectedAliases.length || !candidateId || (crossGradeCandidate && !allowCrossGrade) || Boolean(busy)} onClick={() => void previewBatch()}>Проверить сопоставление</button>
            </div>
            {batchPreview ? <output className="journal-match-review" aria-live="polite"><span><strong>Предпросмотр сопоставления</strong><span className="journal-preview-copy">{selectedAliases.length} имён → {batchPreview.identity?.display_name || candidateSelection?.display_name || candidateQuery}. {batchPreview.items?.map((item) => `${item.source_name}: ${item.record_count ?? 0} записей, ${item.result_count ?? 0} результатов, ${item.subject_count ?? 0} предметов`).join('; ') || `Затронутые записи: ${batchPreview.affected_count ?? batchPreview.items?.reduce((total, item) => total + (item.record_count || 0), 0) ?? 0}.`}</span>{batchPreview.cross_grade ? <small className="journal-duplicate-warning">Ученик относится к другому классу. Связь затронет только выбранные журнальные записи; состав классов останется без изменений.</small> : null}{batchPreview.duplicates?.length ? <small className="journal-duplicate-warning">Есть возможные совпадения: {batchPreview.duplicates.map((item) => `${item.display_name} · ${item.class_name || 'класс не указан'}`).join('; ')}</small> : null}</span><button className="admin-button admin-button--primary" disabled={Boolean(busy) || batchPreview.can_confirm === false || !batchPreview.preview_token || (crossGradeCandidate && !allowCrossGrade)} onClick={() => void confirmBatch()}>{busy === 'batch-confirm' ? 'Сохраняем…' : 'Подтвердить сопоставление'}</button></output> : null}
            <details className="journal-create-student"><summary>Создать ученика, которого нет в справочнике</summary><div className="journal-create-fields"><label>Фамилия<input value={createStudent.surname} onChange={(event) => { setCreateStudent((current) => ({ ...current, surname: event.target.value })); setCreatePreview(null); }} /></label><label>Имя<input value={createStudent.given_name} onChange={(event) => { setCreateStudent((current) => ({ ...current, given_name: event.target.value })); setCreatePreview(null); }} /></label><label>Комментарий<input value={createStudent.comment} onChange={(event) => { setCreateStudent((current) => ({ ...current, comment: event.target.value })); setCreatePreview(null); }} /></label><button className="admin-button admin-button--quiet" disabled={!selectedAliases.length || Boolean(busy)} onClick={() => void previewCreateStudent()}>Предпросмотр создания</button></div>{createPreview ? <output className="journal-match-review" aria-live="polite"><span><strong>Предпросмотр нового ученика · класс {matchingBookEntry?.grade}</strong><span className="journal-preview-copy">{createStudent.surname} {createStudent.given_name} · {createPreview.items?.map((item) => `${item.source_name}: ${item.record_count ?? 0} записей, ${item.result_count ?? 0} результатов, ${item.subject_count ?? 0} предметов`).join('; ') || `${selectedAliases.length} вариантов имени`}</span>{createPreview.duplicates?.length ? <small className="journal-duplicate-warning">Похожая запись найдена: {createPreview.duplicates.map((item) => `${item.display_name} · ${item.class_name || 'класс не указан'}`).join('; ')}. Выберите существующего ученика выше.</small> : null}</span><button className="admin-button admin-button--primary" disabled={Boolean(busy) || createPreview.can_confirm === false || !createPreview.preview_token} onClick={() => void confirmCreateStudent()}>{busy === 'create-confirm' ? 'Создаём…' : 'Подтвердить создание'}</button></output> : null}</details>
          </section>
          <h3>Индивидуальные записи</h3><p className="admin-help-text">Ожидают подтверждения: {matching.individuals.length} имён / {matching.individuals.reduce((total, item) => total + item.record_count, 0)} записей. Предложение само по себе ничего не связывает.</p>
          {!matching.individuals.length ? <p className="admin-help-text">Неразобранных индивидуальных записей нет.</p> : matching.individuals.map((item) => <div className="journal-mapping-row" key={`${matchingBook}:${item.source_name}`}><div><strong>{item.source_name}</strong><small>{item.subject_count} предмета · {item.record_count} записей · {item.result_count} результатов</small>{item.suggestion ? <small>Возможный вариант: {item.suggestion.display_name} · {item.suggestion.class_name || 'класс не указан'} · {item.suggestion.reason}</small> : null}</div><label className="journal-alias-single"><input type="checkbox" checked={selectedAliases.includes(item.source_name)} onChange={(event) => { setBatchPreview(null); setCreatePreview(null); setSelectedAliases((values) => event.target.checked ? [...values, item.source_name] : values.filter((name) => name !== item.source_name)); }} /><span>{selectedAliases.includes(item.source_name) ? 'Добавлено в пакетное сопоставление' : 'Выбрать для пакетного сопоставления'}</span></label></div>)}
          {matchPreview && !matchPreview.replace_existing ? <div className="journal-match-review"><div><strong>Проверьте сопоставление</strong><p>{matchPreview.source_name} → {matchPreview.identity.display_name} · {matchPreview.subject_count} предмета · {matchPreview.record_count} записей · {matchPreview.result_count} результатов</p><small>{matchPreview.identity.class_name || 'класс не указан'} · {matchPreview.identity.status}. Группы: {matchPreview.identity.groups.map((group) => group.name).join(', ') || 'не указаны'}. {matchPreview.replace_existing ? 'Подтверждение заменит текущую связь.' : 'Подтверждение свяжет записи таблицы с этим учеником.'}</small></div><button className="admin-button admin-button--primary" disabled={busy === 'confirm-match'} onClick={() => void confirmMatch()}>{busy === 'confirm-match' ? 'Сохраняем…' : (matchPreview.replace_existing ? 'Подтвердить замену связи' : 'Подтвердить сопоставление')}</button></div> : null}
          <details className="journal-linked-matches"><summary>Подтверждённые связи · исправить связь ({matching.linked?.length || 0})</summary><p className="admin-help-text">Выберите ученика и проверьте предпросмотр. Замена затронет только выбранное имя и его записи в этой таблице.</p>{!matching.linked?.length ? <p className="admin-help-text">Подтверждённых связей пока нет.</p> : matching.linked.map((item) => <div className="journal-mapping-row" key={`${matchingBook}:linked:${item.source_name}`}><div><strong>{item.source_name}</strong><small>Сейчас связано с: {item.identity_name} · {item.class_name || 'класс не указан'}</small><small>{item.subject_count} предмета · {item.record_count} записей · {item.result_count} результатов</small></div><div className="journal-map-controls"><input aria-label={`Поиск нового ученика для ${item.source_name}`} value={matchSearch[item.source_name] || ''} onChange={(event) => void searchMatchPeople(item.source_name, event.target.value)} placeholder="Найти нового ученика" /><select aria-label={`Выбрать нового ученика для ${item.source_name}`} value={matchChoice[item.source_name] || ''} onChange={(event) => { previewRequestId.current += 1; setMatchPreview(null); setMatchChoice((current) => ({ ...current, [item.source_name]: event.target.value })); }}><option value="">Выберите нового ученика</option>{(item.suggestions || []).filter((person) => String(person.identity_id) !== String(item.identity_id)).map((person) => <option key={`suggestion:${person.identity_id}`} value={person.identity_id}>{person.display_name} · {person.class_name || 'класс не указан'}</option>)}{(matchOptions[item.source_name] || []).filter((person) => String(person.id) !== String(item.identity_id)).map((person) => <option key={`person:${person.id}`} value={person.id}>{person.display_name} · {person.class_name || 'класс не указан'}</option>)}</select><button className="admin-button admin-button--quiet" disabled={!matchChoice[item.source_name] || String(matchChoice[item.source_name]) === String(item.identity_id) || Boolean(busy)} onClick={() => void previewMatch(item.source_name, true)}>Предпросмотр замены</button></div></div>)}{matchPreview?.replace_existing ? <div className="journal-match-review"><div><strong>Проверьте замену связи</strong><p>{matchPreview.source_name} → {matchPreview.identity.display_name} · {matchPreview.subject_count} предмета · {matchPreview.record_count} записей · {matchPreview.result_count} результатов</p><small>{matchPreview.identity.class_name || 'класс не указан'} · {matchPreview.identity.status}. Группы: {matchPreview.identity.groups.map((group) => group.name).join(', ') || 'не указаны'}. Подтверждение заменит текущую связь.</small></div><button className="admin-button admin-button--primary" disabled={busy === 'confirm-match'} onClick={() => void confirmMatch()}>{busy === 'confirm-match' ? 'Сохраняем…' : 'Подтвердить замену связи'}</button></div> : null}</details>
          <h3>Команды</h3>{!matching.teams.length ? <p className="admin-help-text">Командных записей нет.</p> : matching.teams.map((team) => { const selected = teamChoices[String(team.id)] || team.members.map((member) => String(member.identity_id)); return <div className="journal-mapping-row" key={`${matchingBook}:${team.id}`}><div><strong>{team.display_name}</strong><small>{team.subject} · группа {team.group_marker} · {team.result_count} результатов</small><small>Участники: {team.members.map((member) => member.display_name).join(', ') || 'не указаны'}</small></div><div className="journal-map-controls"><label>Найти участников<input value={matchSearch[`team:${team.id}`] || ''} onChange={(event) => void searchMatchPeople(`team:${team.id}`, event.target.value)} placeholder="Введите имя" /></label><label>Участники<select multiple aria-label={`Участники команды ${team.display_name}`} value={selected} onChange={(event) => setTeamChoices((current) => ({ ...current, [String(team.id)]: Array.from(event.target.selectedOptions, (option) => option.value) }))}>{[...team.members.map((member) => ({ id: member.identity_id, display_name: member.display_name, class_name: member.class_name })), ...(matchOptions[`team:${team.id}`] || [])].filter((person, index, all) => all.findIndex((candidate) => String(candidate.id) === String(person.id)) === index).map((person) => <option key={person.id} value={String(person.id)}>{person.display_name} · {person.class_name || 'класс не указан'}</option>)}</select></label><button className="admin-button admin-button--quiet" onClick={() => void saveTeamMembers(team.id)} disabled={Boolean(busy)}>Сохранить состав</button></div></div>; })}
        </div> : null}
      </section> : null}
      <section ref={catalogContainer} className="journal-catalog" aria-label="Предметы выбранного периода">
        <div className="journal-updates-heading">
          <h2>Предметы</h2>
          <div className="admin-button-row" aria-label="Фильтр по обновлению">
            <button type="button" className="admin-button admin-button--quiet" aria-pressed={!onlyErrors} onClick={() => setOnlyErrors(false)}>Все</button>
            <button type="button" className="admin-button admin-button--quiet" aria-pressed={onlyErrors} onClick={() => setOnlyErrors(true)}>С ошибкой</button>
          </div>
        </div>
        <search className="journal-catalog-filters" aria-label="Фильтры каталога">
          <div><label htmlFor="journal-catalog-subject">Предмет</label><select id="journal-catalog-subject" name="subject" value={catalogSubject} onChange={event => setCatalogSubject(event.target.value)}>
            <option value="">Все предметы</option>
            {catalogSubject && !catalogSubjects.some(([key]) => key === catalogSubject) && <option value={catalogSubject}>{catalogSubject}</option>}
            {catalogSubjects.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></div>
          <div><label htmlFor="journal-catalog-query">Поиск по предметам</label><input id="journal-catalog-query" name="q" type="search" value={catalogSearch} onChange={event => setCatalogSearch(event.target.value)} placeholder="Название предмета" /></div>
        </search>
        {!gradeBooks.length ? <section className="admin-panel journal-empty">
          <h3>{selectedGrade} класс</h3>
          <p>{gradeJournalSources.length && !activeGradeSources.length ? 'Все вкладки класса отключены.' :
            'Для этого класса пока нет подключённых предметов.'}</p>
          {!readOnly && !connectionOpen ? <button type="button" className="admin-button admin-button--primary" disabled={Boolean(busy)} onClick={() => {
            const known = knownSources.find(source => source.grade === selectedGrade);
            if (known) connectKnownSource(known); else openConnectionForm();
          }}>Подключить Google Таблицу</button> : null}
        </section> : onlyErrors && !visibleErrors.length ? <p className="admin-panel journal-no-errors">За этот период ошибок обновления нет.</p> :
          !displayedBooks.length ? <p className="admin-panel journal-no-errors">Журналы по выбранным фильтрам не найдены.</p> :
          displayedBooks.map(book => <div key={book.id}>
            {gradeBooks.length > 1 ? <h3>{book.title}</h3> : null}
            {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Scrollable catalog must be keyboard-scrollable. */}
            <section className="journal-catalog-table-wrap" aria-label="Каталог журналов" data-journal-book={book.id} tabIndex={0}>
              <table className="journal-catalog-table">
                <caption className="sr-only">Предметные журналы выбранного класса и периода</caption>
                <thead><tr><th scope="col">Предмет</th><th scope="col">Ученики</th><th scope="col">Работы</th><th scope="col">Обновление</th>{!readOnly ? <th scope="col" aria-label="Настройки" /> : null}</tr></thead>
                <tbody>{book.groups.map(({ subject, periods }) => {
                  const active = periods.find(item => item.term_number === catalogPeriod);
                  const source = active || periods[0];
                  const failed = active && sourceHasError(active);
                  return <tr key={subject} className={failed ? 'journal-catalog-row-error' : undefined}>
                    <th scope="row">{readOnly ? subject : <button type="button" className="journal-open-subject" onClick={event => {
                      const area = event.currentTarget.closest('#harbor-room-content');
                      const table = event.currentTarget.closest<HTMLElement>('[data-journal-book]');
                      catalogScroll.current = {top: area?.scrollTop ?? window.scrollY, left: table?.scrollLeft ?? 0, bookId: book.id};
                      setActionError(''); void loadDetail(source.id, '', catalogPeriod);
                    }}>{subject}</button>}</th>
                    <td>{active ? active.roster_student_count ?? '—' : '—'}</td>
                    <td>{active ? active.assessment_count ?? '—' : '—'}</td>
                    <td>{failed ? <span className="journal-row-status is-error"><AlertTriangle size={16} /><span><strong>Не обновился</strong>{active?.last_synced_at ? <small>Последнее успешное · {dateText(active.last_synced_at)}</small> : null}</span></span>
                      : active ? <span className={active.last_synced_at ? 'journal-row-status is-ready' : 'journal-row-status'}>{active.active_run_id ? 'Обновляется…' : active.last_synced_at ? dateText(active.last_synced_at) : 'Ещё не обновлялся'}</span>
                      : 'Нет журнала за период'}</td>
                    {!readOnly ? <td className="journal-catalog-menu-cell">{active && <JournalSourceMenu source={active} busy={Boolean(busy || batchRuns || active.active_run_id)}
                      onRefresh={() => void refreshSource(active)} onDisable={() => void setSourceMode(active, 'excluded')} />}</td> : null}
                  </tr>;
                })}</tbody>
              </table>
            </section>
          </div>)}
      </section>
    </> : <>
      <div className="journal-heading-layout">
        <button className="admin-back" onClick={() => { leaveJournal(); setActionError(''); }}><ArrowLeft size={15} /> Все журналы</button>
        <nav className="journal-detail-nav" aria-label="Навигация по журналам"><label>Класс<select value={detail.source.grade} onChange={(event) => { const grade = Number(event.target.value); const nextBook = books.find((book) => book.grade === grade); const nextSubjects = journalSubjectGroups(nextBook?.subjects || []); const sameSubject = nextSubjects.find(item => subjectKey(item.periods[0]) === subjectKey(detail.source)); const group = sameSubject || nextSubjects[0]; const preferred = activeJournalPeriod(nextBook?.subjects || [], grade); const source = group?.periods.find(item => item.term_number === preferred) || group?.periods[0]; if (source) void loadDetail(source.id, '', grade < 10 ? preferred : undefined); else { leaveJournal(); } }}>{gradeList.map((grade) => <option key={grade} value={grade}>{grade} класс</option>)}</select></label><label>Предмет<select value={detailSubjects.find(group => subjectKey(group.periods[0]) === subjectKey(detail.source))?.subject || detail.source.subject} onChange={(event) => { const group = detailSubjects.find(item => item.subject === event.target.value); const preferred = activeJournalPeriod(detailSubjects.flatMap(item => item.periods), detail.source.grade); const source = group?.periods.find(item => item.term_number === preferred) || group?.periods[0]; if (source) void loadDetail(source.id, '', detail.source.grade < 10 ? preferred : undefined); }} >{detailSubjects.map((group) => <option key={group.subject} value={group.subject}>{group.subject}</option>)}</select></label></nav>
        <section className="journal-subject-header">
          <div className="journal-detail-title">
            <div><p className="admin-eyebrow">{detail.source.grade} КЛАСС · {detail.source.academic_year}</p>
              <h2>{subjectName(detail.source)}</h2>
              {detail.source.last_synced_at ? <p>Обновлено · {dateText(detail.source.last_synced_at)}</p> : null}
            </div>
          </div>
          {!readOnly && !viewingEmptyTerm && <div className="admin-button-row">
            <a className="admin-button admin-button--quiet journal-google-shortcut" href={journalGoogleUrl(detail.source)} target="_blank" rel="noreferrer">
              <ExternalLink size={16} /> Открыть вкладку в Google
            </a>
            {detailExcluded ? <span>Вкладка отключена</span> : <JournalSourceMenu source={detail.source} detail busy={Boolean(busy || selectedSource?.active_run_id)}
              onRefresh={() => void refreshSource(detail.source)} onDisable={() => void setSourceMode(detail.source, 'excluded')} />}
          </div>}
        </section>
      </div>
      <div className="journal-group-tabs" role="tablist" aria-label="Учебный период">{visibleDetailPeriods.map((term) => { const source = periodSources.find((item) => item.term_number === term); return <button key={term} role="tab" aria-selected={selectedTerm === term} className={selectedTerm === term ? 'is-active' : ''} onClick={() => { setSelectedTerm(term); if (source) void loadDetail(source.id); }}>{journalPeriodNameWithNumber(detail.source.grade, term)}{source?.period_status === 'current' ? ' · текущий' : ''}</button>; })}</div>
      {!readOnly && periodSources.filter((source) => source.period_status === 'unassigned' || source.term_number === null).map((source) => <div className="journal-source-error" key={source.id}><AlertTriangle size={14} /><span>Вкладка «{source.sheet_title}» ожидает привязки к учебному периоду.</span>{detailPeriods.map((term) => <button className="admin-link" key={term} disabled={Boolean(busy)} onClick={async () => { setBusy('period'); try { await api(`/api/admin/journals/${source.id}/period`, { method: 'PUT', body: JSON.stringify({ term_number: term, make_current: false }) }); await loadSources(); await loadDetail(source.id); } catch (error) { setActionError(errorText(error)); } finally { setBusy(''); } }}>Привязать · {journalPeriodNameWithNumber(detail.source.grade, term)}</button>)}</div>)}
      {!readOnly && selectedPeriodSource && selectedTerm !== null && detailPeriods.includes(selectedTerm) && periodSources.find((source) => source.period_status === 'current')?.term_number !== selectedTerm ? <button className="admin-button admin-button--quiet" disabled={Boolean(busy)} onClick={async () => { setBusy('period'); try { await api('/api/admin/journals/current-term', { method: 'PUT', body: JSON.stringify({ spreadsheet_id: detail.source.spreadsheet_id, grade: detail.source.grade, academic_year: detail.source.academic_year || '2026/27', term_number: selectedTerm }) }); await loadSources(); } catch (error) { setActionError(errorText(error)); } finally { setBusy(''); } }}>Сделать выбранный период текущим</button> : null}
      {viewingEmptyTerm ? <section className="admin-panel"><div className="admin-empty">Журнал за {detail.source.grade >= 10 ? 'выбранное полугодие' : 'выбранный триместр'} ещё не создан.</div></section> : <>
      {String(detail.source.id) === sourceId && <JournalSourceRecord detail={detail} assessmentId={assessmentId} rowId={rowId} />}
      {sourceMode(detail.source, sourceModes) !== 'excluded' && detail.source.last_error ? <div className="journal-source-error"><AlertTriangle size={14} /><span>{detail.source.last_error}{detail.source.last_error_details ? <details><summary>Технические подробности</summary><code>{detail.source.last_error_details}</code></details> : null}</span></div> : null}
      {detail.source.status === 'skipped' && detail.source.classification_reason ? <div className="admin-panel"><strong>Вспомогательная вкладка пропущена</strong><p>{detail.source.classification_reason}</p></div> : null}
      {detail.groups.some(marker => marker !== 'all') ? modernDetail
        ? <label className="journal-group-select">Учебная группа
          <select aria-label="Учебная группа" value={groupMarker} onChange={event => void loadDetail(detail.source.id, event.target.value)}>
            <option value="">Все ученики</option>
            {detail.groups.filter(marker => marker !== 'all').map(marker => <option key={marker} value={marker}>{journalGroupLabel(marker)}</option>)}
          </select>
        </label>
        : <div className="journal-group-tabs" role="tablist" aria-label="Учебная группа">{detail.groups.filter(marker => marker !== 'all').map(marker =>
          <button key={marker} role="tab" aria-selected={(groupMarker || detail.groups[0]) === marker}
            className={(groupMarker || detail.groups[0]) === marker ? 'is-active' : ''} onClick={() => void loadDetail(detail.source.id, marker)}>
            {journalGroupLabel(marker)}
          </button>)}</div>
        : null}
      {modernDetail ? <AdminModernJournal key={String(detail.source.id) + ':' + groupMarker} detail={detail}
        onMatchStudent={() => openDetailMatching(detail.source.spreadsheet_id)} />
        : archivedDetail ? <AdminArchivedJournalSummary detail={detail} onMatchStudent={() => openDetailMatching(detail.source.spreadsheet_id)} />
          : detail.source.term_number === 2 ? <JournalWorkList key={String(detail.source.id) + ':' + groupMarker} detail={detail} /> : null}
      <details className="admin-panel journal-history"><summary>История синхронизаций <span>{syncHistory.length}</span></summary>
        {modernDetail && <p className="journal-mobile-source-meta">{[detail.source.academic_year, detail.source.last_synced_at && `Обновлено · ${dateText(detail.source.last_synced_at)}`].filter(Boolean).join(' · ')}</p>}
        {syncHistory.length ? <ul>{syncHistory.map((run) => <li key={run.id}><strong>{run.status === 'success' ? 'Успешно' : run.status === 'partial' ? 'Частично' : run.status === 'running' ? 'Выполняется' : 'Ошибка'}</strong><span>{run.trigger_kind === 'scheduled' ? 'По расписанию' : 'Вручную'} · {dateText(run.started_at)}</span>{run.error ? <small>Синхронизация завершилась с ошибкой. Предыдущие данные сохранены.</small> : null}</li>)}</ul> : <p className="admin-help-text">Синхронизаций ещё нет.</p>}</details>
      {unnamedGroup ? <p className="admin-help-text">Для части групп в исходной таблице нет однозначного названия. Проверьте заголовки разделов и обновите журнал. Номер помогает различать разделы, но не определяет школьную группу.</p> : null}
      <details className="admin-panel"><summary>Настройки учебной группы</summary>{activeGroupMarker === 'all' ? <section className="admin-panel journal-mapping-row"><div><strong>Общий журнал класса</strong><small>{allMarkerLinked.length} из {allMarkerStudents.length} учеников связаны с каноническими личностями; у {allMarkerWithMembership.length} есть действующее членство в классе{allMarkerClasses.length ? ` · классы ${allMarkerClasses.join(', ')}` : ''}.</small>{allMarkerMissingMembership ? <small>{allMarkerMissingMembership} связанных учеников без действующего membership в каноническом классе.</small> : null}<small>{allMarkerStudents.length && allMarkerLinked.length === allMarkerStudents.length ? 'Каноническая группа не требуется: доступ определяется по личности и её действующим memberships.' : 'Сопоставьте отсутствующие личности; общему журналу не назначается одна группа класса.'}</small></div></section> : activeGroupMarker ? <section className="admin-panel journal-mapping-row"><div><strong>Связь группы журнала · {journalGroupLabel(activeGroupMarker)}</strong><small>{activeGroupMapping?.group_id ? `Сейчас связана с: ${canonicalGroups.find((group) => String(group.id) === String(activeGroupMapping.group_id))?.display_name || canonicalGroups.find((group) => String(group.id) === String(activeGroupMapping.group_id))?.name || `группа ${activeGroupMapping.group_id}`}` : 'Каноническая группа ещё не подтверждена.'}</small><small>Выберите существующую каноническую группу. Новые группы здесь не создаются.</small></div><div className="journal-map-controls"><label>Каноническая группа<select aria-label={`Школьная группа для «${journalGroupLabel(activeGroupMarker)}»`} value={selectedGroupMapId} onChange={(event) => setGroupMapChoice((current) => ({ ...current, [groupMapKey]: event.target.value }))}><option value="">Выберите группу</option>{activeGroupMapping?.group_id && !canonicalGroups.some((group) => String(group.id) === String(activeGroupMapping.group_id)) ? <option value={String(activeGroupMapping.group_id)} disabled>Текущая группа {activeGroupMapping.group_id} недоступна</option> : null}{canonicalGroups.map((group) => <option key={group.id} value={String(group.id)}>{group.display_name || group.name} · {group.subject || group.group_type}{group.base_class_name ? ` · ${group.base_class_name}` : ''} · {group.student_count || 0} учеников</option>)}</select></label><button className="admin-button admin-button--quiet" disabled={!selectedGroupMapId || !groupMapKey || Boolean(busy)} onClick={() => void saveGroupMapping(activeGroupMarker, selectedGroupMapId)}>{busy === 'map-group' ? 'Сохраняем…' : activeGroupMapping?.group_id ? 'Сохранить связь' : 'Подтвердить группу'}</button></div></section> : null}
      </details>
      {!modernDetail && !archivedDetail && <details className="journal-roster-details" key={`roster:${detail.source.id}:${groupMarker}`} open={detail.source.term_number !== 2}><summary>Состав и все оценки · {detail.students.length}</summary>
      {detail.students.some((student) => (student.entry_kind || 'individual') === 'individual') ? resultTable(detail.students.filter((student) => (student.entry_kind || 'individual') === 'individual')) : null}
      {detail.students.some((student) => student.entry_kind === 'team') ? <><h3 className="journal-team-heading">Командные результаты · оценки относятся к команде</h3>{resultTable(detail.students.filter((student) => student.entry_kind === 'team'), true)}</> : null}
      </details>}
      {!detail.students.length ? <section className="admin-panel"><div className="admin-empty">В этой группе пока нет распознанных учеников или команд.</div></section> : null}
      </>}
    </>}
  </div>;
}
