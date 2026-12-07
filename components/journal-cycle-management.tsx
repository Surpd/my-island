'use client';

import { Fragment, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ExternalLink,
  History,
  RefreshCw,
  Settings2,
} from 'lucide-react';
import './journal-cycle-management.css';

type ApiRequest = <T>(path: string, init?: RequestInit) => Promise<T>;
type Source = {
  id: string | number;
  spreadsheet_id: string;
  spreadsheet_title: string;
  grade: number;
  subject: string;
  sheet_title: string;
  sheet_id?: string | number | null;
  status: string;
  sync_mode?: SyncMode;
  auto_sync_enabled?: boolean | number;
  excluded_from_journals?: boolean;
  deferred_reason?: string | null;
  deferred_at?: string | null;
  deferred_by?: string | null;
  last_synced_at?: string | null;
  last_error?: string | null;
  last_error_code?: string | null;
  last_error_details?: string | null;
};
type SyncMode = 'auto' | 'manual' | 'deferred' | 'excluded';
type CycleItem = {
  source_id: string | number;
  grade?: number;
  subject?: string;
  sheet_title?: string;
  term_number?: string | number | null;
  status?: string;
  code?: string | null;
  diagnostics?: unknown;
  last_synced_at?: string | null;
  previous_data_preserved?: boolean;
  run_id?: string | number | null;
};
type GradeCycleSummary = {
  grade: number | string;
  checked?: number;
  updated?: number;
  errors?: number;
  skipped?: number;
  deferred?: number;
  excluded?: number;
  results_added?: number | null;
  results_changed?: number | null;
};
type Cycle = {
  id: string | number;
  status: string;
  trigger_kind?: string;
  started_at?: string;
  finished_at?: string | null;
  duration_ms?: number;
  summary?: {
    checked?: number;
    updated?: number;
    errors?: number;
    skipped?: number;
    deferred?: number;
    excluded?: number;
    results_added?: number | null;
    results_changed?: number | null;
    by_grade?: GradeCycleSummary[];
  };
  items?: CycleItem[];
};
type HistoryRun = {
  id: string | number;
  trigger_kind: string;
  status: string;
  started_at: string;
  finished_at?: string | null;
  error?: string | null;
  error_details?: string | null;
  counts?: Record<string, number>;
};
type NotificationSettings = {
  daily_summary_enabled: boolean;
  daily_summary_hour: number;
  last_delivery?: null | {
    cycle_id?: string | number;
    status: 'pending' | 'claimed' | 'sent' | 'uncertain' | 'rejected';
    created_at?: string;
  };
};
type SourcePreflight = {
  source_id: string | number;
  mode: SyncMode;
  check: {
    status: string;
    successful_tabs?: number;
    failed_tabs?: number;
    skipped_tabs?: number;
    message?: string;
    tabs?: Array<{
      sheet_id?: string | number;
      subject?: string;
      status: string;
      error_code?: string;
      error?: string;
      error_details?: string;
      counts?: unknown;
    }>;
  };
};

const modeLabels: Record<SyncMode, string> = {
  auto: 'Автоматически',
  manual: 'Вручную',
  deferred: 'Отложен',
  excluded: 'Исключён',
};
const resultLabels: Record<string, string> = {
  success: 'Успешно',
  partial: 'Частично',
  partial_error: 'Частично успешно',
  critical: 'Критическая ошибка',
  critical_error: 'Критическая ошибка',
  error: 'Ошибка',
  empty: 'Нет источников',
  no_sources: 'Нет источников',
  skipped: 'Пропущен',
  deferred: 'Отложен',
  excluded: 'Исключён',
  running: 'Выполняется',
};
const triggerLabels: Record<string, string> = {
  scheduled: 'По расписанию',
  cron: 'По расписанию',
  manual: 'Вручную',
  admin: 'Вручную',
};
const text = (value: unknown) =>
  typeof value === 'string'
    ? value
    : value == null
      ? ''
      : JSON.stringify(value, null, 2);
