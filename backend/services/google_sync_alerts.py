"""Persist incident state across restarts and serialize notifications per source."""
import logging

from backend.services.account_access import lock_access
from backend.services.telegram_admin_bot import _send_message

logger = logging.getLogger(__name__)


def report_sync_health(database, settings, source_key: str, healthy: bool, *, send=_send_message):
    if getattr(settings, "local_test_mode", False) or not getattr(settings, "telegram_bot_token", ""):
        return
    try:
        with database.connection() as connection:
            manager = lock_access(database, connection)
            database.execute(connection, "INSERT INTO google_sync_alerts(source_key) VALUES (?) ON CONFLICT(source_key) DO NOTHING", (source_key,))
            row = database.execute(connection, "SELECT failures, notified FROM google_sync_alerts WHERE source_key=?", (source_key,)).fetchone()
            failures = 0 if healthy else int(row["failures"]) + 1
            notified = bool(row["notified"])
            should_send = (healthy and notified) or (not healthy and failures >= 3 and not notified)
            if should_send and manager is not None:
                recipient = database.execute(connection, "SELECT telegram_user_id FROM users WHERE id=? AND access_revoked_at IS NULL", (manager,)).fetchone()
                if recipient and recipient["telegram_user_id"]:
                    text = ("Google Sheets · синхронизация восстановлена." if healthy else
                            "Google Sheets · три последовательных сбоя синхронизации. Предыдущие данные сохранены. Проверьте источники в настройках.")
                    send(settings.telegram_bot_token, int(recipient["telegram_user_id"]), text + "\n" + source_key)
                    notified = not healthy
            database.execute(connection, "UPDATE google_sync_alerts SET failures=?, notified=? WHERE source_key=?", (failures, notified, source_key))
    except Exception:
        # Never change an import outcome or log exception bodies from transports.
        logger.warning("Could not update Google sync notification state")
