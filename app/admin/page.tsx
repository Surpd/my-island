/* oxlint-disable */
'use client';

import { ArrowLeft } from 'lucide-react';
import { adminReturnPath, adminTodayReturnPath, adminViewKey, useAdminRouteScroll } from '@/components/admin-route-view';
import { ArchitectureCheck } from '../../components/architecture-check';
import { selectSchoolAdminSession } from '../../components/admin-session';
import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react';
import dynamic from 'next/dynamic';
import {
  AlertTriangle,
  BarChart3,
  BookOpen,
  ClipboardList,
  CalendarDays,
  ChevronRight,
  Home,
  LogOut,
  Pin,
  RefreshCw,
  Search,
  Server,
  Settings,
  ShieldCheck,
  GraduationCap,
  UserRoundCog,
  Menu,
  X,
} from 'lucide-react';
import { AccessAdmin } from '@/components/access-admin';
import { SchoolDirectoryAdmin } from '@/components/school-directory-admin';
import { TeacherDirectoryAdmin } from '@/components/teacher-directory-admin';
import { AdminJournals } from '@/components/admin-journals';
import { AdminClassroom } from '@/components/admin-classroom';
import { AdminToday, OperationalRecord } from '@/components/admin-today';
import { TodayViewsProvider } from '@/components/admin-today-context';
import { GoogleConnectionCard } from '@/components/google-connection-card';
import { MiniappPreview } from '@/components/miniapp-preview';
import { MobilePublishedSchedule } from '@/components/mobile-published-schedule';
import { CampusRoleSwitch, useTelegramBack, type CampusRole } from '@/components/campus-controls';
import { useTelegramLayout } from '../telegram-layout';
import '../admin-integration.css';
import '../admin-today.css';

const ScheduleConstructor = dynamic(
  () => import('@/components/schedule-constructor').then((module) => module.ScheduleConstructor),
  { ssr: false },
);
const AdminAnalytics = dynamic(() => import('@/components/admin-analytics').then(module => module.AdminAnalytics));

type RecordValue = Record<string, any>;
type Session = { id: string | number; role: string; roles?: string[]; identity_id?: string | number | null };
type ApiError = Error & { status?: number; details?: unknown };

const runtimeEnv =
  (import.meta as ImportMeta & { env?: Record<string, string | boolean> }).env || {};
const isLocalBuild = runtimeEnv.DEV === true || runtimeEnv.MODE === 'development';
const API_BASE = String(
  runtimeEnv.VITE_API_BASE_URL ||
    (isLocalBuild ? 'http://127.0.0.1:8000' : ''),
).replace(/\/$/, '');
const schoolMode = runtimeEnv.VITE_SCHOOL_DIRECTORY_MODE === 'school';
const dataSourceLabel = String(runtimeEnv.VITE_DATA_SOURCE_LABEL || (runtimeEnv.VITE_SCHOOL_DIRECTORY_MODE === 'school' ? 'Школьная база My Island' : 'My Island'));

const nav = [
  { href: '/admin', label: 'Сегодня', icon: Home },
  { href: '/admin/schedule/constructor', label: 'Расписание', icon: CalendarDays },
  { href: '/admin/people', label: 'Ученики и группы', icon: GraduationCap },
  { href: '/admin/journals', label: 'Журналы и оценки', icon: BookOpen },
  { href: '/admin/classroom', label: 'Задания и материалы', icon: ClipboardList },
  { href: '/admin/analytics', label: 'Аналитика', icon: BarChart3 },
  { href: '/admin/teachers', label: 'Преподаватели', icon: UserRoundCog },
  { href: '/admin/preview', label: 'Предпросмотр', icon: Search },
  { href: '/admin/settings/access', label: 'Пользователи и доступ', icon: ShieldCheck },
  { href: '/admin/settings', label: 'Настройки', icon: Settings },
];
function navigationSection(path: string) {
  if (path.startsWith('/admin/schedule/')) return '/admin/schedule/constructor';
  if (path.startsWith('/admin/operations/')) return '/admin';
  if (path === '/admin/system') return '/admin/settings';
  return nav.find(item => path === item.href || (item.href !== '/admin' && path.startsWith(item.href + '/')))?.href;
}

function localDevAuth() {
  if (typeof window === 'undefined') return null;
  if (schoolMode) return null;
  const query = new URLSearchParams(window.location.search);
  return ['localhost', '127.0.0.1'].includes(window.location.hostname) && query.get('role') === 'admin' ? 'admin:1' : null;
}

function routeFromLocation() {
  if (typeof window === 'undefined') return '/admin';
  const hash = window.location.hash.slice(1);
  const hashRoute = hash.startsWith('/admin');
  const current = hashRoute ? hash.split('?')[0] : window.location.pathname.replace(/\/$/, '');
  if (!hashRoute && current !== '/admin' && !current.startsWith('/admin/')) return '/admin';
  let route = current || '/admin';
  if (route === '/admin/schedule') route = '/admin/schedule/constructor';
  if (/^\/admin\/(groups(?:\/|$)|people\/(?!groups$))/.test(route)) route = '/admin/people';
  if (/^\/admin\/(sources|reconciliation|audit|issues|candidates)(?:\/|$)/.test(route)) route = '/admin';
  if (route !== current) {
    const query = hashRoute ? hash.slice(current.length) : window.location.search;
    window.history.replaceState(null, '', hashRoute ? `${window.location.pathname}${window.location.search}#${route}${query}` : `${route}${query}`);
  }
  return route === '/admin' || route.startsWith('/admin/') ? route : '/admin';
}

