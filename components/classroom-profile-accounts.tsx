'use client';

import { useEffect, useState } from 'react';

type Account = {
  google_user_id: string;
  display_name: string;
  email?: string | null;
  linked_identity_id?: string | null;
  previous_identity_id?: string | null;
  status: string;
};

type Props = {
  api: <T>(path: string, init?: RequestInit) => Promise<T>;
  identityId: string;
  navigate: (href: string, state?: Record<string, unknown>) => void;
};

export function ClassroomProfileAccounts({ api, identityId, navigate }: Props) {
  const [record, setRecord] = useState<{ identityId: string; items: Account[] | null } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ identity_id: identityId, limit: '100' });
    api<{ items: Account[] }>('/api/admin/classroom/accounts?' + params, { signal: controller.signal })
      .then(({ items }) => {
        if (!controller.signal.aborted) setRecord({ identityId, items });
      })
      .catch(() => {
        if (!controller.signal.aborted) setRecord({ identityId, items: null });
      });
    return () => controller.abort();
  }, [api, identityId]);

  const items = record?.identityId === identityId ? record.items : undefined;
  const path = '/admin/classroom?view=participants&identity_id=' + encodeURIComponent(identityId);

  return (
    <section className="school-detail-section classroom-profile-accounts" aria-label="Аккаунты Google Classroom">
      <h3>Google Classroom</h3>
      {items === undefined ? <p className="school-empty-note">Загружаем привязки…</p> : null}
      {items === null ? <p className="school-empty-note">Привязки Google сейчас недоступны.</p> : null}
      {items?.length === 0 ? <p className="school-empty-note">Аккаунт Google не привязан.</p> : null}
      {items?.length ? (
        <div className="admin-detail-list">
          {items.map((account) => (
            <div key={account.google_user_id}>
              <strong>{account.display_name || account.email || 'Аккаунт Google'}</strong>
              <small>
                {account.linked_identity_id === identityId && account.status === 'linked'
                  ? 'Подтверждён'
                  : 'Прежняя привязка'}
                {account.email && account.display_name ? ' · ' + account.email : ''}
              </small>
            </div>
          ))}
        </div>
      ) : null}
      <a className="admin-button" href={path} onClick={(event) => {
        if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          navigate(path);
        }
      }}>Управление привязками</a>
    </section>
  );
}
