"""Вопросы в анкете и лайк с комментарием, «Приезжаю в город», «Свободен сегодня», «Ваш ход», подборка недели."""
from datetime import timedelta

from conftest import make_user

from app import push, reminders
from app.config import settings
from app.database import SessionLocal
from app.extras import QUESTIONS
from app.models import Message, User, utcnow


def _names(c, **params):
    return [x["name"] for x in c.get("/api/feed", params={"limit": 30, **params}).json()["cards"]]


def test_prompts_and_like_with_comment(monkeypatch):
    sent = []
    monkeypatch.setattr(push, "notify_like", lambda rec, name, comment="": sent.append((rec.id, name, comment)))
    anna = make_user("anna@x.io", name="Аня")
    boris = make_user("boris@x.io", name="Боря", gender="male")
    q1, q2 = QUESTIONS[0], QUESTIONS[1]
    # проверка ответов: вопрос только из списка, без повторов, не больше 3
    # свой вопрос можно, но не пустой, не слишком короткий и не длиннее 80 символов
    own = anna.put("/api/profile", json={"prompts": [{"q": "  Чай   или кофе? ", "a": "Кофе"}]})
    assert own.status_code == 200 and own.json()["prompts"] == [{"q": "Чай или кофе?", "a": "Кофе"}]
    assert anna.put("/api/profile", json={"prompts": [{"q": "", "a": "x"}]}).status_code == 422
    assert anna.put("/api/profile", json={"prompts": [{"q": "?", "a": "x"}]}).status_code == 422
    assert anna.put("/api/profile", json={"prompts": [{"q": "я" * 81, "a": "x"}]}).status_code == 422
    assert anna.put("/api/profile", json={"prompts": [{"q": q1, "a": "a"}, {"q": q1, "a": "b"}]}).status_code == 422
    five = [{"q": q, "a": "ответ"} for q in QUESTIONS[:5]]
    assert len(anna.put("/api/profile", json={"prompts": five}).json()["prompts"]) == 5
    six = [{"q": q, "a": "ответ"} for q in QUESTIONS[:6]]
    assert anna.put("/api/profile", json={"prompts": six}).status_code == 422
    r = anna.put("/api/profile", json={"prompts": [{"q": q1, "a": "  Кофе   и рассвет "}, {"q": q2, "a": "В Далате"}, {"q": QUESTIONS[2], "a": ""}]})
    assert r.json()["prompts"] == [{"q": q1, "a": "Кофе и рассвет"}, {"q": q2, "a": "В Далате"}]  # пустой ответ отброшен
    card = next(x for x in boris.get("/api/feed?limit=30").json()["cards"] if x["name"] == "Аня")
    assert card["prompts"][0]["a"] == "Кофе и рассвет"
    assert boris.get(f"/api/users/{anna.user_id}").json()["prompts"][1]["q"] == q2

    # Боря лайкает ответ с комментарием — Аня видит его в «Откликах», бот пишет сразу
    r = boris.post("/api/feed/swipe", json={"user_id": anna.user_id, "like": True, "comment": "Тоже  люблю рассветы!", "prompt": q1})
    assert r.status_code == 200 and not r.json()["match"]
    assert sent == [(anna.user_id, "Боря", "Тоже люблю рассветы!")]
    got = anna.get("/api/feed/likes").json()["received"][0]
    assert got["comment"] == {"text": "Тоже люблю рассветы!", "q": q1, "a": "Кофе и рассвет"}
    assert anna.get(f"/api/users/{boris.user_id}").json()["their_comment"]["text"] == "Тоже люблю рассветы!"
    # лайк на ответ, которого нет, — ошибка
    vika = make_user("vika@x.io", name="Вика")
    assert boris.post("/api/feed/swipe", json={"user_id": vika.user_id, "like": True, "comment": "Привет", "prompt": q2}).status_code == 409
    # отдельная кнопка в ленте: комментарий без вопроса
    assert boris.post("/api/feed/swipe", json={"user_id": vika.user_id, "like": True, "comment": "Привет!"}).status_code == 200
    assert vika.get("/api/feed/likes").json()["received"][0]["comment"] == {"text": "Привет!", "q": None, "a": None}

    # Аня лайкает в ответ — комментарий становится первым сообщением в чате
    r = anna.post("/api/feed/swipe", json={"user_id": boris.user_id, "like": True}).json()
    assert r["match"]
    msgs = anna.get(f"/api/chats/{r['conversation_id']}").json()["messages"]
    assert len(msgs) == 1 and msgs[0]["sender_id"] == boris.user_id
    assert msgs[0]["text"] == f"💬 На ваш ответ «{q1}»: Кофе и рассвет\n\nТоже люблю рассветы!"