function routeQuery() {
  if (typeof window === 'undefined') return new URLSearchParams();
  const hashRoute = window.location.hash.replace(/^#/, '');
  const query = hashRoute.startsWith('/admin')
    ? (hashRoute.includes('?') ? hashRoute.slice(hashRoute.indexOf('?') + 1) : '')
    : window.location.search.slice(1);
  return new URLSearchParams(query);
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  if (!API_BASE) {
    throw new Error('Для production-сборки My Island не настроен адрес API.');
  }
  const headers = new Headers(init?.headers);
  const dev = localDevAuth();
  if (dev) headers.set('X-Dev-Auth', dev);
  if (typeof window !== 'undefined') {
    const signed = window.Telegram?.WebApp?.initData || window.sessionStorage.getItem('my_island_telegram_init_data');
    if (signed) { headers.set('X-Telegram-Init-Data', signed); window.sessionStorage.setItem('my_island_telegram_init_data', signed); }
  }
  if (typeof window !== 'undefined') {
    const schoolSession = window.sessionStorage.getItem('my_island_school_admin_session');
    const browserSession = window.sessionStorage.getItem('my_island_admin_session');
    const schoolAdminSession = selectSchoolAdminSession(path, browserSession, schoolSession);
    if (schoolAdminSession) headers.set('X-School-Admin-Session', schoolAdminSession);
    // The API's auth resolver accepts browser sessions through the existing
    // X-Dev-Auth transport using the explicit browser: prefix. Keeping the
    // transport aligned here makes hosted Sites work even when third-party
    // cookies are unavailable.
    if (browserSession) { headers.set('X-Dev-Auth', `browser:${browserSession}`); headers.delete('X-Telegram-Init-Data'); }
  }
  if (init?.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  let response: Response;
  const method = (init?.method || 'GET').toUpperCase();
  for (let attempt = 0; ; attempt++) {
  try {
    response = await fetch(`${API_BASE}${path}`, { ...init, headers, credentials: 'include' });
  } catch (cause) {
    if (init?.signal?.aborted) throw cause;
    if (attempt === 0 && method === 'GET' && (typeof navigator === 'undefined' || navigator.onLine)) {
      await new Promise((resolve) => setTimeout(resolve, 350));
      if (init?.signal?.aborted) throw cause;
      continue;
    }
    const networkState = typeof navigator !== 'undefined' && !navigator.onLine
      ? 'Нет подключения к сети. Проверьте соединение и повторите попытку.'
      : 'Сервер временно не ответил. Попробуйте ещё раз позже.';
    const error = new Error(networkState) as ApiError;
    error.cause = cause;
    throw error;
  }
  break;
  }
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const details = body.detail ?? body.error;
    const raw = typeof details === 'object' && details !== null
      ? String((details as Record<string, unknown>).message || `Request failed: ${response.status}`)
      : String(details || `Request failed: ${response.status}`);
    const message = raw === 'Production requests must include Telegram initData'
      ? 'Сессия администратора не передалась в браузер. Получите новый код и войдите снова.'
      : raw === 'Admin browser session is invalid or expired'
        ? 'Сессия администратора истекла. Получите новый код и войдите снова.'
        : raw === 'School administrator session is invalid or expired'
          ? 'Доступ к расписанию не подтвердился. Перепроверьте текущий вход: новый код потребуется только если истекла и сессия администратора.'
        : raw.startsWith('Request failed:')
          ? `Не удалось выполнить запрос (${response.status}).`
          : raw;
    const error = new Error(message) as ApiError;
    error.status = response.status;
    error.details = details;
    throw error;
  }
  return body as T;
}

const diagnosticStorage = 'my_island_codex_read_session';
type AdminApi = <T>(path: string, init?: RequestInit) => Promise<T>;

async function diagnosticFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}/api/diagnostics${path}`, { ...init, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(typeof (data as Record<string, unknown>)?.detail === 'string' ? String((data as Record<string, unknown>).detail) : 'Диагностический запрос недоступен.') as ApiError;
    error.status = response.status;
    throw error;
  }
  return data as T;
}

function diagnosticHeaders() {
  return { Authorization: `Bearer ${window.sessionStorage.getItem(diagnosticStorage) || ''}` };
}

async function diagnosticApi<T>(path: string, init?: RequestInit): Promise<T> {
  if (!path.startsWith('/api/admin/') || (init?.method || 'GET').toUpperCase() !== 'GET') {
    throw new Error('Диагностический режим: доступно только чтение.');
  }
  try {
    return await diagnosticFetch<T>(`/view/${path.slice('/api/admin/'.length)}`, { signal: init?.signal, headers: diagnosticHeaders() });
  } catch (error) {
    if ([401, 404].includes((error as ApiError).status || 0)) {
      // Check a 404 from a legitimate view before deciding the session expired.
      try { await diagnosticFetch('/session', { headers: diagnosticHeaders() }); }
      catch (sessionError) {
        if ([401, 404].includes((sessionError as ApiError).status || 0)) {
          window.sessionStorage.removeItem(diagnosticStorage); location.replace('/admin/diagnostics');
        }
      }
    }
    throw error;
  }
}

function DiagnosticLogin({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: SyntheticEvent) => {
    event.preventDefault();
    if (!key || /[^!-~]/.test(key)) { setError('Введите ключ без пробелов или непечатаемых символов.'); return; }
    setBusy(true); setError('');
    try {
      const result = await diagnosticFetch<{ token: string }>('/exchange', {
        method: 'POST', headers: { 'X-My-Island-Diagnostic-Key': key },
      });
      window.sessionStorage.setItem(diagnosticStorage, result.token);
      setKey(''); onLoggedIn();
    } catch (cause) { setKey(''); setError(friendlyError(cause)); }
    finally { setBusy(false); }
  };
  return <main className="admin-login"><section className="admin-login-card">
    <p className="admin-eyebrow">MY ISLAND / CODEX</p><h1>Диагностический вход</h1>
    <p>Только просмотр. Имена учеников, оценки и ссылки на исходные таблицы скрыты.</p>
    <form onSubmit={submit}><label>Диагностический ключ<input type="password" aria-invalid={Boolean(error)} aria-describedby={error ? 'diagnostic-error' : undefined} autoComplete="off" spellCheck={false}
      value={key} onChange={event => setKey(event.target.value)} /></label>
      {error && <p id="diagnostic-error" role="alert">{error}</p>}
      <button className="admin-button admin-button--primary" disabled={busy || !key}>Войти для диагностики</button>
    </form><a href="/admin">Обычный вход администратора</a>
  </section></main>;
}

async function schoolApi<T>(path: string, init?: RequestInit): Promise<T> {
  const schoolPath = path.replace(/^\/api\/admin\/(groups|people|identities|memberships|teacher-assignments|school-structure)(?=\/|\?|$)/, '/api/admin/school/$1');
  const headers = new Headers(init?.headers);
  const token = typeof window !== 'undefined'
    ? selectSchoolAdminSession(schoolPath, window.sessionStorage.getItem('my_island_admin_session'),
      window.sessionStorage.getItem('my_island_school_admin_session'))
    : null;
  if (token) headers.set('X-School-Admin-Session', token);
  if (init?.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${API_BASE}${schoolPath}`, { ...init, headers, credentials: 'omit' });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const error = new Error(String((typeof body.detail === 'object' && body.detail !== null ? (body.detail as Record<string, unknown>).message : body.detail) || `Запрос к школьной базе завершился ошибкой (${response.status}).`)) as ApiError;
    error.status = response.status;
    throw error;
  }
  return body as T;
}

