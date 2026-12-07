"""Взрослым проверка лица по желанию, скрытие анкеты, поиск по городу, проверка фото на обнажёнку и оружие."""
import numpy as np

from app import moderation
from app.ages import birth_for_age
from conftest import DEFAULT_INTERESTS, jpeg_bytes, make_user, new_client, register


def _unverified(email, name, age=27, lat=55.75, lon=37.61, skip_via="scan"):
    """Регистрация без проверки лица: «Пропустить» на шаге сканера или фото без лица (skip_face)."""
    c = new_client()
    register(c, email)
    r = c.put("/api/profile", json={"name": name, "birth_date": birth_for_age(age).isoformat(), "bio": "Привет", "gender": "female",
                                    "looking_for": "any", "interests": list(DEFAULT_INTERESTS), "goals": ["Свидания"],
                                    "accept_terms": True, "consent_pd": True, "confirm_age": True})
    assert r.status_code == 200, r.text
    q = "?skip_face=1" if skip_via == "photo" else ""
    assert c.post(f"/api/profile/photo{q}", files={"file": ("a.jpg", jpeg_bytes(), "image/jpeg")}).status_code == 200
    if skip_via == "scan":
        me = c.get("/api/auth/me").json()
        assert not me["photo_ok"] and not me["is_complete"]  # пока не пропустил — шаг сканера
        r = c.post("/api/profile/skip-verify")
        assert r.status_code == 200, r.text
    assert c.post("/api/profile/location", json={"lat": lat, "lon": lon}).status_code == 200
    c.user_id = c.get("/api/auth/me").json()["id"]
    return c


def _feed_names(c):
    return [x["name"] for x in c.get("/api/feed?limit=30").json()["cards"]]


def test_adult_can_skip_verification_and_gets_badge():
    me = make_user("me@x.io", name="Я")
    anna = _unverified("anna@x.io", "Аня")
    olga = _unverified("olga@x.io", "Оля", skip_via="photo")
    p = anna.get("/api/auth/me").json()
    assert p["verify_skipped"] and p["photo_ok"] and p["is_complete"] and not p["photo_verified"]
    cards = {x["name"]: x for x in me.get("/api/feed?limit=30").json()["cards"]}
    assert cards["Аня"]["verified"] is False and cards["Оля"]["verified"] is False  # в ленте, со значком «не верифицирован»
    assert "Я" in _feed_names(anna) and olga.get("/api/feed").status_code == 200  # и сами видят ленту

    # позже прошёл проверку — значок «верифицирован»
    r = anna.post("/api/profile/verify-face", json={"frames": {"center": "data:image/jpeg;base64,AAAA"}, "consent": True}).json()
    assert r["ok"] and r["profile"]["photo_verified"] and not r["profile"]["verify_skipped"]
    assert {x["name"]: x["verified"] for x in me.get("/api/feed?limit=30").json()["cards"]}["Аня"] is True


def test_teen_cannot_skip_verification():
    c = new_client()
    register(c, "teen@x.io")
    c.put("/api/profile", json={"name": "Петя", "birth_date": birth_for_age(15).isoformat(), "gender": "male", "looking_for": "any",
                                "interests": list(DEFAULT_INTERESTS), "goals": ["Дружба"], "accept_terms": True, "consent_pd": True,
                                "confirm_age": True})
    assert c.post("/api/profile/photo?skip_face=1", files={"file": ("a.jpg", jpeg_bytes(), "image/jpeg")}).status_code == 403
    assert c.post("/api/profile/photo", files={"file": ("a.jpg", jpeg_bytes(), "image/jpeg")}).status_code == 200
    assert c.post("/api/profile/skip-verify").status_code == 403
    assert not c.get("/api/auth/me").json()["photo_ok"]


def test_hidden_profile_leaves_feed_until_swipe():
    me = make_user("me@x.io", name="Я")
    anna = make_user("anna@x.io", name="Аня")
    make_user("boris@x.io", name="Боря")
    assert anna.put("/api/profile", json={"hidden": True}).json()["hidden"] is True
    assert "Аня" not in _feed_names(me)
    assert anna.get("/api/feed").status_code == 200  # сама ленту видит
    # её профиль из «Откликов» и чатов по-прежнему открывается
    assert me.get(f"/api/users/{anna.user_id}").status_code == 200
    # начала листать — снова видна
    boris = next(x for x in anna.get("/api/feed?limit=30").json()["cards"] if x["name"] == "Боря")
    assert anna.post("/api/feed/swipe", json={"user_id": boris["id"], "like": False}).status_code == 200
    assert anna.get("/api/auth/me").json()["hidden"] is False
    assert "Аня" in _feed_names(me)


