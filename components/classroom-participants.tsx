'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Clock3,
  RotateCcw,
  Search,
  UserRound,
  X,
} from 'lucide-react';

type Role = 'student' | 'teacher';
type Candidate = {
  identity_id: string;
  display_name: string;
  reasons?: string[];
};
type Account = {
  google_user_id: string;
  display_name?: string;
  given_name?: string;
  family_name?: string;
  email?: string;
  roles: string[];
  courses: Array<{ id: string | number; title: string; role?: string }>;
  status: string;
  revision: number;
  linked_identity_id?: string | null;
  linked_display_name?: string | null;
  previous_identity_id?: string | null;
  candidates: Candidate[];
};
type Person = {
  identity_id: string;
  display_name: string;
  grade?: string | number | null;
  roles: string[];
};
type History = {
  id?: string | number;
  action?: string;
  created_at?: string;
  actor_name?: string;
  details?: {
    before_status?: string;
    status?: string;
    before_identity_id?: string | null;
    identity_id?: string | null;
    method?: string;
    revision?: number;
  };
};
type Props = {
  api: <T>(path: string, init?: RequestInit) => Promise<T>;
  diagnostic?: boolean;
  initialIdentityId?: string | null;
};
type PageResult = {
  items: Account[];
  total: number;
  counts?: Record<string, number>;
  courses?: Array<{ id: string | number; title: string }>;
};

const statusNames: Record<string, string> = {
  linked: 'Привязан',
  reliable: 'Надёжное предложение',
  probable: 'Вероятное совпадение',
  ambiguous: 'Несколько кандидатов',
  conflict: 'Конфликт',
  unknown: 'Не сопоставлен',
  technical: 'Технический',
  external: 'Посторонний',
  inactive: 'Неактуальный',
  deferred: 'Отложен',
  revoked: 'Связь отменена',
};
const statusOrder = [
  'reliable',
  'probable',
  'ambiguous',
  'conflict',
  'unknown',
  'linked',
  'deferred',
  'revoked',
  'technical',
  'external',
  'inactive',
];
const actionNames: Record<string, string> = {
  'classroom_account.link': 'Связал Google-аккаунт',
  'classroom_account.unlink': 'Отменил привязку',
  'classroom_account.technical': 'Отметил как технический',
  'classroom_account.external': 'Отметил как посторонний',
  'classroom_account.inactive': 'Отметил как неактуальный',
  'classroom_account.defer': 'Отложил решение',
  'classroom_account.restore': 'Восстановил привязку',
};

