'use client';

import { useId, type ReactNode } from 'react';
import { dateText, dateTimeText, type Coverage, type JournalSnapshot } from './admin-analytics-data';

export type Navigate = (href: string) => void;
export const coverageLabels: Record<Coverage, string> = {complete: 'Полное покрытие', partial: 'Неполное покрытие', unavailable: 'Данные недоступны'};
export const snapshots: Record<JournalSnapshot, string> = {current: 'Текущий снимок', last_success: 'Последний успешный снимок', unavailable: 'Снимка нет'};
export const activityLabels: Record<string, string> = {
  lesson: 'Урок', club: 'Кружок', elective: 'Курс по выбору', practice: 'Практикум',
  consultation: 'Консультация', laboratory: 'Лаборатория', other: 'Другое',
};
export const formatLabels: Record<string, string> = {
  normal: 'Очно', online: 'Онлайн', independent_practice: 'Самостоятельная практика',
  classroom: 'Очно', in_person: 'Очно', regular: 'Обычное занятие',
};
export const groupTypes: Record<string, string> = {
  class: 'Класс', subject_group: 'Предметная группа', parallel: 'Параллель',
  elective: 'Группа курса по выбору', club: 'Кружок', subgroup: 'Подгруппа',
};
export const count = (value?: number | null) => value == null ? 'Нет данных' : value.toLocaleString('ru-RU');
export const groupLabel = (marker?: string | null) => marker && marker !== 'all' ? 'Группа ' + marker : 'Общий журнал класса';

export function queryWith(values: URLSearchParams | Record<string, string>, changes: Record<string, string | null | undefined> = {}) {
  const query = new URLSearchParams(values);
  for (const [key, value] of Object.entries(changes)) {
    if (value) query.set(key, value);
    else query.delete(key);
  }
  return query.toString();
}

export function analyticsUrl(values: URLSearchParams | Record<string, string>, changes?: Record<string, string | null | undefined>) {
  return '/admin/analytics?' + queryWith(values, changes);
}
export function selectQuery(params: URLSearchParams, fields: string[]) {
  return Object.fromEntries(fields.flatMap(key => params.get(key) ? [[key, params.get(key)!]] : []));
}

export function Pill({kind, children}: {kind: Coverage | JournalSnapshot; children: ReactNode}) {
  const tone = kind === 'complete' || kind === 'current' ? 'complete' : kind === 'partial' || kind === 'last_success' ? 'partial' : 'unavailable';
  return <span className={'analytics-pill analytics-pill--' + tone}>{children}</span>;
}

export function DataTable({title, headers, children}: {title: string; headers: string[]; children: ReactNode}) {
  const id = useId();
  // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users must be able to scroll the table.
  return <section className="analytics-table-scroll" tabIndex={0} aria-labelledby={id}>
    <table className="analytics-table">
      <caption id={id} className="sr-only">{title}</caption>
      <thead><tr>{headers.map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  </section>;
}

export function Metrics({values}: {values: Array<[string, ReactNode]>}) {
  return <dl className="analytics-metrics">{values.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
  )}</dl>;
}

export function Empty({children}: {children: ReactNode}) {
  return <p className="analytics-empty">{children}</p>;
}

export function RequestNotice({loading, error, retry}: {loading: boolean; error?: unknown; retry: () => void}) {
  if (loading) return <output className="analytics-empty">Загружаем отчёт…</output>;
  if (!error) return null;
  const status = (error as { status?: number }).status;
  const explanation = status === 401 || status === 403 ? 'Проверьте доступ к админке.'
    : status === 400 || status === 422 ? 'Проверьте фильтры и диапазон дат.'
      : status === 404 ? 'Запись недоступна или больше не входит в этот отчёт.'
        : 'Источник временно недоступен.';
  return <div className="analytics-notice" role="alert"><strong>Не удалось загрузить отчёт</strong><p>{explanation}</p>
    <button className="admin-button admin-button--quiet" type="button" onClick={retry}>Повторить</button></div>;
}

export function periodText(start: string | null, end: string | null) {
  return start || end ? [start && 'с ' + dateText(start), end && 'по ' + dateText(end)].filter(Boolean).join(' ') : 'Все выбранные учебные периоды';
}

export function refreshedText(value?: string) {
  return value ? ' · Проверено ' + dateTimeText(value) + ' (МСК)' : '';
}
