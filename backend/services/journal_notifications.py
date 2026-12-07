"""Durable notifications for terminal automatic school journal cycles."""

import hashlib
import json
import logging
import time
from contextlib import contextmanager, nullcontext
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen
from uuid import uuid4

from backend.services.account_access import lock_access
from backend.services.journal_diagnostics import coordinates
from backend.services.telegram_admin_bot import _send_message

logger = logging.getLogger(__name__)
MOSCOW = timezone(timedelta(hours=3))
ERRORS = {
    "period_conflict": (
        "Период вкладки расходится с привязкой журнала.",
        "Сверьте учебный период и название вкладки.",
    ),
    "sheet_identity_conflict": (
        "Название вкладки совпало, но её ID изменился.",
        "Проверьте выбранный источник перед повторным импортом.",
    ),
    "excluded_subject": (
        "Для предмета обнаружена исключённая привязка.",
        "Проверьте режим вкладки в настройках источников.",
    ),
    "unexpected_sync_error": (
        "Обработка вкладки прервалась на сервере.",
        "Откройте историю и проверьте диагностику запуска.",
    ),
    "integration_unavailable": (
        "Не удалось подключиться к Google Sheets.",
        "Проверьте Service Account и доступность API.",
    ),
    "cycle_interrupted": (
        "Фоновое обновление прервалось.",
        "Откройте историю и повторите обновление доступных источников.",
    ),
    "workbook_sync_failed": (
        "Не удалось обновить книгу класса.",
        "Проверьте состояние книги и доступ Service Account.",
    ),
    "sheet_missing": (
        "Вкладка отсутствует в книге.",
        "Проверьте вкладку и привязку источника.",
    ),
    "duplicate_roster_row": (
        "В составе журнала повторяются строки.",
        "Проверьте повторяющиеся строки.",
    ),
    "unsupported_structure": (
        "Структура вкладки не распознана.",
        "Проверьте заголовки и обязательные блоки.",
    ),
    "assessment_mapping_conflict": (
        "Работы не удалось однозначно сопоставить.",
        "Сверьте даты, названия и столбцы работ.",
    ),
    "journal_group_label_conflict": (
        "Обозначения групп расходятся.",
        "Проверьте обозначения групп в журнале.",
    ),
    "source_scope_conflict": (
        "Вкладка привязана к другому классу или году.",
        "Проверьте настройки источника.",
    ),
    "duplicate_subject_period": (
        "Для предмета и периода есть другая вкладка.",
        "Проверьте привязки вкладок.",
    ),
    "invalid_journal_data": (
        "Данные не прошли проверку.",
        "Откройте диагностику источника.",
    ),
    "google_authorization": (
        "Не удалось авторизовать чтение Google Sheets.",
        "Проверьте состояние Service Account в интеграциях.",
    ),
    "google_access": (
        "Google не разрешил прочитать источник.",
        "Проверьте доступ Service Account к книге.",
    ),
    "temporary_google_error": (
        "Google Sheets временно недоступен.",
        "Проверьте следующий цикл.",
    ),
    "temporary_server_error": (
        "Сервер прервал обработку.",
        "Проверьте историю обновлений.",
    ),
    "google_request_error": (
        "Google отклонил запрос.",
        "Проверьте подключение в интеграциях.",
    ),
    "interrupted": (
        "Обновление не завершилось вовремя.",
        "Проверьте состояние фонового запуска.",
    ),
}


@contextmanager
def _transaction(db):
    with (
        db.connection() as conn,
        conn.transaction() if db.database_url else nullcontext(),
    ):
        yield conn


def preferences(db):
    with db.connection() as conn:
        row = db.execute(
            conn,
            "SELECT daily_summary_enabled,daily_summary_hour FROM journal_notification_settings WHERE id=1",
        ).fetchone()
        last = db.execute(
            conn,
            "SELECT cycle_id,status,created_at FROM journal_notification_outbox ORDER BY created_at DESC,cycle_id DESC LIMIT 1",
        ).fetchone()
    return {
        "last_delivery": dict(last) if last else None,
        "daily_summary_enabled": bool(row and row["daily_summary_enabled"]),
        "daily_summary_hour": row["daily_summary_hour"] if row else 19,
    }