function display(value: unknown, fallback = '—') {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function formatDate(value: unknown) {
  if (!value) return '—';
  const parsed = new Date(String(value).slice(0, 10) + 'T12:00:00');
  return Number.isNaN(parsed.valueOf()) ? String(value) : parsed.toLocaleDateString('ru-RU');
}

const ruLabels: Record<string, string> = {
  active: 'активен', applied: 'применено', approved: 'подтверждено', attention: 'внимание',
  base_class: 'базовый класс', canonical: 'основная', clean: 'нет проблем', configured: 'настроена',
  class: 'класс', exam_track: 'экзаменационный профиль',
  conflict: 'конфликт', confirmed: 'подтверждено', CREATE: 'создать', DEACTIVATE: 'деактивировать',
  error: 'ошибка', failed: 'ошибка', healthy: 'исправно', identity_conflict: 'конфликт личности',
  instructional: 'учебная', linked: 'привязан', local: 'локальная', local_sqlite: 'локальная SQLite',
  no: 'нет', 'no account': 'нет аккаунта', not_run: 'не запускался', ok: 'исправно', open: 'открыто',
  pending: 'ожидает', postgres: 'Postgres', PROTECTED: 'защищено', ready_for_review: 'готово к проверке',
  revoked: 'отозвано', student: 'ученик', teacher: 'учитель', unlinked: 'не привязан', UNRESOLVED: 'не решено',
  WRONG_GROUP: 'не та группа', STALE: 'устарело', KEEP: 'оставить', current: 'актуально', attention_required: 'требует внимания',
  official_import: 'официальный импорт', admin_override: 'ручное изменение', spreadsheet: 'таблица', classroom: 'Классрум',
  subject_group: 'учебная группа', instructional_group: 'учебная группа', selection_fact: 'экзамен / профиль',
  multiple_active_base_classes: 'несколько активных базовых классов', read_only: 'только просмотр',
  google_sheet: 'Google Таблица', official_school_data: 'официальные школьные данные',
  manual_review: 'ручная проверка', non_boolean_selection: 'неоднозначный выбор', base_split: 'разделение базового класса',
  ambiguous_teacher_headers: 'неоднозначные заголовки учителей', students_without_base_class: 'ученики без базового класса',
  teacher_assignment_unresolved: 'неразрешённое назначение учителя', person: 'человек', group: 'группа', membership: 'членство',
  create: 'создать', update: 'обновить', end: 'завершить', map: 'сопоставить', configuration_missing: 'не настроено',
  reauthorization_required: 'нужна повторная авторизация', connected: 'подключено', instructional_group_list: 'списки учебных групп',
  base_class_list: 'списки базовых классов', exam_profile_list: 'списки экзаменов и профилей', other: 'другой источник',
};

function statusLabel(value: unknown) {
  const text = display(value);
  return ruLabels[text] || text;
}

function friendlyError(error: unknown) {
  if (error instanceof Error) {
    if (error.message === 'Admin login code is invalid, expired, or already used') return 'Код недействителен, истёк или уже использован. Получите новый код в Telegram.';
    return error.message;
  }
  return display(error);
}

function Status({ value, tone }: { value: unknown; tone?: 'good' | 'warn' | 'bad' | 'neutral' }) {
  const raw = display(value);
  const text = statusLabel(value);
  return <span className={`admin-status admin-status--${tone || (['healthy', 'ok', 'applied', 'current', 'подключено'].includes(raw) ? 'good' : ['attention', 'pending', 'open', 'PROTECTED'].includes(raw) ? 'warn' : raw === 'error' || raw === 'failed' ? 'bad' : 'neutral')}`}>{text}</span>;
}

function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return <div className="admin-error" role="alert"><AlertTriangle size={17} /><div><strong>Не удалось загрузить раздел</strong><p>{friendlyError(error)}</p></div>{onRetry && <button className="admin-button admin-button--quiet" onClick={onRetry}>Повторить</button>}</div>;
}