def test_trip_shows_to_locals_in_advance(monkeypatch):
    monkeypatch.setattr(settings, "extra_features", True)
    me = make_user("me@x.io", name="Я", lat=12.24, lon=109.19)  # Нячанг
    me.put("/api/profile", json={"max_distance_km": 50})
    guest = make_user("guest@x.io", name="Гость", lat=10.78, lon=106.70)  # Хошимин, ~320 км
    assert "Гость" not in _names(me)
    day = utcnow().date()
    trip = {"trip_city": "Нячанг", "trip_lat": 12.2388, "trip_lon": 109.1967,
            "trip_from": (day + timedelta(days=5)).isoformat(), "trip_to": (day + timedelta(days=9)).isoformat()}
    assert guest.put("/api/profile", json={**trip, "trip_lat": None}).status_code == 422  # только город из списка
    bad = {**trip, "trip_from": (day + timedelta(days=9)).isoformat(), "trip_to": (day + timedelta(days=5)).isoformat()}
    assert guest.put("/api/profile", json=bad).status_code == 422
    assert guest.put("/api/profile", json={**trip, "trip_to": (day + timedelta(days=80)).isoformat()}).status_code == 422  # > 60 дней
    r = guest.put("/api/profile", json=trip).json()
    assert r["trip_city"] == "Нячанг" and r["trip"]["now"] is False
    card = next(x for x in me.get("/api/feed?limit=30").json()["cards"] if x["name"] == "Гость")
    assert card["coming"] and card["trip"]["city"] == "Нячанг" and card["distance_km"] > 250
    # поездка через 2 месяца — местным пока не показываем
    far = {**trip, "trip_from": (day + timedelta(days=60)).isoformat(), "trip_to": (day + timedelta(days=65)).isoformat()}
    guest.put("/api/profile", json=far)
    assert "Гость" not in _names(me)
    guest.put("/api/profile", json={"trip_city": ""})
    assert guest.get("/api/auth/me").json()["trip"] is None


def test_free_today_boost_and_filter(monkeypatch):
    monkeypatch.setattr(settings, "extra_features", True)
    me = make_user("me@x.io", name="Я")
    make_user("a@x.io", name="Аня", lat=55.751, lon=37.611)
    olga = make_user("o@x.io", name="Оля", lat=55.95, lon=37.90)  # дальше
    assert _names(me)[0] == "Аня"
    r = olga.post("/api/profile/free-today", json={"on": True}).json()
    assert r["free_today"] and r["free_until"]
    assert _names(me)[0] == "Оля"  # «Свободна сегодня» — выше
    assert _names(me, free=1) == ["Оля"]
    card = next(x for x in me.get("/api/feed?limit=30").json()["cards"] if x["name"] == "Оля")
    assert card["free_today"] is True
    # через сутки статус сам заканчивается
    with SessionLocal() as db:
        db.get(User, olga.user_id).free_until = utcnow() - timedelta(minutes=1)
        db.commit()
    from app import feed_index

    feed_index.invalidate()
    assert _names(me, free=1) == [] and olga.get("/api/auth/me").json()["free_today"] is False
    olga.post("/api/profile/free-today", json={"on": True})
    assert olga.post("/api/profile/free-today", json={"on": False}).json()["free_today"] is False


def _link_tg(*clients):
    with SessionLocal() as db:
        for i, c in enumerate(clients):
            db.get(User, c.user_id).telegram_id = 9300 + i
        db.commit()


