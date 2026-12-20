"""Уведомление в Telegram-боте, когда вам поставили лайк."""
from app import bot_i18n, push
from conftest import make_user


def test_like_sends_bot_notice_once(monkeypatch):
    sent = []
    monkeypatch.setattr(push, "notify_like", lambda rec, name, comment="": sent.append((rec.id, name)))
    a = make_user("la@x.io", name="Аня")
    b = make_user("lb@x.io", name="Боря")
    c = make_user("lc@x.io", name="Вика")

    a.post("/api/feed/swipe", json={"user_id": b.user_id, "like": False})
    assert sent == []  # «дальше» — не лайк
    a.post("/api/feed/swipe", json={"user_id": b.user_id, "like": True})
    assert sent == [(b.user_id, "Аня")]
    a.post("/api/feed/swipe", json={"user_id": b.user_id, "like": True})
    assert len(sent) == 1  # повторный лайк той же анкеты — без нового уведомления
    # ответный лайк = пара: приходит «Взаимно!», а не «вам поставили лайк»
    assert b.post("/api/feed/swipe", json={"user_id": a.user_id, "like": True}).json()["match"] is True
    assert len(sent) == 1
    c.post("/api/feed/swipe", json={"user_id": a.user_id, "like": True})
    assert sent[-1] == (a.user_id, "Вика")


def test_like_notice_throttled_and_translated(monkeypatch):
    from types import SimpleNamespace

    out = []
    monkeypatch.setattr(push, "can_notify", lambda u: True)
    monkeypatch.setattr(push, "_in_background", lambda fn, *a: out.append(a))
    monkeypatch.setattr(push, "_last_like_notice", {})
    monkeypatch.setattr(push.settings, "base_url", "https://cofi.example")
    rec = SimpleNamespace(id=7, telegram_id=77)
    push.notify_like(rec, "Аня")
    push.notify_like(rec, "Вика")  # через минуту — уже не шлём, не спамим
    assert len(out) == 1
    chat, text, buttons = out[0]
    assert chat == 77 and text.startswith("❤️ Аня поставил(а) вам лайк")
    assert buttons[0]["web_app"]["url"].endswith("/?page=likes")
    assert bot_i18n.tr(text, "en") == "❤️ Аня liked you. Like them back to make a match"
    assert bot_i18n.tr(text, "uk").startswith("❤️ Аня поставив(-ла) вам лайк")
    assert bot_i18n.tr("Посмотреть", "uk") == "Подивитися"
