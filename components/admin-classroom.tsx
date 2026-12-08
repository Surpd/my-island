'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronDown,
  ExternalLink,
  FileText,
  LoaderCircle,
  RefreshCw,
  Search,
  Users,
} from 'lucide-react';
import '../app/admin-classroom.css';
import { ClassroomParticipants } from './classroom-participants';

type Audience = {
  kind?: string;
  group_ids?: Array<string | number>;
  grade_levels?: string[];
  exclude_group_ids?: Array<string | number>;
  label?: string;
} | null;
type Suggestion = {
  audience?: Audience;
  subject?: string;
  confidence?: string;
  reason?: string;
  needs_review?: boolean;
} | null;
type Course = {
  id: string | number;
  external_course_id: string;
  title: string;
  grade?: string | null;
  description?: string;
  section?: string;
  state?: string;
  link?: string;
  teacher_names?: string[];
  student_count?: number;
  roster_changes?: {
    checked_at: string;
    student: { added: number; removed: number };
    teacher: { added: number; removed: number };
  } | null;
  roster_discrepancy?: {
    classroom_teachers?: number | null;
    ignored_classroom_students?: number | null;
    classroom_students?: number | null;
    school_audience_students?: number | null;
    unmatched_classroom_students?: number | null;
    only_school?: number | null;
    only_classroom?: number | null;
  } | null;
  connection_status?: string;
  audience?: Audience;
  subject?: string;
  suggestion?: Suggestion;
  sync_status?: string;
  last_synced_at?: string | null;
  error?: string | null;
  mapping_revision?: number;
};
type Item = {
  id: string | number;
  course_id?: string | number;
  course_title?: string;
  subject?: string;
  audience?: string;
  teacher?: string;
  teacher_name?: string;
  teacher_names?: string[];
  grade_levels?: string[];
  title: string;
  description?: string;
  published_at?: string | null;
  due_at?: string | null;
  materials?: Array<{ title?: string; url?: string; type?: string }>;
  link?: string;
  alternate_link?: string;
  kind?: 'material' | 'assignment';
  status?: string;
};
type Group = {
  id: string | number;
  name: string;
  display_name?: string;
  group_type?: string;
  base_class_name?: string;
  subject?: string;
  subject_subgroup?: string;
};
type Props = {
  api: <T>(path: string, init?: RequestInit) => Promise<T>;
  diagnostic?: boolean;
  initialView?: string | null;
  initialIdentityId?: string | null;
};
const courseGradeOf = (course: Course) => {
  const raw = course.grade || course.section || course.title;
  return (
    String(raw).match(/(?:^|\D)(1[01]|[1-9])(?:[-–][А-ЯA-Z])?(?:\D|$)/i)?.[1] ||
    ''
  );
};
type AudienceDraft = {
  kind: 'groups' | 'base_class' | 'grade' | 'union' | 'all_students';
  group_ids: string[];
  grade_levels: string[];
  exclude_group_ids: string[];
};

const statusNames: Record<string, string> = {
  connected: 'Подключён',
  new: 'Новый курс',
  suggested: 'Есть предложение',
  unmapped: 'Нужно сопоставить',
  disabled: 'Отключён',
  archived: 'В архиве',
  inaccessible: 'Нет доступа',
  error: 'Ошибка синхронизации',
};
const syncNames: Record<string, string> = {
  not_connected: 'Classroom не подключён',
  not_synced: 'Синхронизация ещё не выполнялась',
  ready: 'Данные обновлены',
  partial_error: 'Есть ошибки синхронизации',
  error: 'Ошибка синхронизации',
};
const titleOf = (group: Group) =>
  group.display_name ||
  [group.base_class_name, group.subject, group.subject_subgroup]
    .filter(Boolean)
    .join(' · ') ||
  group.name;
const idList = (value: Audience | undefined) =>
  value?.group_ids?.map(String) || [];
const audienceLabel = (value: Audience | undefined, groups: Group[]) =>
  value?.label ||
  [
    ...(value?.group_ids || [])
      .map((id) => groups.find((group) => String(group.id) === String(id)))
      .filter(Boolean)
      .map((group) => titleOf(group!)),
    ...(value?.grade_levels || []).map((grade) => `${grade} класс`),
    value?.kind === 'all_students' ? 'Вся школа' : '',
    ...(value?.exclude_group_ids || [])
      .map((id) => groups.find((group) => String(group.id) === String(id)))
      .filter(Boolean)
      .map((group) => 'кроме ' + titleOf(group!)),
  ]
    .filter(Boolean)
    .join(', ') ||
  'Аудитория не задана';
const emptyAudience = (): AudienceDraft => ({
  kind: 'groups',
  group_ids: [],
  grade_levels: [],
  exclude_group_ids: [],
});
const audienceReady = (value: AudienceDraft) =>
  value.kind === 'all_students' ||
  value.group_ids.length > 0 ||
  value.grade_levels.length > 0;
const audienceDraft = (value?: Audience): AudienceDraft => ({
  kind: ['base_class', 'grade', 'union', 'all_students'].includes(
    value?.kind || '',
  )
    ? (value!.kind as AudienceDraft['kind'])
    : 'groups',
  group_ids: idList(value),
  grade_levels: value?.grade_levels?.map(String) || [],
  exclude_group_ids: value?.exclude_group_ids?.map(String) || [],
});
const uniqueOptions = (values: Array<string | undefined>) =>
  [...new Set(values.filter(Boolean) as string[])].sort((a, b) =>
    a.localeCompare(b, 'ru', { numeric: true }),
  );