def test_your_turn_reminder(monkeypatch):
    monkeypatch.setattr(settings, "extra_features", True)
    out = []
    monkeypatch.setattr(push, "_in_background", lambda fn, *a: out.append((a[0], a[1])) if fn is push._send else None)
    monkeypatch.setattr(push, "away", lambda uid: True)
    monkeypatch.setattr(settings, "telegram_bot_token", "x")
    monkeypatch.setattr(push, "_last_message_notice", {})  # антиспам не должен перетекать в другие тесты
    a = make_user("ta@x.io", name="Аня")
    b = make_user("tb@x.io", name="Боря", gender="male")
    _link_tg(a, b)
    b.post("/api/feed/swipe", json={"user_id": a.user_id, "like": True})
    conv = a.post("/api/feed/swipe", json={"user_id": b.user_id, "like": True}).json()["conversation_id"]
    a.post(f"/api/chats/{conv}/messages", json={"text": "Привет!"})
    out.clear()
    with SessionLocal() as db:
        now = utcnow()
        assert reminders.nudge_turns(db, now) == 0  # прошло меньше суток
        for m in db.query(Message).filter_by(conversation_id=conv):
            m.created_at = now - timedelta(hours=30)
        db.commit()
        assert reminders.nudge_turns(db, now) == 1
        assert out == [(9301, "⏳ Ваш ход! Вам ответили и ждут продолжения: Аня")]  # Боре; Ане — нет, ход не её
        assert reminders.nudge_turns(db, now + timedelta(hours=1)) == 0  # не чаще раза в 3 дня
        # выключил уведомления о сообщениях — не напоминаем
        db.get(User, b.user_id).turn_nudged_at = None
        db.get(User, b.user_id).notify_messages = False
        db.commit()
        assert reminders.nudge_turns(db, now) == 0


def test_weekly_digest(monkeypatch):
    monkeypatch.setattr(settings, "extra_features", True)
    out = []
    monkeypatch.setattr(push, "_in_background", lambda fn, *a: out.append((a[0], a[1])) if fn is push._send else None)
    monkeypatch.setattr(settings, "telegram_bot_token", "x")
    me = make_user("dm@x.io", name="Я")
    for i, n in enumerate(["Аня", "Вика", "Галя", "Даша"]):
        make_user(f"d{i}@x.io", name=n, interests=("Кофейни", "Бег", "Техно") if i < 2 else ("Джаз", "Аниме", "Блюз"))
    _link_tg(me)
    assert me.get("/api/auth/me").json()["notify_digest"] is True
    with SessionLocal() as db:
        now = utcnow().replace(hour=5)
        assert reminders.send_digests(db, now) == 0  # неделя с регистрации ещё не прошла
        later = now + timedelta(days=8)
        assert reminders.send_digests(db, later.replace(hour=22)) == 0  # ночью по Вьетнаму не шлём
        assert reminders.send_digests(db, later) == 1
        chat, text = out[0]
        assert chat == 9300 and text.startswith("☕ Подборка недели")
        assert "1. Аня, 25 — общее: Кофейни, Бег, Техно" in text and text.count("\n1.") == 1 and "4." not in text
        assert reminders.send_digests(db, later + timedelta(days=1)) == 0  # следующая — через неделю
    me.put("/api/profile", json={"notify_digest": False})
    with SessionLocal() as db:
        assert reminders.send_digests(db, later + timedelta(days=8)) == 0


def test_extra_features_off_by_default():
    """Пока выключены: поездки, «Свободен сегодня», напоминания и подборка. Вопросы и лайк с комментарием работают."""
    assert settings.extra_features is False
    me = make_user("me@x.io", name="Я")
    other = make_user("a@x.io", name="Аня", lat=55.751, lon=37.611)
    assert me.get("/api/config").json()["extra_features"] is False
    assert other.post("/api/profile/free-today", json={"on": True}).status_code == 404
    day = utcnow().date()
    r = other.put("/api/profile", json={"trip_city": "Нячанг", "trip_lat": 12.24, "trip_lon": 109.19,
                                       "trip_from": day.isoformat(), "trip_to": (day + timedelta(days=3)).isoformat()})
    assert r.status_code == 200 and r.json()["trip"] is None
    card = next(x for x in me.get("/api/feed?limit=30").json()["cards"] if x["name"] == "Аня")
    assert card["trip"] is None and card["free_today"] is False and not card.get("coming")
    q = QUESTIONS[0]
    assert other.put("/api/profile", json={"prompts": [{"q": q, "a": "Кофе у моря"}]}).json()["prompts"] == [{"q": q, "a": "Кофе у моря"}]
