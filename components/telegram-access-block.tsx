'use client';
import { useEffect, useState } from 'react';

type Api = <T>(path: string, init?: RequestInit) => Promise<T>;
type Account = {
  telegram_user_id: string;
  username: string | null;
  state: string;
  roles: string[];
  connected_at: string | null;
  last_active_at: string | null;
  identity: { id: string } | null;
};
export type AccessReturnState =
  | {
      kind: 'teacher';
      selectedId: string;
      tab: string;
      search: string;
      subjectFilter: string;
      classFilter: string;
      statusFilter: string;
      telegramFilter: string;
      listView: 'table' | 'cards';
      listScrollY: number;
      selectedWeek: string;
    }
  | {
      kind: 'student';
      studentId: string;
      view: 'board' | 'students';
      studentQuery: string;
      studentClassFilter: string;
      studentGroupFilter: string;
      telegramFilter: string;
      boardQuery: string;
      classQuery: string;
      grade: string;
      subject: string;
      openGroupIds: string[];
      groupQueries: Record<string, string>;
      classesExpanded: boolean;
      showArchived: boolean;
      confirmedPartitionScope: string;
      classDraftId: string;
      groupRosterScrollTops: Record<string, number>;
      classRosterScrollTop: number;
      listScrollY: number;
    };
export function takeDirectoryReturn() {
  const entry = { ...window.history.state };
  const saved = entry.adminDirectory as (AccessReturnState & { scrollY: number }) | undefined;
  if (saved) {
    delete entry.adminDirectory;
    window.history.replaceState(entry, '');
  }
  return saved;
}

export function TelegramAccessBlock({
  api,
  identityId,
  navigate,
  returnState,
}: {
  api: Api;
  identityId: string;
  navigate: (path: string, state?: Record<string, unknown>) => void;
  returnState: AccessReturnState;
}) {
  const [account, setAccount] = useState<Account | null | undefined>(undefined);
  useEffect(() => {
    let active = true;
    api<{ accounts: Account[] }>('/api/admin/access')
      .then((data) => {
        if (active)
          setAccount(
            data.accounts.find(
              (item) => String(item.identity?.id) === identityId,
            ) || null,
          );
      })
      .catch(() => {
        if (active) setAccount(undefined);
      });
    return () => {
      active = false;
    };
  }, [api, identityId]);
  return (
    <section className="school-detail-section">
      <h3>Telegram</h3>
      {account === undefined ? (
        <p>Сведения о подключении недоступны.</p>
      ) : account === null ? (
        <p>Аккаунт не подключён.</p>
      ) : (
        <>
          <p>
            {account.state === 'connected'
              ? 'Подключён и подтверждён'
              : account.state === 'revoked'
                ? 'Доступ отозван'
                : 'Не подтверждён'}{' '}
            · {account.username ? `@${account.username}` : 'Без username'} ·
            Telegram ID {account.telegram_user_id}
          </p>
          <p>
            Роли:{' '}
            {account.roles
              .map(
                (role) =>
                  (
                    ({
                      student: 'ученик',
                      teacher: 'преподаватель',
                      admin: 'администратор',
                    }) as Record<string, string>
                  )[role] || role,
              )
              .join(', ') || 'нет'}
            {account.connected_at
              ? ` · Подключён ${new Date(account.connected_at).toLocaleDateString('ru-RU')}`
              : ''}
            {account.last_active_at
              ? ` · Активность ${new Date(account.last_active_at).toLocaleDateString('ru-RU')}`
              : ''}
          </p>
        </>
      )}
      <button
        className="admin-button"
        onClick={() => {
          window.history.replaceState({
            ...window.history.state,
            adminDirectory: {
              ...returnState,
              scrollY: returnState.listScrollY,
            },
          }, '');
          navigate(`/admin/settings/access?identity_id=${encodeURIComponent(identityId)}`, { fromDirectory: true });
        }}
      >
        Управлять подключением
      </button>
    </section>
  );
}

export function useTelegramConnections(api: Api, enabled: boolean) {
  const [connections, setConnections] = useState<Record<string, string> | null>(
    null,
  );
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    api<{ accounts: Account[] }>('/api/admin/access')
      .then((data) => {
        if (active)
          setConnections(
            Object.fromEntries(
              data.accounts
                .filter((item) => item.identity)
                .map((item) => [String(item.identity!.id), item.state]),
            ),
          );
      })
      .catch(() => {
        if (active) setConnections(null);
      });
    return () => {
      active = false;
    };
  }, [api, enabled]);
  return connections;
}
