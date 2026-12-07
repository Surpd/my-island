'use client';

import { SHORT_WEEKDAYS, weekPeriod } from './schedule-weekdays';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, Ellipsis, X } from 'lucide-react';
import { TemplateSelectionDialog } from './template-selection-dialog';
import { formatLessonTimeRange } from './lesson-time';
import { normalizeRoomDisplay } from './schedule-rooms';
import { groupSelectionProblems, type SelectionProblem } from './template-selection-problems';
import './constructor-school-start.css';

export type SchoolDraftSummary = { id: string; name: string; revision: number; lesson_count: number; updated_at?: string; week_start?: string | null; is_primary_template?: boolean; selection_stale?: boolean; selected_revision?: number; has_publications?: boolean; archived_at?: string; has_active_laboratories?: boolean; can_delete?: boolean; draft_kind: string; base_version_id?: string | null; source_template?: { id?: string; revision?: number } | null };
export type EffectiveWeekSummary = { effective_week_id: string; version_id: string; week_start: string; status: string; created_at: string; revision_at?: string; is_current_publication?: boolean; is_current_legacy_week?: boolean; publication_head_revision?: number };
export type WeekPublication = { id: string; draft_id: string; draft_revision: number; scope_key: string; published_id: string; created_at: string; sheet_delivery_state?: string | null };
type WeekWithdrawal = { scope_key: string; revision: number; source_head_revision: number; effective_week_id: string; actor_user_id: string; withdrawn_at: string; reason: string };
type WeekHead = { revision: number; withdrawn?: boolean; published_id: string };
export type SchoolWeekIndex = { effective_weeks?: EffectiveWeekSummary[]; week_publications?: WeekPublication[]; week_heads?: Record<string, WeekHead>; week_withdrawals?: WeekWithdrawal[]; canonical?: { version_id: string; status: string }; load_error?: string };
type WithdrawalReceipt = { week_start: string; head_revision: number; previous_published_id: string };
const sheetStates: Record<string, string> = { delivered: 'Выгружена', pending: 'В очереди', working: 'Выгружается', retry: 'Ожидает повтора', blocked: 'Требует проверки', superseded: 'Выгрузка остановлена' };
type WeekHistoryAssignment = { activity?: string; groups?: string[]; teachers?: string[]; room?: string | null };
type WeekHistoryBlock = { block_key: string; weekday: number; start_time: string; end_time: string; change_kind?: string; grade_scope?: string | null; effective_assignments?: WeekHistoryAssignment[] };
type Api = <T>(path: string, init?: RequestInit) => Promise<T>;
export type SelectionPreview = {
  current: { id: string; name: string; revision: number; draft_revision?: number; has_unreviewed_changes?: boolean; snapshot_available?: boolean } | null;
  candidate: { id: string; name: string; revision: number };
  current_hash: string | null; candidate_hash: string;
  added: { id: string; subject: string; start: string; end: string; groups: string[]; members: string[]; teachers: string[]; room: string; activity_type?: string; special_mark?: string; audience_kind?: string; audience_mode?: string; excluded_groups?: string[]; problems: string[] }[];
  removed: { id: string; subject: string; start: string; end: string; groups: string[]; members: string[]; teachers: string[]; room: string; activity_type?: string; special_mark?: string; audience_kind?: string; audience_mode?: string; excluded_groups?: string[]; problems: string[] }[];
  changed: { id: string; before: { subject: string; start: string; end: string; groups: string[]; members: string[]; teachers: string[]; room: string; problems: string[] }; after: { subject: string; start: string; end: string; groups: string[]; members: string[]; teachers: string[]; room: string; problems: string[] }; changes: { field: string; label: string; impact: string; before: string | string[] | number | boolean | null; after: string | string[] | number | boolean | null; before_text?: string; after_text?: string }[] }[];
  settings_changes: { field: string; label: string; impact: string; before: string; after: string }[];
  problems: SelectionProblem[];
  has_semantic_changes: boolean;
  baseline_recovery_required?: boolean;
  baseline_recovery?: { draft_id: string; revision: number; payload_hash: string; missing_revision: number; missing_payload_hash: string; contents: SelectionPreview['added']; problems: SelectionPreview['problems'] } | null;
};

