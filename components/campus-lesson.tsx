import { ChevronRight, ExternalLink, Laptop } from 'lucide-react';
import type { ReactNode } from 'react';
import { lessonConnectionUrl, type CampusActivity } from './campus-schedule';
import { formatLessonTimeRange } from './lesson-time';
import { normalizeRoomDisplay } from './schedule-rooms';
import './campus-lessons.css';

const activityTypes: Record<string, string> = {
  consultation: 'Консультация',
  elective: 'Курс по выбору',
  event: 'Событие',
  laboratory: 'Лаборатория',
  club: 'Кружок',
  special_event: 'Событие',
};

function activityType(activity: CampusActivity) {
  if (activity.activity_format === 'independent_practice') {
    return activity.independent_work === true
      ? 'Практикум · Самостоятельная работа учеников' : 'Практикум';
  }
  if (activity.activity_type === 'consultation' && activity.optional_attendance) return 'Консультация по желанию';
  return activityTypes[activity.activity_type || ''];
}

function practiceRole(activity: CampusActivity) {
  if (activity.activity_format !== 'independent_practice' || !activity.my_role) return '';
  const { conducts, responsible } = activity.my_role;
  if (conducts && responsible) return 'Вы ведёте занятие и отвечаете за задание';
  if (conducts) return 'Вы ведёте занятие';
  if (responsible) return 'Вы отвечаете за задание';
  return 'Роль уточняется';
}

function place(activity: CampusActivity) {
  return activity.delivery_mode === 'online' ? '' : normalizeRoomDisplay(activity.room) || activity.place || '';
}

export function hasCampusLessonDetails(activity: CampusActivity, extra?: unknown) {
  return Boolean(extra || activity.teacher || activity.responsible_teacher || activity.my_role?.responsible
    || activity.activity_format === 'independent_practice' || activity.delivery_mode === 'online'
    || activity.description || activity.change_kind);
}

export function CampusLessonRow({ activity, title, start, end, group, notice, open, recordKey }: {
  activity: CampusActivity;
  title: string;
  start: string;
  end?: string | null;
  group?: string | null;
  notice?: string;
  open?: () => void;
  recordKey?: string;
}) {
  const type = activityType(activity);
  const role = practiceRole(activity);
  const location = place(activity);
  const time = formatLessonTimeRange(start, end) || 'Время уточняется';
  const content = <>
    <time>{time}</time>
    <span className="campus-lesson-card__content">
      <strong>{title}</strong>
      {activity.class_name || group || activity.delivery_mode === 'online' || location ? <span className="campus-lesson-card__meta">
        {activity.class_name ? <span>{activity.class_name}</span> : null}
        {group && group !== activity.class_name ? <span>{group}</span> : null}
        {activity.delivery_mode === 'online' ? <span className="campus-lesson-format"><Laptop size={15} aria-hidden="true" />Онлайн</span> : null}
        {location ? <span>{location}</span> : null}
      </span> : null}
      {type || notice ? <span className="campus-lesson-card__type">{[notice, type].filter(Boolean).join(' · ')}</span> : null}
      {role ? <span className="campus-lesson-card__role">{role}</span> : null}
    </span>
    {open ? <ChevronRight className="campus-lesson-card__arrow" size={18} aria-hidden="true" /> : null}
  </>;
  return open
    ? <button type="button" className="campus-lesson-card" data-harbor-record={recordKey} aria-label={`Подробности занятия: ${title}, ${time}`} onClick={open}>{content}</button>
    : <article className="campus-lesson-card" data-harbor-record={recordKey}>{content}</article>;
}

export function CampusLessonDetail({ activity, title, date, start, end, group, notice, actions }: {
  activity: CampusActivity;
  title: string;
  date: string;
  start: string;
  end?: string | null;
  group?: string | null;
  notice?: string;
  actions?: ReactNode;
}) {
  const type = activityType(activity);
  const online = activity.delivery_mode === 'online';
  const connectionUrl = online ? lessonConnectionUrl(activity.connection_info) : undefined;
  const role = practiceRole(activity);
  const conducting = [activity.my_role?.conducts ? 'Вы' : '', activity.teacher].filter(Boolean).join(', ');
  const responsible = [activity.my_role?.responsible ? 'Вы' : '', activity.responsible_teacher].filter(Boolean).join(', ');
  const update = ['added', 'weekly_only'].includes(activity.change_kind || '') ? 'Занятие добавлено в опубликованное расписание'
    : activity.change_kind ? 'Занятие изменено в опубликованном расписании' : '';
  const fields: [string, ReactNode][] = [
    ['Дата', date],
    ['Время', formatLessonTimeRange(start, end) || 'Уточняется'],
    ['Класс', activity.class_name],
    ['Группа', group === activity.class_name ? null : group],
    ['Тип занятия', type],
    ['Формат проведения', online ? <span key="online" className="campus-lesson-format"><Laptop size={15} aria-hidden="true" />Онлайн</span> : null],
    ['Место', place(activity)],
    ['Проводит занятие', conducting],
    ['Ответственный за задание', responsible || (activity.activity_format === 'independent_practice' ? 'Уточняется' : '')],
    ['Моя роль', role || (activity.my_role?.conducts ? 'Вы ведёте занятие' : '')],
    ['Подключение', online && !connectionUrl ? 'Ссылка на подключение не указана.' : null],
    ['Инструкция', online && !connectionUrl ? activity.connection_info : null],
    ['Сведения', activity.description || notice],
    ['Изменение', update],
  ];
  return <section className="campus-lesson-detail" aria-label="Подробности занятия">
    <h3>{title}</h3>
    <dl>{fields.filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {connectionUrl || actions ? <div className="campus-lesson-detail__actions">
      {connectionUrl ? <a href={connectionUrl} target="_blank" rel="noopener noreferrer"><ExternalLink size={16} aria-hidden="true" />Подключиться к занятию</a> : null}
      {actions}
    </div> : null}
  </section>;
}
