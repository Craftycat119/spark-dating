"""Бот сообщает о стикере и реакции; приложение знает версию кода для автообновления."""
from conftest import make_user

from app import push
from app.config import settings
from app.database import SessionLocal
from app.models import User


def test_bot_tells_about_sticker_and_reaction(monkeypatch):
    sent = []
    monkeypatch.setattr(push, "_in_background", lambda fn, *a: sent.append(a[1]) if fn is push._send else None)
    monkeypatch.setattr(push, "away", lambda uid: True)
    monkeypatch.setattr(push, "MESSAGE_PAUSE", 0)
    # свои счётчики «когда последний раз уведомляли» — чтобы не задеть другие тесты (id в новой базе совпадают)
    monkeypatch.setattr(push, "_last_message_notice", {})
    monkeypatch.setattr(push, "_last_reaction_notice", {})
    monkeypatch.setattr(settings, "telegram_bot_token", "x")
    a = make_user("sa@x.io", name="Аня", gender="female")
    b = make_user("sb@x.io", name="Боря", gender="male")
    with SessionLocal() as db:
        for u, tid in ((a, 9101), (b, 9102)):
            row = db.get(User, u.user_id)
            row.telegram_id, row.tg_notifications = tid, True
        db.commit()
    b.post("/api/feed/swipe", json={"user_id": a.user_id, "like": True})
    conv = a.post("/api/feed/swipe", json={"user_id": b.user_id, "like": True}).json()["conversation_id"]
    sent.clear()
    a.post(f"/api/chats/{conv}/messages", json={"kind": "sticker", "text": "kofik:base-6"})
    assert sent == ["🧶 Аня прислал(а) вам стикер"]
    mid = a.post(f"/api/chats/{conv}/messages", json={"kind": "text", "text": "Привет!"}).json()["id"]
    sent.clear()
    b.post(f"/api/chats/{conv}/messages/{mid}/react", json={"reaction": "love"})
    assert sent == ["❤️ «Люблю» — Боря отреагировал(а) на ваше сообщение:\n«Привет!»"]
    # на своё сообщение и повторно ту же — без уведомлений
    sent.clear()
    a.post(f"/api/chats/{conv}/messages/{mid}/react", json={"reaction": "fire"})
    b.post(f"/api/chats/{conv}/messages/{mid}/react", json={"reaction": "love"})
    assert sent == []
    from app import bot_i18n

    assert bot_i18n.tr("❤️ «Люблю» — Боря отреагировал(а) на ваше сообщение:\n«Привет!»", "uk").startswith("❤️ «Люблю» — Боря відреагував")
    assert bot_i18n.tr("🧶 Аня прислал(а) вам стикер", "en") == "🧶 Аня sent you a sticker"
    assert a.get("/api/config").json()["version"]
