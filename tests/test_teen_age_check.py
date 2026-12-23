"""Проверка возраста по лицу: взрослый не попадёт в ленту 14–17, пока администрация не посмотрит анкету."""
import base64

from app import face_verify, push
from app.ages import birth_for_age
from conftest import DEFAULT_INTERESTS, jpeg_bytes, make_user, new_client, register

_JPG = "data:image/jpeg;base64," + base64.b64encode(jpeg_bytes()).decode()
FRAMES = {"frames": {"center": _JPG, "left": _JPG, "right": _JPG}, "consent": True}


def _teen(email, name):
    c = new_client()
    register(c, email)
    r = c.put("/api/profile", json={"name": name, "birth_date": birth_for_age(15).isoformat(), "bio": "Привет", "gender": "female",
                                    "looking_for": "any", "interests": list(DEFAULT_INTERESTS), "goals": ["Дружба"],
                                    "accept_terms": True, "consent_pd": True, "confirm_age": True})
    assert r.status_code == 200, r.text
    assert c.post("/api/profile/photo", files={"file": ("a.jpg", jpeg_bytes(), "image/jpeg")}).status_code == 200
    assert c.post("/api/profile/location", json={"lat": 55.75, "lon": 37.61}).status_code == 200
    c.user_id = c.get("/api/auth/me").json()["id"]
    return c


def test_adult_face_in_teen_feed_goes_to_manual_review(monkeypatch):
    alerts = []
    monkeypatch.setattr(push, "notify_age_review", lambda db, u: alerts.append(u.id))
    monkeypatch.setattr(face_verify, "age_check", lambda frames: face_verify.AgeEstimate(older=0.82, years=41.0))
    boss = make_user("boss@example.com", name="Андрей")
    teen = _teen("fake-teen@x.io", "Маша")

    r = teen.post("/api/profile/verify-face", json=FRAMES).json()
    assert r["ok"] is False and r["pending"] is True and "больше 18" in r["reason"]
    assert r["profile"]["age_review_pending"] is True and not r["profile"]["photo_verified"]
    assert alerts == [teen.user_id]
    # повторная попытка (другой свет, другой ракурс) не помогает — ждёт администрацию
    monkeypatch.setattr(face_verify, "age_check", lambda frames: face_verify.AgeEstimate(older=0.1, years=17.0))
    assert teen.post("/api/profile/verify-face", json=FRAMES).json()["pending"] is True

    # в админке — во вкладке «Проверка возраста», с оценкой по лицу
    lst = boss.get("/api/admin/users", params={"age": "review"}).json()
    assert lst["ages"]["review"] == 1 and [u["id"] for u in lst["items"]] == [teen.user_id]
    d = boss.get(f"/api/admin/users/{teen.user_id}").json()
    assert d["age_review"] == "pending" and d["face_age"] == 41.0 and d["face_older"] == 0.82 and d["selfie_url"]

    # админ посмотрел: это подросток — анкета подтверждена, повторно сканер возраст не проверяет
    d = boss.post(f"/api/admin/users/{teen.user_id}/age-review", json={"decision": "clear"}).json()
    assert d["age_review"] == "cleared" and d["photo_verified"]
    assert boss.get("/api/admin/users", params={"age": "review"}).json()["ages"]["review"] == 0
    monkeypatch.setattr(face_verify, "age_check", lambda frames: face_verify.AgeEstimate(older=0.9, years=45.0))
    assert teen.post("/api/profile/verify-face", json=FRAMES).json()["ok"] is True


def test_admin_rejects_adult_and_young_faces_pass(monkeypatch):
    monkeypatch.setattr(push, "notify_age_review", lambda db, u: None)
    boss = make_user("boss@example.com", name="Андрей")
    # молодое лицо — обычная проверка, без админа
    monkeypatch.setattr(face_verify, "age_check", lambda frames: face_verify.AgeEstimate(older=0.05, years=16.0))
    ok = _teen("ok-teen@x.io", "Оля")
    assert ok.post("/api/profile/verify-face", json=FRAMES).json()["ok"] is True
    # модель не скачалась / лицо не оценить — тоже не мешаем
    monkeypatch.setattr(face_verify, "age_check", lambda frames: None)
    ok2 = _teen("ok-teen2@x.io", "Аня")
    assert ok2.post("/api/profile/verify-face", json=FRAMES).json()["ok"] is True
    # взрослым анкетам возраст по лицу не проверяем
    monkeypatch.setattr(face_verify, "age_check", lambda frames: face_verify.AgeEstimate(older=0.99, years=60.0))
    make_user("adult@x.io", name="Взрослый", age=40)

    bad = _teen("bad@x.io", "Петя")
    assert bad.post("/api/profile/verify-face", json=FRAMES).json()["pending"] is True
    assert ok.get("/api/feed").status_code == 200
    d = boss.post(f"/api/admin/users/{bad.user_id}/age-review", json={"decision": "reject"}).json()
    assert d["age_review"] == "rejected" and d["is_banned"]
    assert bad.get("/api/feed").status_code in (401, 403)
    assert make_user("plain@x.io", name="Обычный").post(f"/api/admin/users/{bad.user_id}/age-review", json={"decision": "clear"}).status_code == 403