function AudienceEditor({
  groups,
  value,
  onChange,
  label,
}: {
  groups: Group[];
  value: AudienceDraft;
  onChange: (value: AudienceDraft) => void;
  label: string;
}) {
  const grades = uniqueOptions(
    groups
      .map(
        (group) =>
          (group.base_class_name || '').match(/(?:^|\D)(\d{1,2})(?:\D|$)/)?.[1],
      )
      .filter(
        (value): value is string =>
          Boolean(value) && Number(value) >= 1 && Number(value) <= 11,
      ),
  );
  const changeMulti = (
    event: React.ChangeEvent<HTMLSelectElement>,
    key: 'group_ids' | 'grade_levels' | 'exclude_group_ids',
  ) =>
    onChange({
      ...value,
      [key]: Array.from(
        event.currentTarget.selectedOptions,
        (option) => option.value,
      ),
    });
  return (
    <div className="classroom-audience-editor">
      <label>
        <span>{label}</span>
        <select
          value={value.kind}
          onChange={(event) =>
            onChange({
              ...emptyAudience(),
              kind: event.target.value as AudienceDraft['kind'],
              exclude_group_ids: value.exclude_group_ids,
            })
          }
        >
          <option value="groups">Группы и классы</option>
          <option value="base_class">Базовый класс</option>
          <option value="grade">Параллель</option>
          <option value="union">Объединение групп</option>
          <option value="all_students">Вся школа</option>
        </select>
      </label>
      {['groups', 'base_class', 'union'].includes(value.kind) ? (
        <label>
          <span>Группы и классы · можно несколько</span>
          <select
            multiple
            size={Math.min(4, Math.max(2, groups.length))}
            aria-label={`${label}: группы`}
            value={value.group_ids}
            onChange={(event) => changeMulti(event, 'group_ids')}
          >
            {groups.map((group) => (
              <option key={group.id} value={String(group.id)}>
                {titleOf(group)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {['grade', 'union', 'base_class'].includes(value.kind) ? (
        <label>
          <span>Параллель</span>
          <select
            multiple
            size={Math.min(4, Math.max(2, grades.length))}
            aria-label={`${label}: параллель`}
            value={value.grade_levels}
            onChange={(event) => changeMulti(event, 'grade_levels')}
          >
            {grades.map((grade) => (
              <option key={grade} value={grade}>
                {grade}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {groups.length ? (
        <details>
          <summary>Исключить группы</summary>
          <select
            multiple
            size={Math.min(3, Math.max(2, groups.length))}
            aria-label={`${label}: исключения`}
            value={value.exclude_group_ids}
            onChange={(event) => changeMulti(event, 'exclude_group_ids')}
          >
            {groups.map((group) => (
              <option key={group.id} value={String(group.id)}>
                {titleOf(group)}
              </option>
            ))}
          </select>
        </details>
      ) : null}
    </div>
  );
}

export function AdminClassroom({
  api,
  diagnostic = false,
  initialView,
  initialIdentityId,
}: Props) {
  const [view, setView] = useState<'items' | 'courses' | 'participants'>(() => {
    const requestedView =
      initialView ||
      (typeof window === 'undefined'
        ? null
        : new URLSearchParams(window.location.search).get('view'));
    return requestedView === 'participants' || requestedView === 'courses'
      ? requestedView
      : 'items';
  });
  const [courses, setCourses] = useState<Course[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [syncState, setSyncState] = useState<{
    status?: string;
    last_synced_at?: string;
    unmapped_courses?: number;
    error_count?: number;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('active');
  const [courseSubjectFilter, setCourseSubjectFilter] = useState('all');
  const [courseTeacherFilter, setCourseTeacherFilter] = useState('all');
  const [courseGradeFilter, setCourseGradeFilter] = useState('all');
  const [courseSortBy, setCourseSortBy] = useState('title');
  const [kindFilter, setKindFilter] = useState('all');
  const [subjectFilter, setSubjectFilter] = useState('all');
  const [audienceFilter, setAudienceFilter] = useState('all');
  const [teacherFilter, setTeacherFilter] = useState('all');
  const [courseFilter, setCourseFilter] = useState('all');
  const [dueFilter, setDueFilter] = useState('all');
  const [itemGradeFilter, setItemGradeFilter] = useState('all');
  const [sortBy, setSortBy] = useState('due');
  const [now, setNow] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [editingCourseId, setEditingCourseId] = useState<string | null>(null);
  const [mapping, setMapping] = useState<Record<string, AudienceDraft>>({});
  const [subjectDrafts, setSubjectDrafts] = useState<Record<string, string>>(
    {},
  );
  const [bulkAudience, setBulkAudience] =
    useState<AudienceDraft>(emptyAudience);
  const [bulkSubject, setBulkSubject] = useState('');
  const updateCourseFilter = (
    setter: (value: string) => void,
    value: string,
  ) => {
    setSelected([]);
    setter(value);
  };

  const load = useCallback(async () => {
    try {
      const [courseResult, itemResult, groupResult] = await Promise.all([
        api<{ items: Course[] }>('/api/admin/classroom/courses'),
        api<{ items: Item[]; sync_state?: typeof syncState }>(
          '/api/admin/classroom/items',
        ),
        api<{ items: Group[] }>('/api/admin/groups'),
      ]);
      setError('');
      setCourses(courseResult.items || []);
      setItems(itemResult.items || []);
      setSyncState(itemResult.sync_state || null);
      setGroups(groupResult.items || []);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось загрузить данные Classroom.',
      );
    } finally {
      setLoading(false);
    }
  }, [api]);
  useEffect(() => {
    // oxlint-disable-next-line react/react-compiler -- Populate the route from the API on mount.
    void load();
  }, [load]);
  useEffect(() => {
    const timer = window.setTimeout(() => setNow(Date.now()), 0);
    const interval = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(interval);
    };
  }, []);

  const filteredCourses = useMemo(
    () =>
      courses
        .filter((course) => {
          const text = [
            course.title,
            course.section,
            course.subject,
            ...(course.teacher_names || []),
          ]
            .join(' ')
            .toLocaleLowerCase('ru');
          const match = text.includes(query.toLocaleLowerCase('ru'));
          const status =
            course.connection_status || course.sync_status || 'new';
          const courseGrade = courseGradeOf(course);
          return (
            match &&
            (courseSubjectFilter === 'all' ||
              course.subject === courseSubjectFilter) &&
            (courseTeacherFilter === 'all' ||
              course.teacher_names?.includes(courseTeacherFilter)) &&
            (courseGradeFilter === 'all' ||
              String(courseGrade) === courseGradeFilter) &&
            (filter === 'all' ||
              (filter === 'active'
                ? !['disabled', 'archived'].includes(status)
                : filter === 'attention'
                  ? [
                      'unmapped',
                      'new',
                      'suggested',
                      'error',
                      'inaccessible',
                    ].includes(status)
                  : filter === 'connected'
                    ? status === 'connected'
                    : status === filter))
          );
        })
        .sort((a, b) =>
          courseSortBy === 'teacher'
            ? (a.teacher_names?.[0] || '').localeCompare(
                b.teacher_names?.[0] || '',
                'ru',
              )
            : courseSortBy === 'subject'
              ? (a.subject || '').localeCompare(b.subject || '', 'ru') ||
                a.title.localeCompare(b.title, 'ru')
              : courseSortBy === 'status'
                ? (a.connection_status || '').localeCompare(
                    b.connection_status || '',
                    'ru',
                  ) || a.title.localeCompare(b.title, 'ru')
                : a.title.localeCompare(b.title, 'ru'),
        ),
    [
      courses,
      filter,
      query,
      courseSortBy,
      courseSubjectFilter,
      courseTeacherFilter,
      courseGradeFilter,
    ],
  );
  const itemSubjects = uniqueOptions(items.map((item) => item.subject));
  const itemAudiences = uniqueOptions(items.map((item) => item.audience));
  const itemTeachers = uniqueOptions(
    items.flatMap(
      (item) => item.teacher_names || [item.teacher_name || item.teacher || ''],
    ),
  );
  const itemGrades = uniqueOptions(
    items.flatMap((item) => item.grade_levels || []),
  );
  const publishedCourseIds = new Set(
    items.map((item) => String(item.course_id)),
  );
  const itemCourses = courses.filter((course) =>
    publishedCourseIds.has(String(course.id)),
  );
  const courseSubjects = uniqueOptions([
    ...courses.map((course) => course.subject),
    ...groups.map((group) => group.subject),
  ]);
  const courseTeachers = uniqueOptions(
    courses.flatMap((course) => course.teacher_names || []),
  );
  const courseGrades = uniqueOptions(courses.map(courseGradeOf));
  const groupedCourses = useMemo(() => {
    const groups = new Map<string, Course[]>();
    for (const course of filteredCourses) {
      const grade = courseGradeOf(course);
      const label = grade ? `${grade} класс` : 'Класс не указан';
      groups.set(label, [...(groups.get(label) || []), course]);
    }
    return [...groups.entries()].sort(([a], [b]) =>
      a.localeCompare(b, 'ru', { numeric: true }),
    );
  }, [filteredCourses]);
  const courseMetrics = {
    found: courses.filter(
      (course) => !['archived'].includes(course.connection_status || ''),
    ).length,
    connected: courses.filter(
      (course) => course.connection_status === 'connected',
    ).length,
    attention: courses.filter((course) =>
      ['new', 'suggested', 'unmapped', 'inaccessible', 'error'].includes(
        course.connection_status || '',
      ),
    ).length,
  };
  const filteredItems = useMemo(() => {
    const visible = items.filter((item) => {
      const text = [
        item.title,
        item.course_title,
        item.subject,
        item.audience,
        item.teacher,
        item.teacher_name,
        ...(item.teacher_names || []),
      ]
        .join(' ')
        .toLocaleLowerCase('ru');
      const due = item.due_at ? new Date(item.due_at).getTime() : null;
      return (
        text.includes(query.toLocaleLowerCase('ru')) &&
        (kindFilter === 'all' || (item.kind || 'assignment') === kindFilter) &&
        (subjectFilter === 'all' || item.subject === subjectFilter) &&
        (audienceFilter === 'all' || item.audience === audienceFilter) &&
        (teacherFilter === 'all' ||
          [
            item.teacher,
            item.teacher_name,
            ...(item.teacher_names || []),
          ].includes(teacherFilter)) &&
        (itemGradeFilter === 'all' ||
          item.grade_levels?.includes(itemGradeFilter)) &&
        (courseFilter === 'all' || String(item.course_id) === courseFilter) &&
        (dueFilter === 'all' ||
          (dueFilter === 'no_due'
            ? due === null
            : due !== null &&
              (dueFilter === 'overdue'
                ? due < now
                : due >= now && due <= now + 7 * 86400000)))
      );
    });
    return visible.sort((a, b) => {
      if (sortBy === 'title') return a.title.localeCompare(b.title, 'ru');
      if (sortBy === 'published')
        return (b.published_at || '').localeCompare(a.published_at || '');
      return (
        (a.due_at ? new Date(a.due_at).getTime() : Number.MAX_SAFE_INTEGER) -
        (b.due_at ? new Date(b.due_at).getTime() : Number.MAX_SAFE_INTEGER)
      );
    });
  }, [
    items,
    query,
    kindFilter,
    subjectFilter,
    audienceFilter,
    teacherFilter,
    itemGradeFilter,
    courseFilter,
    dueFilter,
    sortBy,
    now,
  ]);
  const suggested = courses.filter(
    (course) =>
      course.suggestion?.audience &&
      !course.audience &&
      course.suggestion.confidence === 'high' &&
      !course.suggestion.needs_review,
  );
  const toggle = (id: string) =>
    setSelected((value) =>
      value.includes(id) ? value.filter((item) => item !== id) : [...value, id],
    );
  const toggleAll = () =>
    setSelected(
      selected.length === filteredCourses.length
        ? []
        : filteredCourses.map((course) => String(course.id)),
    );
  const doAction = async (
    action: 'enable' | 'disable' | 'map' | 'suggestions' | 'sync' | 'discover',
  ) => {
    if (diagnostic) return;
    setWorking(true);
    setNotice('');
    setError('');
    try {
      if (action === 'discover') {
        const result = await api<{
          discovery?: {
            discovered?: number;
            rosters_updated?: number;
            roster_errors?: number;
          };
          status?: string;
          message?: string;
        }>('/api/admin/classroom/refresh', { method: 'POST' });
        if (result.status === 'error')
          throw new Error(
            result.message || 'Не удалось обновить каталог курсов.',
          );
        const discovery = result.discovery || {};
        setNotice(
          `Каталог обновлён: новых курсов ${discovery.discovered ?? 0}, составов обновлено ${discovery.rosters_updated ?? 0}${discovery.roster_errors ? `, ошибок состава ${discovery.roster_errors}` : ''}.`,
        );
        setSelected([]);
        await load();
        return;
      } else if (action === 'sync') {
        const result = await api<{
          status?: string;
          message?: string;
          synced?: number;
          failed?: number;
          items?: Array<{ status?: string }>;
        }>('/api/admin/classroom/sync', {
          method: 'POST',
          body: JSON.stringify({ course_ids: selected }),
        });
        if (result.status === 'error') {
          setError(
            result.message ||
              'Синхронизация завершилась ошибкой. Проверьте подключение и доступ к курсам.',
          );
          setNotice('');
          setSelected([]);
          await load();
          return;
        }
        const failed =
          result.failed ??
          result.items?.filter(
            (item) => item.status === 'error' || item.status === 'failed',
          ).length ??
          0;
        const synced =
          result.synced ??
          result.items?.filter(
            (item) => item.status === 'success' || item.status === 'synced',
          ).length ??
          0;
        setNotice(
          result.status === 'already_running'
            ? 'Синхронизация уже выполняется.'
            : `Синхронизация завершена: обновлено ${synced}${failed ? `, ошибок ${failed}` : ''}.`,
        );
        setSelected([]);
        await load();
        return;
      } else if (action === 'suggestions') {
        const expectedRevisions = Object.fromEntries(
          suggested.map((course) => [
            String(course.id),
            course.mapping_revision,
          ]),
        );
        await api('/api/admin/classroom/courses/confirm-suggestions', {
          method: 'POST',
          body: JSON.stringify({
            course_ids: suggested.map((course) => String(course.id)),
            expected_revisions: expectedRevisions,
          }),
        });
      } else if (action === 'map') {
        const audience =
          bulkAudience.group_ids.length ||
          bulkAudience.grade_levels.length ||
          bulkAudience.kind === 'all_students'
            ? bulkAudience
            : mapping[selected[0] || ''];
        if (
          !audience ||
          (!audience.group_ids.length &&
            !audience.grade_levels.length &&
            audience.kind !== 'all_students')
        )
          throw new Error(
            'Выберите группы, параллель или другой тип аудитории.',
          );
        const courseIds = selected;
        const expectedRevisions = Object.fromEntries(
          courseIds.map((id) => [
            id,
            courses.find((course) => String(course.id) === id)
              ?.mapping_revision,
          ]),
        );
        await api('/api/admin/classroom/courses/bulk', {
          method: 'POST',
          body: JSON.stringify({
            course_ids: courseIds,
            action: 'map',
            audience,
            ...(bulkSubject.trim() ? { subject: bulkSubject.trim() } : {}),
            expected_revisions: expectedRevisions,
          }),
        });
      } else {
        const expectedRevisions = Object.fromEntries(
          selected.map((id) => [
            id,
            courses.find((course) => String(course.id) === id)
              ?.mapping_revision,
          ]),
        );
        await api('/api/admin/classroom/courses/bulk', {
          method: 'POST',
          body: JSON.stringify({
            course_ids: selected,
            action,
            expected_revisions: expectedRevisions,
          }),
        });
      }
      setNotice(
        action === 'suggestions'
          ? `Подтверждено предложений: ${suggested.length}.`
          : 'Изменения сохранены.',
      );
      setSelected([]);
      await load();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Операцию выполнить не удалось.',
      );
    } finally {
      setWorking(false);
    }
  };
  const saveCourseAudience = async (
    course: Course,
    audience: AudienceDraft,
  ) => {
    setWorking(true);
    setError('');
    try {
      const subject =
        subjectDrafts[String(course.id)] ??
        course.subject ??
        course.suggestion?.subject ??
        '';
      await api(
        `/api/admin/classroom/courses/${encodeURIComponent(String(course.id))}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            ...(audienceReady(audience) ? { enabled: true, audience } : {}),
            subject: subject.trim(),
            expected_revision: course.mapping_revision,
          }),
        },
      );
      setNotice('Аудитория курса сохранена.');
      await load();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось сохранить аудиторию.',
      );
    } finally {
      setWorking(false);
    }
  };
  const statusText = syncState
    ? syncNames[syncState.status || ''] || 'Состояние синхронизации неизвестно'
    : 'Состояние синхронизации недоступно';
  const changeView = (next: 'items' | 'courses' | 'participants') => {
    setView(next);
  };

  return (
    <section className="classroom-admin" aria-label="Задания и материалы">
      <div
        className="classroom-tabs"
        role="tablist"
        aria-label="Раздел Classroom"
      >
        <button
          role="tab"
          aria-selected={view === 'items'}
          className={view === 'items' ? 'is-active' : ''}
          onClick={() => changeView('items')}
        >
          Задания и материалы
        </button>
        <button
          role="tab"
          aria-selected={view === 'courses'}
          className={view === 'courses' ? 'is-active' : ''}
          onClick={() => changeView('courses')}
        >
          Курсы и аудитории
        </button>
        <button
          role="tab"
          aria-selected={view === 'participants'}
          className={view === 'participants' ? 'is-active' : ''}
          onClick={() => changeView('participants')}
        >
          Участники Classroom
        </button>
      </div>
      {view !== 'participants' ? (
        <div className="classroom-toolbar">
          <div className="classroom-status">
            <span
              className={syncState?.status === 'ready' ? 'is-good' : 'is-muted'}
              aria-hidden="true"
            />
            {statusText}
            {syncState?.last_synced_at ? (
              <small>
                {' '}
                · обновлено{' '}
                {new Date(syncState.last_synced_at).toLocaleString('ru-RU', {
                  dateStyle: 'short',
                  timeStyle: 'short',
                })}
              </small>
            ) : null}
          </div>
          <div className="classroom-actions">
            {view === 'courses' && suggested.length > 0 ? (
              <button
                className="admin-button admin-button--quiet"
                disabled={working || diagnostic}
                onClick={() => void doAction('suggestions')}
              >
                <Check size={15} />
                Подтвердить точные предложения ({suggested.length})
              </button>
            ) : null}
            {view === 'courses' ? (
              <button
                className="admin-button admin-button--quiet"
                disabled={working || diagnostic}
                onClick={() => void doAction('discover')}
              >
                <Search size={15} />
                Найти новые курсы
              </button>
            ) : null}
            <button
              className="admin-button admin-button--quiet"
              disabled={working || diagnostic}
              onClick={() => void doAction('sync')}
            >
              <RefreshCw size={15} />
              {working
                ? 'Выполняется…'
                : view === 'courses'
                  ? 'Обновить задания'
                  : 'Обновить данные'}
            </button>
          </div>
        </div>
      ) : null}
      {syncState?.status === 'not_connected' ? (
        <p className="classroom-callout">
          <AlertCircle size={16} />
          Общий аккаунт Classroom пока не подключён. Подключение и права
          доступны в «Настройках».
        </p>
      ) : null}
      {notice ? <output className="classroom-notice">{notice}</output> : null}
      {error ? (
        <p className="classroom-error" role="alert">
          {error}
        </p>
      ) : null}
      {view !== 'participants' ? (
        <div className="classroom-filters">
          <label className="classroom-search">
            <Search size={16} />
            <input
              type="search"
              value={query}
              onChange={(event) => {
                if (view === 'courses') setSelected([]);
                setQuery(event.target.value);
              }}
              placeholder={
                view === 'courses'
                  ? 'Поиск по курсу, предмету или преподавателю'
                  : 'Поиск заданий и материалов'
              }
              aria-label="Поиск"
            />
          </label>
          {view === 'courses' ? (
            <>
              <label className="classroom-select-label">
                Показать
                <select
                  value={filter}
                  onChange={(event) =>
                    updateCourseFilter(setFilter, event.target.value)
                  }
                >
                  <option value="all">Все курсы</option>
                  <option value="active">Рабочие курсы</option>
                  <option value="attention">Требуют внимания</option>
                  <option value="new">Новые</option>
                  <option value="suggested">Есть предложение</option>
                  <option value="unmapped">Нужно сопоставить</option>
                  <option value="connected">Подключённые</option>
                  <option value="disabled">Отключённые</option>
                  <option value="archived">Архивные</option>
                  <option value="inaccessible">Нет доступа</option>
                  <option value="error">С ошибками</option>
                </select>
                <ChevronDown size={14} />
              </label>
              <label className="classroom-select-label">
                Сортировка
                <select
                  value={courseSortBy}
                  onChange={(event) => setCourseSortBy(event.target.value)}
                >
                  <option value="title">По названию</option>
                  <option value="status">По состоянию</option>
                  <option value="subject">По предмету</option>
                  <option value="teacher">По преподавателю</option>
                </select>
                <ChevronDown size={14} />
              </label>
            </>
          ) : null}
        </div>
      ) : null}
      {view === 'courses' ? (
        <>
          <div className="classroom-course-filters">
            <label>
              <span>Предмет</span>
              <select
                value={courseSubjectFilter}
                onChange={(event) =>
                  updateCourseFilter(setCourseSubjectFilter, event.target.value)
                }
              >
                <option value="all">Все предметы</option>
                {courseSubjects.map((subject) => (
                  <option key={subject} value={subject}>
                    {subject}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Преподаватель</span>
              <select
                value={courseTeacherFilter}
                onChange={(event) =>
                  updateCourseFilter(setCourseTeacherFilter, event.target.value)
                }
              >
                <option value="all">Все преподаватели</option>
                {courseTeachers.map((teacher) => (
                  <option key={teacher} value={teacher}>
                    {teacher}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Класс</span>
              <select
                value={courseGradeFilter}
                onChange={(event) =>
                  updateCourseFilter(setCourseGradeFilter, event.target.value)
                }
              >
                <option value="all">Все классы</option>
                {courseGrades.map((value) => (
                  <option key={value} value={value}>
                    {value} класс
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="classroom-course-summary" aria-label="Сводка курсов">
            <span>
              <strong>{courseMetrics.found}</strong> обнаружено
            </span>
            <span>
              <strong>{courseMetrics.connected}</strong> подключено
            </span>
            <span>
              <strong>{courseMetrics.attention}</strong> требуют внимания
            </span>
          </div>
        </>
      ) : null}
      {view === 'items' ? (
        <div className="classroom-filter-grid">
          <label>
            Тип
            <select
              value={kindFilter}
              onChange={(event) => setKindFilter(event.target.value)}
            >
              <option value="all">Задания и материалы</option>
              <option value="assignment">Задания</option>
              <option value="material">Учебные материалы</option>
            </select>
          </label>
          <label>
            Предмет
            <select
              value={subjectFilter}
              onChange={(event) => setSubjectFilter(event.target.value)}
            >
              <option value="all">Все предметы</option>
              {itemSubjects.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
          <label>
            Аудитория
            <select
              value={audienceFilter}
              onChange={(event) => setAudienceFilter(event.target.value)}
            >
              <option value="all">Все аудитории</option>
              {itemAudiences.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
          <label>
            Класс
            <select
              value={itemGradeFilter}
              onChange={(event) => setItemGradeFilter(event.target.value)}
            >
              <option value="all">Все классы</option>
              {itemGrades.map((value) => (
                <option key={value} value={value}>
                  {value} класс
                </option>
              ))}
            </select>
          </label>
          <label>
            Преподаватель
            <select
              value={teacherFilter}
              onChange={(event) => setTeacherFilter(event.target.value)}
            >
              <option value="all">Все преподаватели</option>
              {itemTeachers.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
          <label>
            Курс
            <select
              value={courseFilter}
              onChange={(event) => setCourseFilter(event.target.value)}
            >
              <option value="all">Все курсы</option>
              {itemCourses.map((course) => (
                <option key={course.id} value={String(course.id)}>
                  {[course.title, course.section].filter(Boolean).join(' · ')}
                </option>
              ))}
            </select>
          </label>
          <label>
            Срок
            <select
              value={dueFilter}
              onChange={(event) => setDueFilter(event.target.value)}
            >
              <option value="all">Любой срок</option>
              <option value="upcoming">Ближайшие 7 дней</option>
              <option value="overdue">Срок прошёл</option>
              <option value="no_due">Без срока</option>
            </select>
          </label>
          <label>
            Сортировка
            <select
              value={sortBy}
              onChange={(event) => setSortBy(event.target.value)}
            >
              <option value="due">По сроку</option>
              <option value="published">По дате публикации</option>
              <option value="title">По названию</option>
            </select>
          </label>
        </div>
      ) : null}
      {loading ? (
        <div className="classroom-empty">
          <LoaderCircle size={18} className="classroom-spin" />
          Загружаем данные…
        </div>
      ) : view === 'participants' ? (
        <ClassroomParticipants
          api={api}
          diagnostic={diagnostic}
          initialIdentityId={initialIdentityId}
          onDecisionsChanged={load}
        />
      ) : view === 'items' ? (
        <>
          <div className="classroom-count">
            {filteredItems.length}{' '}
            {filteredItems.length === 1 ? 'публикация' : 'публикаций'}
          </div>
          {filteredItems.length ? (
            <div className="classroom-list">
              {filteredItems.map((item) => (
                <article className="classroom-item" key={item.id}>
                  <div className="classroom-item-main">
                    <BookOpen size={17} aria-hidden="true" />
                    <div>
                      <h2>{item.title}</h2>
                      <p>
                        {[
                          item.kind === 'material'
                            ? 'Учебный материал'
                            : 'Задание',
                          item.course_title,
                          item.subject,
                          item.audience,
                          item.teacher_name ||
                            item.teacher ||
                            item.teacher_names?.join(', '),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                      {item.description ? (
                        <p className="classroom-description">
                          {item.description}
                        </p>
                      ) : null}
                      <div className="classroom-meta">
                        {item.due_at ? (
                          <span>
                            Срок:{' '}
                            {new Date(item.due_at).toLocaleString('ru-RU', {
                              dateStyle: 'medium',
                              timeStyle: 'short',
                            })}
                          </span>
                        ) : (
                          <span>Без срока</span>
                        )}
                        {item.published_at ? (
                          <span>
                            Опубликовано:{' '}
                            {new Date(item.published_at).toLocaleDateString(
                              'ru-RU',
                            )}
                          </span>
                        ) : null}
                        {item.materials?.length ? (
                          <span>
                            <FileText size={13} />
                            Материалов: {item.materials.length}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                  {item.materials?.length ? (
                    <div className="classroom-materials">
                      {item.materials.map((material, index) =>
                        /^https:\/\//i.test(material.url || '') ? (
                          <a
                            key={`${item.id}:${index}`}
                            href={material.url}
                            target="_blank"
                            rel="noreferrer"
                            referrerPolicy="no-referrer"
                          >
                            <FileText size={14} />
                            {material.title || material.type || 'Материал'}
                            <ArrowUpRight size={13} />
                          </a>
                        ) : null,
                      )}
                    </div>
                  ) : null}
                  {(item.link || item.alternate_link) &&
                  /^https:\/\//i.test(
                    item.link || item.alternate_link || '',
                  ) ? (
                    <a
                      className="classroom-original"
                      href={item.link || item.alternate_link}
                      target="_blank"
                      rel="noreferrer"
                      referrerPolicy="no-referrer"
                    >
                      Открыть в Classroom <ExternalLink size={14} />
                    </a>
                  ) : null}
                </article>
              ))}
            </div>
          ) : (
            <div className="classroom-empty">
              {syncState?.status === 'not_connected'
                ? 'Задания появятся после подключения Classroom.'
                : syncState?.status === 'error' ||
                    syncState?.status === 'partial_error'
                  ? 'Синхронизация завершилась ошибкой. Проверьте подключение.'
                  : syncState?.status === 'unmapped'
                    ? 'Сначала сопоставьте курсы с аудиториями школы.'
                    : syncState?.status === 'not_synced'
                      ? 'Список пока пуст: синхронизация ещё не выполнялась.'
                      : 'Для выбранных курсов заданий и материалов пока нет.'}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="classroom-bulk">
            <label className="classroom-check">
              <input
                type="checkbox"
                checked={Boolean(
                  filteredCourses.length &&
                  selected.length === filteredCourses.length,
                )}
                onChange={toggleAll}
              />
              Выбрать все ({filteredCourses.length})
            </label>
            <span>
              {selected.length
                ? `Выбрано: ${selected.length}`
                : `${filteredCourses.length} курсов`}
            </span>
            <div>
              {selected.length ? (
                <>
                  <details className="classroom-bulk-map">
                    <summary>Сопоставить выбранные</summary>
                    <AudienceEditor
                      groups={groups}
                      value={bulkAudience}
                      onChange={setBulkAudience}
                      label="Общая аудитория"
                    />
                    <label className="classroom-subject-editor">
                      <span>Предмет · отдельно от аудитории</span>
                      <input
                        aria-label="Предмет выбранных курсов"
                        list="classroom-subject-options"
                        value={bulkSubject}
                        onChange={(event) => setBulkSubject(event.target.value)}
                        placeholder="Предмет"
                      />
                    </label>
                    <button
                      disabled={
                        working || diagnostic || !audienceReady(bulkAudience)
                      }
                      onClick={() => void doAction('map')}
                    >
                      Сохранить сопоставление
                    </button>
                  </details>
                  <button
                    disabled={working || diagnostic}
                    onClick={() => void doAction('enable')}
                  >
                    Подключить
                  </button>
                  <button
                    disabled={working || diagnostic}
                    onClick={() => void doAction('disable')}
                  >
                    Отключить
                  </button>
                  <button
                    disabled={working || diagnostic}
                    onClick={() => void doAction('sync')}
                  >
                    Обновить
                  </button>
                </>
              ) : null}
            </div>
            <datalist id="classroom-subject-options">
              {courseSubjects.map((subject) => (
                <option key={subject} value={subject}>
                  {subject}
                </option>
              ))}
            </datalist>
          </div>
          {filteredCourses.length ? (
            <div className="classroom-course-groups">
              {groupedCourses.map(([gradeLabel, gradeCourses]) => (
                <section className="classroom-course-group" key={gradeLabel}>
                  <h3>
                    {gradeLabel}
                    <span>{gradeCourses.length}</span>
                  </h3>
                  <ul className="classroom-course-list">
                    {gradeCourses.map((course) => {
                      const status =
                        course.connection_status || course.sync_status || 'new';
                      const id = String(course.id);
                      const draft =
                        mapping[id] ||
                        audienceDraft(
                          course.audience || course.suggestion?.audience,
                        );
                      const subject =
                        subjectDrafts[id] ??
                        course.subject ??
                        course.suggestion?.subject ??
                        '';
                      const subjectChanged =
                        subjectDrafts[id] !== undefined &&
                        subject.trim() !==
                          (
                            course.subject ||
                            course.suggestion?.subject ||
                            ''
                          ).trim();
                      const editing = editingCourseId === id;
                      const roster = course.roster_discrepancy;
                      return (
                        <li
                          className={`classroom-course${editing ? ' is-editing' : ''}`}
                          key={course.id}
                        >
                          <input
                            className="classroom-course-check"
                            type="checkbox"
                            aria-label={`Выбрать курс ${course.title}`}
                            checked={selected.includes(id)}
                            onChange={() => toggle(id)}
                          />
                          <div className="classroom-course-info">
                            <h2>{course.title}</h2>
                            <p>
                              {[
                                course.section,
                                course.teacher_names?.join(', '),
                              ]
                                .filter(Boolean)
                                .join(' · ') || 'Преподаватель не указан'}
                            </p>
                            <small>
                              <Users size={13} />
                              {course.student_count ?? '—'} учеников ·{' '}
                              {subject || 'Предмет не указан'}
                            </small>
                            <small className="classroom-audience-summary">
                              Аудитория:{' '}
                              {audienceLabel(course.audience, groups)}
                            </small>
                            {course.error ? (
                              <small className="classroom-course-error">
                                {course.error}
                              </small>
                            ) : null}
                            {course.suggestion?.reason ? (
                              <small className="classroom-reason">
                                Предложение: {course.suggestion.reason}
                              </small>
                            ) : null}
                            {roster ? (
                              <details className="classroom-roster">
                                <summary>
                                  Состав: Classroom{' '}
                                  {roster.classroom_students ?? '—'} · школа{' '}
                                  {roster.school_audience_students ?? '—'}
                                </summary>
                                {roster.classroom_teachers != null && (
                                  <p>
                                    Преподавателей в Classroom:{' '}
                                    {roster.classroom_teachers}
                                  </p>
                                )}
                                {!!roster.ignored_classroom_students && (
                                  <p>
                                    Ученических аккаунтов не учитывается:{' '}
                                    {roster.ignored_classroom_students}
                                  </p>
                                )}
                                {course.roster_changes && (
                                  <p>
                                    Изменения{' '}
                                    {new Date(
                                      course.roster_changes.checked_at,
                                    ).toLocaleDateString('ru-RU', {
                                      timeZone: 'Europe/Moscow',
                                    })}{' '}
                                    · ученики +
                                    {course.roster_changes.student.added} / −
                                    {course.roster_changes.student.removed} ·
                                    преподаватели +
                                    {course.roster_changes.teacher.added} / −
                                    {course.roster_changes.teacher.removed}
                                  </p>
                                )}
                                <p>
                                  Несовпадения · не сопоставлено в Classroom:{' '}
                                  {roster.unmatched_classroom_students ?? '—'} ·
                                  только в школе: {roster.only_school ?? '—'} ·
                                  только в Classroom:{' '}
                                  {roster.only_classroom ?? '—'}
                                </p>
                              </details>
                            ) : null}
                          </div>
                          <div className="classroom-course-end">
                            {course.link && /^https:\/\//i.test(course.link) ? (
                              <a
                                href={course.link}
                                target="_blank"
                                rel="noreferrer"
                                referrerPolicy="no-referrer"
                                aria-label={`Открыть курс ${course.title} в Classroom`}
                              >
                                <ExternalLink size={15} />
                              </a>
                            ) : null}
                            <span
                              className={`classroom-state classroom-state--${status}`}
                            >
                              {statusNames[status] || status}
                            </span>
                            <button
                              type="button"
                              className="classroom-edit-course"
                              aria-expanded={editing}
                              onClick={() =>
                                setEditingCourseId(editing ? null : id)
                              }
                            >
                              {editing ? 'Закрыть' : 'Изменить'}
                            </button>
                          </div>
                          {editing ? (
                            <div className="classroom-course-editor">
                              <AudienceEditor
                                groups={groups}
                                value={draft}
                                label={`Аудитория · ${course.title}`}
                                onChange={(value) =>
                                  setMapping((current) => ({
                                    ...current,
                                    [id]: value,
                                  }))
                                }
                              />
                              <label className="classroom-subject-editor">
                                <span>Предмет</span>
                                <input
                                  list="classroom-subject-options"
                                  aria-label={`Предмет курса ${course.title}`}
                                  value={subject}
                                  onChange={(event) =>
                                    setSubjectDrafts((current) => ({
                                      ...current,
                                      [id]: event.target.value,
                                    }))
                                  }
                                  placeholder="Предмет"
                                />
                              </label>
                              <button
                                className="admin-button admin-button--quiet"
                                disabled={
                                  working ||
                                  diagnostic ||
                                  (!audienceReady(draft) && !subjectChanged)
                                }
                                onClick={() =>
                                  void saveCourseAudience(course, draft)
                                }
                              >
                                Сохранить изменения
                              </button>
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
            </div>
          ) : (
            <div className="classroom-empty">
              {error
                ? 'Не удалось загрузить список курсов.'
                : 'Курсы не найдены.'}
            </div>
          )}
        </>
      )}
    </section>
  );
}
