'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Ellipsis, Search, UserRound } from 'lucide-react';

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
  reasons?: string[];
  revision: number;
  linked_identity_id?: string | null;
  linked_display_name?: string | null;
  previous_identity_id?: string | null;
  candidates: Candidate[];
};
type LinkReview = { account: Account; person: Candidate };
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
  onDecisionsChanged?: () => Promise<void>;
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
  technical: 'Служебный аккаунт',
  ignored: 'Не учитывается',
  out_of_roster: 'Нет в действующих курсах',
  external: 'Не учитывается',
  inactive: 'Не учитывается',
  deferred: 'Не учитывается',
  revoked: 'Связь отменена',
};
const statusOrder = ['reliable', 'linked', 'ignored'];

const isIgnored = (account: Account) =>
  ['ignored', 'external', 'inactive', 'deferred'].includes(account.status);
const canIgnore = (account: Account) =>
  account.status !== 'technical' && !isIgnored(account);

function accountName(account: Account) {
  return (
    account.display_name ||
    [account.given_name, account.family_name].filter(Boolean).join(' ') ||
    'Имя не указано'
  );
}

const actionNames: Record<string, string> = {
  'classroom_account.link': 'Связал Google-аккаунт',
  'classroom_account.unlink': 'Отменил привязку',
  'classroom_account.ignore': 'Исключил из сопоставления',
  'classroom_account.technical': 'Исключил из сопоставления',
  'classroom_account.external': 'Исключил из сопоставления',
  'classroom_account.inactive': 'Исключил из сопоставления',
  'classroom_account.defer': 'Исключил из сопоставления',
  'classroom_account.restore': 'Восстановил привязку',
  'classroom_account.reopen': 'Вернул аккаунт в работу',
};

