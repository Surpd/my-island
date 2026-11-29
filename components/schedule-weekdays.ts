// Schedule indexes are Monday-first, unlike JavaScript's Sunday-first dates.
export const SHORT_WEEKDAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'] as const;

export function shortWeekdayForDate(isoDay: string): string {
  const day = new Date(`${isoDay}T00:00:00Z`).getUTCDay();
  return SHORT_WEEKDAYS[(day + 6) % 7] ?? '';
}

export function weekPeriod(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
  const start = new Date(`${value}T12:00:00`), end = new Date(start);
  if (Number.isNaN(start.getTime())) return '';
  end.setDate(end.getDate() + 6);
  const options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'long' };
  return `${start.toLocaleDateString('ru-RU', options)} — ${end.toLocaleDateString('ru-RU', options)} ${end.getFullYear()}`;
}