export function ClassroomParticipants({
  api,
  diagnostic = false,
  initialIdentityId,
}: Props) {
  const [identityId] = useState(
    () =>
      initialIdentityId ||
      (typeof window === 'undefined'
        ? ''
        : new URLSearchParams(window.location.search).get('identity_id') || ''),
  );
  const [role, setRole] = useState<Role>('student');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState(() =>
    Boolean(initialIdentityId) ||
    (typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).has('identity_id'))
      ? 'all'
      : 'attention',
  );
  const [courseId, setCourseId] = useState('');
  const [grade, setGrade] = useState('');
  const [page, setPage] = useState(0);
  const [data, setData] = useState<PageResult>({ items: [], total: 0 });
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [peopleQuery, setPeopleQuery] = useState<Record<string, string>>({});
  const [people, setPeople] = useState<Record<string, Person[]>>({});
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [history, setHistory] = useState<Record<string, History[]>>({});
  const [historyOpen, setHistoryOpen] = useState<string | null>(null);
  const peopleSearchTimers = useRef<Record<string, number>>({});
  const peopleSearchSequence = useRef<Record<string, number>>({});
  const changeFilter = <T,>(setValue: (value: T) => void, value: T) => {
    setPage(0);
    setSelected([]);
    setValue(value);
  };
  const changeRole = (nextRole: Role) => {
    Object.values(peopleSearchTimers.current).forEach((timer) =>
      window.clearTimeout(timer),
    );
    peopleSearchSequence.current = Object.fromEntries(
      Object.entries(peopleSearchSequence.current).map(([id, sequence]) => [
        id,
        sequence + 1,
      ]),
    );
    setPeople({});
    changeFilter(setRole, nextRole);
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({
        limit: '50',
        offset: String(page * 50),
        role,
      });
      if (query.trim()) params.set('q', query.trim());
      if (courseId) params.set('course_id', courseId);
      if (grade) params.set('grade', grade);
      if (identityId) params.set('identity_id', identityId);
      if (status !== 'all') params.set('status', status);
      const result = await api<PageResult>(
        `/api/admin/classroom/accounts?${params}`,
      );
      setData({ ...result, items: result.items || [] });
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось загрузить каталог участников.',
      );
    } finally {
      setLoading(false);
    }
  }, [api, courseId, grade, identityId, page, query, role, status]);

  useEffect(() => {
    // oxlint-disable-next-line react/react-compiler -- Refresh the account page when its query changes.
    void load();
  }, [load]);

  const visible = useMemo(
    () =>
      status === 'attention'
        ? data.items.filter((item) =>
            [
              'reliable',
              'probable',
              'ambiguous',
              'conflict',
              'unknown',
            ].includes(item.status),
          )
        : data.items,
    [data.items, status],
  );
  const toggle = (id: string) =>
    setSelected((value) =>
      value.includes(id) ? value.filter((x) => x !== id) : [...value, id],
    );
  const runDecisions = async (
    rows: Array<{
      google_user_id: string;
      expected_revision: number;
      action: string;
      identity_id?: string;
    }>,
  ) => {
    if (diagnostic || !rows.length) return;
    setWorking(true);
    setNotice('');
    setError('');
    try {
      await api('/api/admin/classroom/accounts/decisions', {
        method: 'POST',
        body: JSON.stringify({ items: rows }),
      });
      setSelected([]);
      setExpanded(null);
      setNotice(`Сохранено решений: ${rows.length}.`);
      await load();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось сохранить решения.',
      );
    } finally {
      setWorking(false);
    }
  };
  const confirmReliable = async () => {
    if (diagnostic) return;
    setWorking(true);
    setNotice('');
    setError('');
    try {
      const result = await api<{ updated?: number }>(
        '/api/admin/classroom/accounts/confirm-reliable',
        { method: 'POST', body: JSON.stringify({}) },
      );
      setNotice(
        `Подтверждено надёжных предложений: ${result.updated ?? 'готово'}.`,
      );
      setSelected([]);
      await load();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось подтвердить предложения.',
      );
    } finally {
      setWorking(false);
    }
  };
  const searchPeople = (accountId: string, value: string) => {
    setPeopleQuery((current) => ({ ...current, [accountId]: value }));
    peopleSearchSequence.current[accountId] =
      (peopleSearchSequence.current[accountId] || 0) + 1;
    const sequence = peopleSearchSequence.current[accountId];
    window.clearTimeout(peopleSearchTimers.current[accountId]);
    if (value.trim().length < 2) {
      setPeople((current) => ({ ...current, [accountId]: [] }));
      return;
    }
    peopleSearchTimers.current[accountId] = window.setTimeout(() => {
      void (async () => {
        try {
          const result = await api<{ items: Person[] }>(
            `/api/admin/classroom/accounts/people?q=${encodeURIComponent(value.trim())}&role=${role}`,
          );
          if (peopleSearchSequence.current[accountId] === sequence) {
            setPeople((current) => ({
              ...current,
              [accountId]: result.items || [],
            }));
          }
        } catch (cause) {
          if (peopleSearchSequence.current[accountId] === sequence) {
            setError(
              cause instanceof Error
                ? cause.message
                : 'Не удалось найти школьный профиль.',
            );
          }
        }
      })();
    }, 220);
  };
  const loadHistory = async (account: Account) => {
    const id = account.google_user_id;
    if (history[id]) {
      setHistoryOpen(historyOpen === id ? null : id);
      return;
    }
    try {
      const result = await api<{ items: History[] }>(
        `/api/admin/classroom/accounts/${encodeURIComponent(id)}/history`,
      );
      setHistory((current) => ({ ...current, [id]: result.items || [] }));
      setHistoryOpen(id);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось загрузить историю.',
      );
    }
  };
  const canLinkTo = (account: Account) =>
    chosen[account.google_user_id] ||
    (account.status === 'reliable' && account.candidates.length === 1
      ? account.candidates[0]?.identity_id
      : account.linked_identity_id || undefined);
  const act = (account: Account, action: string) =>
    runDecisions([
      {
        google_user_id: account.google_user_id,
        expected_revision: account.revision,
        action,
        ...(action === 'link' && canLinkTo(account)
          ? { identity_id: canLinkTo(account) }
          : {}),
      },
    ]);
  const selectedLinks = visible
    .filter((item) => selected.includes(item.google_user_id))
    .map((item) => ({
      item,
      identityId:
        chosen[item.google_user_id] ||
        (item.status === 'reliable' && item.candidates.length === 1
          ? item.candidates[0]?.identity_id
          : undefined),
    }))
    .filter(({ identityId }) => Boolean(identityId));
  const bulkSelected = () =>
    runDecisions(
      selectedLinks.map(({ item, identityId }) => ({
        google_user_id: item.google_user_id,
        expected_revision: item.revision,
        action: 'link',
        identity_id: identityId,
      })),
    );
  const counts = data.counts || {};
  const pageCount = Math.max(1, Math.ceil(data.total / 50));

  return (
    <section
      className="classroom-people"
      aria-label="Участники Google Classroom"
    >
      <header className="classroom-people-head">
        <div>
          <h2>Сопоставление участников</h2>
          <p>
            Проверяйте предложения и разбирайте исключения. Google-аккаунт
            связывается со школьным профилем, независимо от Telegram.
          </p>
        </div>
        <button
          className="admin-button admin-button--primary"
          type="button"
          disabled={working || diagnostic}
          onClick={() => void confirmReliable()}
        >
          <Check size={16} aria-hidden="true" /> Подтвердить все надёжные
        </button>
      </header>

      <section
        className="classroom-people-counts"
        aria-label="Состояния сопоставления"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Horizontal status strip needs keyboard scrolling.
        tabIndex={0}
      >
        <button
          type="button"
          className={status === 'attention' ? 'is-selected' : ''}
          onClick={() => changeFilter(setStatus, 'attention')}
        >
          <span>Требуют решения</span>
          <strong>
            {[
              'reliable',
              'probable',
              'ambiguous',
              'conflict',
              'unknown',
            ].reduce((sum, key) => sum + (counts[key] || 0), 0)}
          </strong>
        </button>
        {statusOrder.map((key) => (
          <button
            key={key}
            type="button"
            className={status === key ? 'is-selected' : ''}
            onClick={() =>
              changeFilter(setStatus, status === key ? 'attention' : key)
            }
          >
            <span>{statusNames[key]}</span>
            <strong>{counts[key] ?? '—'}</strong>
          </button>
        ))}
        <button
          type="button"
          className={status === 'all' ? 'is-selected' : ''}
          onClick={() => changeFilter(setStatus, 'all')}
        >
          <span>Все аккаунты</span>
          <strong>{data.total}</strong>
        </button>
      </section>

      <div className="classroom-people-controls">
        <fieldset className="classroom-role-switch">
          <legend className="sr-only">Роль участников</legend>
          <button
            type="button"
            className={role === 'student' ? 'is-active' : ''}
            aria-pressed={role === 'student'}
            onClick={() => changeRole('student')}
          >
            Ученики
          </button>
          <button
            type="button"
            className={role === 'teacher' ? 'is-active' : ''}
            aria-pressed={role === 'teacher'}
            onClick={() => changeRole('teacher')}
          >
            Преподаватели
          </button>
        </fieldset>
        <label className="classroom-search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(event) => changeFilter(setQuery, event.target.value)}
            placeholder="Google-имя, email или школьный профиль"
            aria-label="Поиск участника"
          />
        </label>
        <label className="classroom-select-label">
          Курс
          <select
            value={courseId}
            onChange={(event) => changeFilter(setCourseId, event.target.value)}
          >
            <option value="">Все курсы</option>
            {(data.courses || []).map((course) => (
              <option key={course.id} value={String(course.id)}>
                {course.title}
              </option>
            ))}
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </label>
        <label className="classroom-select-label">
          Класс
          <select
            value={grade}
            onChange={(event) => changeFilter(setGrade, event.target.value)}
          >
            <option value="">Все классы</option>
            {Array.from({ length: 11 }, (_, i) => String(i + 1)).map(
              (value) => (
                <option key={value} value={value}>
                  {value} класс
                </option>
              ),
            )}
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </label>
      </div>

      {notice && (
        <output className="classroom-notice" aria-live="polite">
          {notice}
        </output>
      )}
      {error && (
        <p className="classroom-error" role="alert">
          {error}
        </p>
      )}
      {selected.length > 0 && (
        <div className="classroom-people-bulk">
          <span>Выбрано: {selected.length}</span>
          <button
            type="button"
            className="admin-button admin-button--quiet"
            disabled={working || diagnostic || !selectedLinks.length}
            onClick={() => void bulkSelected()}
          >
            Подтвердить выбранные ({selectedLinks.length})
          </button>
          <button
            type="button"
            className="admin-button admin-button--quiet"
            onClick={() => setSelected([])}
          >
            Снять выбор
          </button>
        </div>
      )}

      {loading ? (
        <div className="classroom-empty">Загружаем каталог участников…</div>
      ) : visible.length === 0 ? (
        <div className="classroom-empty">
          {status === 'attention'
            ? 'Исключений для выбранных фильтров нет.'
            : 'Участники не найдены.'}
        </div>
      ) : (
        <div
          className="classroom-people-list"
          aria-label="Аккаунты Google Classroom"
        >
          {visible.map((account) => {
            const id = account.google_user_id;
            const isExpanded = expanded === id;
            const selectedPerson = canLinkTo(account) || '';
            const selectedCandidate = account.candidates.find(
              (candidate) => candidate.identity_id === selectedPerson,
            );
            const displayedCandidate =
              selectedCandidate ||
              (account.candidates.length === 1
                ? account.candidates[0]
                : undefined);
            return (
              <article className="classroom-person" key={id}>
                <div className="classroom-person-row">
                  <label className="classroom-check">
                    <input
                      type="checkbox"
                      aria-label={`Выбрать ${account.display_name || 'аккаунт'}`}
                      checked={selected.includes(id)}
                      onChange={() => toggle(id)}
                    />
                    <span className="sr-only">Выбрать аккаунт</span>
                  </label>
                  <div className="classroom-person-google">
                    <span className="classroom-person-icon">
                      <UserRound size={17} aria-hidden="true" />
                    </span>
                    <div>
                      <h3>
                        {account.display_name ||
                          [account.given_name, account.family_name]
                            .filter(Boolean)
                            .join(' ') ||
                          'Имя не указано'}
                      </h3>
                      <p>
                        {account.email || 'Email не предоставлен'}
                        {account.courses?.length
                          ? ` · ${account.courses.length} ${account.courses.length === 1 ? 'курс' : 'курса'}`
                          : ''}
                      </p>
                    </div>
                  </div>
                  <div className="classroom-person-match">
                    <span
                      className={`classroom-state classroom-state--${account.status}`}
                    >
                      {statusNames[account.status] || account.status}
                    </span>
                    <strong>
                      {account.linked_display_name ||
                        displayedCandidate?.display_name ||
                        (account.candidates.length > 1
                          ? `${account.candidates.length} возможных кандидата`
                          : 'Профиль не сопоставлен')}
                    </strong>
                    {displayedCandidate?.reasons?.length ? (
                      <small>{displayedCandidate.reasons.join(' · ')}</small>
                    ) : account.candidates.length > 1 ? (
                      <small>
                        Выберите профиль, чтобы проверить основания.
                      </small>
                    ) : null}
                  </div>
                  <div className="classroom-person-actions">
                    {account.status === 'reliable' ? (
                      <button
                        className="admin-button admin-button--quiet"
                        type="button"
                        disabled={working || diagnostic}
                        onClick={() => void act(account, 'link')}
                      >
                        Подтвердить
                      </button>
                    ) : null}
                    <button
                      className="classroom-person-expand"
                      type="button"
                      aria-expanded={isExpanded}
                      aria-label={`${isExpanded ? 'Скрыть' : 'Открыть'} действия для ${account.display_name || 'аккаунта'}`}
                      onClick={() => setExpanded(isExpanded ? null : id)}
                    >
                      <ChevronDown size={17} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <div className="classroom-person-courses">
                  {account.courses?.map((course) => (
                    <span key={course.id}>{course.title}</span>
                  ))}
                </div>
                {isExpanded && (
                  <div className="classroom-person-detail">
                    <div className="classroom-person-editor">
                      <label>
                        Найти школьный профиль
                        <input
                          type="search"
                          value={peopleQuery[id] || ''}
                          onChange={(event) =>
                            searchPeople(id, event.target.value)
                          }
                          placeholder="Введите имя или фамилию"
                        />
                      </label>
                      {people[id]?.length ? (
                        <ul
                          className="classroom-person-results"
                          aria-label="Найденные школьные профили"
                        >
                          {people[id].map((person) => (
                            <li key={person.identity_id}>
                              <button
                                type="button"
                                aria-pressed={chosen[id] === person.identity_id}
                                onClick={() =>
                                  setChosen((current) => ({
                                    ...current,
                                    [id]: person.identity_id,
                                  }))
                                }
                              >
                                <strong>{person.display_name}</strong>
                                <small>
                                  {[
                                    person.grade ? `${person.grade} класс` : '',
                                    person.roles.join(', '),
                                  ]
                                    .filter(Boolean)
                                    .join(' · ')}
                                </small>
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {selectedPerson && (
                        <p className="classroom-person-picked">
                          Выбрано:{' '}
                          {selectedCandidate?.display_name ||
                            people[id]?.find(
                              (person) => person.identity_id === selectedPerson,
                            )?.display_name ||
                            account.linked_display_name ||
                            'школьный профиль'}
                        </p>
                      )}
                      <div className="classroom-person-decision-actions">
                        <button
                          className="admin-button admin-button--primary"
                          type="button"
                          disabled={working || diagnostic || !selectedPerson}
                          onClick={() => void act(account, 'link')}
                        >
                          <Check size={15} aria-hidden="true" />
                          Сохранить привязку
                        </button>
                        {account.status === 'linked' && (
                          <button
                            className="admin-button admin-button--quiet"
                            type="button"
                            disabled={working || diagnostic}
                            onClick={() => void act(account, 'unlink')}
                          >
                            <X size={15} aria-hidden="true" />
                            Отменить привязку
                          </button>
                        )}
                        {(
                          [
                            'technical',
                            'external',
                            'inactive',
                            'defer',
                          ] as const
                        ).map((action) => (
                          <button
                            key={action}
                            className="admin-button admin-button--quiet"
                            type="button"
                            disabled={working || diagnostic}
                            onClick={() => void act(account, action)}
                          >
                            {action === 'technical'
                              ? 'Технический'
                              : action === 'external'
                                ? 'Посторонний'
                                : action === 'inactive'
                                  ? 'Неактуальный'
                                  : 'Отложить'}
                          </button>
                        ))}
                        {[
                          'technical',
                          'external',
                          'inactive',
                          'deferred',
                        ].includes(account.status) && (
                          <button
                            className="admin-button admin-button--quiet"
                            type="button"
                            disabled={working || diagnostic}
                            onClick={() => void act(account, 'restore')}
                          >
                            <RotateCcw size={15} aria-hidden="true" />
                            Вернуть в работу
                          </button>
                        )}
                        <button
                          className="admin-button admin-button--quiet"
                          type="button"
                          onClick={() => void loadHistory(account)}
                        >
                          <Clock3 size={15} aria-hidden="true" />
                          История
                        </button>
                        {account.previous_identity_id && (
                          <button
                            className="admin-button admin-button--quiet"
                            type="button"
                            disabled={working || diagnostic}
                            onClick={() => {
                              setChosen((current) => ({
                                ...current,
                                [id]: account.previous_identity_id!,
                              }));
                              void runDecisions([
                                {
                                  google_user_id: id,
                                  expected_revision: account.revision,
                                  action: 'restore',
                                  identity_id: account.previous_identity_id!,
                                },
                              ]);
                            }}
                          >
                            <RotateCcw size={15} aria-hidden="true" />
                            Восстановить прежнюю связь
                          </button>
                        )}
                      </div>
                    </div>
                    {historyOpen === id && (
                      <ol className="classroom-person-history">
                        {(history[id] || []).length ? (
                          history[id].map((entry, index) => (
                            <li
                              key={entry.id || `${entry.created_at}:${index}`}
                            >
                              <strong>
                                {actionNames[entry.action || ''] ||
                                  entry.action ||
                                  'Изменение'}
                              </strong>
                              <span>
                                {entry.created_at
                                  ? new Date(entry.created_at).toLocaleString(
                                      'ru-RU',
                                    )
                                  : ''}
                              </span>
                              {entry.actor_name && (
                                <small>{entry.actor_name}</small>
                              )}
                              {entry.details?.before_status && (
                                <small>
                                  {statusNames[entry.details.before_status] ||
                                    entry.details.before_status}{' '}
                                  →{' '}
                                  {statusNames[entry.details.status || ''] ||
                                    entry.details.status}
                                </small>
                              )}
                            </li>
                          ))
                        ) : (
                          <li>История изменений пока пуста.</li>
                        )}
                      </ol>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
      {!loading && data.total > 50 && (
        <nav className="classroom-pagination" aria-label="Страницы участников">
          <button
            type="button"
            className="admin-button admin-button--quiet"
            disabled={page === 0}
            onClick={() => setPage((value) => Math.max(0, value - 1))}
          >
            Назад
          </button>
          <span>
            Страница {page + 1} из {pageCount} · {data.total} аккаунтов
          </span>
          <button
            type="button"
            className="admin-button admin-button--quiet"
            disabled={page + 1 >= pageCount}
            onClick={() =>
              setPage((value) => Math.min(pageCount - 1, value + 1))
            }
          >
            Дальше
          </button>
        </nav>
      )}
    </section>
  );
}
