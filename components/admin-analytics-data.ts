'use client';

import { useEffect, useState } from 'react';

export type AnalyticsApi = <T>(path: string, init?: RequestInit) => Promise<T>;
export type Coverage = 'complete' | 'partial' | 'unavailable';
export type ScheduleWeek = {
  week_start: string;
  origin: string;
  published: boolean;
  coverage: string;
  revision?: string | number | null;
  unresolved_items?: number;
  unresolved_days?: string[];
  effective_week_id?: string | null;
  base_version_id?: string | null;
};
type AssignmentSource = { block_key: string; assignment_id: string; lesson_id?: string | null };
export type ScheduledItem = {
  id?: string;
  occurrence_id?: string;
  date: string;
  start_time: string | null;
  end_time: string | null;
  duration_minutes: number | null;
  activity: string | null;
  activity_type: string;
  activity_format?: string | null;
  delivery_mode?: string;
  grade_scope?: string;
  role?: string | null;
  room?: string | null;
  audiences?: string[];
  provenance: {
    sources: AssignmentSource[];
    effective_week_id?: string | null;
    publication_id?: string | null;
    base_version_id?: string | null;
  };
};
type DaySummary = {
  date: string;
  first_start: string | null;
  last_end: string | null;
  window_minutes: number | null;
  occupied_minutes: number | null;
  gap_minutes: number | null;
  conflict_minutes?: number | null;
  conflicts?: Array<{start_time: string; end_time: string}>;
};
type WorkloadDailyCount = {lessons: number; activities: number; responsibilities?: number; cancelled?: number};
export type Workload = {
  unresolved_items?: number;
  activity_counts?: Record<string, number> | null;
  observed_activity_counts?: Record<string, number> | null;
  format_counts?: Record<string, number> | null;
  observed_format_counts?: Record<string, number> | null;
  responsible_count?: number | null;
  observed_responsible_count?: number | null;
  conflict_count?: number | null;
  observed_conflict_count?: number | null;
  daily_counts?: Record<string, WorkloadDailyCount> | null;
  observed_daily_counts?: Record<string, WorkloadDailyCount> | null;
  coverage_status: Coverage;
  duration_coverage: Coverage;
  lesson_count?: number | null;
  observed_lesson_count?: number | null;
  scheduled_minutes?: number | null;
  observed_scheduled_minutes?: number | null;
  occupied_minutes?: number | null;
  observed_occupied_minutes?: number | null;
  gap_minutes?: number | null;
  observed_gap_minutes?: number | null;
  conflict_minutes?: number | null;
  observed_conflict_minutes?: number | null;
  assignment_minutes?: number | null;
  observed_assignment_minutes?: number | null;
  window_minutes?: number | null;
  observed_window_minutes?: number | null;
  optional_lesson_count?: number | null;
  observed_optional_lesson_count?: number | null;
  optional_minutes?: number | null;
  observed_optional_minutes?: number | null;
  unknown_duration_items?: number | null;
  observed_unknown_duration_items?: number | null;
  day_summaries?: DaySummary[] | null;
  observed_day_summaries?: DaySummary[] | null;
  subject_minutes?: Record<string, number> | null;
  observed_subject_minutes?: Record<string, number> | null;
  format_minutes?: Record<string, number> | null;
  observed_format_minutes?: Record<string, number> | null;
  items?: ScheduledItem[];
};
export type TeacherWorkload = Workload & {
  teacher_id: string;
  teacher_name: string;
  comparison?: {
    weeks: Array<{week_start: string; base_version_id: string | null; baseline_known: boolean}>;
    baseline_coverage: Coverage;
    change_counts?: {added: number; cancelled: number; changed: number};
    baseline_scheduled_minutes: number | null;
    observed_baseline_scheduled_minutes: number | null;
    scheduled_minutes_delta: number | null;
    changes?: Array<{kinds: string[]; before: ScheduledItem | null; after: ScheduledItem | null}>;
  };
};
export type ClassWorkload = Workload & {
  group_id: string; group_name: string; group_type: string; trajectory?: string;
  change_counts?: {added: number; cancelled: number; changed: number} | null;
  cancellations?: ScheduledItem[];
};
export type TeacherReport = {
  teachers: TeacherWorkload[];
  coverage_status: Coverage;
  coverage: {weeks: ScheduleWeek[]; unassigned_teacher_items?: number | null};
};
export type ClassReport = {
  groups: ClassWorkload[];
  coverage: {weeks: ScheduleWeek[]; unknown_audience_items?: number; unknown_parent_items?: number};
};