const diagnosticValue = (value: unknown) =>
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean'
    ? `${value}`
    : value == null
      ? ''
      : (JSON.stringify(value) ?? '');
const date = (value?: string | null) =>
  value
    ? new Date(value).toLocaleString('ru-RU', {
        dateStyle: 'medium',
        timeStyle: 'short',
      })
    : '—';
const sheetUrl = (source: Source) =>
  `https://docs.google.com/spreadsheets/d/${encodeURIComponent(source.spreadsheet_id)}/edit${source.sheet_id == null ? '' : `#gid=${encodeURIComponent(String(source.sheet_id))}`}`;

function parseDiagnostic(value?: string | null) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}
function DiagnosticDetails({ value }: { value?: string | null }) {
  const parsed = parseDiagnostic(value);
  if (!parsed) return value ? <pre>{value}</pre> : null;
  const kindLabels: Record<string, string> = {
    work_match: 'Не удалось однозначно сопоставить работу',
    ambiguous_work: 'Найдено несколько подходящих работ',
    missing_student: 'Не найден ученик',
    student_match: 'Не удалось сопоставить ученика',
    schema: 'Изменилась структура журнала',
  };
  const labels: Record<string, string> = {
    rows: 'Строки',
    columns: 'Столбцы',
    cells: 'Ячейки',
    missing_headers: 'Отсутствующие заголовки',
  };
  const incoming =
    parsed.incoming && typeof parsed.incoming === 'object'
      ? (parsed.incoming as Record<string, unknown>)
      : null;
  const candidates = Array.isArray(parsed.candidates)
    ? (parsed.candidates as Array<Record<string, unknown>>)
    : [];
  return (
    <div className="jcm-diagnostic">
      <p>
        <strong>
          {kindLabels[diagnosticValue(parsed.kind)] ||
            diagnosticValue(parsed.kind) ||
            'Диагностика'}
        </strong>
        {parsed.reason ? ` · ${diagnosticValue(parsed.reason)}` : ''}
      </p>
      {Object.entries(labels).map(([key, label]) =>
        Array.isArray(parsed[key]) && (parsed[key] as unknown[]).length ? (
          <p key={key}>
            <strong>{label}:</strong>{' '}
            {(parsed[key] as unknown[]).map(diagnosticValue).join(', ')}
          </p>
        ) : null,
      )}
      {incoming ? (
        <p>
          <strong>Входящая работа:</strong>{' '}
          {[incoming.title, incoming.date, incoming.column]
            .map(diagnosticValue)
            .filter(Boolean)
            .join(' · ')}
        </p>
      ) : null}
      {candidates.length ? (
        <div>
          <strong>
            Подходящие варианты ·{' '}
            {diagnosticValue(parsed.candidate_count ?? candidates.length)}
          </strong>
          <ul>
            {candidates.map((candidate, index) => (
              <li key={index}>
                {[candidate.title, candidate.date, candidate.column]
                  .map(diagnosticValue)
                  .filter(Boolean)
                  .join(' · ')}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {!parsed.kind && !parsed.reason && !incoming && !candidates.length ? (
        <pre>{value}</pre>
      ) : null}
    </div>
  );
}

export function JournalCycleManagement({
  api,
  sources,
  onSourcesChanged,
}: {
  api: ApiRequest;
  sources: Source[];
  onSourcesChanged: () => void;
}) {
  const [query, setQuery] = useState('');
  const [grade, setGrade] = useState('');
  const [mode, setMode] = useState('');
  const [health, setHealth] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [history, setHistory] = useState<Record<string, HistoryRun[]>>({});
  const [restored, setRestored] = useState<string[]>([]);
  const [preflight, setPreflight] = useState<SourcePreflight | null>(null);
  const [cycles, setCycles] = useState<Cycle[]>([]);
  const [cycleDetail, setCycleDetail] = useState<Cycle | null>(null);
  const [settings, setSettings] = useState<NotificationSettings>({
    daily_summary_enabled: false,
    daily_summary_hour: 19,
    last_delivery: null,
  });
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const loadCycles = async () => {
    try {
      const result = await api<Cycle>(
        '/api/admin/journals/cycles/latest?trigger_kind=scheduled',
      );
      setCycles(result?.id ? [result] : []);
    } catch {
      /* Older servers may not expose cycle history during rollout. */
    }
  };
  useEffect(() => {
    let active = true;
    void Promise.all([
      api<Cycle>('/api/admin/journals/cycles/latest?trigger_kind=scheduled')
        .then((value) => {
          if (active) setCycles(value?.id ? [value] : []);
        })
        .catch(() => undefined),
      api<NotificationSettings>('/api/admin/journals/notifications')
        .then((value) => {
          if (active)
            setSettings({
              daily_summary_enabled: Boolean(value.daily_summary_enabled),
              daily_summary_hour: value.daily_summary_hour ?? 19,
              last_delivery: value.last_delivery ?? null,
            });
        })
        .catch(() => undefined),
    ]);
    return () => {
      active = false;
    };
  }, [api]);

  const filtered = useMemo(
    () =>
      sources
        .filter((source) => {
          const actualMode =
            source.sync_mode ||
            (source.excluded_from_journals
              ? 'excluded'
              : source.auto_sync_enabled
                ? 'auto'
                : 'manual');
          const haystack =
            `${source.subject} ${source.sheet_title} ${source.spreadsheet_title} ${source.grade}`.toLocaleLowerCase(
              'ru',
            );
          return (
            (!query ||
              haystack.includes(query.trim().toLocaleLowerCase('ru'))) &&
            (!grade || String(source.grade) === grade) &&
            (!mode || actualMode === mode) &&
            (!health ||
              (health === 'error'
                ? actualMode !== 'deferred' &&
                  actualMode !== 'excluded' &&
                  Boolean(source.last_error || source.status === 'error')
                : actualMode === 'deferred' ||
                  actualMode === 'excluded' ||
                  (!source.last_error && source.status !== 'error')))
          );
        })
        .sort(
          (a, b) =>
            a.grade - b.grade ||
            a.spreadsheet_title.localeCompare(b.spreadsheet_title, 'ru') ||
            a.sheet_title.localeCompare(b.sheet_title, 'ru'),
        ),
    [sources, query, grade, mode, health],
  );
  const grades = [...new Set(sources.map((source) => source.grade))].sort(
    (a, b) => a - b,
  );
  const selectedVisible =
    filtered.length > 0 &&
    filtered.every((source) => selected.includes(String(source.id)));

  async function setSourceMode(ids: string[], nextMode: SyncMode) {
    if (!ids.length) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const resumeIds = ids.filter((id) =>
        sources.some(
          (source) =>
            String(source.id) === id && source.sync_mode === 'deferred',
        ),
      );
      const reasonPayload =
        nextMode === 'deferred' && reason.trim()
          ? { reason: reason.trim() }
          : {};
      if (ids.length === 1)
        await api('/api/admin/journals/source-settings', {
          method: 'POST',
          body: JSON.stringify({
            source_id: ids[0],
            mode: nextMode,
            ...reasonPayload,
          }),
        });
      else
        await api('/api/admin/journals/source-settings/bulk', {
          method: 'POST',
          body: JSON.stringify({
            source_ids: ids,
            mode: nextMode,
            ...reasonPayload,
          }),
        });
      setNotice(
        `Режим «${modeLabels[nextMode]}» установлен для ${ids.length} ${ids.length === 1 ? 'источника' : 'источников'}.`,
      );
      setSelected([]);
      setReason('');
      if (nextMode === 'auto' || nextMode === 'manual')
        setRestored((current) => [...new Set([...current, ...resumeIds])]);
      onSourcesChanged();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : 'Не удалось изменить режим источника.',
      );
    } finally {
      setBusy(false);
    }
  }
  async function loadHistory(source: Source) {
    const key = String(source.id);
    setExpanded(expanded === key ? null : key);
    if (history[key]) return;
    try {
      const result = await api<{ items?: HistoryRun[] }>(
        `/api/admin/journals/${encodeURIComponent(key)}/sync-history`,
      );
      setHistory((previous) => ({ ...previous, [key]: result.items || [] }));
    } catch (e) {
      setError(
        e instanceof Error ? e.message : 'Не удалось загрузить историю.',
      );
    }
  }
  async function checkSource(source: Source) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      setPreflight(
        await api<SourcePreflight>('/api/admin/journals/source-preflight', {
          method: 'POST',
          body: JSON.stringify({ source_id: source.id }),
        }),
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : 'Не удалось проверить структуру вкладки.',
      );
    } finally {
      setBusy(false);
    }
  }
  async function updateSource(source: Source) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await api<{
        status?: string;
        message?: string;
        error?: string;
      }>('/api/admin/journals/source-refresh', {
        method: 'POST',
        body: JSON.stringify({ source_id: source.id }),
      });
      if (result.status === 'deferred')
        setNotice(
          'Источник отложен. Синхронизация не запускалась, предыдущие данные сохранены.',
        );
      else if (['error', 'critical'].includes(result.status || ''))
        setError(
          result.message ||
            result.error ||
            'Обновление завершилось ошибкой. Предыдущие данные сохранены.',
        );
      else if (result.status === 'partial')
        setNotice(
          'Обновление завершено частично. Проверьте диагностику; предыдущие данные сохранены при ошибках.',
        );
      else setNotice('Обновление завершено.');
      onSourcesChanged();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : 'Не удалось запустить обновление вкладки.',
      );
    } finally {
      setBusy(false);
    }
  }
  async function openCycle(cycle: Cycle) {
    try {
      setCycleDetail(
        await api<Cycle>(
          `/api/admin/journals/cycles/${encodeURIComponent(String(cycle.id))}`,
        ),
      );
    } catch {
      setCycleDetail(cycle);
    }
  }
  async function saveSummarySettings() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api('/api/admin/journals/notifications', {
        method: 'PATCH',
        body: JSON.stringify({
          daily_summary_enabled: settings.daily_summary_enabled,
          daily_summary_hour: settings.daily_summary_hour,
        }),
      });
      setNotice('Настройки сводки сохранены.');
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : 'Не удалось сохранить настройки сводки.',
      );
    } finally {
      setBusy(false);
    }
  }

  const latest = cycles[0];
  const summary = latest?.summary;
  return (
    <section
      className="admin-panel journal-cycle-management"
      aria-labelledby="journal-cycle-title"
    >
      <header className="jcm-header">
        <div>
          <h2 id="journal-cycle-title">Источники и циклы синхронизации</h2>
          <p>
            Управление вкладками Google Sheets, историей и диагностикой
            обновлений.
          </p>
        </div>
        <button
          type="button"
          className="admin-button admin-button--quiet"
          disabled={busy}
          onClick={() => {
            void loadCycles();
            onSourcesChanged();
          }}
        >
          <RefreshCw size={15} /> Обновить данные
        </button>
      </header>
      <section
        className="jcm-cycle-summary"
        aria-label="Последний цикл синхронизации"
      >
        <div className="jcm-summary-head">
          <h3>Последний цикл</h3>
          {latest ? (
            <button
              className="admin-link"
              type="button"
              onClick={() => void openCycle(latest)}
            >
              Открыть подробности
            </button>
          ) : null}
        </div>
        {latest ? (
          <>
            <p>
              <strong>{resultLabels[latest.status] || latest.status}</strong> ·{' '}
              {date(latest.started_at)}
              {latest.finished_at ? ` – ${date(latest.finished_at)}` : ''}
              {latest.duration_ms != null
                ? ` · ${(latest.duration_ms / 1000).toFixed(1)} сек.`
                : ''}
            </p>
            <div className="jcm-summary-counts">
              <span>
                Проверено <b>{summary?.checked ?? '—'}</b>
              </span>
              <span>
                Обновлено <b>{summary?.updated ?? '—'}</b>
              </span>
              <span>
                Ошибки <b>{summary?.errors ?? '—'}</b>
              </span>
              <span>
                Пропущено <b>{summary?.skipped ?? '—'}</b>
              </span>
              <span>
                Отложено <b>{summary?.deferred ?? '—'}</b>
              </span>
              <span>
                Исключено <b>{summary?.excluded ?? '—'}</b>
              </span>
              {summary?.results_added != null ? (
                <span>
                  Новые результаты <b>{summary.results_added}</b>
                </span>
              ) : null}
              {summary?.results_changed != null ? (
                <span>
                  Изменённые результаты <b>{summary.results_changed}</b>
                </span>
              ) : null}
            </div>
            {summary?.by_grade?.length ? (
              <details className="jcm-grade-results">
                <summary>Итоги по классам</summary>
                <div>
                  {summary.by_grade
                    .slice()
                    .sort((a, b) => Number(a.grade) - Number(b.grade))
                    .map((item) => (
                      <p key={item.grade}>
                        <strong>{item.grade} класс</strong> · проверено{' '}
                        {item.checked ?? '—'} · обновлено {item.updated ?? '—'}{' '}
                        · ошибок {item.errors ?? '—'} · пропущено{' '}
                        {item.skipped ?? '—'}
                        {item.deferred != null
                          ? ` · отложено ${item.deferred}`
                          : ''}
                        {item.excluded != null
                          ? ` · исключено ${item.excluded}`
                          : ''}
                      </p>
                    ))}
                </div>
              </details>
            ) : null}
          </>
        ) : (
          <p className="jcm-muted">
            История циклов пока недоступна или ещё не запускалась.
          </p>
        )}
      </section>
      {cycles.length > 1 ? (
        <details className="jcm-cycle-history">
          <summary>История циклов · {cycles.length}</summary>
          <ul>
            {cycles.slice(1).map((cycle) => (
              <li key={cycle.id}>
                <span>
                  {date(cycle.started_at)} ·{' '}
                  {resultLabels[cycle.status] || cycle.status}
                </span>
                <button
                  type="button"
                  className="admin-link"
                  onClick={() => void openCycle(cycle)}
                >
                  Подробности
                </button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <section
        className="jcm-notifications"
        aria-labelledby="jcm-notifications-title"
      >
        <div>
          <h3 id="jcm-notifications-title">Сводка Google Sheets</h3>
          <p>Ежедневный отчёт администратору о состоянии синхронизации.</p>
          {settings.last_delivery ? (
            <small
              className={`jcm-delivery jcm-delivery--${settings.last_delivery.status}`}
            >
              Последняя доставка ·{' '}
              {
                {
                  pending: 'ожидает отправки',
                  claimed: 'отправляется',
                  sent: 'отправлена',
                  uncertain: 'не подтверждена',
                  rejected: 'отклонена Telegram',
                }[settings.last_delivery.status]
              }
              {settings.last_delivery.created_at
                ? ` · ${date(settings.last_delivery.created_at)}`
                : ''}
            </small>
          ) : null}
        </div>
        <label className="jcm-switch">
          <input
            type="checkbox"
            checked={settings.daily_summary_enabled}
            onChange={(event) =>
              setSettings((current) => ({
                ...current,
                daily_summary_enabled: event.target.checked,
              }))
            }
          />
          <span>Отправлять сводку</span>
        </label>
        <label>
          Время по Москве
          <select
            value={settings.daily_summary_hour}
            onChange={(event) =>
              setSettings((current) => ({
                ...current,
                daily_summary_hour: Number(event.target.value),
              }))
            }
          >
            {Array.from({ length: 15 }, (_, index) => index + 8).map((hour) => (
              <option key={hour} value={hour}>
                {String(hour).padStart(2, '0')}:00
              </option>
            ))}
          </select>
        </label>
        <button
          className="admin-button admin-button--quiet"
          type="button"
          disabled={busy}
          onClick={() => void saveSummarySettings()}
        >
          <Settings2 size={15} /> Сохранить
        </button>
      </section>
      {notice ? <output className="jcm-notice">{notice}</output> : null}
      {error ? (
        <p className="jcm-error" role="alert">
          <AlertTriangle size={15} /> {error}
        </p>
      ) : null}
      <div className="jcm-list-heading">
        <div>
          <h3>
            Все источники <span>{filtered.length}</span>
          </h3>
          <p>
            Отложенные источники сохраняют уже импортированные оценки и не
            считаются ошибкой цикла.
          </p>
        </div>
      </div>
      <div className="jcm-filters">
        <label>
          Поиск
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Класс, предмет или таблица"
          />
        </label>
        <label>
          Класс
          <select
            value={grade}
            onChange={(event) => setGrade(event.target.value)}
          >
            <option value="">Все классы</option>
            {grades.map((item) => (
              <option key={item} value={item}>
                {item} класс
              </option>
            ))}
          </select>
        </label>
        <label>
          Режим
          <select
            value={mode}
            onChange={(event) => setMode(event.target.value)}
          >
            <option value="">Все режимы</option>
            {Object.entries(modeLabels).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Состояние
          <select
            value={health}
            onChange={(event) => setHealth(event.target.value)}
          >
            <option value="">Любое состояние</option>
            <option value="error">С ошибками</option>
            <option value="ok">Без ошибок</option>
          </select>
        </label>
      </div>
      <div className="jcm-bulk">
        <label>
          <input
            type="checkbox"
            checked={selectedVisible}
            onChange={(event) =>
              setSelected((current) =>
                event.target.checked
                  ? [
                      ...new Set([
                        ...current,
                        ...filtered.map((item) => String(item.id)),
                      ]),
                    ]
                  : current.filter(
                      (id) => !filtered.some((item) => String(item.id) === id),
                    ),
              )
            }
          />{' '}
          Выбрать показанные
        </label>
        <span>Выбрано: {selected.length}</span>
        <label className="jcm-reason">
          Причина откладывания · необязательно
          <input
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="Например: ждём исправления структуры"
          />
        </label>
        <div className="jcm-mode-actions">
          {(['auto', 'manual', 'deferred', 'excluded'] as SyncMode[]).map(
            (next) => (
              <button
                key={next}
                type="button"
                className="admin-button admin-button--quiet"
                disabled={busy || !selected.length}
                onClick={() => void setSourceMode(selected, next)}
              >
                {modeLabels[next]}
              </button>
            ),
          )}
        </div>
      </div>

      <section
        className="jcm-table-wrap"
        aria-label="Источники Google Sheets"
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users can scroll the source table.
        tabIndex={0}
      >
        <table className="jcm-table">
          <caption className="sr-only">
            Управление режимами и результатами синхронизации
          </caption>
          <thead>
            <tr>
              <th scope="col">Класс / предмет</th>
              <th scope="col">Режим</th>
              <th scope="col">Состояние</th>
              <th scope="col">Последнее успешное обновление</th>
              <th scope="col">Действия</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((source) => {
              const key = String(source.id);
              const currentMode =
                source.sync_mode ||
                (source.excluded_from_journals
                  ? 'excluded'
                  : source.auto_sync_enabled
                    ? 'auto'
                    : 'manual');
              const hasError =
                currentMode !== 'deferred' &&
                currentMode !== 'excluded' &&
                Boolean(source.last_error || source.status === 'error');
              return (
                <Fragment key={key}>
                  <tr
                    className={
                      currentMode === 'deferred'
                        ? 'is-deferred'
                        : hasError
                          ? 'is-error'
                          : ''
                    }
                  >
                    <th scope="row">
                      <strong>
                        {source.grade} класс ·{' '}
                        {source.subject || source.sheet_title}
                      </strong>
                      <small>
                        {source.spreadsheet_title}
                        {currentMode === 'deferred' && source.deferred_reason
                          ? ` · Причина: ${source.deferred_reason}`
                          : ''}
                      </small>
                      {currentMode === 'deferred' ? (
                        <small>
                          Данные не обновляются · с {date(source.deferred_at)}
                          {source.deferred_by ? ` · ${source.deferred_by}` : ''}
                        </small>
                      ) : null}
                    </th>
                    <td>
                      <span className={`jcm-mode jcm-mode--${currentMode}`}>
                        {modeLabels[currentMode]}
                      </span>
                    </td>
                    <td>
                      {hasError ? (
                        <span className="jcm-status-error">
                          <AlertTriangle size={14} />{' '}
                          {source.last_error || 'Есть ошибка'}
                        </span>
                      ) : (
                        <span className="jcm-status-ok">
                          {source.status === 'refreshing'
                            ? 'Обновляется'
                            : currentMode === 'deferred'
                              ? 'Приостановлен'
                              : 'Работает'}
                        </span>
                      )}
                    </td>
                    <td>{date(source.last_synced_at)}</td>
                    <td>
                      <div className="jcm-row-actions">
                        <button
                          type="button"
                          className="admin-link"
                          onClick={() => void loadHistory(source)}
                        >
                          <History size={14} /> История
                        </button>
                        <a
                          className="admin-link"
                          href={sheetUrl(source)}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <ExternalLink size={14} /> Таблица
                        </a>
                        {currentMode === 'manual' ? (
                          <button
                            type="button"
                            className="admin-link"
                            disabled={busy}
                            onClick={() => void updateSource(source)}
                          >
                            <RefreshCw size={14} /> Обновить
                          </button>
                        ) : null}
                        <label className="sr-only" htmlFor={`jcm-mode-${key}`}>
                          Режим для {source.subject || source.sheet_title}
                        </label>
                        <select
                          id={`jcm-mode-${key}`}
                          value={currentMode}
                          disabled={busy}
                          onChange={(event) => {
                            if (event.target.value === 'deferred')
                              setSelected([key]);
                            else
                              void setSourceMode(
                                [key],
                                event.target.value as SyncMode,
                              );
                          }}
                        >
                          <option value="auto">Автоматически</option>
                          <option value="manual">Вручную</option>
                          <option value="deferred">Отложен</option>
                          <option value="excluded">Исключён</option>
                        </select>
                        <input
                          aria-label={`Выбрать ${source.subject || source.sheet_title}`}
                          type="checkbox"
                          checked={selected.includes(key)}
                          onChange={(event) =>
                            setSelected((current) =>
                              event.target.checked
                                ? [...current, key]
                                : current.filter((id) => id !== key),
                            )
                          }
                        />
                      </div>
                      {currentMode === 'deferred' ? (
                        <div className="jcm-resume-actions">
                          <span>
                            Чтобы возобновить: выберите автоматический или
                            ручной режим.
                          </span>
                        </div>
                      ) : null}
                      {restored.includes(key) ? (
                        <div className="jcm-resume-actions">
                          <button
                            type="button"
                            className="admin-link"
                            disabled={busy}
                            onClick={() => void checkSource(source)}
                          >
                            Проверить структуру
                          </button>
                        </div>
                      ) : null}
                    </td>
                  </tr>
                  {preflight && String(preflight.source_id) === key ? (
                    <tr>
                      <td colSpan={5}>
                        <div className="jcm-preflight">
                          <strong>
                            Предварительная проверка ·{' '}
                            {preflight.check.status === 'success'
                              ? 'структура подходит'
                              : preflight.check.status === 'partial'
                                ? 'проверка завершилась частично'
                                : preflight.check.status === 'error'
                                  ? 'найдена ошибка'
                                  : preflight.check.status}
                          </strong>
                          <span>
                            Вкладок проверено:{' '}
                            {preflight.check.successful_tabs ?? 0} успешно ·
                            ошибок: {preflight.check.failed_tabs ?? 0} ·
                            пропущено: {preflight.check.skipped_tabs ?? 0}
                          </span>
                          {preflight.check.message ? (
                            <span>{preflight.check.message}</span>
                          ) : null}
                          {preflight.check.tabs?.map((tab, index) => (
                            <details key={`${tab.sheet_id || index}`}>
                              <summary>
                                {tab.subject || 'Вкладка'} ·{' '}
                                {resultLabels[tab.status] || tab.status}
                              </summary>
                              {tab.error ? <p>{tab.error}</p> : null}
                              {tab.error_details ? (
                                <DiagnosticDetails value={tab.error_details} />
                              ) : null}
                            </details>
                          ))}
                          <button
                            type="button"
                            className="admin-button admin-button--primary"
                            disabled={
                              busy ||
                              ['error', 'critical', 'empty'].includes(
                                preflight.check.status,
                              )
                            }
                            onClick={() => void updateSource(source)}
                          >
                            Запустить обновление
                          </button>
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </section>
      {!filtered.length ? (
        <p className="jcm-muted">Источники не найдены по заданным фильтрам.</p>
      ) : null}
      {filtered
        .filter((source) => expanded === String(source.id))
        .map((source) => (
          <section className="jcm-history-panel" key={`history-${source.id}`}>
            <h4>{source.subject || source.sheet_title} · история обновлений</h4>
            {source.last_error ? (
              <details open={Boolean(source.last_error_details)}>
                <summary>
                  <AlertTriangle size={14} />{' '}
                  {source.last_error_code || 'Ошибка источника'}
                </summary>
                <p>{source.last_error}</p>
                <DiagnosticDetails value={source.last_error_details} />
              </details>
            ) : null}
            {(history[String(source.id)] || []).map((run) => (
              <details key={run.id}>
                <summary>
                  {date(run.started_at)} ·{' '}
                  {resultLabels[run.status] || run.status}
                </summary>
                <p>
                  Запуск: {triggerLabels[run.trigger_kind] || run.trigger_kind}
                  {run.finished_at
                    ? ` · завершён ${date(run.finished_at)}`
                    : ''}
                </p>
                {run.error ? (
                  <p className="jcm-status-error">{run.error}</p>
                ) : null}
                <DiagnosticDetails value={run.error_details} />
                <pre>{text(run.counts)}</pre>
              </details>
            ))}
            {history[String(source.id)]?.length === 0 ? (
              <p className="jcm-muted">История обновлений пуста.</p>
            ) : null}
            <button
              type="button"
              className="admin-link"
              onClick={() => setExpanded(null)}
            >
              Скрыть историю
            </button>
          </section>
        ))}
      {cycleDetail ? (
        <dialog open className="jcm-dialog" aria-labelledby="jcm-dialog-title">
          <div className="jcm-dialog-head">
            <h3 id="jcm-dialog-title">Цикл · {date(cycleDetail.started_at)}</h3>
            <button
              type="button"
              className="admin-button admin-button--quiet"
              onClick={() => setCycleDetail(null)}
            >
              Закрыть
            </button>
          </div>
          <p>
            {resultLabels[cycleDetail.status] || cycleDetail.status} · проверено{' '}
            {cycleDetail.summary?.checked ?? '—'} · обновлено{' '}
            {cycleDetail.summary?.updated ?? '—'} · ошибок{' '}
            {cycleDetail.summary?.errors ?? '—'}
          </p>
          <div className="jcm-cycle-items">
            {(cycleDetail.items || []).map((item, index) => (
              <details key={`${item.source_id}:${index}`}>
                <summary>
                  {item.grade ? `${item.grade} класс · ` : ''}
                  {item.subject || item.sheet_title || item.source_id} ·{' '}
                  {resultLabels[item.status || ''] ||
                    item.status ||
                    'Результат недоступен'}
                </summary>
                {item.code ? <p>Код результата: {item.code}</p> : null}
                <p>
                  Последнее успешное обновление · {date(item.last_synced_at)}
                  {item.previous_data_preserved
                    ? ' · прежние данные сохранены'
                    : ''}
                </p>
                {item.diagnostics ? <pre>{text(item.diagnostics)}</pre> : null}
              </details>
            ))}
          </div>
        </dialog>
      ) : null}
    </section>
  );
}