function Loading() {
  return <div className="admin-loading" role="status"><RefreshCw size={17} className="admin-spin" /> Загружаем раздел…</div>;
}

function currentAdminViewKey() { return adminViewKey(routeFromLocation(), routeQuery().toString()); }

function useRoute(account: string) {
  const [route, setRoute] = useState({ path: '/admin', search: '' });
  const previousToday = useRef({ account, href: '/admin' });
  const saveScroll = useAdminRouteScroll(route.path, route.search, account, currentAdminViewKey);
  useEffect(() => {
    const update = () => {
      const path = routeFromLocation();
      const search = routeQuery().toString();
      if (previousToday.current.account !== account) previousToday.current = { account, href: '/admin' };
      if (path === '/admin') {
        const day = new URLSearchParams(search).get('day');
        previousToday.current.href = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? '/admin?day=' + day : '/admin';
      }
      setRoute(previous => previous.path === path && previous.search === search ? previous : { path, search });
    };
    update();
    window.addEventListener('popstate', update);
    window.addEventListener('hashchange', update);
    window.addEventListener('my-island:admin-view-changed', update);
    return () => {
      window.removeEventListener('popstate', update);
      window.removeEventListener('hashchange', update);
      window.removeEventListener('my-island:admin-view-changed', update);
    };
  }, [account]);
  const navigate = (href: string, state: Record<string, unknown> = {}) => {
    if ((window as Window & { __scheduleDraftDirty?: boolean }).__scheduleDraftDirty && !window.confirm('Черновик ещё не сохранён на сервере. Всё равно уйти со страницы?')) return;
    const current = routeFromLocation();
    const today = previousToday.current.account === account ? previousToday.current.href : '/admin';
    const target = href === '/admin' && current !== '/admin' ? today
      : href === '/admin/analytics' && current === '/admin' ? href + '?' + new URLSearchParams({return_to: today}) : href;
    const todayReturn = current === '/admin' && adminTodayReturnPath(new URLSearchParams(target.split('?')[1]).get('return_to'));
    const widget = todayReturn ? new URLSearchParams(todayReturn.split('?')[1]).get('return_widget') : null;
    saveScroll(currentAdminViewKey(), widget || undefined);
    window.history.pushState(state, '', '/admin' + window.location.search + '#' + target);
    window.scrollTo({ top: 0, behavior: 'instant' });
    window.dispatchEvent(new PopStateEvent('popstate'));
  };
  return { ...route, navigate };
}

function Login({ onLoggedIn, notice }: { onLoggedIn: (session: Session) => void; notice?: string }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await api<{ user: Session; browser_session_token?: string }>('/api/admin/auth/exchange', { method: 'POST', body: JSON.stringify({ code }) });
      if (result.browser_session_token) window.sessionStorage.setItem('my_island_admin_session', result.browser_session_token);
      onLoggedIn(result.user);
    } catch (nextError) {
      setError(friendlyError(nextError) || 'Код не принят');
    } finally {
      setBusy(false);
    }
  };
  return <main className="admin-login"><div className="admin-login-card"><p className="admin-login-brand">My Island<span>.</span></p><span className="admin-data-source">{dataSourceLabel}</span><h1>Вход в панель администратора</h1><p>Получите одноразовый код в Telegram-боте школы и введите его здесь.</p>{notice && <p className="admin-session-notice" role="status">{notice}</p>}<form onSubmit={submit}><label>Одноразовый код<input name="code" aria-invalid={Boolean(error)} aria-describedby={error ? 'login-code-error' : undefined} autoComplete="one-time-code" spellCheck={false} autoCapitalize="none" value={code} onChange={(event) => setCode(event.target.value)} placeholder="Вставьте код" /></label>{error && <div id="login-code-error" role="alert" className="admin-form-error">{error}</div>}<button className="admin-button admin-button--primary" disabled={busy || !code.trim()}>{busy ? 'Проверяем…' : 'Войти безопасно'}</button></form><small>Для входа ученика или преподавателя откройте My Island через Telegram.</small></div></main>;
}