def save_preferences(db, enabled, hour):
    with _transaction(db) as conn:
        db.execute(
            conn,
            """INSERT INTO journal_notification_settings(id,daily_summary_enabled,daily_summary_hour)
            VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET daily_summary_enabled=excluded.daily_summary_enabled,
            daily_summary_hour=excluded.daily_summary_hour""",
            (enabled, hour),
        )
    return {"daily_summary_enabled": enabled, "daily_summary_hour": hour}


def _instant(value):
    stamp = (
        value
        if isinstance(value, datetime)
        else datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    )
    return (stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)).astimezone(
        timezone.utc
    )


def _clock(value):
    return _instant(value).astimezone(MOSCOW).strftime("%d.%m %H:%M")


def _title(value):
    return " ".join(str(value or "").split())[:120]


def _label(tab):
    label = [f"{tab['grade']} класс" if tab.get("grade") else "Школа"]
    label += list(
        dict.fromkeys(
            _title(tab.get(k)) for k in ("subject", "sheet_title") if tab.get(k)
        )
    )
    if tab.get("term_number"):
        label.append(f"период {int(tab['term_number'])}")
    return " · ".join(label)


def _locations(tab):
    data = coordinates(tab.get("diagnostics"))
    return [
        f"{label} {', '.join(map(str, data[key][:20]))}"
        for key, label in (
            ("rows", "строки"),
            ("columns", "столбцы"),
            ("cells", "ячейки"),
        )
        if data[key]
    ]


def _render(report, errors, recovered, daily):
    start, end = report["started_at"], report["finished_at"]
    counts = report["summary"]
    title = (
        "Критический сбой обновления журналов"
        if report["status"] == "critical"
        else "Обновление школьных журналов"
    )
    lines = [title, f"{_clock(start)} — {_clock(end)} МСК"]
    if daily:
        lines.append(
            f"За сегодня: циклов {daily['cycles']}, успешных обновлений вкладок {daily['updated']}, ошибок {daily['errors']}."
        )
        lines.append("Последний цикл")
    lines += [
        f"Проверено вкладок: {counts['checked']}. Обновлено: {counts['updated']}. Ошибок: {counts['errors']}. Отложено: {counts['deferred']}.",
        f"Пропущено: {counts.get('skipped', 0)}. Исключено: {counts.get('excluded', 0)}.",
    ]
    if (
        counts.get("results_added") is not None
        and counts.get("results_changed") is not None
    ):
        lines.append(
            f"Новых результатов: {counts['results_added']}, изменённых значений: {counts['results_changed']}."
        )
    for grade in counts["by_grade"]:
        lines.append(
            f"{grade['grade']} класс — обновлено {grade['updated']}, ошибок {grade['errors']}."
        )
    if errors:
        lines += ["", "Требуют внимания"]
    for i, tab in enumerate(errors, 1):
        message, action = ERRORS.get(
            tab.get("code"),
            ("Не удалось обновить журнал.", "Откройте подробности в истории журналов."),
        )
        lines += [f"{i}. {_label(tab)}", message]
        locations = _locations(tab)
        if locations:
            lines.append("Проверьте " + ", ".join(locations) + ".")
        if tab.get("previous_data_preserved"):
            last = tab.get("last_synced_at")
            lines.append(
                f"Предыдущие данные сохранены. Последнее обновление: {_clock(last)} МСК."
                if last
                else "Прежние данные сохранены. Время последнего успешного обновления не зафиксировано."
            )
        elif tab.get("previous_data_preserved") is False:
            lines.append(
                "Сохранность прежних данных для этого запуска не подтверждена."
            )
        lines.append(action)
    if recovered:
        lines += ["", "Восстановлено", *recovered]
    return "\n".join(lines)