export function ClassroomParticipants({
  api,
  diagnostic = false,
  initialIdentityId,
  onDecisionsChanged,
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
  const [manualSearch, setManualSearch] = useState<string | null>(null);
  const [review, setReview] = useState<LinkReview[] | null>(null);
  const reviewDialog = useRef<HTMLDialogElement>(null);
  const loadSequence = useRef(0);
  const [peopleQuery, setPeopleQuery] = useState<Record<string, string>>({});
  const [people, setPeople] = useState<Record<string, Person[]>>({});
  const [chosen, setChosen] = useState<Record<string, Candidate>>({});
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
    setChosen({});
    setExpanded(null);
    setManualSearch(null);
    changeFilter(setRole, nextRole);
  };

  const load = useCallback(
    async (background = false) => {
      const sequence = ++loadSequence.current;
      if (!background) setLoading(true);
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
        if (sequence !== loadSequence.current) return;
        if (page > 0 && result.total <= page * 50) {
          setPage(Math.max(0, Math.ceil(result.total / 50) - 1));
        }
        setData({ ...result, items: result.items || [] });
      } catch (cause) {
        if (sequence !== loadSequence.current) return;
        setError(
          cause instanceof Error
            ? cause.message
            : 'Не удалось загрузить каталог участников.',
        );
      } finally {
        if (sequence === loadSequence.current) setLoading(false);
      }
    },
    [api, courseId, grade, identityId, page, query, role, status],
  );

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
      const affected = new Set(rows.map((row) => row.google_user_id));
      setSelected((current) => current.filter((id) => !affected.has(id)));
      setChosen((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([id]) => !affected.has(id)),
        ),
      );
      setHistory((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([id]) => !affected.has(id)),
        ),
      );
      setHistoryOpen((current) =>
        current && affected.has(current) ? null : current,
      );
      setExpanded((current) =>
        current && affected.has(current) ? null : current,
      );
      setManualSearch((current) =>
        current && affected.has(current) ? null : current,
      );
      reviewDialog.current?.close();
      setNotice(`Сохранено решений: ${rows.length}.`);
      await Promise.all([load(true), onDecisionsChanged?.()]);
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
  const searchPeople = (accountId: string, value: string) => {
    setPeopleQuery((current) => ({ ...current, [accountId]: value }));
    peopleSearchSequence.current[accountId] =
      (peopleSearchSequence.current[accountId] || 0) + 1;
    const sequence = peopleSearchSequence.current[accountId];
    window.clearTimeout(peopleSearchTimers.current[accountId]);
    setPeople((current) => ({ ...current, [accountId]: [] }));
    if (value.trim().length < 2) return;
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
  const canLinkTo = (account: Account) => {
    if (chosen[account.google_user_id]) return chosen[account.google_user_id];
    if (account.status === 'linked') return undefined;
    if (
      ['reliable', 'probable'].includes(account.status) &&
      account.candidates.length === 1
    ) {
      return account.candidates[0];
    }
    return undefined;
  };
  const act = (account: Account, action: string, person?: Candidate) =>
    runDecisions([
      {
        google_user_id: account.google_user_id,
        expected_revision: account.revision,
        action,
        ...(person ? { identity_id: person.identity_id } : {}),
      },
    ]);
  const closeMenu = (element: HTMLElement) => {
    const menu = element.closest('details');
    menu?.removeAttribute('open');
    menu?.querySelector('summary')?.focus();
  };
  const handleMenuEscape = (event: React.KeyboardEvent<HTMLElement>) => {
    if (
      event.key === 'Escape' &&
      event.currentTarget.closest('details')?.open
    ) {
      event.stopPropagation();
      closeMenu(event.currentTarget);
    }
  };
  const pickPerson = (id: string, person: Candidate) => {
    setChosen((current) => ({ ...current, [id]: person }));
    setExpanded(null);
    setManualSearch(null);
    window.requestAnimationFrame(() =>
      document.getElementById(`classroom-confirm-${id}`)?.focus(),
    );
  };
  const selectedLinks = visible.flatMap((account): LinkReview[] => {
    const person = canLinkTo(account);
    return person &&
      account.status !== 'linked' &&
      selected.includes(account.google_user_id)
      ? [{ account, person }]
      : [];
  });
  const confirmReviewed = () => {
    if (!review) return;
    void runDecisions(
      review.map(({ account, person }) => ({
        google_user_id: account.google_user_id,
        expected_revision: account.revision,
        action: 'link',
        identity_id: person.identity_id,
      })),
    );
  };
  const selectedAccounts = visible.filter(
    (account) =>
      selected.includes(account.google_user_id) && canIgnore(account),
  );
  const selectedCount = selectedAccounts.length;
  const reliableOnPage = visible
    .filter(
      (account) =>
        account.status === 'reliable' &&
        account.candidates.length === 1 &&
        !chosen[account.google_user_id],
    )
    .map((account) => account.google_user_id);
  const hasUnselectedReliable = reliableOnPage.some(
    (id) => !selected.includes(id),
  );
  const counts = data.counts || {};
  const totalAccounts = data.counts
    ? Object.values(counts).reduce((sum, count) => sum + count, 0)
    : data.total;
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
      </header>

      <section
        className="classroom-people-counts"
        aria-label="Состояния сопоставления"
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
            <span>{key === 'reliable' ? 'Надёжные' : statusNames[key]}</span>
            <strong>{counts[key] ?? '—'}</strong>
          </button>
        ))}
        <button
          type="button"
          className={status === 'all' ? 'is-selected' : ''}
          onClick={() => changeFilter(setStatus, 'all')}
        >
          <span>Все аккаунты</span>
          <strong>{totalAccounts}</strong>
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
      {!diagnostic &&
        !loading &&
        (selectedCount > 0 || hasUnselectedReliable) && (
          <div className="classroom-people-bulk">
            {selectedCount > 0 && <span>Выбрано: {selectedCount}</span>}
            {hasUnselectedReliable && (
              <button
                type="button"
                className="admin-button admin-button--quiet"
                disabled={working}
                onClick={() =>
                  setSelected((current) => [
                    ...new Set([...current, ...reliableOnPage]),
                  ])
                }
              >
                Выбрать надёжные на странице
              </button>
            )}
            {selectedCount > 0 && (
              <>
                <button
                  type="button"
                  className="admin-button admin-button--quiet"
                  disabled={working}
                  onClick={() =>
                    void runDecisions(
                      selectedAccounts.map((account) => ({
                        google_user_id: account.google_user_id,
                        expected_revision: account.revision,
                        action: 'ignore',
                      })),
                    )
                  }
                >
                  Не учитывать ({selectedCount})
                </button>
                {selectedLinks.length > 0 && (
                  <button
                    type="button"
                    className="admin-button admin-button--quiet"
                    disabled={working || diagnostic}
                    onClick={() => {
                      setError('');
                      setReview(selectedLinks);
                      reviewDialog.current?.showModal();
                    }}
                  >
                    Подтвердить выбранные ({selectedLinks.length})
                  </button>
                )}
                <button
                  type="button"
                  className="admin-button admin-button--quiet"
                  onClick={() => setSelected([])}
                >
                  Снять выбор
                </button>
              </>
            )}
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
            const showSearch = manualSearch === id;
            const selectedPerson = canLinkTo(account);
            const name = accountName(account);
            const courses = [
              ...new Map(
                account.courses.map((course) => [course.id, course]),
              ).values(),
            ];
            const canChoose =
              !diagnostic &&
              canIgnore(account) &&
              !['linked', 'out_of_roster'].includes(account.status);
            const openSearch = () => {
              setExpanded(id);
              setManualSearch(id);
            };
            const canSelect = canIgnore(account) && account.status !== 'linked';
            const menuActions: Array<{
              label: string;
              description: string;
              disabled?: boolean;
              action: string;
            }> = [
              ...(!diagnostic && selectedPerson && account.candidates.length > 1
                ? [
                    {
                      label: 'Изменить выбор',
                      description: 'Выбрать другой из предложенных профилей.',
                      disabled: working,
                      action: 'pick',
                    },
                  ]
                : []),
              ...(!diagnostic &&
              (account.candidates.length || account.status === 'linked')
                ? [
                    {
                      label: 'Найти другой профиль',
                      description: 'Поиск по школьному каталогу.',
                      disabled: working,
                      action: 'search',
                    },
                  ]
                : []),
              ...(canIgnore(account)
                ? [
                    {
                      label: 'Не учитывать',
                      description:
                        account.status === 'linked'
                          ? 'Снять привязку и исключить аккаунт из сопоставления во всех курсах.'
                          : 'Исключить аккаунт из сопоставления во всех курсах.',
                      disabled: working || diagnostic,
                      action: 'ignore',
                    },
                  ]
                : []),
              ...(isIgnored(account)
                ? [
                    {
                      label: 'Вернуть к сопоставлению',
                      description: 'Снова учитывать аккаунт во всех курсах.',
                      disabled: working || diagnostic,
                      action: 'reopen',
                    },
                  ]
                : []),
              ...(account.previous_identity_id && account.status !== 'technical'
                ? [
                    {
                      label: 'Восстановить прежнюю связь',
                      description:
                        'Связать аккаунт с предыдущим школьным профилем.',
                      disabled: working || diagnostic,
                      action: 'restore',
                    },
                  ]
                : []),
              {
                label: 'История',
                description: 'Посмотреть решения и кто их принял.',
                action: 'history',
              },
            ];
            return (
              <article className="classroom-person" key={id}>
                <div className="classroom-person-row">
                  <label className="classroom-check">
                    <input
                      type="checkbox"
                      aria-label={`Выбрать ${name}`}
                      checked={canSelect && selected.includes(id)}
                      disabled={!canSelect || diagnostic || working}
                      onChange={() => toggle(id)}
                    />
                  </label>
                  <div className="classroom-person-google">
                    <span className="classroom-person-icon">
                      <UserRound size={17} aria-hidden="true" />
                    </span>
                    <div>
                      <h3>{name}</h3>
                      <p>
                        {account.email || 'Email не предоставлен'}
                        {courses.length ? ` · Курсов: ${courses.length}` : ''}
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
                      {selectedPerson?.display_name ||
                        account.linked_display_name ||
                        (account.candidates.length
                          ? 'Выберите школьный профиль'
                          : 'Профиль не сопоставлен')}
                    </strong>
                    {selectedPerson?.reasons?.length ? (
                      <small>{selectedPerson.reasons.join(' · ')}</small>
                    ) : null}
                    {account.reasons?.length ? (
                      <small>{account.reasons.join(' · ')}</small>
                    ) : null}
                  </div>
                  <div className="classroom-person-actions">
                    {selectedPerson ? (
                      <button
                        id={`classroom-confirm-${id}`}
                        className="admin-button admin-button--primary"
                        type="button"
                        disabled={working || diagnostic}
                        onClick={() =>
                          void act(account, 'link', selectedPerson)
                        }
                      >
                        {account.status === 'linked'
                          ? 'Заменить связь'
                          : 'Подтвердить'}
                      </button>
                    ) : account.status === 'linked' ? (
                      <button
                        className="admin-button admin-button--quiet"
                        type="button"
                        disabled={working || diagnostic}
                        onClick={() => void act(account, 'unlink')}
                      >
                        Отменить привязку
                      </button>
                    ) : canChoose ? (
                      <button
                        className="admin-button admin-button--quiet"
                        type="button"
                        disabled={working}
                        aria-expanded={isExpanded}
                        onClick={() => {
                          if (isExpanded) {
                            setExpanded(null);
                            setManualSearch(null);
                          } else if (account.candidates.length) {
                            setExpanded(id);
                            setManualSearch(null);
                          } else {
                            openSearch();
                          }
                        }}
                      >
                        {isExpanded
                          ? 'Свернуть'
                          : account.candidates.length
                            ? 'Выбрать профиль'
                            : 'Найти профиль'}
                      </button>
                    ) : null}
                    <details
                      className="classroom-person-menu"
                      name="classroom-person-actions"
                    >
                      <summary
                        className="classroom-person-expand"
                        aria-label={`Действия для ${name}`}
                        onKeyDown={handleMenuEscape}
                      >
                        <Ellipsis size={19} aria-hidden="true" />
                      </summary>
                      <div className="classroom-person-menu-panel">
                        {menuActions.map(
                          ({ label, description, disabled, action }) => (
                            <button
                              key={label}
                              type="button"
                              disabled={disabled}
                              onKeyDown={handleMenuEscape}
                              onClick={(event) => {
                                closeMenu(event.currentTarget);
                                if (action === 'pick') {
                                  setExpanded(id);
                                  setManualSearch(null);
                                } else if (action === 'search') {
                                  openSearch();
                                } else if (action === 'history') {
                                  void loadHistory(account);
                                } else {
                                  void act(account, action);
                                }
                              }}
                            >
                              <strong>{label}</strong>
                              <small>{description}</small>
                            </button>
                          ),
                        )}
                      </div>
                    </details>
                  </div>
                </div>
                <div className="classroom-person-courses">
                  {courses.map((course) => (
                    <span key={course.id}>{course.title}</span>
                  ))}
                </div>
                {(isExpanded || historyOpen === id) && (
                  <div className="classroom-person-detail">
                    {isExpanded && (
                      <div className="classroom-person-editor">
                        {!showSearch && account.candidates.length > 0 && (
                          <>
                            <ul
                              className="classroom-person-results"
                              aria-label="Предложенные школьные профили"
                            >
                              {account.candidates.map((person) => (
                                <li key={person.identity_id}>
                                  <button
                                    type="button"
                                    aria-pressed={
                                      selectedPerson?.identity_id ===
                                      person.identity_id
                                    }
                                    onClick={() => pickPerson(id, person)}
                                  >
                                    <strong>{person.display_name}</strong>
                                    {person.reasons?.length ? (
                                      <small>
                                        {person.reasons.join(' · ')}
                                      </small>
                                    ) : null}
                                  </button>
                                </li>
                              ))}
                            </ul>
                            <button
                              className="admin-button admin-button--quiet"
                              type="button"
                              onClick={openSearch}
                            >
                              Найти другой профиль
                            </button>
                          </>
                        )}
                        {showSearch && (
                          <>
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
                                      aria-pressed={
                                        selectedPerson?.identity_id ===
                                        person.identity_id
                                      }
                                      onClick={() => pickPerson(id, person)}
                                    >
                                      <strong>{person.display_name}</strong>
                                      <small>
                                        {[
                                          person.grade
                                            ? `${person.grade} класс`
                                            : '',
                                          ...person.roles.map((item) =>
                                            item === 'teacher'
                                              ? 'Преподаватель'
                                              : item === 'student'
                                                ? 'Ученик'
                                                : item,
                                          ),
                                        ]
                                          .filter(Boolean)
                                          .join(' · ')}
                                      </small>
                                    </button>
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                            <button
                              className="admin-button admin-button--quiet"
                              type="button"
                              onClick={() => {
                                setManualSearch(null);
                                if (
                                  !account.candidates.length ||
                                  selectedPerson
                                )
                                  setExpanded(null);
                              }}
                            >
                              {account.candidates.length && !selectedPerson
                                ? 'К предложениям'
                                : 'Закрыть поиск'}
                            </button>
                          </>
                        )}
                      </div>
                    )}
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
            onClick={() => {
              setSelected([]);
              setPage((value) => Math.max(0, value - 1));
            }}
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
            onClick={() => {
              setSelected([]);
              setPage((value) => Math.min(pageCount - 1, value + 1));
            }}
          >
            Дальше
          </button>
        </nav>
      )}
      <dialog
        className="classroom-match-review"
        ref={reviewDialog}
        aria-labelledby="classroom-match-review-title"
        aria-describedby="classroom-match-review-warning"
        onCancel={(event) => {
          if (working) event.preventDefault();
        }}
        onClose={() => setReview(null)}
      >
        <h3 id="classroom-match-review-title">
          Проверьте выбранные соответствия
        </h3>
        <p id="classroom-match-review-warning">
          Сверьте каждый Google-аккаунт со школьным профилем. Ошибочная связь
          может открыть задания и материалы другому человеку.
        </p>
        <ul className="classroom-match-review-list">
          {review?.map(({ account, person }) => (
            <li key={account.google_user_id}>
              <span>
                {accountName(account)}
                {account.email ? <small>{account.email}</small> : null}
              </span>
              <span>
                <span className="sr-only">Школьный профиль</span>
                <strong>{person.display_name}</strong>
                <small>{statusNames[account.status]}</small>
              </span>
            </li>
          ))}
        </ul>
        {error && review ? (
          <p className="classroom-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="classroom-person-decision-actions">
          <button
            type="button"
            className="admin-button admin-button--quiet"
            disabled={working}
            onClick={() => reviewDialog.current?.close()}
          >
            Отмена
          </button>
          <button
            type="button"
            className="admin-button admin-button--primary"
            disabled={working || diagnostic || !review?.length}
            onClick={confirmReviewed}
          >
            <Check size={15} aria-hidden="true" /> Подтвердить связи (
            {review?.length || 0})
          </button>
        </div>
      </dialog>
    </section>
  );
}