function Sidebar({ path, navigate, onLogout, diagnostic = false }: { path: string; navigate: (href: string) => void; onLogout: () => void; diagnostic?: boolean }) {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const menuRef = useRef<HTMLDialogElement>(null);
  const compactRoute = path === '/admin/schedule/constructor' || path === '/admin/journals';
  const collapsed = compactRoute && !pinned && !hovered;
  const selected = navigationSection(path);
  const sections = diagnostic ? nav.filter(item => item.href !== '/admin/settings/access' && item.href !== '/admin/analytics') : nav;
  const mobileNavigate = (href: string) => {
    const previousURL = window.location.href;
    navigate(href);
    if (window.location.href !== previousURL || window.location.hash.slice(1) === href) menuRef.current?.close();
  };
  return <aside className={`admin-console-sidebar ${compactRoute ? 'constructor-sidebar' : ''} ${collapsed ? 'is-collapsed' : ''} ${pinned ? 'is-pinned' : ''}`} onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
    <div className="admin-console-brand"><div className="admin-logo admin-logo--small" aria-hidden="true">MI</div><div><strong>My Island<span className="campus-wordmark-dot" aria-hidden="true">.</span></strong><small>Школьное пространство</small><small className="admin-data-source">{dataSourceLabel}</small></div>{compactRoute ? <button className="constructor-sidebar-pin" aria-label={pinned ? 'Открепить меню' : 'Закрепить меню'} title={pinned ? 'Открепить меню' : 'Закрепить меню'} onClick={() => setPinned((value) => !value)}><Pin size={15} /></button> : null}</div>
    <button className="campus-mobile-menu-button" aria-label="Все разделы" aria-haspopup="dialog" onClick={() => menuRef.current?.showModal()}><Menu size={20} /><span>Все разделы</span></button>
    <nav aria-label="Основные разделы">{sections.map((item) => { const Icon = item.icon; return <button key={item.href} title={item.label} aria-label={item.label} aria-current={selected === item.href ? 'page' : undefined} className={selected === item.href ? 'is-active' : ''} onClick={() => navigate(item.href)}><Icon size={18} /><span>{item.label}</span>{selected === item.href && <ChevronRight size={14} />}</button>; })}</nav>
    <div className="admin-console-sidebar__footer"><span>{diagnostic ? 'Codex · чтение' : 'Администратор'}</span><button onClick={onLogout}><LogOut size={16} /> Выйти</button></div>
    <dialog ref={menuRef} className="campus-mobile-menu" aria-labelledby="campus-menu-title"><div className="campus-menu-heading"><div><h2 id="campus-menu-title">Разделы школы</h2><p>{dataSourceLabel}</p></div><button aria-label="Закрыть меню" onClick={() => menuRef.current?.close()}><X size={22} /></button></div><nav aria-label="Все разделы школы"><section><h3>Основные разделы</h3>{sections.map((item) => { const Icon = item.icon; return <button key={item.href} aria-current={selected === item.href ? 'page' : undefined} onClick={() => mobileNavigate(item.href)}><Icon size={19} /><span>{item.label}</span><ChevronRight size={15} /></button>; })}</section></nav><button className="campus-menu-logout" onClick={onLogout}><LogOut size={18} /> Выйти</button></dialog>
  </aside>;
}

function Header({ path, children, diagnostic }: { path: string; children?: ReactNode; diagnostic?: boolean }) {
  const section = navigationSection(path);
  const title = diagnostic && path === '/admin' ? 'Рабочий стол завуча' : nav.find(item => item.href === section)?.label || 'Панель администратора';
  return <header className="admin-console-header">
    <div><h1>{title}</h1></div>
    {children}
  </header>;
}

