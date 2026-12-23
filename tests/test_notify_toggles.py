"""Тумблеры в профиле: отдельно выключить уведомления бота о лайках и о сообщениях."""
from conftest import make_user

from app import push
from app.config import settings
from app.database import SessionLocal
from app.models import User


def test_turn_off_like_and_message_notices(monkeypatch):
    sent = []
    monkeypatch.setattr(push, "_in_background", lambda fn, *a: sent.append((a[0], a[1])) if fn is push._send else None)
    monkeypatch.setattr(push, "away", lambda uid: True)
    monkeypatch.setattr(push, "MESSAGE_PAUSE", 0)
    monkeypatch.setattr(push, "LIKE_PAUSE", 0)
    monkeypatch.setattr(push, "_last_message_notice", {})
    monkeypatch.setattr(push, "_last_reaction_notice", {})
    monkeypatch.setattr(push, "_last_like_notice", {})
    monkeypatch.setattr(settings, "telegram_bot_token", "x")
    a = make_user("na@x.io", name="Аня", gender="female")
    b = make_user("nb@x.io", name="Боря", gender="male")
    me = a.get("/api/auth/me").json()
    assert me["notify_likes"] is True and me["notify_messages"] is True  # по умолчанию включены
    with SessionLocal() as db:
        for u, tid in ((a, 9201), (b, 9202)):
            db.get(User, u.user_id).telegram_id = tid
        db.commit()

    # Аня выключила лайки — о лайке Бори бот молчит
    assert a.put("/api/profile", json={"notify_likes": False}).json()["notify_likes"] is False
    b.post("/api/feed/swipe", json={"user_id": a.user_id, "like": True})
    assert not [t for c, t in sent if c == 9201]
    conv = a.post("/api/feed/swipe", json={"user_id": b.user_id, "like": True}).json()["conversation_id"]

    # сообщения пока включены — бот пишет
    sent.clear()
    mid = b.post(f"/api/chats/{conv}/messages", json={"text": "Привет!"}).json()["id"]
    assert [t for c, t in sent if c == 9201][0].startswith("✉️ Вам пришло сообщение от Боря")

    # выключила сообщения — ни о сообщениях, ни о стикерах, ни о реакциях
    assert a.put("/api/profile", json={"notify_messages": False}).json()["notify_messages"] is False
    sent.clear()
    b.post(f"/api/chats/{conv}/messages", json={"text": "Ты тут?"})
    b.post(f"/api/chats/{conv}/messages", json={"kind": "sticker", "text": "kofik:base-6"})
    my = a.post(f"/api/chats/{conv}/messages", json={"text": "Да"}).json()["id"]
    b.post(f"/api/chats/{conv}/messages/{my}/react", json={"reaction": "love"})
    assert not [t for c, t in sent if c == 9201]
    assert [t for c, t in sent if c == 9202]  # Боре по-прежнему пишет — у него всё включено
    assert mid

    # снова включила лайки — уведомление приходит
    a.put("/api/profile", json={"notify_likes": True})
    sent.clear()
    with SessionLocal() as db:
        push.notify_like(db.get(User, a.user_id), "Вика")
    assert "Вика поставил(а) вам лайк" in sent[0][1]