export function nearestMonday(today = new Date()) {
  const date = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  date.setDate(date.getDate() + (8 - date.getDay()) % 7);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function weekForDate(date: Date) {
  const weekday = (date.getUTCDay() + 6) % 7;
  const monday = new Date(date);
  monday.setUTCDate(monday.getUTCDate() - weekday);
  return { weekStart: monday.toISOString().slice(0, 10), weekday };
}
const changedAt = (value?: string) => value ? new Date(value).toLocaleString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'дата не указана';
const isTest = (draft: SchoolDraftSummary) => draft.draft_kind === 'test' || /(?:^|[\s·])тест(?:[\s·]|$)/iu.test(draft.name);
const compareValue = (value: SelectionPreview['changed'][number]['changes'][number]['before']) => Array.isArray(value) ? value.join(', ') || '—' : value == null || value === '' ? '—' : String(value);

function StartMenu({ label = 'Ещё', accessibleLabel, children }: { label?: string; accessibleLabel?: string; children: ReactNode }) {
  return <details className={`schedule-start-menu${label === 'Ещё' ? '' : ' is-start'}`} data-ui-menu>
    <summary aria-label={accessibleLabel}>{label === 'Ещё' ? <Ellipsis size={15} aria-hidden="true" /> : null}{label}</summary>
    <div>{children}</div>
  </details>;
}

function StartMenuAction({ children, disabled, risk, onClick }: { children: ReactNode; disabled?: boolean; risk?: boolean; onClick: () => void }) {
  return <button className={risk ? 'schedule-start-risk' : undefined} disabled={disabled} onClick={event => {
    const menu = event.currentTarget.closest('details');
    menu?.removeAttribute('open');
    menu?.querySelector('summary')?.focus();
    onClick();
  }}>{children}</button>;
}

function TemplateComparison({ preview, onClose, onReview }: { preview: SelectionPreview; onClose: () => void; onReview: () => void }) {
  const lessonText = (lesson: SelectionPreview['added'][number]) => [lesson.subject, formatLessonTimeRange(lesson.start, lesson.end), lesson.groups.join(', '), lesson.teachers.join(', '), lesson.room && normalizeRoomDisplay(lesson.room)].filter(Boolean).join(' · ');
  const { legacy: legacyMarkers, heuristic: heuristicMatches, missingBaseline, unknown } = groupSelectionProblems(preview.problems);
  return <dialog className="constructor-conflict-dialog constructor-week-history schedule-start-comparison" ref={node => { if (node && !node.open) node.showModal(); }} aria-labelledby="schedule-start-comparison-title" onCancel={onClose}>
    <header><h2 id="schedule-start-comparison-title">Сравнение шаблонов</h2><button aria-label="Закрыть сравнение" onClick={onClose}><X size={20} /></button></header>
    <div className="schedule-start-comparison-content">
      <dl className="schedule-start-facts">
        <div><dt>Основной шаблон</dt><dd>{preview.current ? `${preview.current.name} · ревизия ${preview.current.revision}` : 'Не назначен'}</dd></div>
        <div><dt>Выбранный шаблон</dt><dd>{preview.candidate.name} · ревизия {preview.candidate.revision}</dd></div>
      </dl>
      {preview.baseline_recovery_required ? <output className="schedule-start-notice">Снимок основной ревизии недоступен для сравнения.</output> : !preview.has_semantic_changes ? <p>Состав занятий и настройки совпадают.</p> : null}
      {!preview.baseline_recovery_required ? <>
        {([{ title: 'Добавленные занятия', lessons: preview.added }, { title: 'Удалённые занятия', lessons: preview.removed }]).map(({ title, lessons }) => lessons.length ? <details key={title}><summary>{title} · {lessons.length}</summary><ul>{lessons.map(lesson => <li key={lesson.id}>{lessonText(lesson)}</li>)}</ul></details> : null)}
        {preview.changed.length ? <details><summary>Изменённые занятия · {preview.changed.length}</summary><ul>{preview.changed.map(lesson => <li key={lesson.id}><strong>{lesson.after.subject} · {formatLessonTimeRange(lesson.after.start, lesson.after.end)}</strong><ul>{lesson.changes.map(change => <li key={change.field}>{change.label} — {change.before_text ?? compareValue(change.before)} → {change.after_text ?? compareValue(change.after)}</li>)}</ul></li>)}</ul></details> : null}
        {preview.settings_changes.length ? <details><summary>Изменения настроек · {preview.settings_changes.length}</summary><ul>{preview.settings_changes.map(item => <li key={item.field}>{item.label} — {item.before} → {item.after}</li>)}</ul></details> : null}
      </> : null}
      {preview.problems.length ? <p className="schedule-start-muted">Это обзор перед выбором основной ревизии, а не актуальная проверка расписания. Реальные конфликты проверяются кнопкой «Проверить расписание» в конструкторе.</p> : null}
      {legacyMarkers.length ? <details><summary>Старые пометки в карточках · {legacyMarkers.length}</summary><ul>{legacyMarkers.map((item, index) => <li key={`${item.lesson_id}:${index}`}>{item.details.join(' · ')}</li>)}</ul></details> : null}
      {heuristicMatches.length ? <details><summary>Эвристические совпадения времени · {heuristicMatches.length}</summary><p>Совпали сохранённые группы или преподаватели. Здесь не пересчитываются составы, SDEP, онлайн и подтверждённые решения.</p><ul>{heuristicMatches.map((item, index) => <li key={`${item.lesson_id}:${index}`}>{item.details.join(' · ')}</li>)}</ul></details> : null}
      {unknown.length ? <details><summary>Другие замечания · {unknown.length}</summary><p>Формат этих записей не распознан интерфейсом. Они оставлены отдельно и по-прежнему требуют просмотра.</p><ul>{unknown.map((item, index) => <li key={`${item.lesson_id}:unknown:${index}`}>{item.details.join(' · ')}</li>)}</ul></details> : null}
      {missingBaseline.length ? <details><summary>Недоступная история · {missingBaseline.length}</summary><ul>{missingBaseline.map((item, index) => <li key={`${item.lesson_id}:baseline:${index}`}>{item.details.join(' · ')}</li>)}</ul></details> : null}
      <button className="schedule-start-button" onClick={onReview}>Проверить расписание этой ревизии</button>
    </div>
  </dialog>;
}

function WithdrawalDialog({target, api, onClose, onWithdrawn, onReload}: {
  target: EffectiveWeekSummary; api: Api; onClose: () => void;
  onWithdrawn: (result: WithdrawalReceipt) => void; onReload: () => Promise<void>;
}) {
  const [reason, setReason] = useState('');
  const [operationId, setOperationId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const revision = target.publication_head_revision || 0;

  async function withdraw() {
    const trimmed = reason.trim();
    if (!trimmed || busy || conflict) return;
    setBusy(true);
    setError('');
    try {
      const result = await api<WithdrawalReceipt>('/api/admin/schedule/constructor/publication/withdraw', {
        method: 'POST', body: JSON.stringify({week_start: target.week_start, expected_head_revision: revision,
          expected_effective_week_id: target.effective_week_id, reason: trimmed, operation_id: operationId, confirmed: true}),
      });
      onWithdrawn(result);
    } catch (cause) {
      const changed = (cause as {status?: number})?.status === 409;
      setConflict(changed);
      setError(changed ? 'Действующая версия недели изменилась. Обновите список и проверьте её снова.'
        : 'Отзыв не подтверждён. Можно повторить запрос с той же причиной.');
    } finally { setBusy(false); }
  }

  return <dialog className="constructor-conflict-dialog constructor-week-history schedule-withdrawal"
    ref={node => { if (node && !node.open) node.showModal(); }} aria-labelledby="schedule-withdrawal-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <header><h2 id="schedule-withdrawal-title">Снять неделю с публикации</h2>
      <button type="button" aria-label="Закрыть подтверждение отзыва" disabled={busy} onClick={onClose}><X size={20}/></button></header>
    <form onSubmit={event => { event.preventDefault(); void withdraw(); }}>
      <p><strong>{weekPeriod(target.week_start)}</strong> · {revision ? `редакция публикации ${revision}` : 'версия из канонического расписания'}</p>
      <p>Ученики и преподаватели перестанут видеть расписание этой недели. Приложение покажет, что публикация отозвана.</p>
      <p>Черновики, исходные назначения, заметки и опубликованные снимки останутся в истории. Вы сможете опубликовать неделю снова.</p>
      <p>Уже выгруженные таблицы Google Sheets сохранятся.</p>
      <details className="schedule-withdrawal-edition">
        <summary>Идентификатор редакции</summary>
        <code>{target.effective_week_id}</code>
      </details>
      <label htmlFor="schedule-withdrawal-reason">Причина отзыва</label>
      <textarea id="schedule-withdrawal-reason" value={reason} required maxLength={1000} disabled={busy || conflict}
        onChange={event => { setReason(event.target.value); setOperationId(crypto.randomUUID()); setError(''); }}/>
      {error && <p className="schedule-start-notice" role="alert">{error}</p>}
      <footer>
        <button type="button" className="schedule-start-button" disabled={busy} onClick={onClose}>Отмена</button>
        {conflict ? <button type="button" className="schedule-start-button is-primary" disabled={busy} onClick={() => {
          setBusy(true);
          void onReload().then(onClose).catch(() => setError('Не удалось обновить список недель. Повторите попытку.')).finally(() => setBusy(false));
        }}>Обновить список недель</button>
          : <button type="submit" className="schedule-start-button is-primary" disabled={busy || !reason.trim()}>{busy ? 'Снимаем с публикации…' : 'Подтвердить отзыв'}</button>}
      </footer>
    </form>
  </dialog>;
}

export function ConstructorSchoolStart({ api, drafts, index, hiddenIds, readOnly, withdrawEnabled, onReloadWeeks, initialSection = 'template', editDate, targetLesson, onOpen, onCopy, onRename, onManage, onRestore, onCreateEmpty, onCreated, onReview, onCompare }: {
  api: Api; drafts: SchoolDraftSummary[]; index: SchoolWeekIndex; hiddenIds: string[]; readOnly: boolean;
  withdrawEnabled?: boolean; onReloadWeeks: () => Promise<void>;
  initialSection?: 'template' | 'weeks';
  editDate?: string;
  targetLesson?: string;
  onOpen: (id: string) => Promise<void>; onCopy: (draft: SchoolDraftSummary) => void;
  onRename: (item: SchoolDraftSummary) => void;
  onManage: (item: SchoolDraftSummary, action: 'archive' | 'restore' | 'delete') => Promise<void>; onRestore: (id: string) => void; onCreateEmpty: () => void;
  onCreated: (id: string, weekday?: number, weekStart?: string) => Promise<void>; onReview: (id: string) => Promise<void>;
  onCompare?: (id: string) => Promise<boolean>;
}) {
  const [section, setSection] = useState<'template' | 'weeks'>(editDate ? 'weeks' : initialSection);
  const [weekStart, setWeekStart] = useState(() => editDate ? weekForDate(new Date(`${editDate}T12:00:00Z`)).weekStart : nearestMonday());
  const [managing, setManaging] = useState(false);
  const [creating, setCreating] = useState(false);
  const [message, setMessage] = useState('');
  const [selectionPreview, setSelectionPreview] = useState<SelectionPreview | null>(null);
  const [comparisonPreview, setComparisonPreview] = useState<SelectionPreview | null>(null);
  const [comparisonLoadingId, setComparisonLoadingId] = useState<string | null>(null);
  const comparisonTrigger = useRef<HTMLButtonElement>(null);
  const [selectionBusy, setSelectionBusy] = useState(false);
  const [selectionError, setSelectionError] = useState('');
  const [acknowledgeProblems, setAcknowledgeProblems] = useState(false);
  const [acknowledgeBaseline, setAcknowledgeBaseline] = useState(false);
  const [selectionHistory, setSelectionHistory] = useState<{ id: string; previous_draft_id?: string; previous_revision?: number; next_draft_id: string; next_revision: number; created_at: string }[]>([]);
  const [restoredTests, setRestoredTests] = useState<string[]>([]);
  const [showAllTemplates, setShowAllTemplates] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const saved: unknown = JSON.parse(localStorage.getItem('my-island-visible-test-drafts:v1') || '[]');
        setRestoredTests(Array.isArray(saved) ? saved.filter((item: unknown): item is string => typeof item === 'string') : []);
      } catch { /* Optional browser preference. */ }
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  const [history, setHistory] = useState<{ title: string; publications?: WeekPublication[]; weeks?: EffectiveWeekSummary[]; drafts?: SchoolDraftSummary[]; withdrawals?: WeekWithdrawal[] } | null>(null);
  const [view, setView] = useState<{ title: string; loading?: boolean; blocks?: WeekHistoryBlock[]; error?: string } | null>(null);
  const [withdrawTarget, setWithdrawTarget] = useState<EffectiveWeekSummary | null>(null);
  const [verifiedWithdrawals, setVerifiedWithdrawals] = useState<Record<string, WithdrawalReceipt>>({});
  const withdrawTrigger = useRef<HTMLElement | null>(null);
  const weeksHeading = useRef<HTMLHeadingElement | null>(null);
  const primary = drafts.find(item => item.is_primary_template);
  const primaryRevision = primary?.selection_stale ? primary.selected_revision : primary?.revision;
  const publications = index.week_publications || [];
  const effective = index.effective_weeks || [];
  const weekWithdrawn = (start: string) => {
    const head = index.week_heads?.[`week:${start}`];
    const verified = verifiedWithdrawals[start];
    return Boolean(head?.withdrawn || (verified && (!head || head.revision <= verified.head_revision)));
  };
  const currentWeek = (start: string) => !weekWithdrawn(start) && effective.find(item =>
    item.week_start === start && (item.is_current_publication || item.is_current_legacy_week));
  const schoolToday = new Date(`${new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', dateStyle: 'short' }).format(new Date())}T12:00:00Z`);
  const schoolTomorrow = new Date(schoolToday);
  schoolTomorrow.setUTCDate(schoolTomorrow.getUTCDate() + 1);
  const editDays = [
    { ...weekForDate(schoolToday), iso: schoolToday.toISOString().slice(0, 10), label: 'Изменить сегодня' },
    { ...weekForDate(schoolTomorrow), iso: schoolTomorrow.toISOString().slice(0, 10), label: 'Изменить завтра' },
  ];
  const requestedDate = editDate ? new Date(`${editDate}T12:00:00Z`) : null;
  if (requestedDate && editDate && !editDays.some(item => item.iso === editDate)) {
    editDays.unshift({ ...weekForDate(requestedDate), iso: editDate, label: `Изменить ${requestedDate.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' })}` });
  }
  const publishedDrafts = new Set(publications.map(item => item.draft_id));
  // Test records with no publication or selection stay accessible in the
  // secondary archive. This view does not mutate production archive flags.
  const archived = drafts.filter(item => item.id !== primary?.id && (item.archived_at || hiddenIds.includes(item.id) || isTest(item) && !restoredTests.includes(item.id) && !item.has_publications && !publishedDrafts.has(item.id)));
  const archiveIds = new Set(archived.map(item => item.id));
  const weekDrafts = drafts.filter(item => item.id !== primary?.id && item.week_start && !archiveIds.has(item.id));
  const others = drafts.filter(item => item.id !== primary?.id && !item.week_start && !archiveIds.has(item.id))
    .sort((left, right) => (right.updated_at || '').localeCompare(left.updated_at || '') || right.revision - left.revision);
  const weeks = [...new Set([...effective.map(item => item.week_start), ...publications.map(item => item.scope_key.replace(/^week:/, '')), ...weekDrafts.map(item => item.week_start!)])].sort().reverse();
  const existingDrafts = weekDrafts.filter(item => item.week_start === weekStart);
  const targetWeek = targetLesson && requestedDate ? weekForDate(requestedDate).weekStart : undefined;
  const targetDrafts = weekDrafts.filter(item => item.week_start === targetWeek);
  const targetDraftId = targetDrafts.length === 1 ? targetDrafts[0].id : undefined;
  const autoOpenedTarget = useRef<string | null>(null);
  useEffect(() => {
    if (!targetDraftId || autoOpenedTarget.current === targetDraftId) return;
    autoOpenedTarget.current = targetDraftId;
    void onOpen(targetDraftId);
  }, [targetDraftId, onOpen]);
  const weekExists = existingDrafts.length > 0 || effective.some(item => item.week_start === weekStart) || publications.some(item => item.scope_key === `week:${weekStart}`);
  const showWeek = async (item: EffectiveWeekSummary) => {
    setView({ title: weekPeriod(item.week_start), loading: true });
    try {
      const result = await api<{ blocks: WeekHistoryBlock[] }>(`/api/admin/schedule/observability?editor=true&effective_week_id=${encodeURIComponent(item.effective_week_id)}`);
      setView({ title: weekPeriod(item.week_start), blocks: result.blocks.filter(block => block.change_kind !== 'template_only') });
    } catch (error) { setView({ title: weekPeriod(item.week_start), error: (error as Error).message }); }
  };
  const showHistory = (week: string) => {
    const scope = `week:${week}`;
    setHistory({title: weekPeriod(week),
      weeks: effective.filter(item => item.week_start === week).map(item => ({...item,
        is_current_publication: !weekWithdrawn(week) && item.is_current_publication,
        is_current_legacy_week: !weekWithdrawn(week) && item.is_current_legacy_week})),
      publications: publications.filter(item => item.scope_key === scope),
      drafts: drafts.filter(item => item.week_start === week),
      withdrawals: index.week_withdrawals?.filter(item => item.scope_key === scope),
    });
  };
  const templateHistory = async () => {
    if (!primary) return;
    try {
      const result = await api<{ items: WeekPublication[] }>(`/api/admin/schedule/constructor/${encodeURIComponent(primary.id)}/publications`);
      setHistory({ title: primary.name, publications: result.items, drafts: [primary] });
    } catch (error) { setMessage((error as Error).message); }
  };
  const previewTemplateSelection = async (item: SchoolDraftSummary, compareOnly = false) => {
    if (selectionBusy || (!compareOnly && readOnly)) return;
    setSelectionBusy(true); setMessage(''); setSelectionError('');
    if (compareOnly) setComparisonLoadingId(item.id);
    try {
      if (compareOnly && onCompare && await onCompare(item.id)) return;
      const result = await api<SelectionPreview>('/api/admin/schedule/experiments/school/' + encodeURIComponent(item.id) + '/selection-preview', { method: 'POST' });
      if (compareOnly) setComparisonPreview(result);
      else {
        setSelectionPreview(result);
        setAcknowledgeProblems(false);
        setAcknowledgeBaseline(false);
      }
    } catch (error) {
      setSelectionError((error as Error).message);
      setMessage((error as Error).message);
      if (compareOnly) window.requestAnimationFrame(() => comparisonTrigger.current?.focus());
    } finally {
      setSelectionBusy(false);
      setComparisonLoadingId(null);
    }
  };
  const approveLegacyBaseline = async () => {
    const baseline = selectionPreview?.baseline_recovery;
    if (readOnly || !baseline || selectionBusy || !acknowledgeBaseline || (baseline.problems?.length && !acknowledgeProblems)) return;
    setSelectionBusy(true); setSelectionError('');
    try {
      await api('/api/admin/schedule/experiments/school/' + encodeURIComponent(baseline.draft_id) + '/approve-legacy-baseline', {
        method: 'POST', body: JSON.stringify({
          expected_revision: baseline.revision,
          expected_payload_hash: baseline.payload_hash,
          expected_missing_revision: baseline.missing_revision,
          expected_missing_payload_hash: baseline.missing_payload_hash,
          acknowledge_missing_history: true,
          acknowledge_problems: acknowledgeProblems,
        }),
      });
      setSelectionPreview(null);
      setMessage(`Текущая ревизия ${baseline.revision} утверждена как новая базовая версия. Историческая ревизия ${baseline.missing_revision} не восстановлена.`);
      window.dispatchEvent(new Event('school-directory-updated'));
    } catch (error) { setSelectionError((error as Error).message); } finally { setSelectionBusy(false); }
  };
  const confirmTemplateSelection = async () => {
    if (readOnly || !selectionPreview || selectionBusy) return;
    const appliesExistingPrimary = selectionPreview.current?.id === selectionPreview.candidate.id;
    setSelectionBusy(true); setSelectionError('');
    try {
      await api('/api/admin/schedule/experiments/school/' + encodeURIComponent(selectionPreview.candidate.id) + '/select-primary', {
        method: 'POST', body: JSON.stringify({
          expected_revision: selectionPreview.candidate.revision,
          expected_current_id: selectionPreview.current?.id || null,
          expected_current_revision: selectionPreview.current?.revision || null,
          expected_candidate_hash: selectionPreview.candidate_hash,
          acknowledge_problems: acknowledgeProblems,
        }),
      });
      setSelectionPreview(null);
      setMessage(appliesExistingPrimary
        ? `Ревизия ${selectionPreview.candidate.revision} применена для новых недель. Уже созданные недели не изменены.`
        : 'Основной шаблон переключён. Уже созданные недели не изменены.');
      window.dispatchEvent(new Event('school-directory-updated'));
    } catch (error) { setSelectionError((error as Error).message); } finally { setSelectionBusy(false); }
  };
  const loadSelectionHistory = async () => {
    try {
      const result = await api<{ items: typeof selectionHistory }>('/api/admin/schedule/experiments/school/template-selection-history');
      setSelectionHistory(result.items);
    } catch (error) { setMessage((error as Error).message); }
  };
  const rollbackSelection = async (id: string) => {
    if (readOnly) return;
    if (!window.confirm('Вернуть снимок предыдущего основного шаблона отдельной версией?')) return;
    try {
      await api('/api/admin/schedule/experiments/school/template-selection-rollback', { method: 'POST', body: JSON.stringify({ history_id: id }) });
      setSelectionHistory([]);
      setMessage('Предыдущий шаблон восстановлен отдельной версией.');
      window.dispatchEvent(new Event('school-directory-updated'));
    } catch (error) { setMessage((error as Error).message); }
  };
  const createWeek = async () => {
    if (!primary || primary.selection_stale || primaryRevision == null || creating || readOnly || weekExists) return;
    if (new Date(`${weekStart}T12:00:00`).getDay() !== 1) { setMessage('Выберите понедельник для начала недели.'); return; }
    setCreating(true); setMessage('');
    try {
      const result = await api<{ id: string }>(`/api/admin/schedule/experiments/school/${encodeURIComponent(primary.id)}/week`, { method: 'POST', body: JSON.stringify({ expected_revision: primaryRevision, week_start: weekStart }) });
      await onCreated(result.id, undefined, weekStart);
    } catch (error) { setMessage((error as Error).message); } finally { setCreating(false); }
  };
  const editHistoricalWeek = async (item: EffectiveWeekSummary, currentOnly = false, weekday?: number) => {
    if (creating || readOnly) return;
    setCreating(true); setMessage('');
    try {
      const result = await api<{ id: string }>(`/api/admin/schedule/experiments/school/effective-week/${encodeURIComponent(item.effective_week_id)}${currentOnly ? '?current_only=true' : ''}`, { method: 'POST' });
      await onCreated(result.id, weekday, item.week_start);
    } catch (error) { setMessage((error as Error).message); } finally { setCreating(false); }
  };
  const restore = (item: SchoolDraftSummary) => {
    onRestore(item.id);
    const next = [...new Set([...restoredTests, item.id])];
    setRestoredTests(next);
    try { localStorage.setItem('my-island-visible-test-drafts:v1', JSON.stringify(next)); } catch { /* Optional browser preference. */ }
  };
  const manage = async (item: SchoolDraftSummary, action: 'archive' | 'restore' | 'delete') => {
    if (managing) return;
    if (action === 'archive' && !window.confirm(`Переместить «${item.name}» в архив? Запись можно восстановить.`)) return;
    if (action === 'delete' && !window.confirm(`Удалить «${item.name}» окончательно? Запись нельзя будет восстановить.`)) return;
    setManaging(true);
    setMessage('');
    try { await onManage(item, action); }
    catch (error) { setMessage((error as Error).message); }
    finally { setManaging(false); }
  };
  const lifecycleActions = (item: SchoolDraftSummary) => !readOnly && <>
    <StartMenuAction disabled={managing} onClick={() => onRename(item)}>Переименовать</StartMenuAction>
    <StartMenuAction disabled={managing} onClick={() => onCopy(item)}>Создать копию</StartMenuAction>
    {!item.is_primary_template && !item.has_active_laboratories &&
      <StartMenuAction risk disabled={managing} onClick={() => void manage(item, 'archive')}>Архивировать</StartMenuAction>}
  </>;
  const draftCard = (item: SchoolDraftSummary) => <article className="schedule-start-row" key={item.id}>
    <div><h3>{item.name}</h3><p>Ревизия {item.revision} · {item.lesson_count} занятий{item.updated_at ? ` · ${changedAt(item.updated_at)}` : ''}{item.archived_at ? ' · В архиве' : ''}</p></div>
    <div className="schedule-start-actions">
      {!item.archived_at && <button className="schedule-start-button" onClick={() => void onOpen(item.id)}>{item.week_start ? 'Открыть черновик' : 'Открыть'}</button>}
      {!item.archived_at && !item.week_start && !item.is_primary_template && <button className="schedule-start-button" disabled={selectionBusy} onClick={event => {
        comparisonTrigger.current = event.currentTarget;
        void previewTemplateSelection(item, true);
      }}>{comparisonLoadingId === item.id ? 'Сравниваем…' : 'Сравнить'}</button>}
      {item.archived_at ? !readOnly && <>
        <button className="schedule-start-button" disabled={managing} onClick={() => void manage(item, 'restore')}>Восстановить</button>
        {item.can_delete && <StartMenu><StartMenuAction risk disabled={managing} onClick={() => void manage(item, 'delete')}>Удалить окончательно</StartMenuAction></StartMenu>}
      </> : archiveIds.has(item.id) ? <button className="schedule-start-button" onClick={() => restore(item)}>Вернуть в список</button> : !readOnly && <StartMenu>
        {!item.is_primary_template && !item.week_start && item.draft_kind === 'school' && <StartMenuAction risk disabled={selectionBusy} onClick={() => void previewTemplateSelection(item)}>Сделать основным шаблоном</StartMenuAction>}
        {lifecycleActions(item)}
      </StartMenu>}
    </div>
  </article>;
  return <section className="constructor-start constructor-school-start schedule-start">
    <nav className="schedule-start-nav" aria-label="Разделы расписания">
      <button aria-current={section === 'template' ? 'page' : undefined} onClick={() => { setSection('template'); setMessage(''); }}>Основной шаблон</button>
      <button aria-current={section === 'weeks' ? 'page' : undefined} onClick={() => { setSection('weeks'); setMessage(''); }}>Недели</button>
    </nav>
    {message ? <p className="schedule-start-notice" role="alert">{message}</p> : null}
    {targetWeek && <section className="schedule-start-create" aria-label="Черновики для выбранного занятия">
      <h2>Черновики недели · {weekPeriod(targetWeek)}</h2>
      {targetDrafts.length > 1 ? <p>Выберите черновик, в котором хотите открыть занятие.</p> : null}
      {targetDrafts.length ? <div className="schedule-start-list">{targetDrafts.map(item => <article className="schedule-start-row" key={item.id}>
        <div><h3>{item.name}</h3><p>Ревизия {item.revision}</p></div>
        <button type="button" className="schedule-start-button" onClick={() => void onOpen(item.id)}>Открыть занятие</button>
      </article>)}</div> : <p>У этой недели пока нет сохранённых черновиков. Выберите изменение опубликованной недели или создайте черновик.</p>}
    </section>}
    {!readOnly && (editDate || editDays.some(item => currentWeek(item.weekStart))) ? <section className="schedule-start-create" aria-label="Изменить день опубликованной недели">
      <h2>Изменить опубликованное расписание</h2>
      <p>Откроется нужный день в черновике полной опубликованной недели. После проверки публикуется вся неделя.</p>
      <div className="schedule-start-actions">{editDays.map(item => {
        const current = currentWeek(item.weekStart);
        return <button key={item.iso} type="button" className="schedule-start-button" disabled={!current || creating}
          title={current ? weekPeriod(item.weekStart) : 'На эту дату нет действующей публикации недели'}
          onClick={() => current && void editHistoricalWeek(current, Boolean(current.is_current_publication), item.weekday)}>{item.label}</button>;
      })}</div>
      {requestedDate && !currentWeek(weekForDate(requestedDate).weekStart) ? <p>{index.load_error ? 'Сведения о действующей публикации недоступны.' : 'На выбранную дату нет действующей публикации недели.'}</p> : null}
    </section> : null}
    {section === 'template' ? <>
      <section className="schedule-start-primary" aria-label="Основной шаблон школы">
        <h2>{primary?.name || 'Основной шаблон не назначен'}</h2>
        {primary ? <>
          <dl className="schedule-start-facts">
            <div><dt>Занятий</dt><dd>{primary.lesson_count}</dd></div>
            <div><dt>Ревизия для новых недель</dt><dd>{primaryRevision ?? 'Не подтверждена'}</dd></div>
            {primary.updated_at ? <div><dt>Последнее сохранение</dt><dd>{changedAt(primary.updated_at)}</dd></div> : null}
          </dl>
          {primary.selection_stale ? <div className="schedule-start-notice">
            <p>Сохранена ревизия {primary.revision}. Сейчас новые недели создаются из ревизии {primary.selected_revision ?? '—'}.</p>
            <button className="schedule-start-button" disabled={readOnly || selectionBusy} onClick={() => void previewTemplateSelection(primary)}>Применить для новых недель</button>
          </div> : null}
          <div className="schedule-start-actions">
            <button className="schedule-start-button is-primary" onClick={() => void onOpen(primary.id)}>Открыть расписание <ArrowRight size={15} aria-hidden="true" /></button>
            <button className="schedule-start-button" onClick={() => void onReview(primary.id)}>Проверить расписание</button>
            <StartMenu label="Действия" accessibleLabel="Действия с основным шаблоном">
              <StartMenuAction onClick={() => void templateHistory()}>История версий</StartMenuAction>
              <StartMenuAction onClick={() => void loadSelectionHistory()}>История переключений</StartMenuAction>
              {lifecycleActions(primary)}
            </StartMenu>
          </div>
        </> : <p>Выберите основной шаблон из списка, чтобы создавать недели.</p>}
      </section>
      <section className="schedule-start-section" aria-labelledby="schedule-start-drafts">
        <h2 id="schedule-start-drafts">Другие шаблоны и рабочие копии</h2>
        <div className="schedule-start-list">{others.length ? (showAllTemplates ? others : others.slice(0, 6)).map(item => draftCard(item)) : <p className="schedule-start-list-empty">Других шаблонов пока нет.</p>}</div>
        {others.length > 6 ? <button className="schedule-start-button schedule-start-more" onClick={() => setShowAllTemplates(!showAllTemplates)}>{showAllTemplates ? 'Свернуть список шаблонов' : `Показать остальные шаблоны · ${others.length - 6}`}</button> : null}
      </section>
      {selectionHistory.length ? <section className="schedule-start-section" aria-labelledby="schedule-start-selection-history">
        <h2 id="schedule-start-selection-history">История переключений</h2>
        <div className="schedule-start-list">{selectionHistory.map(item => <article className="schedule-start-row" key={item.id}>
          <div><h3>{item.previous_revision == null ? 'Первый основной шаблон' : `Предыдущая ревизия ${item.previous_revision}`}</h3><p>{changedAt(item.created_at)}</p></div>
          {item.previous_draft_id && !readOnly ? <button className="schedule-start-button" onClick={() => void rollbackSelection(item.id)}>Вернуть предыдущую версию</button> : null}
        </article>)}</div>
      </section> : null}
    </> : <>
      {index.load_error ? <p className="schedule-start-notice" role="alert">Не удалось получить публикации и историю недель. В списке доступны сохранённые черновики.</p> : null}
      <div className="schedule-start-weeks">
        <section className="schedule-start-create" aria-labelledby="schedule-start-create-week">
          <h2 id="schedule-start-create-week">Создать неделю</h2>
          {primary ? <p className="schedule-start-muted">Из шаблона «{primary.name}»{primaryRevision == null ? '' : ` · ревизия ${primaryRevision}`}.</p> : <p className="schedule-start-muted">Сначала выберите основной шаблон.</p>}
          <label className="schedule-start-date" htmlFor="constructor-week-start">Неделя начинается<input id="constructor-week-start" type="date" value={weekStart} onChange={event => { setWeekStart(event.target.value); setMessage(''); }} /></label>
          <p className="schedule-start-muted constructor-week-period" aria-live="polite">{weekPeriod(weekStart)}</p>
          {weekExists ? <div className="schedule-start-notice"><p>Неделя с этими датами уже есть.</p>{existingDrafts.length > 1 ? <button className="schedule-start-button" onClick={() => showHistory(weekStart)}>Выбрать черновик</button> : existingDrafts.length ? <button className="schedule-start-button" onClick={() => void onOpen(existingDrafts[0].id)}>Открыть существующий черновик</button> : <button className="schedule-start-button" onClick={() => showHistory(weekStart)}>Открыть историю недели</button>}</div> : <>
            <button className="schedule-start-button is-primary" disabled={readOnly || !primary || primary.selection_stale || primaryRevision == null || !weekStart || creating} onClick={() => void createWeek()}>{creating ? 'Создаём черновик…' : 'Создать из основного шаблона'}</button>
            {primary?.selection_stale ? <p className="schedule-start-muted">Подтвердите сохранённую ревизию на вкладке «Основной шаблон».</p> : primary ? <p className="schedule-start-muted">Будет создан черновик недели.</p> : null}
          </>}
        </section>
        <section className="schedule-start-section" aria-labelledby="schedule-start-weeks">
          <h2 id="schedule-start-weeks" ref={weeksHeading} tabIndex={-1}>Все недели</h2>
          <div className="schedule-start-list">{weeks.length ? weeks.map(week => {
            const saved = weekDrafts.filter(item => item.week_start === week);
            const versions = effective.filter(item => item.week_start === week);
            const current = currentWeek(week);
            const withdrawn = weekWithdrawn(week);
            const withdrawnVersion = index.week_heads?.[`week:${week}`]?.published_id || verifiedWithdrawals[week]?.previous_published_id;
            const latest = current || (withdrawn && versions.find(item => item.effective_week_id === withdrawnVersion)) || versions[0];
            const weekPublications = publications.filter(item => item.scope_key === `week:${week}`);
            const publicationCount = weekPublications.length;
            const exported = weekPublications.find(item => item.sheet_delivery_state === 'delivered');
            const latestExport = weekPublications.find(item => item.published_id === latest?.effective_week_id)?.sheet_delivery_state;
            const isCalendarWeek = week === weekForDate(new Date()).weekStart;
            return <article className="schedule-start-row constructor-week-row" data-current={isCalendarWeek || undefined} key={week}>
              <div><h3>{weekPeriod(week)}</h3>{isCalendarWeek ? <small>Текущая неделя</small> : null}<div className="schedule-start-week-state">
                {current ? <span className="is-published">Опубликована</span> : null}
                {!current ? <span>{withdrawn ? 'Публикация отозвана' : 'Не опубликована'}</span> : null}
                {saved.length ? <span className="is-draft">Черновик{saved.length > 1 ? ` · ${saved.length}` : ''}</span> : null}
                {!current && (versions.length || publicationCount) ? <span>История публикаций</span> : null}
              </div>
              {(exported || latestExport) && <p className="schedule-start-muted">{exported
                ? `Google Sheets · последняя выгрузка редакции от ${changedAt(exported.created_at)}`
                : `Google Sheets · ${withdrawn ? 'Выгрузка остановлена' : sheetStates[latestExport || ''] || 'Состояние неизвестно'}`}</p>}</div>
              <div className="schedule-start-actions">
                {saved.length > 1 ? <button className="schedule-start-button" onClick={() => showHistory(week)}>Выбрать черновик</button> : saved.length ? <button className="schedule-start-button" onClick={() => void onOpen(saved[0].id)}>Открыть черновик</button> : null}
                {latest ? <button className="schedule-start-button" onClick={() => void showWeek(latest)}>{current ? 'Просмотреть публикацию' : 'Просмотреть сохранённую версию'}</button> : null}
                {(latest || publicationCount || saved.length) ? <StartMenu>
                  {current && !readOnly ? <StartMenuAction disabled={creating} onClick={() => void editHistoricalWeek(current, Boolean(current.is_current_publication))}>Изменить опубликованную неделю</StartMenuAction> : null}
                  {current && !readOnly && withdrawEnabled ? <StartMenuAction risk onClick={() => {
                    withdrawTrigger.current = document.activeElement as HTMLElement;
                    setWithdrawTarget(current);
                  }}>Снять с публикации</StartMenuAction> : null}
                  <StartMenuAction onClick={() => showHistory(week)}>История публикаций и черновики</StartMenuAction>
                  {saved.length === 1 && lifecycleActions(saved[0])}
                  {!saved.length && latest && !current && !readOnly ? <StartMenuAction disabled={creating} onClick={() => void editHistoricalWeek(latest)}>Создать черновик версии</StartMenuAction> : null}
                </StartMenu> : null}
              </div>
            </article>;
          }) : <p className="schedule-start-list-empty">Сохранённых недель пока нет.</p>}</div>
        </section>
      </div>
    </>}
    {archived.length ? <details className="schedule-start-secondary">
      <summary>Архив и тестовые записи · {archived.length}</summary>
      <div className="schedule-start-list">{archived.map(draftCard)}</div>
    </details> : null}
    {!readOnly ? <details className="schedule-start-secondary"><summary>Дополнительно</summary><button className="schedule-start-button" onClick={onCreateEmpty}>Создать пустое расписание</button></details> : null}
    {withdrawTarget && <WithdrawalDialog target={withdrawTarget} api={api} onReload={onReloadWeeks}
      onClose={() => { setWithdrawTarget(null); window.requestAnimationFrame(() => withdrawTrigger.current?.focus()); }}
      onWithdrawn={result => {
        setVerifiedWithdrawals(previous => ({...previous, [result.week_start]: result}));
        setWithdrawTarget(null);
        setMessage('Публикация недели отозвана.');
        window.requestAnimationFrame(() => weeksHeading.current?.focus());
        void onReloadWeeks().catch(() => setMessage('Публикация недели отозвана. Не удалось загрузить обновлённую историю.'));
      }}/>}
    {comparisonPreview ? <TemplateComparison preview={comparisonPreview} onReview={() => {
      const id = comparisonPreview.candidate.id;
      setComparisonPreview(null);
      void onReview(id);
    }} onClose={() => {
      setComparisonPreview(null);
      window.requestAnimationFrame(() => comparisonTrigger.current?.focus());
    }} /> : null}
    {history ? <div className="constructor-conflict-backdrop"><dialog className="constructor-conflict-dialog constructor-week-history" ref={node => { if (node && !node.open) node.showModal(); }} aria-labelledby="week-history-title" onCancel={() => setHistory(null)}><header><h2 id="week-history-title">История · {history.title}</h2><button aria-label="Закрыть историю" onClick={() => setHistory(null)}><X size={20} /></button></header>
      <h3>Сохранённые черновики</h3>{history.drafts?.length ? history.drafts.flatMap(item => drafts.filter(current => current.id === item.id)).map(draftCard) : <p>Отдельного черновика нет.</p>}
      <h3>Версии недели</h3>{history.weeks?.length ? history.weeks.map((item, position) => <article className="constructor-draft" key={item.effective_week_id}>
        <div className="constructor-draft-open"><strong>{item.is_current_publication || item.is_current_legacy_week ? 'Действующая публикация' : 'Историческая версия'} · {history.weeks!.length - position}</strong><span>{changedAt(item.revision_at || item.created_at)}</span></div>
        <div className="constructor-draft-actions"><button onClick={() => void showWeek(item)}>Просмотреть</button>{!readOnly ? <button disabled={creating} onClick={() => void editHistoricalWeek(item)}>Создать черновик версии</button> : null}</div>
      </article>) : <p>Сохранённых версий недели нет.</p>}
      <h3>Публикации</h3>{history.publications?.length ? history.publications.map(item => <p key={item.id}>{changedAt(item.created_at)} · ревизия черновика {item.draft_revision}
        {item.sheet_delivery_state && ` · Google Sheets · ${sheetStates[item.sheet_delivery_state] || 'Состояние неизвестно'}`}</p>) : <p>Записей публикации нет.</p>}
      {Boolean(history.withdrawals?.length) && <><h3>Отзывы публикации</h3>{history.withdrawals?.map(item => <article className="schedule-start-withdrawal-record" key={item.revision}>
        <strong>{changedAt(item.withdrawn_at)} · администратор {item.actor_user_id}</strong>
        <p>{item.source_head_revision > 0 ? `Редакция публикации ${item.source_head_revision}` : 'Версия из канонического расписания'} · {item.effective_week_id}</p>
        <p>{item.reason}</p>
      </article>)}</>}
    </dialog></div> : null}
    {view ? <div className="constructor-conflict-backdrop"><dialog className="constructor-conflict-dialog constructor-week-history" ref={node => { if (node && !node.open) node.showModal(); }} aria-labelledby="week-view-title" onCancel={() => setView(null)}><header><div><small>Только просмотр сохранённой версии</small><h2 id="week-view-title">{view.title}</h2></div><button aria-label="Закрыть просмотр недели" onClick={() => setView(null)}><X size={20} /></button></header>{view.loading ? <p>Загружаем занятия…</p> : view.error ? <p role="alert">{view.error}</p> : view.blocks?.map((block, position) => <article className="constructor-history-lesson" key={`${block.block_key}:${position}`}><strong>{SHORT_WEEKDAYS[block.weekday]} · {formatLessonTimeRange(block.start_time, block.end_time)}</strong>{block.change_kind === 'cancelled' ? <p>Занятие отменено в этой версии</p> : (block.effective_assignments || []).map((item, i) => <p key={i}>{item.activity} · {item.groups?.join(', ') || `${block.grade_scope || ''} параллель`} · {item.teachers?.join(', ') || 'Преподаватель не указан'}{item.room ? ` · ${normalizeRoomDisplay(item.room)}` : ''}</p>)}</article>)}</dialog></div> : null}
    {selectionPreview ? <TemplateSelectionDialog
      preview={selectionPreview}
      busy={selectionBusy}
      readOnly={readOnly}
      actionError={selectionError}
      acknowledgeProblems={acknowledgeProblems}
      acknowledgeBaseline={acknowledgeBaseline}
      onAcknowledgeProblems={setAcknowledgeProblems}
      onAcknowledgeBaseline={setAcknowledgeBaseline}
      onCancel={() => setSelectionPreview(null)}
      onReview={() => {
        const id = selectionPreview.candidate.id;
        setSelectionPreview(null);
        void onReview(id);
      }}
      onConfirm={() => void confirmTemplateSelection()}
      confirmLabel={selectionPreview.current?.id === selectionPreview.candidate.id ? 'Применить для новых недель' : undefined}
      onApproveBaseline={() => void approveLegacyBaseline()}
    /> : null}
  </section>;
}