export type JournalSnapshot = 'current' | 'last_success' | 'unavailable';
export type JournalPeriodScope = 'current' | 'archive' | 'all';
export type JournalDebtState = 'confirmed_positive' | 'confirmed_zero' | 'unsupported' | 'unavailable';
export type JournalSource = {
  id: string | number;
  grade: number;
  subject: string;
  academic_year: string | null;
  term_number: number | null;
  period_status: string;
  snapshot_state: JournalSnapshot;
  status?: string;
  last_synced_at: string | null;
  last_error_code: string | null;
  effective_period?: 'current' | 'archive' | 'unassigned';
  debt_state?: JournalDebtState;
  confirmed_debt_rows?: number | null;
};
export type JournalCounts = {
  eligible_cells: number | null;
  numeric_results: number | null;
  status_only: number | null;
  empty_cells: number | null;
  numeric_coverage: number | null;
};
export type JournalOverview = { current_academic_year?: string | null; items: Array<JournalSource & JournalCounts & {
  group_markers: string[];
  total_rows: number | null;
  team_rows: number | null;
  unlinked_individual_rows: number | null;
  confirmed_debt_rows: number | null;
}> };
export type JournalDetail = {
  source: JournalSource;
  totals: JournalCounts;
  roster: {total_rows: number; team_rows: number; unlinked_individual_rows: number};
  undated_assessments: number;
  works: Array<Omit<JournalCounts, 'numeric_coverage'> & {
    assessment_id: string | number;
    title: string;
    assessed_on: string | null;
    category: string | null;
    group_marker: string;
    max_score: number | null;
    weight: number | null;
  }>;
};
export type JournalDebts = {
  items: Array<Pick<JournalSource, 'grade' | 'subject' | 'academic_year' | 'term_number' | 'last_synced_at' | 'snapshot_state'> & {
    source_id: string | number;
    row_id: string | number;
    display_name: string;
    entry_kind: 'team' | 'individual';
    group_marker: string;
    label: string;
    numeric_value: number | null;
    text_value: string | null;
    spreadsheet_id: string;
    sheet_id: string | number | null;
    source_coordinate: string;
  }>;
  total_count: number;
  coverage: Partial<Record<JournalSnapshot, number>>;
  debt_coverage?: Partial<Record<JournalDebtState, number>>;
};

const schoolDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
});
export const reportDate = new Intl.DateTimeFormat('ru-RU', {dateStyle: 'medium', timeZone: 'UTC'});
const reportTime = new Intl.DateTimeFormat('ru-RU', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Moscow'});
const isoDay = (day: Date) => day.toISOString().slice(0, 10);
export const dateText = (value: string) => {
  const date = new Date(value + 'T00:00:00Z');
  return Number.isNaN(date.valueOf()) ? 'Некорректная дата' : reportDate.format(date);
};
export const dateTimeText = (value: string | null) => {
  if (!value) return 'Дата неизвестна';
  const timestamp = new Date(/Z$|[+-]\d{2}:?\d{2}$/i.test(value) ? value : value.replace(' ', 'T') + 'Z');
  return Number.isNaN(timestamp.valueOf()) ? 'Дата неизвестна' : reportTime.format(timestamp);
};

export function weekOf(day: string) {
  const first = new Date(day + 'T00:00:00Z');
  first.setUTCDate(first.getUTCDate() - (first.getUTCDay() + 6) % 7);
  const start_day = isoDay(first);
  first.setUTCDate(first.getUTCDate() + 6);
  return {start_day, end_day: isoDay(first)};
}

function isoSchoolDay() {
  const fields = Object.fromEntries(schoolDate.formatToParts(new Date()).map(part => [part.type, part.value]));
  return fields.year + '-' + fields.month + '-' + fields.day;
}

export function useAnalyticsSchoolWeek() {
  const [day, setDay] = useState(isoSchoolDay);
  useEffect(() => {
    const check = () => setDay(isoSchoolDay());
    const interval = window.setInterval(check, 30000);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, []);
  return weekOf(day);
}

type RequestState<T> = { path: string; api: AnalyticsApi; data?: T; error?: unknown; refreshedAt?: string };
export function useAnalyticsRequest<T>(api: AnalyticsApi, path: string | null, live = true) {
  const [state, setState] = useState<RequestState<T>>();
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!path) return;
    let request: AbortController | undefined;
    let lastStarted = 0;
    const refresh = () => {
      if (request || document.hidden || Date.now() - lastStarted < 1500) return;
      const controller = new AbortController();
      request = controller;
      lastStarted = Date.now();
      void api<T>(path, {signal: controller.signal}).then(data => {
        if (!controller.signal.aborted) setState({api, path, data, refreshedAt: new Date().toISOString()});
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) setState({api, path, error});
      }).finally(() => { if (request === controller) request = undefined; });
    };
    refresh();
    const interval = live ? window.setInterval(refresh, 60000) : undefined;
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      request?.abort();
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [api, path, live, version]);

  const current = state?.path === path && state?.api === api ? state : undefined;
  return { ...current, loading: Boolean(path && !current), retry: () => { setState(undefined); setVersion(value => value + 1); } };
}

export function observedValue(total: number | null | undefined, observed: number | null | undefined, suffix = '') {
  if (total != null) return total.toLocaleString('ru-RU') + suffix;
  if (observed != null) return observed.toLocaleString('ru-RU') + suffix + ' (частично)';
  return 'Нет данных';
}

export function workloadText(row?: TeacherWorkload) {
  if (!row || row.coverage_status === 'unavailable') return 'Нет опубликованных данных';
  const lessons = observedValue(row.lesson_count, row.observed_lesson_count);
  const minutes = observedValue(row.scheduled_minutes, row.observed_scheduled_minutes, ' мин');
  return lessons + ' зан. · ' + minutes;
}
