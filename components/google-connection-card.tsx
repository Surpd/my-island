'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, LoaderCircle, RefreshCw, ShieldCheck } from 'lucide-react';

type ApiRequest = <T>(path: string, init?: RequestInit) => Promise<T>;
type GoogleStatusName = 'diagnostic_only' | 'connected' | 'reauthorization_required' | 'configuration_missing' | 'temporary_error' | 'insufficient_permissions' | 'spreadsheet_access_denied';
type GoogleStatus = {
  status: GoogleStatusName;
  account_email?: string | null;
  reconnect_available: boolean;
  message: string;
};

const labels: Record<GoogleStatusName, string> = {
  diagnostic_only: 'Проверка подключения скрыта',
  connected: 'Подключено и проверено',
  reauthorization_required: 'Требуется переподключение',
  configuration_missing: 'Не настроена OAuth-конфигурация',
  temporary_error: 'Временная ошибка Google API',
  insufficient_permissions: 'Недостаточно разрешений',
  spreadsheet_access_denied: 'Нет доступа к журналу',
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Не удалось проверить подключение Google.';
}

function ClassroomConnectionCard({
  api,
  apiOrigin,
  showWhenConnected = true,
}: {
  api: ApiRequest;
  apiOrigin: string;
  showWhenConnected?: boolean;
}) {
  const [status, setStatus] = useState<GoogleStatus | null>(null);
  const [statusError, setStatusError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [reconnectError, setReconnectError] = useState('');
  const popupRef = useRef<Window | null>(null);
  const expectedApiOrigin = (() => {
    try { return new URL(apiOrigin).origin; }
    catch { return ''; }
  })();

  const loadStatus = useCallback(async () => {
    setStatusError('');
    try {
      const result = await api<GoogleStatus>('/api/admin/google/classroom/status');
      setStatus(result);
    } catch (error) {
      setStatusError(errorMessage(error));
    }
  }, [api]);

  useEffect(() => {
    let active = true;
    api<GoogleStatus>('/api/admin/google/classroom/status')
      .then((result) => { if (active) setStatus(result); })
      .catch((error: unknown) => { if (active) setStatusError(errorMessage(error)); });
    return () => { active = false; };
  }, [api]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const popup = popupRef.current;
      if (!popup || event.source !== popup || !expectedApiOrigin || event.origin !== expectedApiOrigin) return;
      const data = event.data as { type?: string; status?: string; message?: string } | null;
      if (data?.type !== 'my-island-google-oauth' || !['success', 'cancelled', 'error', 'classroom_error'].includes(data.status || '')) return;
      popupRef.current = null;
      setBusy(false);
      if (data.status === 'classroom_error') {
        setReconnectError(typeof data.message === 'string' ? data.message : 'Откройте окно Google, чтобы увидеть причину отказа.');
        return;
      }
      if (data.status === 'success') popup.close();
      setNotice(data.status === 'success' ? 'Classroom подключён. Проверяю доступ…' : data.status === 'cancelled' ? 'Подключение отменено. Текущие данные не изменены.' : 'Google не удалось подключить. Проверьте настройки и повторите попытку.');
      if (data.status === 'success') void loadStatus();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [expectedApiOrigin, loadStatus]);

  async function reconnect() {
    setBusy(true);
    setReconnectError('');
    setNotice('');
    const popup = window.open('about:blank', 'my-island-google-oauth', 'popup,width=560,height=720,resizable=yes,scrollbars=yes');
    popupRef.current = popup;
    try {
      const result = await api<{ authorization_url: string }>('/api/admin/google/reconnect?integration=classroom', { method: 'POST' });
      if (!popup) {
        setNotice('Всплывающее окно заблокировано. Продолжаю подключение в текущей вкладке.');
        window.location.assign(result.authorization_url);
        return;
      }
      popup.location.href = result.authorization_url;
      const popupWatcher = window.setInterval(() => {
        if (popupRef.current !== popup || popup.closed) window.clearInterval(popupWatcher);
        if (popupRef.current !== popup || !popup.closed) return;
        popupRef.current = null;
        setBusy(false);
        setNotice('Окно Google закрыто. Проверяю состояние подключения…');
        void loadStatus();
      }, 500);
    } catch (error) {
      popup?.close();
      popupRef.current = null;
      setBusy(false);
      setReconnectError(errorMessage(error));
    }
  }

  if (!showWhenConnected && status?.status === 'connected' && !statusError) return null;
  const variant = statusError || status?.status === 'temporary_error' ? 'is-error' : status?.status === 'connected' ? 'is-good' : ['diagnostic_only','configuration_missing'].includes(status?.status || '') ? 'is-muted' : 'is-warning';

  return <section className={`admin-panel google-connection-card ${variant}`} aria-live="polite">
    <div className="google-connection-icon">{status?.status === 'connected' ? <CheckCircle2 size={17} /> : status?.status === 'temporary_error' ? <RefreshCw size={17} /> : <ShieldCheck size={17} />}</div>
    <div className="google-connection-body">
      <div className="google-connection-title"><h2>Google Classroom</h2><span className="google-connection-status">{statusError ? 'Не удалось проверить' : status ? labels[status.status] : 'Проверяем подключение…'}</span></div>
      <p>{!statusError && (status?.message || 'Проверяем Google Classroom.')}</p>
      {status?.account_email ? <small>{status.account_email}</small> : null}
      {notice ? <small className="google-connection-notice">{notice}</small> : null}
      {statusError || reconnectError ? <small className="google-connection-error" role="alert">{reconnectError || statusError}</small> : null}
      <div className="google-connection-actions">
        {status?.reconnect_available ? <button className="admin-button admin-button--quiet" onClick={() => void reconnect()} disabled={busy}><ShieldCheck size={14} />{busy ? 'Ожидаем ответ Google…' : 'Переподключить Classroom'}</button> : null}
        <button className="admin-link" onClick={() => void loadStatus()} disabled={busy}><RefreshCw size={13} /> Проверить снова</button>
        {busy ? <LoaderCircle size={15} className="admin-spin" aria-label="Идёт подключение" /> : null}

      </div>
    </div>
  </section>;
}


type SheetsStatus = {
  status: string;
  auth_mode: string;
  account_email?: string;
  message: string;
  last_success_at?: string;
  sources: { spreadsheet_id: string; title: string; url: string; status: string; required_role?: string; sync_error_codes?: string[] }[];
};
const cycleStatusLabels: Record<string, string> = {
  success: 'Завершён успешно',
  partial: 'Завершён с ошибками',
  critical: 'Критический сбой',
  empty: 'Нет активных вкладок для обновления',
  running: 'Выполняется',
};

type LatestJournalCycle = { id: string | number; status: string; started_at?: string; finished_at?: string | null; duration_ms?: number; summary?: { checked?: number; updated?: number; errors?: number; skipped?: number; deferred?: number; excluded?: number } };

export function GoogleConnectionCard(props: {api: ApiRequest; apiOrigin: string; showWhenConnected?: boolean}) {
  const {api} = props;
  const [sheets, setSheets] = useState<SheetsStatus | null>(null);
  const [latestCycle, setLatestCycle] = useState<LatestJournalCycle | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const check = useCallback(async () => {
    setBusy(true);
    setError('');
    try { setSheets(await api<SheetsStatus>('/api/admin/google/sheets/status')); }
    catch { setError('Не удалось проверить Google Sheets.'); }
    finally { setBusy(false); }
  }, [api]);
  useEffect(() => {
    let active = true;
    api<SheetsStatus>('/api/admin/google/sheets/status')
      .then(result => { if (active) setSheets(result); })
      .catch(() => { if (active) setError('Не удалось проверить Google Sheets.'); });
    return () => { active = false; };
  }, [api]);
  useEffect(() => {
    let active = true;
    api<LatestJournalCycle>('/api/admin/journals/cycles/latest?trigger_kind=scheduled')
      .then(result => { if (active) setLatestCycle(result?.id ? result : null); })
      .catch(() => { if (active) setLatestCycle(null); });
    return () => { active = false; };
  }, [api]);
  const refresh = async () => {
    setBusy(true);
    try {
      await api('/api/admin/journals/refresh-all', {method:'POST'});
      setNotice('Обновление журналов запущено. Результаты доступны в разделе журналов.');
    } catch { setError('Не удалось запустить обновление журналов.'); }
    finally { setBusy(false); }
  };
  return <>
    <section className="admin-panel google-connection-card" aria-label="Google Sheets">
      <div className="google-connection-icon"><ShieldCheck size={17} aria-hidden="true" /></div>
      <div className="google-connection-body">
        <h2>Google Sheets</h2>
        <p>{sheets?.auth_mode === 'service_account' ? 'Service Account' : 'Пользовательский OAuth'}</p>
        <p>{error || sheets?.message || 'Проверяем источники…'}</p>
        {sheets?.account_email ? <small>{sheets.account_email}</small> : null}
        {sheets?.last_success_at ? <p>Последняя синхронизация журналов {new Date(sheets.last_success_at).toLocaleString('ru-RU')}</p> : null}
        <section className="google-journal-cycle" aria-label="Состояние последнего цикла журналов">
          <strong>Последний цикл синхронизации</strong>
          {latestCycle ? <><p>{cycleStatusLabels[latestCycle.status] ?? 'Статус уточняется'} · {latestCycle.started_at ? new Date(latestCycle.started_at).toLocaleString('ru-RU', {dateStyle:'medium',timeStyle:'short'}) : 'время не указано'}</p>
            <small>Проверено {latestCycle.summary?.checked ?? '—'} · обновлено {latestCycle.summary?.updated ?? '—'} · ошибок {latestCycle.summary?.errors ?? '—'} · отложено {latestCycle.summary?.deferred ?? '—'}</small></>
            : <p>{sheets ? `${sheets.sources.length} Google таблиц · цикл ещё не запускался или его данные недоступны.` : 'Загружаем состояние цикла…'}</p>}
        </section>
        <details><summary>Доступность источников</summary>
          {sheets?.sources.map(source => <p key={source.spreadsheet_id}>
            <a href={source.url} target="_blank" rel="noreferrer">{source.title}</a>
            {' · '}{source.status === 'available' ? 'Доступен' : source.status === 'access_denied' ? 'Нет доступа' : 'Ошибка проверки'}
            {source.status === 'access_denied' ? ' · нужен доступ аккаунту ' + sheets.account_email + (source.required_role === 'editor' ? ' — редактор' : ' — читатель') : null}
            {source.sync_error_codes?.length ? ' · последние данные сохранены, ошибка обновления: ' + source.sync_error_codes.join(', ') : null}
          </p>)}
        </details>
        {notice ? <output>{notice}</output> : null}
        <div className="google-connection-actions">
          <button className="admin-link" disabled={busy} onClick={() => void check()}>Проверить Sheets</button>
          <button className="admin-link" disabled={busy} onClick={() => void refresh()}>Обновить журналы</button>
        </div>
      </div>
    </section>
    <ClassroomConnectionCard {...props} />
  </>;
}
