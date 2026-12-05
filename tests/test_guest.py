"""Гостевой доступ по ссылке: без регистрации, только просмотр ленты «Питомцы»."""
from conftest import jpeg_bytes, make_user, new_client


def _pet(boss):
    r = boss.post("/api/animals", data={"category": "adoption", "name": "Барсик", "contact": "@shelter", "description": "Ласковый"},
                  files=[("files", ("a.jpg", jpeg_bytes(), "image/jpeg"))])
    assert r.status_code == 200, r.text
    return r.json()


def test_guest_link_sees_only_pets():
    boss = make_user("boss@example.com", name="Андрей")
    pet = _pet(boss)
    g = boss.post("/api/admin/guests", json={"name": "Мария, приют"}).json()
    token = g["link"].rsplit("/g/", 1)[1]

    guest = new_client()
    assert guest.get("/api/animals").status_code == 401  # без ссылки — ничего
    r = guest.get(f"/g/{token}", follow_redirects=False)
    assert r.status_code == 303 and r.headers["location"] == "/#/animals"
    guest.cookies.set("cofi_guest", token)
    assert guest.get("/api/guest/me").json()["guest"] is True

    # питомцы: лента, карточка и фото — да; контакты и «Помочь» — нет
    items = guest.get("/api/animals").json()["items"]
    assert [p["name"] for p in items] == ["Барсик"] and items[0]["contact_url"] is None and not items[0]["can_manage"]
    one = guest.get(f"/api/animals/{pet['id']}").json()
    assert one["name"] == "Барсик" and one["contact_url"] is None
    assert guest.get(items[0]["photos"][0]).status_code == 200
    assert guest.post(f"/api/animals/{pet['id']}/help", json={"message": "хочу", "contact": "@me"}).status_code == 401

    # всё остальное закрыто
    for url in ("/api/auth/me", "/api/feed", "/api/chats", "/api/profile", "/api/admin/stats", "/api/admin/guests"):
        assert guest.get(url).status_code == 401, url
    assert guest.post("/api/animals", data={"category": "adoption", "name": "x", "contact": "@x"}).status_code == 401
    other = make_user("photo-owner@x.io", name="Человек")
    photo = other.get("/api/profile").json().get("photo_url")
    assert photo and guest.get(photo).status_code == 401  # фото людей гостю не видны

    row = boss.get("/api/admin/guests").json()[0]
    assert row["visits"] >= 1 and row["active"]

    # закрыли доступ — сразу перестаёт работать, и по ссылке тоже
    boss.post(f"/api/admin/guests/{g['id']}/active", json={"active": False})
    assert guest.get("/api/animals").status_code == 401
    assert new_client().get(f"/g/{token}", follow_redirects=False).status_code == 410
    boss.post(f"/api/admin/guests/{g['id']}/active", json={"active": True})
    assert guest.get("/api/animals").status_code == 200
    boss.delete(f"/api/admin/guests/{g['id']}")
    assert guest.get("/api/animals").status_code == 401


def test_guest_link_expires_and_only_admin_creates():
    boss = make_user("boss@example.com", name="Андрей")
    user = make_user("plain@x.io", name="Обычный")
    assert user.post("/api/admin/guests", json={"name": "x"}).status_code == 403
    g = boss.post("/api/admin/guests", json={"name": "На неделю", "days": 7}).json()
    assert g["expires_at"] and g["active"]
    from app.database import SessionLocal
    from app.models import GuestPass, utcnow
    from datetime import timedelta

    with SessionLocal() as db:
        db.get(GuestPass, g["id"]).expires_at = utcnow() - timedelta(minutes=1)
        db.commit()
    token = g["link"].rsplit("/g/", 1)[1]
    c = new_client()
    assert c.get(f"/g/{token}", follow_redirects=False).status_code == 410
    c.cookies.set("cofi_guest", token)
    assert c.get("/api/animals").status_code == 401
    assert boss.get("/api/admin/guests").json()[0]["expired"] is True
    assert new_client().get("/g/неверный-код", follow_redirects=False).status_code == 410