function Overview({ navigate, request = api }: { navigate: (href: string) => void; request?: AdminApi }) {
  const [state, setState] = useState<{ loading: boolean; error?: unknown; overview?: RecordValue; schedule?: RecordValue; scheduleDrafts?: RecordValue[] }>({ loading: true });
  const today = new Date();
  const monday = new Date(today);
  monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  const weekStart = `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, '0')}-${String(monday.getDate()).padStart(2, '0')}`;
  const load = () => {
    setState({ loading: true });
    Promise.allSettled([
      request<RecordValue>('/api/admin/overview'),
      request<RecordValue>(`/api/admin/schedule/overview?week_start=${weekStart}`),
      request<{ items: RecordValue[] }>(request === api && localDevAuth()
        ? '/api/admin/schedule/experiments' : '/api/admin/schedule/experiments/school'),
    ]).then(([overview, schedule, drafts]) => {
      if (overview.status === 'rejected') {
        setState({ loading: false, error: overview.reason });
        return;
      }
      setState({ loading: false, overview: overview.value, schedule: schedule.status === 'fulfilled' ? schedule.value : undefined,
        scheduleDrafts: drafts.status === 'fulfilled' ? drafts.value.items : undefined });
    });
  };
  useEffect(load, []);
  if (state.loading) return <Loading />;
  if (state.error) return <ErrorState error={state.error} onRetry={load} />;
  const overview = state.overview || {};
  const currentDraft = state.scheduleDrafts?.find(item => item.week_start === weekStart && !item.archived_at);
  const publishedWeek = state.schedule?.effective_week?.week_start;
  const publishedVersion = state.schedule?.canonical?.version_id;
  const publication = publishedWeek ? `Отдельная неделя с ${formatDate(publishedWeek)}` : publishedVersion
    ? 'Основной шаблон' : state.schedule ? 'Нет опубликованной недели' : 'Сведения временно недоступны';
  return <div className="campus-dashboard">
    <div className="school-day-line"><time dateTime={today.toLocaleDateString('sv-SE')}>{today.toLocaleDateString('ru-RU', {weekday:'long',day:'numeric',month:'long',year:'numeric'})}</time><button className="admin-button admin-button--quiet" onClick={load}><RefreshCw size={15} /> Обновить</button></div>
    <div className="school-day-layout">
      <section className="campus-schedule-summary">
        <div className="school-week-heading"><CalendarDays size={24} aria-hidden="true"/><div><h2>Расписание школы</h2><p>Неделя с {monday.toLocaleDateString('ru-RU', {day:'numeric',month:'long'})}</p></div></div>
        <dl className="school-week-records"><div><dt>Опубликовано</dt><dd>{publication}</dd></div><div><dt>Черновик недели</dt><dd>{currentDraft ? currentDraft.name : state.scheduleDrafts ? 'Нет' : 'Сведения временно недоступны'}</dd></div></dl>
        <div className="school-week-actions"><button className="admin-button admin-button--primary" onClick={() => navigate(currentDraft
          ? `/admin/schedule/constructor?draft=${encodeURIComponent(currentDraft.id)}` : '/admin/schedule/constructor')}>Открыть расписание <ChevronRight size={16}/></button>
          {(publishedWeek || publishedVersion) && <button className="admin-link" onClick={() => navigate(`/admin/schedule/published?week_start=${weekStart}`)}>Опубликованная версия</button>}</div>
      </section>
      <section className="campus-directory"><h2>Школьный справочник</h2><div>{[
        { label: 'учеников', value: overview.canonical_students, href: '/admin/people?kind=student' },
        { label: 'преподавателей', value: overview.canonical_teachers, href: '/admin/teachers' },
        { label: 'групп', value: overview.groups, href: '/admin/people' },
      ].map(item => <button key={item.href} onClick={() => navigate(item.href)}><strong>{display(item.value)}</strong><span>{item.label}</span><ChevronRight size={16} aria-hidden="true"/></button>)}</div>
      <button className="admin-link" onClick={() => navigate('/admin/people')}>Состав школы <ChevronRight size={15}/></button></section>
    </div>
  </div>;
}

function System({ request = api, navigate, diagnostic = false }: { request?: AdminApi; navigate: (href: string) => void; diagnostic?: boolean }) {
  const [state, setState] = useState<{ loading: boolean; error?: unknown; data?: RecordValue }>({ loading: true });
  const load = () => {
    setState({ loading: true });
    request<RecordValue>('/api/admin/system').then(data => setState({ loading: false, data })).catch(error => setState({ loading: false, error }));
  };
  useEffect(load, []);
  if (state.loading) return <Loading />;
  if (state.error) return <ErrorState error={state.error} onRetry={load} />;
  const data = state.data || {};
  return <div className="admin-stack admin-connections">
    {diagnostic ? <section className="admin-panel" aria-labelledby="diagnostic-google-heading">
      <h2 id="diagnostic-google-heading">Подключения Google</h2>
      <p>Данные о подключениях и учётных записях скрыты в диагностическом режиме.</p>
    </section> : <GoogleConnectionCard api={request} apiOrigin={API_BASE} />}
    {!diagnostic && <section className="access-entry"><div><h2>Пользователи и доступ</h2><p>Заявки, аккаунты и администраторы.</p></div><button className="admin-button" aria-label="Открыть пользователей и доступ" onClick={() => navigate('/admin/settings/access')}>Открыть <ChevronRight size={15}/></button></section>}
    <section className="admin-panel"><div className="admin-panel__heading"><h2>Backend и школьная база</h2><button className="admin-button admin-button--quiet" onClick={load}><RefreshCw size={15} /> Обновить</button></div>
      <dl className="admin-definition-list"><dt>Backend</dt><dd><Status value="healthy"/> доступен</dd><dt>Школьная база</dt><dd>{data.settings?.database_configured == null ? 'Нет сведений' : data.settings.database_configured ? 'Подключена' : 'Локальный режим'}</dd><dt>Состояние схемы</dt><dd>{data.health?.schema_status ? <Status value={data.health.schema_status}/> : 'Нет сведений'}</dd></dl>
    </section>
  </div>;
}

