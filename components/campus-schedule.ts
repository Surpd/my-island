/** View adapters for the published canonical API. No resolution or membership logic lives here. */
import { subjectLabel } from './school-audience.ts';
import { normalizeRoomDisplay } from './schedule-rooms.ts';

type RawLesson = Record<string, unknown>;
export type CampusActivity = {
  lesson_id?: string;
  class_name?: string;
  teacher?: string | null;
  room?: string | null;
  place?: string;
  delivery_mode?: 'online';
  description?: string;
  change_kind?: string;
  activity_type?: string;
  optional_attendance?: boolean;
  activity_format?: string | null;
  independent_work?: boolean;
  connection_info?: string;
  responsible_teacher?: string | null;
  audience_group_ids?: string[];
  my_role?: { conducts: boolean; responsible: boolean };
};
export type CampusLesson = CampusActivity & { lesson_date: string; start_time: string; end_time?: string; subject: string; audience?: string; lesson_type?: string };
type CampusItem = CampusActivity & { date: string; slot: { start: string; end?: string }; state: 'lesson' | 'no_lesson' | 'conflict' | 'special_event'; canonical_title?: string; group_context?: string; no_lesson?: { reason?: 'break' }; conflict?: { state: string; label: string; alternatives: Array<{ title: string }> }; special_event?: { kind: string; title: string } };
export type CampusDay = { date: string; state: 'scheduled'; items: CampusItem[]; mode?: 'online' | 'sdep' };
const string = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const list = (value: unknown) => Array.isArray(value) ? value.map(string).filter(Boolean).join(' · ') : string(value);
const rows = (value: unknown): RawLesson[] => Array.isArray(value) ? value.filter((row): row is RawLesson => Boolean(row) && typeof row === 'object') : [];
const isNoLesson = (row: RawLesson) => string(row.state).toUpperCase() === 'NO_LESSON';
const isConflict = (row: RawLesson) => ['UNRESOLVED', 'CONFLICT'].includes(string(row.state).toUpperCase());

export function lessonConnectionUrl(value?: string): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function campusActivity(row: RawLesson): CampusActivity {
  const role = row.my_role as Partial<NonNullable<CampusActivity['my_role']>> | undefined;
  const myRole = typeof role?.conducts === 'boolean' && typeof role.responsible === 'boolean'
    ? { conducts: role.conducts, responsible: role.responsible } : undefined;
  const online = row.delivery_mode === 'online';
  const gradeScope = string(row.grade_scope).split(',').map(value => value.trim()).filter(value => /^\d{1,2}$/.test(value));
  const id = string(row.lesson_id || (row.provenance as RawLesson | undefined)?.joint_activity_id);
  return {
    lesson_id: id,
    class_name: string(row.class_name) || (gradeScope.length ? gradeScope.join(', ') + (gradeScope.length === 1 ? ' класс' : ' классы') : ''),
    teacher: myRole ? list(row.other_teacher_names) : string(row.teacher) || list(row.teacher_names),
    responsible_teacher: myRole ? list(row.other_responsible_teachers) : list(row.responsible_teachers) || string(row.responsible_teacher),
    delivery_mode: online ? 'online' : undefined,
    connection_info: online ? string(row.connection_info).trim() : '',
    room: online ? '' : normalizeRoomDisplay(row.room),
    place: online ? '' : string(row.place),
    activity_type: string(row.activity_type),
    activity_format: string(row.activity_format),
    independent_work: typeof row.independent_work === 'boolean' ? row.independent_work : undefined,
    description: string(row.description),
    change_kind: string(row.change_kind),
    audience_group_ids: Array.isArray(row.audience_group_ids) ? row.audience_group_ids.map(string).filter(Boolean) : [],
    my_role: myRole,
  };
}

export function campusLessons(value: unknown): CampusLesson[] {
  return rows(value).filter((row) => !isNoLesson(row)).map((row) => {
    return {
      ...campusActivity(row),
      lesson_date: string(row.lesson_date || row.date), start_time: string(row.start_time), end_time: string(row.end_time),
      subject: isConflict(row) ? 'Расписание уточняется' : subjectLabel(row.subject || row.activity || row.canonical_title || row.title) || 'Занятие',
      audience: string(row.audience) || list(row.audiences) || list(row.group_context),
      lesson_type: isConflict(row) ? 'conflict' : string(row.lesson_type || row.activity_kind),
    };
  });
}

export function campusStudentDays(value: unknown, dayModes: unknown = []): CampusDay[] {
  const days = new Map<string, CampusDay>();
  for (const mode of rows(dayModes)) {
    const date = string(mode.date);
    const kind = string(mode.mode);
    if (date && (kind === 'online' || kind === 'sdep')) days.set(date, { date, state: 'scheduled', items: [], mode: kind });
  }
  for (const row of rows(value)) {
    const date = string(row.lesson_date || row.date);
    if (!date) continue;
    const day = days.get(date) || { date, state: 'scheduled' as const, items: [] };
    const lesson = campusLessons([row])[0];
    const item: CampusItem = { ...campusActivity(row), date, slot: { start: string(row.start_time), end: string(row.end_time) }, state: 'lesson', canonical_title: lesson?.subject, group_context: lesson?.audience, optional_attendance: row.activity_type === 'consultation' };
    if (isNoLesson(row)) { item.state = 'no_lesson'; }
    else if (isConflict(row)) { item.state = 'conflict'; item.conflict = { state: 'unresolved', label: 'Расписание уточняется', alternatives: rows(row.activities).map((activity) => ({ title: string(activity.activity) })) }; }
    else if (['event', 'special_event'].includes(string(row.activity_type || row.activity_kind || row.lesson_type))) { item.state = 'special_event'; item.special_event = { kind: string(row.activity_type || row.activity_kind || row.lesson_type), title: lesson?.subject || 'Событие' }; }
    if (item.conflict?.alternatives.length) {
      for (const alternative of item.conflict.alternatives) {
        day.items.push({ ...item, conflict: { state: 'unresolved', label: 'Пересечение обязательных занятий', alternatives: [alternative] } });
      }
    } else {
      day.items.push(item);
    }
    days.set(date, day);
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map((day) => ({ ...day, items: day.items.sort((a, b) => a.slot.start.localeCompare(b.slot.start)) }));
}