def _telegram_report(token, recipient, text, base, sources=()):
    buttons = None
    if base and urlsplit(base).scheme == "https" and urlsplit(base).hostname:
        buttons = {
            "inline_keyboard": [
                [
                    {
                        "text": "Открыть журналы в My Island",
                        "url": base.rstrip("/") + "/admin/journals",
                    }
                ]
            ]
        }
    links = []
    if buttons:
        for index, source_id in sources:
            links.append(
                {
                    "text": f"{index}. Открыть источник",
                    "url": base.rstrip("/")
                    + "/admin/journals?"
                    + urlencode({"source_id": source_id}),
                }
            )
    if len(text.encode("utf-16-le")) // 2 <= 4096:
        if links:
            buttons["inline_keyboard"] = [[link] for link in links] + buttons[
                "inline_keyboard"
            ]
        return _send_message(token, recipient, text, buttons)
    # A long school-wide report still arrives as a single Telegram message.
    if links:
        text += "\n\n" + "\n".join(f"{link['text']}: {link['url']}" for link in links)
    boundary = uuid4().hex
    fields = {
        "chat_id": str(recipient),
        "caption": text.splitlines()[0] + " · полный отчёт во вложении",
    }
    if buttons:
        fields["reply_markup"] = json.dumps(buttons, ensure_ascii=False)
    parts = [
        f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'
        for k, v in fields.items()
    ]
    parts.append(
        f'--{boundary}\r\nContent-Disposition: form-data; name="document"; filename="journals.txt"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{text}\r\n--{boundary}--\r\n'
    )
    request = Request(
        f"https://api.telegram.org/bot{token}/sendDocument",
        data="".join(parts).encode(),
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    with urlopen(request, timeout=15) as response:
        response.read()


def drain_journal_notifications(db, settings, *, send=None):
    if getattr(settings, "local_test_mode", False) or not getattr(
        settings, "telegram_bot_token", ""
    ):
        return
    send = send or _telegram_report
    # Reserve durably before I/O. Telegram provides no idempotency key. A crash or
    # ambiguous transport result must not replay a possibly accepted message.
    while True:
        with _transaction(db) as conn:
            manager = lock_access(db, conn)
            user = db.execute(
                conn,
                "SELECT telegram_user_id FROM users WHERE id=? AND access_revoked_at IS NULL",
                (manager,),
            ).fetchone()
            if not user or not user["telegram_user_id"]:
                return
            row = db.execute(
                conn,
                "SELECT cycle_id,body,links,retry_at FROM journal_notification_outbox WHERE status='pending' ORDER BY created_at,cycle_id LIMIT 1",
            ).fetchone()
            if not row or row["retry_at"] > time.time():
                return
            db.execute(
                conn,
                "UPDATE journal_notification_outbox SET status='claimed' WHERE cycle_id=?",
                (row["cycle_id"],),
            )
        status = "sent"
        retry_at = 0
        try:
            send(
                settings.telegram_bot_token,
                int(user["telegram_user_id"]),
                row["body"],
                getattr(settings, "frontend_public_url", None),
                json.loads(row["links"]),
            )
        except HTTPError as exc:
            if exc.code == 429:
                try:
                    delay = int(
                        json.loads(exc.read(4096))
                        .get("parameters", {})
                        .get("retry_after", 60)
                    )
                except (AttributeError, TypeError, ValueError):
                    delay = 60
                retry_at = int(time.time()) + max(1, delay)
            status = (
                "pending"
                if exc.code == 429
                else "rejected"
                if 400 <= exc.code < 500
                else "uncertain"
            )
        except Exception:
            status = "uncertain"
        with _transaction(db) as conn:
            db.execute(
                conn,
                "UPDATE journal_notification_outbox SET status=?,retry_at=? WHERE cycle_id=?",
                (status, retry_at, row["cycle_id"]),
            )
        if status != "sent":
            logger.warning("Journal notification delivery status=%s", status)
            return


def _observe(db, conn, key, tab, order):
    status = tab["status"]
    if status not in {"success", "error", "deferred", "excluded"}:
        return None
    row = db.execute(
        conn,
        "SELECT observed_at,fingerprint FROM journal_notification_incidents WHERE source_key=?",
        (key,),
    ).fetchone()
    if row and row["observed_at"] >= order:
        return None
    prior = row["fingerprint"] if row else None
    fingerprint = None
    if status == "error":
        data = [tab.get("code"), _locations(tab), tab.get("diagnostic_fingerprint")]
        fingerprint = hashlib.sha256(
            json.dumps(data, sort_keys=True).encode()
        ).hexdigest()
    db.execute(
        conn,
        """INSERT INTO journal_notification_incidents(source_key,observed_at,fingerprint)
        VALUES(?,?,?) ON CONFLICT(source_key) DO UPDATE SET observed_at=excluded.observed_at,
        fingerprint=excluded.fingerprint""",
        (key, order, fingerprint),
    )
    if fingerprint and prior != fingerprint:
        return "changed"
    if prior and status == "success":
        return "recovered"
    if prior and status in {"deferred", "excluded"}:
        return "retired"
    return None


def process_journal_cycle(db, settings, report):
    """Prepare a unique delivery transactionally; a repeated callback drains pending mail."""
    if report.get("trigger_kind") not in {
        "scheduled",
        "automatic",
        "cron",
    } or not report.get("finished_at"):
        return
    cycle_id = str(report["id"])
    end = _instant(report["finished_at"]).astimezone(MOSCOW)
    day = end.date().isoformat()
    order = (
        _instant(report["started_at"]).isoformat(timespec="microseconds")
        + "/"
        + cycle_id
    )
    counts = report["summary"]
    with _transaction(db) as conn:
        db.execute(
            conn,
            "INSERT INTO journal_notification_settings(id) VALUES(1) ON CONFLICT(id) DO NOTHING",
        )
        # Serialize incident transitions and daily digest reservation across workers.
        prefs = db.execute(
            conn,
            "UPDATE journal_notification_settings SET id=id WHERE id=1 RETURNING *",
        ).fetchone()
        reserved = db.execute(
            conn,
            """INSERT INTO journal_notification_cycles(cycle_id,report_date,updated,errors)
            VALUES(?,?,?,?) ON CONFLICT(cycle_id) DO NOTHING RETURNING cycle_id""",
            (cycle_id, day, counts["updated"], counts["errors"]),
        ).fetchone()
        if reserved:
            errors, recovered = [], []
            changed = retired = False
            books = {}
            observations = []
            for item in report["items"]:
                source = item.get("source_id")
                book = f"book:{item.get('grade')}:{item.get('spreadsheet_id') or ''}"
                if source is not None:
                    observations.append(("source:" + str(source), item))
                    if item["status"] == "success":
                        books.setdefault(
                            book, {"grade": item.get("grade"), "status": "success"}
                        )
                elif item["status"] == "error":
                    books[book] = item
            for key, item in [*observations, *books.items()]:
                event = _observe(db, conn, key, item, order)
                if item["status"] == "error":
                    errors.append(item)
                changed |= event == "changed"
                retired |= event == "retired"
                if event == "recovered":
                    recovered.append(_label(item))
            daily = None
            if (
                prefs["daily_summary_enabled"]
                and end.hour >= prefs["daily_summary_hour"]
                and (not prefs["last_summary_date"] or prefs["last_summary_date"] < day)
            ):
                daily = db.execute(
                    conn,
                    """SELECT count(*) AS cycles,sum(updated) AS updated,sum(errors) AS errors
                    FROM journal_notification_cycles WHERE report_date=?""",
                    (day,),
                ).fetchone()
                db.execute(
                    conn,
                    "UPDATE journal_notification_settings SET last_summary_date=? WHERE id=1",
                    (day,),
                )
            if changed or recovered or (retired and errors) or daily:
                body = _render(report, errors, recovered, daily)
                links = [
                    [i, str(tab["source_id"])]
                    for i, tab in enumerate(errors, 1)
                    if tab.get("source_id") is not None
                ]
                db.execute(
                    conn,
                    "INSERT INTO journal_notification_outbox(cycle_id,created_at,body,links) VALUES(?,?,?,?)",
                    (
                        cycle_id,
                        end.astimezone(timezone.utc).isoformat(),
                        body,
                        json.dumps(links),
                    ),
                )
    drain_journal_notifications(db, settings)
