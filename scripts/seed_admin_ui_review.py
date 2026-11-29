"""Add review examples to the existing, marked manual SQLite fixture."""
from datetime import date, timedelta

from backend.scripts import local_test_env as local


def main():
    if local.PROFILE != "manual" or local.MARKER.read_text() != local.MARKER_CONTENT:
        raise RuntimeError("Start the manual test profile before adding review examples.")
    local.configure_environment()
    from backend.database import Database
    from backend.services.schedule_experiments import create_experiment, list_experiments
    from backend.services.telegram_admin_bot import handle_telegram_update

    db = Database(str(local.DB_PATH), None)
    today = date.today()
    week_start = (today - timedelta(days=today.weekday())).isoformat()
    name = f"Учебная неделя с {week_start} · пример для редактирования"
    if not any(draft["name"] == name for draft in list_experiments(db)):
        create_experiment(db, name=name, source="canonical", payload={"draft_kind": "test", "week_start": week_start})

    # Exercise the bot's registration flow without contacting Telegram. Repeating
    # the seed leaves the reviewer's pending, approved or rejected decision intact.
    sender = {"id": 9602111, "first_name": "Демонстрационный"}
    with db.connection() as connection:
        account = connection.execute(
            "SELECT id FROM users WHERE telegram_user_id=?", (sender["id"],)
        ).fetchone()
    if not account:
        for index, text in enumerate(("/start", "Ученик", "Другой класс", "7А",
                                      "Демонстрационный Ученик-Длиннофамильный", "Отправить заявку")):
            update = {"update_id": 96021110 + index, "message": {
                "from": sender, "chat": {"id": sender["id"], "type": "private"}, "text": text,
            }}
            handle_telegram_update(db, update, "", send_message=lambda *_: None)
    print("Review records ready in the manual test fixture.")


if __name__ == "__main__":
    main()