function ResponsiveSchedule({ request = api, diagnostic = false, returnTo, navigate }: {
  request?: AdminApi; diagnostic?: boolean; returnTo?: string | null; navigate?: (href: string) => void;
} = {}) {
  const [mobile, setMobile] = useState<boolean | null>(null);
  const [editor, setEditor] = useState(() => {
    const query = routeQuery();
    return query.get('editor') !== '0' || query.has('draft');
  });
  useEffect(() => {
    const media = window.matchMedia('(max-width: 740px)');
    const update = () => setMobile(media.matches); update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  const origin = returnTo && navigate ? {
    label: returnTo.startsWith('/admin/operations/') ? 'К записи расписания' : returnTo.startsWith('/admin/analytics') ? 'К отчёту' : 'Назад',
    onClick: () => navigate(returnTo),
  } : undefined;
  if (mobile === null) return <Loading />;
  return (
    <div className={mobile ? 'admin-stack responsive-schedule responsive-schedule--mobile' : 'responsive-schedule'}>
      {origin && <button type="button" className="admin-back constructor-origin-back" onClick={origin.onClick}>
        <ArrowLeft size={15} /> {origin.label}
      </button>}
      <button hidden={!mobile || diagnostic} className="admin-button admin-button--quiet" onClick={() => setEditor((value) => !value)}>
        {editor ? 'Просмотр опубликованного расписания' : 'Открыть редактор и разбор проблем'}
      </button>
      <div hidden={mobile && !editor}>
        <ScheduleConstructor api={request} diagnostic={diagnostic} origin={origin} />
      </div>
      {mobile && !editor ? <MobilePublishedSchedule api={request} /> : null}
    </div>
  );
}

function AppContent({ path, search, navigate, session, diagnostic = false }: {
  path: string; search: string; navigate: (href: string) => void; session: Session | null; diagnostic?: boolean;
}) {
  const request = diagnostic ? diagnosticApi : api;
  const query = new URLSearchParams(search);
  if (isLocalBuild && !diagnostic && localDevAuth() && path === '/admin/architecture-check'
      && runtimeEnv.VITE_ARCHITECTURE_CHECK === 'true') {
    return <ArchitectureCheck request={api} />;
  }
  const directoryRequest = diagnostic ? diagnosticApi : schoolMode ? schoolApi : api;
  const directorySchoolMode = diagnostic || schoolMode;
  if (diagnostic && path === '/admin/schedule/published') return <ResponsiveSchedule request={request} diagnostic />;

  if (path === '/admin/preview') return <MiniappPreview key={`${routeQuery().get('identity_id') || ''}:${routeQuery().get('kind') || ''}`} api={request} sourceLabel={dataSourceLabel} initialIdentity={diagnostic ? '' : routeQuery().get('identity_id') || ''} initialKind={routeQuery().get('kind') || 'student'} initialDay={routeQuery().get('day') || ''} localAdmin={!diagnostic && Boolean(localDevAuth())} />;
  if (path === '/admin/teachers') return <TeacherDirectoryAdmin live={!diagnostic} connectionLabel={dataSourceLabel} api={directoryRequest} analyticsApi={request} schoolMode={directorySchoolMode} navigate={navigate} />;
  if (path === '/admin/people' || path === '/admin/people/groups') return <SchoolDirectoryAdmin live={!diagnostic} connectionLabel={dataSourceLabel} api={directoryRequest} section="groups" initialView={routeQuery().get('kind') === 'student' ? 'students' : 'board'} navigate={navigate} schoolMode={directorySchoolMode} initialGroupId={routeQuery().get('group_id') || undefined} />;
  if (path === '/admin/schedule/published') return <MobilePublishedSchedule key={search} api={request}
    initialWeekStart={query.get('week_start') || undefined} initialDay={query.get('day') || undefined}
    initialBlock={query.get('block') || undefined} initialEdition={query.get('edition') || undefined}
    returnTo={query.get('return_to') || undefined} navigate={navigate} />;
  if (path === '/admin/schedule/constructor') return <ResponsiveSchedule key={search} request={request} diagnostic={diagnostic}
    returnTo={adminReturnPath(query.get('return_to'))} navigate={navigate} />;
  if (path === '/admin/schedule') return <ResponsiveSchedule request={request} diagnostic={diagnostic} />;
  if (path === '/admin/journals') return <AdminJournals api={request} apiOrigin={API_BASE} readOnly={diagnostic}
    sourceId={diagnostic ? undefined : query.get('source_id') || undefined} group={query.get('group_marker') || undefined}
    assessmentId={query.get('assessment_id') || undefined} rowId={query.get('row_id') || undefined}
    returnTo={query.get('return_to') || undefined} navigate={navigate} />;
  if (path === '/admin/classroom') return <AdminClassroom key={search} api={request} diagnostic={diagnostic} initialView={query.get('view')} initialIdentityId={query.get('identity_id')} />;
  if (!diagnostic && path === '/admin/analytics') return <AdminAnalytics request={request} navigate={navigate} search={search} />;
  if (!diagnostic && path === '/admin/operations/day') return <OperationalRecord api={request} navigate={navigate} search={search} />;
  if (path === '/admin/settings/access' && !diagnostic) return <AccessAdmin api={request} initialIdentityId={routeQuery().get('identity_id') || undefined} />;
  if (path === '/admin/settings') return <System request={request} navigate={navigate} diagnostic={diagnostic} />;
  if (path === '/admin/system') return <System request={request} navigate={navigate} diagnostic={diagnostic} />;
  if (diagnostic) return <Overview navigate={navigate} request={request} />;
  return <AdminToday api={request} navigate={navigate} search={search}
    isTeacher={Boolean(session?.roles?.includes('teacher'))} identityId={session?.identity_id != null ? String(session.identity_id) : null} />;
}

export default function AdminPage({ embeddedSession, onRoleChange }: { embeddedSession?: Session; onRoleChange?: (role: CampusRole) => void } = {}) {
  useTelegramLayout();
  const [loginNotice,setLoginNotice] = useState('');
  const [session, setSession] = useState<Session | null>(embeddedSession || null);
  const routeAccount = session ? String(session.id) + ':' + (session.identity_id ?? '') : '';
  const { path, search, navigate } = useRoute(routeAccount);
  const [checking, setChecking] = useState(true);
  const [diagnostic, setDiagnostic] = useState(false);
  const [diagnosticEntry, setDiagnosticEntry] = useState(false);
  const [diagnosticLogoutError, setDiagnosticLogoutError] = useState(false);
  const [connectionError, setConnectionError] = useState<unknown>(null);
  useEffect(() => {
    if (embeddedSession) { setSession(embeddedSession); setChecking(false); return; }
    let active = true;
    const check = async () => {
      if (routeFromLocation() === '/admin/diagnostics') {
        if (active) { setDiagnosticEntry(true); setChecking(false); }
        return;
      }
      if (window.sessionStorage.getItem(diagnosticStorage)) {
        try {
          await diagnosticFetch('/session', { headers: diagnosticHeaders() });
          if (active) { setDiagnostic(true); setChecking(false); }
        } catch {
          if (active) { window.sessionStorage.removeItem(diagnosticStorage); location.replace('/admin/diagnostics'); }
        }
        return;
      }
      // Direct Telegram launches may hydrate before the SDK script arrives.
      if (!localDevAuth() && !window.sessionStorage.getItem('my_island_admin_session')) {
        const deadline = Date.now() + 3000;
        while (!window.Telegram?.WebApp && Date.now() < deadline && active) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!active) return;
      try { const result = await api<{ user: Session }>('/api/admin/auth/session'); if (active) { setConnectionError(null); setSession(result.user); } }
      catch (error) { if (active) { const status = (error as ApiError).status; if (status === 401 || status === 403) {
        setSession(null);
        setLoginNotice(status === 403 ? 'У этой учётной записи нет доступа к администрированию.' : window.sessionStorage.getItem('my_island_admin_session') ? 'Сессия истекла. Получите новый код для входа.' : '');
      } else setConnectionError(error); } }
      finally { if (active) setChecking(false); }
    };
    void check(); return () => { active = false; };
  }, [embeddedSession]);
  const appReturn = new URLSearchParams(search).get('return_to');
  const onAdminReturn = adminReturnPath(appReturn) || '/admin';
  useTelegramBack(path !== '/admin' || new URLSearchParams(search).get('workspace') === 'edit', () => navigate(onAdminReturn));
  const switchRole = (role: CampusRole) => {
    if (!session?.roles?.includes(role)) return;
    if (onRoleChange) { onRoleChange(role); return; }
    window.location.assign(`/?role=${encodeURIComponent(role)}`);
  };
  const logout = async () => {
    if (diagnostic) {
      setDiagnosticLogoutError(false);
      try { await diagnosticFetch('/logout', { method: 'POST', headers: diagnosticHeaders() }); }
      catch (error) {
        if (![401, 404].includes((error as ApiError).status || 0)) { setDiagnosticLogoutError(true); return; }
      }
      window.sessionStorage.removeItem(diagnosticStorage); location.replace('/admin/diagnostics'); return;
    }
    await api('/api/admin/auth/logout', { method: 'POST' }).catch(() => undefined); window.sessionStorage.removeItem('my_island_admin_session'); window.sessionStorage.removeItem('my_island_telegram_init_data'); setSession(null); };
  if (checking) return <main className="admin-login"><Loading /></main>;
  if (connectionError) return <main className="admin-login"><div className="admin-login-card"><span className="admin-data-source">{dataSourceLabel}</span><ErrorState error={connectionError} onRetry={() => window.location.reload()} /></div></main>;
  if (diagnosticEntry && !diagnostic) return <DiagnosticLogin onLoggedIn={() => {
    setDiagnostic(true); setDiagnosticEntry(false); navigate('/admin');
  }} />;
  if (!session && !diagnostic) return <Login onLoggedIn={setSession} notice={loginNotice} />;
  const schedule = path.startsWith('/admin/schedule');
  const roleSwitch = session && !diagnostic ? <CampusRoleSwitch roles={session.roles || [session.role]} value="admin" onChange={switchRole}/> : null;
  return <div className={`admin-console campus-shell admin-workspace ${schedule ? 'admin-console--schedule' : ''} ${path === '/admin/schedule/constructor' ? 'admin-console--constructor' : ''} ${path === '/admin/journals' ? 'admin-console--journals' : ''}`}>
    <a className="admin-skip-link" href="#admin-content" onClick={event => { event.preventDefault(); document.getElementById('admin-content')?.focus(); }}>Перейти к содержимому</a>
    <Sidebar path={path} navigate={navigate} diagnostic={diagnostic} onLogout={() => void logout()} />
    <main id="admin-content" tabIndex={-1} className="admin-console-main">
      {schedule ? <div className="admin-role-toolbar">{roleSwitch}</div> : <Header path={path} diagnostic={diagnostic}>{roleSwitch}</Header>}
      {diagnostic && <p role="status" className="admin-panel">Диагностика Codex · только чтение. Личные данные и внешние ссылки скрыты. Пустой список может означать ограничение доступа.</p>}
      {diagnosticLogoutError && <p role="alert">Сервер не подтвердил выход. Повторите выход; сессия также истечёт автоматически.</p>}
      <TodayViewsProvider key={diagnostic ? 'diagnostic' : routeAccount}>
        <AppContent path={path} search={search} navigate={navigate} session={embeddedSession || session} diagnostic={diagnostic} />
      </TodayViewsProvider>
    </main>
  </div>;
}