def test_admin_marks_unverified_and_filters():
    boss = make_user("boss@example.com", name="Андрей")
    make_user("ver@x.io", name="Вера")
    nov = _unverified("nov@x.io", "Нина")
    rows = {u["name"]: u for u in boss.get("/api/admin/users").json()["items"]}
    assert rows["Нина"]["reg_step"] == "done" and rows["Нина"]["verify_skipped"] and rows["Нина"]["feed_problem"] is None
    assert rows["Вера"]["photo_verified"] and not rows["Вера"]["verify_skipped"]
    done = {u["name"] for u in boss.get("/api/admin/users", params={"step": "done"}).json()["items"]}
    verified = {u["name"] for u in boss.get("/api/admin/users", params={"step": "verified"}).json()["items"]}
    assert {"Нина", "Вера"} <= done and "Вера" in verified and "Нина" not in verified
    nov.put("/api/profile", json={"hidden": True})
    row = next(u for u in boss.get("/api/admin/users").json()["items"] if u["name"] == "Нина")
    assert row["hidden"] and row["feed_problem"] == "Скрыл анкету"


def test_search_by_city():
    me = make_user("me@x.io", name="Я", lat=55.75, lon=37.61)  # Москва
    make_user("msk@x.io", name="Москвичка", lat=55.80, lon=37.50)
    make_user("spb@x.io", name="Питерка", lat=59.93, lon=30.33)
    me.put("/api/profile", json={"max_distance_km": 50})
    assert "Москвичка" in _feed_names(me) and "Питерка" not in _feed_names(me)
    r = me.put("/api/profile", json={"search_city": "Санкт-Петербург", "search_lat": 59.94, "search_lon": 30.31})
    assert r.json()["search_city"] == "Санкт-Петербург"
    cards = me.get("/api/feed?limit=30").json()["cards"]
    assert [x["name"] for x in cards] == ["Питерка"] and cards[0]["distance_km"] > 500  # расстояние — от себя
    assert me.put("/api/profile", json={"search_city": "Казань"}).status_code == 422  # только из списка (с координатами)
    me.put("/api/profile", json={"search_city": ""})
    assert "Москвичка" in _feed_names(me)


def test_moderation_rejects_nudity_and_weapons(monkeypatch):
    c = make_user("me@x.io", name="Я")
    monkeypatch.setattr(moderation, "enabled", lambda: True)

    class Fake:
        def __init__(self, nude=0.0, gun=0.0):
            self.nude, self.gun = nude, gun

        def load(self):
            return True

        def nudity(self, img):
            return {"FEMALE_BREAST_EXPOSED": self.nude, "MALE_BREAST_EXPOSED": 0.9}

        def objects(self, img):
            p = np.zeros(1000)
            p[413] = self.gun
            return p

    def upload(url):
        return c.post(url, files={"file": ("a.jpg", jpeg_bytes(), "image/jpeg")})

    monkeypatch.setattr(moderation, "engine", lambda: Fake(nude=0.8))
    r = upload("/api/profile/photos")
    assert r.status_code == 400 and "обнажённое" in r.json()["detail"]
    monkeypatch.setattr(moderation, "engine", lambda: Fake(gun=0.7))
    r = upload("/api/profile/photos")
    assert r.status_code == 400 and "оружие" in r.json()["detail"]
    assert c.get("/api/auth/me").json()["photos"] == []
    monkeypatch.setattr(moderation, "engine", lambda: Fake())  # голый торс у мужчины — можно
    assert upload("/api/profile/photos").status_code == 200


def test_profile_city_search_only_vietnam():
    me = make_user("me@x.io", name="Я")

    def names(q, scope="vn"):
        return [c["name"] for c in me.get("/api/profile/cities", params={"q": q, "scope": scope}).json()]

    assert names("мунь э") == names("муйне") == names("Mũi Né") == names("muine") == ["Муйне"]
    assert names("намбан")[0] == "Намбан" and names("nam ban")[0] == "Намбан"
    assert names("сайгон") == ["Хошимин"] and "Нячанг" in names("ня") and "Далат" in names("da lat")
    assert names("москва") == [] and names("bangkok") == []  # только Вьетнам
    assert "Москва" in names("москва", scope="")  # ручной выбор геопозиции при регистрации — по всему миру
